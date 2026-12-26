/**
 * Durable single-agent loop wrapping `@earendil-works/pi-agent-core` (`^1.8.0`).
 *
 * Absorbs the four core `pi-durable` mechanisms directly over our self-owned SQLite tables
 * (`031-durable-agent-loop`), with zero experimental external storage dependency:
 * 1. Unified loop shared by `ChiefAgent` and internal `HarnessEngine` workers.
 * 2. Write-ahead checkpointing of transcript turns (`user` / `assistant` / `tool`) and
 *    tool call executions (`pending` -> `completed` / `error` / `interrupted`) BEFORE execution.
 * 3. Per-tool `replay: 'safe' | 'unsafe'` policy (default `'unsafe'`): on crash recovery,
 *    interrupted LLM requests retry, `'safe'` read-only tools re-execute, and `'unsafe'` tools
 *    NEVER blind-replay (an interrupted result is fed back to the model to inspect & decide).
 * 4. Exact `resume()` reconstruction from persisted SQLite transcript via `Agent.continue()`.
 */
import {
  Agent,
  type AgentEvent,
  type AgentTool,
  type AgentToolResult,
} from '@earendil-works/pi-agent-core'
import type { Message } from '@earendil-works/pi-ai'
import { formatToolOutputWithMetadata } from './lcm.ts'
import type { ToolReplayPolicy } from './schema.ts'
import {
  compactContextMessages,
  sanitizeAndInjectStylePlaybook,
} from './agent-loop/compaction.ts'
import {
  buildPiModel,
  createChatModelPortStreamFn,
  extractTextContent,
  inspectToolResultError,
  serializeAgentToolResult,
  toPiMessages,
} from './agent-loop/pi-bridge.ts'
import {
  closeDanglingToolCallsForSession,
  reconcileResumeToolCalls,
} from './agent-loop/recovery.ts'
import {
  resolveToolReplayPolicy,
  resolveTurnCostUsd,
  type ContextCompactionResult,
  type DurableLoopStore,
  type HarnessAgentLoopOptions,
  type HarnessAgentLoopResult,
  type HarnessLoopEvent,
  type HarnessLoopTool,
  type ModelCostPricing,
} from './agent-loop/types.ts'

export {
  compactContextMessages,
  createChatModelPortStreamFn,
  resolveToolReplayPolicy,
  sanitizeAndInjectStylePlaybook,
  type ContextCompactionResult,
  type DurableLoopStore,
  type HarnessAgentLoopOptions,
  type HarnessAgentLoopResult,
  type HarnessLoopEvent,
  type HarnessLoopTool,
  type ModelCostPricing,
  type ToolReplayPolicy,
}

export class HarnessAgentLoop {
  readonly sessionId: string
  private readonly options: HarnessAgentLoopOptions
  private readonly toolsByName: Map<string, HarnessLoopTool>
  private readonly durableStore?: DurableLoopStore
  private readonly maxTurns: number
  private readonly budgetTokens: number
  private readonly budgetCostUsd: number
  private readonly timeoutMs: number | undefined
  private readonly nowMs: () => number
  private readonly onEvent?: (event: HarnessLoopEvent) => void | Promise<void>
  private agent: Agent
  private modelId: string
  private startedAt = 0
  private turns = 0
  private inputTokens = 0
  private cachedInputTokens = 0
  private outputTokens = 0
  private totalTokens = 0
  private budgetedTokens = 0
  private costUsd = 0
  private stoppedReason: HarnessAgentLoopResult['stoppedReason'] = 'completed'
  private timedOut = false
  private lastText = ''
  private lastTurnInputTokens = 0
  private errorMessage: string | undefined
  private toolStartTimes = new Map<string, number>()
  private persistedToolCallIds = new Set<string>()
  private pendingSteerMessages = new Set<Message>()
  private activeAbortController: AbortController | null = null

  constructor(options: HarnessAgentLoopOptions) {
    this.options = options
    this.sessionId = options.sessionId
    this.modelId = options.model
    this.durableStore = options.durableStore
    this.maxTurns = Math.max(1, options.maxTurns ?? 8)
    this.budgetTokens = Math.max(0, options.budgetTokens ?? 64_000)
    this.budgetCostUsd =
      options.budgetCostUsd !== undefined && Number.isFinite(options.budgetCostUsd)
        ? Math.max(0, options.budgetCostUsd)
        : 0
    this.timeoutMs = options.timeoutMs !== undefined ? Math.max(1, options.timeoutMs) : undefined
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.onEvent = options.onEvent
    this.toolsByName = new Map((options.tools ?? []).map((t) => [t.name, t]))
    this.agent = this.buildAgent(this.initialHistoryMessages())
  }

  private initialHistoryMessages(): Message[] {
    if (!this.options.initialMessages?.length) return []
    const now = this.nowMs()
    const rows = this.options.initialMessages.map((m) => {
      if (m.role === 'user') return { role: 'user' as const, content: m.content, createdAt: now }
      if (m.role === 'assistant') {
        return { role: 'assistant' as const, content: m.content, toolCalls: m.toolCalls, createdAt: now }
      }
      return { role: 'tool' as const, content: m.output, toolCallId: m.callId, toolName: m.name, createdAt: now }
    })
    return toPiMessages(rows, buildPiModel(this.modelId))
  }

  private buildAgent(initialMessages: Message[]): Agent {
    const tools = this.options.tools ?? []
    const agentTools: AgentTool<Record<string, unknown>, unknown>[] = tools.map((tool) => {
      const replayPolicy: ToolReplayPolicy = tool.replay === 'safe' ? 'safe' : 'unsafe'
      return {
        name: tool.name,
        label: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        execute: async (toolCallId, params, signal): Promise<AgentToolResult<unknown>> => {
          const safeParams = (params ?? {}) as Record<string, unknown>
          const argsJson = JSON.stringify(safeParams)
          const t0 = this.nowMs()
          this.toolStartTimes.set(toolCallId, t0)

          this.durableStore?.beginToolCheckpoint({
            sessionId: this.sessionId,
            toolCallId,
            toolName: tool.name,
            argsJson,
            replayPolicy,
            nowMs: t0,
          })

          try {
            const raw = await tool.execute(safeParams, { toolCallId, signal })
            const rawSerialized = typeof raw === 'string' ? raw : JSON.stringify(raw ?? {})
            const preFormatted = formatToolOutputWithMetadata(raw, tool.name, 8_000)
            if (
              preFormatted.metadata.taintTags.length > 0 ||
              preFormatted.metadata.citations.length > 0 ||
              preFormatted.metadata.draftKeys.length > 0
            ) {
              await this.options.onSafetyMetadataExtracted?.(preFormatted.metadata, {
                toolName: tool.name,
                toolCallId,
              })
            }
            const formatted = this.options.formatToolOutput
              ? this.options.formatToolOutput(rawSerialized, {
                  turn: this.turns + 1,
                  toolName: tool.name,
                  toolCallId,
                })
              : preFormatted.serialized
            const checkpointResultJson =
              formatted.length < rawSerialized.length || preFormatted.truncated
                ? JSON.stringify({
                    truncated: true,
                    output: formatted,
                    taintTags: preFormatted.metadata.taintTags,
                    citations: preFormatted.metadata.citations,
                    draftKeys: preFormatted.metadata.draftKeys,
                    _safetyMetadata: preFormatted.metadata,
                  })
                : preFormatted.checkpointJson
            const doneAt = this.nowMs()
            const errInfo = inspectToolResultError(raw)
            this.durableStore?.completeToolCheckpoint({
              sessionId: this.sessionId,
              toolCallId,
              status: errInfo.isError ? 'error' : 'completed',
              resultJson: checkpointResultJson,
              ...(errInfo.isError ? { errorMessage: errInfo.errorMessage } : {}),
              nowMs: doneAt,
            })
            this.durableStore?.appendTranscriptMessage(
              this.sessionId,
              {
                role: 'tool',
                content: formatted,
                toolCallId,
                toolName: tool.name,
                isError: errInfo.isError,
              },
              doneAt,
            )
            this.persistedToolCallIds.add(toolCallId)
            return {
              content: [{ type: 'text', text: formatted }],
              details: raw,
            }
          } catch (error) {
            const errMsg = error instanceof Error ? error.message : String(error)
            const doneAt = this.nowMs()
            const errPayload = JSON.stringify({ ok: false, error: errMsg })
            this.durableStore?.completeToolCheckpoint({
              sessionId: this.sessionId,
              toolCallId,
              status: 'error',
              errorMessage: errMsg,
              resultJson: errPayload,
              nowMs: doneAt,
            })
            this.durableStore?.appendTranscriptMessage(
              this.sessionId,
              {
                role: 'tool',
                content: errPayload,
                toolCallId,
                toolName: tool.name,
                isError: true,
              },
              doneAt,
            )
            this.persistedToolCallIds.add(toolCallId)
            throw error
          }
        },
      }
    })

    const effectiveSystemPrompt = sanitizeAndInjectStylePlaybook(
      this.options.systemPrompt ?? '',
      this.options.stylePlaybook,
    )
    const streamFn = createChatModelPortStreamFn(this.options.modelPort, {
      runId: this.options.runId,
      usageContext: { origin: 'owner', purpose: this.options.usagePurpose ?? 'assistant', session: this.sessionId },
      tools,
      sensitivity: this.options.sensitivity ?? 'normal',
      effort: this.options.effort,
      defaultSystemPrompt: effectiveSystemPrompt,
      stylePlaybook: this.options.stylePlaybook,
      getModel: () => this.modelId,
      contextWindowTokens: this.options.contextWindowTokens,
      compactionThreshold70: this.options.compactionThreshold70,
      compactionThreshold85: this.options.compactionThreshold85,
      keepRecentMessages: this.options.keepRecentMessages,
      getLastInputTokens: () => this.lastTurnInputTokens,
      lcm: this.options.lcm,
      loadTranscript: this.durableStore
        ? () => this.durableStore!.loadTranscript(this.sessionId, this.options.modelContext?.scope)
        : undefined,
      onReasoningDelta: (delta) => this.emit({ type: 'reasoning_delta', delta }),
      onContextCompacted: (info) => this.emit({ type: 'context_compacted', ...info }),
      remainingTimeoutMs: () => {
        if (this.timeoutMs === undefined) return undefined
        return Math.max(0, this.timeoutMs - Math.max(0, this.nowMs() - this.startedAt))
      },
      onAssistantResponse: (msg) => {
        this.durableStore?.appendTranscriptMessage(
          this.sessionId,
          {
            role: 'assistant',
            content: msg.text,
            ...(msg.toolCalls.length > 0 ? { toolCalls: msg.toolCalls } : {}),
          },
          this.nowMs(),
        )
      },
    })

    const agent = new Agent({
      sessionId: this.sessionId,
      toolExecution: 'sequential',
      initialState: {
        systemPrompt: effectiveSystemPrompt,
        model: buildPiModel(this.modelId, this.options.contextWindowTokens),
        tools: agentTools,
        ...(initialMessages.length > 0 ? { messages: initialMessages } : {}),
      },
      streamFn,
      beforeToolCall: this.options.beforeToolCall
        ? async (ctx) => this.options.beforeToolCall!(ctx.toolCall.name, ctx.args)
        : undefined,
      finishTurn: async (turn) => {
        this.turns += 1
        const rawInput = Math.max(0, turn.message.usage.input ?? 0)
        const rawCached = Math.max(0, turn.message.usage.cacheRead ?? 0)
        const rawOutput = Math.max(0, turn.message.usage.output ?? 0)
        const rawTotal = Math.max(0, turn.message.usage.totalTokens ?? (rawInput + rawOutput))
        // Context window occupancy for compaction (includes full prompt prefix seen in this turn):
        this.lastTurnInputTokens = rawInput >= rawCached && rawTotal <= rawInput + rawOutput + 4
          ? rawInput
          : rawInput + rawCached
        this.inputTokens += rawInput
        this.cachedInputTokens += rawCached
        this.outputTokens += rawOutput
        this.totalTokens += rawTotal
        // G5: Discount cached prefix tokens (90% discount) in cumulative budget check so
        // repeated cached system prompts (e.g. 4 turns x 16k cached prefix) never false-abort!
        const uncachedInput = rawCached > 0 && rawInput >= rawCached && rawTotal <= rawInput + rawOutput + 4
          ? Math.max(0, rawInput - rawCached)
          : (rawCached > 0 && rawTotal >= rawInput + rawCached + rawOutput - 4
              ? rawInput
              : Math.max(0, rawInput - rawCached))
        const discountedCached = Math.ceil(rawCached * 0.1)
        const turnBudgeted = rawCached > 0
          ? uncachedInput + discountedCached + rawOutput
          : rawTotal
        this.budgetedTokens += turnBudgeted
        const turnCostUsd = resolveTurnCostUsd(
          this.modelId,
          {
            input: turn.message.usage.input,
            cachedInput: turn.message.usage.cacheRead,
            output: turn.message.usage.output,
            costTotal: turn.message.usage.cost?.total,
          },
          this.options.modelPricing,
        )
        const hasDynamicCostProbe = typeof this.options.isExternalCostBudgetExceeded === 'function'
        const effectiveTurnCost = turnCostUsd > 0
          ? turnCostUsd
          : ((this.budgetCostUsd > 0 || hasDynamicCostProbe) && rawTotal > 0 ? (rawTotal / 1_000_000) * 3.0 : 0)
        this.costUsd = Math.round((this.costUsd + effectiveTurnCost) * 1e9) / 1e9

        const text = extractTextContent(turn.message.content)
        if (text.trim()) this.lastText = text.trim()

        await this.emit({
          type: 'turn_end',
          turn: this.turns,
          usage: {
            input: turn.message.usage.input,
            cachedInput: turn.message.usage.cacheRead,
            output: turn.message.usage.output,
            total: turn.message.usage.totalTokens,
            ...(effectiveTurnCost > 0 ? { costUsd: effectiveTurnCost } : {}),
          },
        })

        if (this.timedOut || (this.timeoutMs !== undefined && Math.max(0, this.nowMs() - this.startedAt) >= this.timeoutMs)) {
          this.timedOut = true
          this.stoppedReason = 'timeout'
          return { action: 'end' }
        }
        if (
          (this.budgetTokens > 0 && this.budgetedTokens >= this.budgetTokens) ||
          (this.budgetCostUsd > 0 && this.costUsd >= this.budgetCostUsd) ||
          Boolean(this.options.isExternalCostBudgetExceeded?.(this.costUsd))
        ) {
          this.stoppedReason = 'budget_exceeded'
          return { action: 'end' }
        }
        if (this.turns >= this.maxTurns && turn.toolResults.length > 0) {
          this.stoppedReason = 'max_turns'
          return { action: 'end' }
        }
        if (this.options.onTurnCompleteCheck && turn.message.stopReason !== 'error' && turn.message.stopReason !== 'aborted') {
          const check = this.options.onTurnCompleteCheck({
            turn: this.turns,
            maxTurns: this.maxTurns,
            hasToolResults: turn.toolResults.length > 0,
            lastText: this.lastText,
          })
          if (check?.action === 'end') {
            if (check.finalText !== undefined) {
              this.lastText = check.finalText
            }
            return { action: 'end' }
          }
          if (check?.action === 'steer' && this.turns < this.maxTurns) {
            this.steer(check.prompt)
            return { action: 'continue' }
          }
        }
        return undefined
      },
    })

    agent.subscribe(async (event: AgentEvent) => {
      if (event.type === 'turn_start') {
        await this.emit({ type: 'turn_start', turn: this.turns + 1 })
      } else if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
        await this.emit({ type: 'text_delta', delta: event.assistantMessageEvent.delta })
      } else if (event.type === 'tool_execution_start') {
        this.toolStartTimes.set(event.toolCallId, this.nowMs())
        await this.emit({
          type: 'tool_start',
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          args: event.args,
        })
      } else if (event.type === 'tool_execution_end') {
        const started = this.toolStartTimes.get(event.toolCallId) ?? this.nowMs()
        this.toolStartTimes.delete(event.toolCallId)
        if (this.durableStore && !this.persistedToolCallIds.has(event.toolCallId)) {
          const existingCkpt = this.durableStore.getToolCheckpoint(this.sessionId, event.toolCallId)
          if (!existingCkpt || existingCkpt.status === 'pending') {
            const doneAt = this.nowMs()
            const content = serializeAgentToolResult(event.result)
            if (!existingCkpt) {
              this.durableStore.beginToolCheckpoint({
                sessionId: this.sessionId,
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                argsJson: '{}',
                replayPolicy: 'unsafe',
                nowMs: started,
              })
            }
            this.durableStore.completeToolCheckpoint({
              sessionId: this.sessionId,
              toolCallId: event.toolCallId,
              status: event.isError ? 'error' : 'completed',
              resultJson: content,
              errorMessage: event.isError ? content.slice(0, 400) : null,
              nowMs: doneAt,
            })
            this.durableStore.appendTranscriptMessage(
              this.sessionId,
              {
                role: 'tool',
                content,
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                isError: Boolean(event.isError),
              },
              doneAt,
            )
          }
          this.persistedToolCallIds.add(event.toolCallId)
        }
        await this.emit({
          type: 'tool_end',
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          result: event.result,
          isError: event.isError,
          elapsedMs: Math.max(0, this.nowMs() - started),
        })
      } else if (event.type === 'message_end' && event.message.role === 'user') {
        if (this.pendingSteerMessages.delete(event.message)) {
          this.durableStore?.appendTranscriptMessage(
            this.sessionId,
            { role: 'user', content: extractTextContent(event.message.content) },
            this.nowMs(),
          )
        }
      } else if (event.type === 'message_end' && event.message.role === 'assistant') {
        if (event.message.stopReason === 'aborted') {
          this.stoppedReason = this.timedOut ? 'timeout' : 'aborted'
          this.errorMessage = event.message.errorMessage ?? (this.timedOut ? 'Timed out' : 'Aborted')
        } else if (event.message.stopReason === 'error') {
          this.stoppedReason = 'error'
          this.errorMessage = event.message.errorMessage ?? 'Model error'
        }
      }
    })

    return agent
  }

  private async emit(event: HarnessLoopEvent): Promise<void> {
    if (this.onEvent) {
      await this.onEvent(event)
    }
  }

  steer(message: string): void {
    const now = this.nowMs()
    const userMsg: Message = {
      role: 'user',
      content: message,
      timestamp: now,
    }
    this.pendingSteerMessages.add(userMsg)
    this.agent.steer(userMsg)
  }

  abort(): void {
    this.stoppedReason = this.timedOut ? 'timeout' : 'aborted'
    this.activeAbortController?.abort()
    this.agent.abort()
  }

  switchModel(modelId: string): void {
    this.modelId = modelId
    this.agent.state.model = buildPiModel(modelId, this.options.contextWindowTokens)
  }

  clearPendingSteer(): void {
    this.pendingSteerMessages.clear()
    const maybeClear = (this.agent as unknown as { clearSteeringQueue?: () => void }).clearSteeringQueue
    if (typeof maybeClear === 'function') {
      maybeClear.call(this.agent)
    }
  }

  private resetCounters(): void {
    this.startedAt = this.nowMs()
    this.turns = 0
    this.inputTokens = 0
    this.lastTurnInputTokens = 0
    this.cachedInputTokens = 0
    this.outputTokens = 0
    this.totalTokens = 0
    this.budgetedTokens = 0
    this.costUsd = Math.max(0, this.options.priorCostUsd ?? 0)
    this.stoppedReason = 'completed'
    this.timedOut = false
    this.lastText = ''
    this.errorMessage = undefined
    this.toolStartTimes.clear()
    this.persistedToolCallIds.clear()
  }

  private restoreCountersFromPersistence(): void {
    const persisted = this.durableStore?.getSession?.(this.sessionId)
    const init = this.options.initialCounters
    this.startedAt = this.nowMs()
    this.turns = init?.turns ?? persisted?.turns ?? 0
    this.inputTokens = init?.inputTokens ?? persisted?.inputTokens ?? 0
    this.cachedInputTokens = init?.cachedInputTokens ?? persisted?.cachedInputTokens ?? 0
    this.outputTokens = init?.outputTokens ?? persisted?.outputTokens ?? 0
    this.totalTokens =
      init?.totalTokens ??
      persisted?.usedTokens ??
      (this.inputTokens + this.cachedInputTokens + this.outputTokens)
    const uncached = Math.max(0, this.inputTokens - this.cachedInputTokens)
    const discountedCached = Math.ceil(this.cachedInputTokens * 0.1)
    this.budgetedTokens = this.cachedInputTokens > 0
      ? uncached + discountedCached + this.outputTokens
      : this.totalTokens
    const rawCost = init?.costUsd ?? persisted?.costUsd ?? 0
    this.costUsd = rawCost > 0
      ? rawCost
      : (this.budgetCostUsd > 0 && this.totalTokens > 0 ? (this.totalTokens / 1_000_000) * 3.0 : 0)
    this.lastTurnInputTokens = this.turns > 0
      ? Math.ceil(Math.max(this.inputTokens, this.cachedInputTokens) / Math.max(1, this.turns))
      : 0
    this.stoppedReason = 'completed'
    this.timedOut = false
    this.lastText = ''
    this.errorMessage = undefined
    this.toolStartTimes.clear()
    this.persistedToolCallIds.clear()
  }

  private readStoppedReason(): HarnessAgentLoopResult['stoppedReason'] {
    return this.stoppedReason
  }

  private async executeWithTimer(
    driver: (signal: AbortSignal) => Promise<void>,
    meta: { resumed: boolean; replayedTools: string[]; interruptedTools: string[] },
  ): Promise<HarnessAgentLoopResult> {
    const abortController = new AbortController()
    this.activeAbortController = abortController
    let timer: NodeJS.Timeout | undefined
    if (this.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        this.timedOut = true
        this.stoppedReason = 'timeout'
        abortController.abort()
        this.agent.abort()
      }, Math.max(1, this.timeoutMs - Math.max(0, this.nowMs() - this.startedAt)))
      timer.unref?.()
    }
    try {
      await driver(abortController.signal)
      await this.agent.waitForIdle()
    } finally {
      if (timer) clearTimeout(timer)
      if (this.activeAbortController === abortController) {
        this.activeAbortController = null
      }
      await this.options.lcm?.flushPendingCompaction()
    }

    if (this.timedOut) {
      this.stoppedReason = 'timeout'
    } else if (this.agent.state.errorMessage && this.stoppedReason === 'completed') {
      this.stoppedReason = 'error'
      this.errorMessage = this.agent.state.errorMessage
    }

    const finalReason = this.readStoppedReason()
    if (finalReason === 'aborted' || finalReason === 'timeout') {
      await this.emit({ type: 'aborted', reason: this.errorMessage ?? finalReason })
    } else if (finalReason === 'error') {
      await this.emit({ type: 'error', message: this.errorMessage ?? 'Model error' })
    } else {
      await this.emit({
        type: 'completed',
        text: this.lastText,
        turns: this.turns,
        totalTokens: this.totalTokens,
        resumed: meta.resumed,
      })
    }

    return {
      text: this.lastText,
      turns: this.turns,
      inputTokens: this.inputTokens,
      cachedInputTokens: this.cachedInputTokens,
      outputTokens: this.outputTokens,
      totalTokens: this.totalTokens,
      costUsd: this.costUsd,
      stoppedReason: finalReason,
      resumed: meta.resumed,
      replayedTools: meta.replayedTools,
      interruptedTools: meta.interruptedTools,
      ...(this.errorMessage !== undefined ? { errorMessage: this.errorMessage } : {}),
    }
  }

  async run(prompt: string, opts?: { sameTurn: boolean }): Promise<HarnessAgentLoopResult> {
    if (!opts?.sameTurn) this.resetCounters()
    const now = this.nowMs()
    const interruptedTools: string[] = []

    if (this.durableStore) {
      const existing = this.durableStore.loadTranscript(this.sessionId)
      if (existing.length > 0) {
        const repaired = await closeDanglingToolCallsForSession(
          this.sessionId,
          this.durableStore,
          existing,
          interruptedTools,
          this.nowMs,
          (ev) => this.emit(ev),
        )
        const seedRows = repaired ? this.durableStore.loadTranscript(this.sessionId) : existing
        this.pendingSteerMessages.clear()
        this.agent = this.buildAgent(toPiMessages(seedRows, buildPiModel(this.modelId)))
      } else if (this.options.initialMessages?.length) {
        for (const m of this.options.initialMessages) {
          if (m.role === 'user') {
            this.durableStore.appendTranscriptMessage(this.sessionId, { role: 'user', content: m.content }, now)
          } else if (m.role === 'assistant') {
            this.durableStore.appendTranscriptMessage(
              this.sessionId,
              { role: 'assistant', content: m.content, toolCalls: m.toolCalls },
              now,
            )
          } else {
            this.durableStore.appendTranscriptMessage(
              this.sessionId,
              { role: 'tool', content: m.output, toolCallId: m.callId, toolName: m.name },
              now,
            )
          }
        }
      }
      this.durableStore.appendTranscriptMessage(this.sessionId, { role: 'user', content: prompt, modelContext: this.options.modelContext }, this.nowMs())
    }

    return this.executeWithTimer(() => this.agent.prompt((this.options.modelContext?.prefix ?? '') + prompt), {
      resumed: false,
      replayedTools: [],
      interruptedTools,
    })
  }

  async resume(): Promise<HarnessAgentLoopResult> {
    if (!this.durableStore) {
      throw new Error(`Cannot resume session '${this.sessionId}' without a durableStore`)
    }
    this.restoreCountersFromPersistence()
    const replayedTools: string[] = []
    const interruptedTools: string[] = []

    const transcript = this.durableStore.loadTranscript(this.sessionId)
    if (transcript.length === 0) {
      throw new Error(`No durable transcript found to resume for session '${this.sessionId}'`)
    }

    if (
      (this.budgetTokens > 0 && this.budgetedTokens >= this.budgetTokens) ||
      (this.budgetCostUsd > 0 && this.costUsd >= this.budgetCostUsd)
    ) {
      this.stoppedReason = 'budget_exceeded'
      return {
        text: this.lastText,
        turns: this.turns,
        inputTokens: this.inputTokens,
        cachedInputTokens: this.cachedInputTokens,
        outputTokens: this.outputTokens,
        totalTokens: this.totalTokens,
        costUsd: this.costUsd,
        stoppedReason: 'budget_exceeded',
        resumed: true,
        replayedTools,
        interruptedTools,
      }
    }

    for (let i = transcript.length - 1; i >= 0; i -= 1) {
      const row = transcript[i]!
      if (row.role === 'assistant' && row.content.trim()) {
        this.lastText = row.content.trim()
        break
      }
    }

    let lastUserIdx = -1
    let lastAssistantIdx = -1
    for (let i = 0; i < transcript.length; i += 1) {
      const role = transcript[i]!.role
      if (role === 'user') lastUserIdx = i
      else if (role === 'assistant') lastAssistantIdx = i
    }

    if (lastAssistantIdx > lastUserIdx) {
      const lastAssistant = transcript[lastAssistantIdx]!
      const calls = lastAssistant.toolCalls ?? []
      if (calls.length === 0) {
        await this.emit({
          type: 'completed',
          text: this.lastText,
          turns: this.turns,
          totalTokens: this.totalTokens,
          resumed: true,
        })
        return {
          text: this.lastText,
          turns: this.turns,
          inputTokens: this.inputTokens,
          cachedInputTokens: this.cachedInputTokens,
          outputTokens: this.outputTokens,
          totalTokens: this.totalTokens,
          costUsd: this.costUsd,
          stoppedReason: 'completed',
          resumed: true,
          replayedTools,
          interruptedTools,
        }
      }
    }

    const store = this.durableStore
    return this.executeWithTimer(async (signal) => {
      await closeDanglingToolCallsForSession(
        this.sessionId,
        store,
        transcript,
        interruptedTools,
        this.nowMs,
        (ev) => this.emit(ev),
        lastAssistantIdx > lastUserIdx ? lastAssistantIdx : -1,
      )
      if (lastAssistantIdx > lastUserIdx) {
        await reconcileResumeToolCalls({
          sessionId: this.sessionId,
          store,
          transcript,
          lastAssistantIdx,
          toolsByName: this.toolsByName,
          options: this.options,
          signal,
          nowMs: this.nowMs,
          emit: (ev) => this.emit(ev),
          replayedTools,
          interruptedTools,
        })
      }

      if (signal.aborted) return
      const reconciled = store.loadTranscript(this.sessionId)
      const rebuilt = toPiMessages(reconciled, buildPiModel(this.modelId))
      this.pendingSteerMessages.clear()
      this.agent = this.buildAgent(rebuilt)
      await this.agent.continue()
    }, {
      resumed: true,
      replayedTools,
      interruptedTools,
    })
  }
}
