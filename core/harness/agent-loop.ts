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
  type StreamFn,
} from '@earendil-works/pi-agent-core'
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  type AssistantMessage,
  type JsonObject,
  type Message,
  type Model,
  type TextContent,
  type ToolCall,
  type ToolResultMessage,
  type TranscriptContext,
  type Usage,
} from '@earendil-works/pi-ai'
import type { ChatModelPort, ChatTurnMessage, ToolDefinitionSpec } from '../model/aiu-gateway.ts'
import type {
  DurableToolCheckpoint,
  DurableToolStatus,
  DurableTranscriptMessage,
  DurableTranscriptToolCall,
  ToolReplayPolicy,
} from './schema.ts'

export type { ToolReplayPolicy }

export interface DurableLoopStore {
  appendTranscriptMessage(
    sessionId: string,
    msg: {
      role: 'user' | 'assistant' | 'tool'
      content: string
      toolCalls?: readonly DurableTranscriptToolCall[]
      toolCallId?: string
      toolName?: string
      isError?: boolean
    },
    nowMs?: number,
  ): number
  loadTranscript(sessionId: string): DurableTranscriptMessage[]
  beginToolCheckpoint(input: {
    sessionId: string
    toolCallId: string
    toolName: string
    argsJson: string
    replayPolicy: ToolReplayPolicy
    nowMs?: number
  }): void
  completeToolCheckpoint(input: {
    sessionId: string
    toolCallId: string
    status: Exclude<DurableToolStatus, 'pending'>
    resultJson?: string | null
    errorMessage?: string | null
    nowMs?: number
  }): void
  getToolCheckpoint(sessionId: string, toolCallId: string): DurableToolCheckpoint | null
}

export interface HarnessLoopTool {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  /** Replay safety on crash recovery. Defaults strictly to `'unsafe'` when omitted. */
  readonly replay?: ToolReplayPolicy
  execute(
    params: Record<string, unknown>,
    ctx: { toolCallId: string; signal?: AbortSignal },
  ): Promise<unknown> | unknown
}

export function resolveToolReplayPolicy(tool: { replay?: ToolReplayPolicy; readOnly?: boolean }): ToolReplayPolicy {
  if (tool.replay === 'safe' || tool.replay === 'unsafe') return tool.replay
  return tool.readOnly === true ? 'safe' : 'unsafe'
}

export type HarnessLoopEvent =
  | { type: 'turn_start'; turn: number }
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_start'; toolName: string; toolCallId: string; args: unknown }
  | { type: 'tool_end'; toolName: string; toolCallId: string; result: unknown; isError: boolean; elapsedMs: number }
  | { type: 'tool_replayed'; toolName: string; toolCallId: string }
  | { type: 'tool_interrupted'; toolName: string; toolCallId: string }
  | { type: 'turn_end'; turn: number; usage: { input: number; cachedInput: number; output: number; total: number } }
  | { type: 'completed'; text: string; turns: number; totalTokens: number; resumed: boolean }
  | { type: 'aborted'; reason: string }
  | { type: 'error'; message: string }

export interface HarnessAgentLoopOptions {
  sessionId: string
  model: string
  systemPrompt?: string
  sensitivity?: 'normal' | 'l4' | 'unknown'
  modelPort: ChatModelPort
  tools?: readonly HarnessLoopTool[]
  initialMessages?: readonly ChatTurnMessage[]
  durableStore?: DurableLoopStore
  maxTurns?: number
  budgetTokens?: number
  timeoutMs?: number
  nowMs?: () => number
  /** Optional formatter applied to serialized tool outputs before feeding back to the LLM (e.g. truncation + meter). */
  formatToolOutput?: (raw: string, meta: { turn: number; toolName: string; toolCallId: string }) => string
  onEvent?: (event: HarnessLoopEvent) => void | Promise<void>
  beforeToolCall?: (toolName: string, args: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>
}

export interface HarnessAgentLoopResult {
  text: string
  turns: number
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  totalTokens: number
  stoppedReason: 'completed' | 'max_turns' | 'budget_exceeded' | 'timeout' | 'aborted' | 'error'
  resumed: boolean
  replayedTools: string[]
  interruptedTools: string[]
  errorMessage?: string
}

function emptyPiUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

function buildPiModel(modelId: string): Model<'openai-completions'> {
  return {
    id: modelId || 'Aiden/aiu-gpt-6-astra',
    name: modelId || 'Aiden/aiu-gpt-6-astra',
    api: 'openai-completions',
    provider: 'aiu-gateway',
    baseUrl: 'http://127.0.0.1:8788/v1',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
  }
}

function extractTextContent(content: Message['content']): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (item.type === 'text') {
      parts.push(item.text)
    }
  }
  return parts.join('\n')
}

function parseJsonObjectSafe(raw: string): JsonObject {
  try {
    const parsed: unknown = raw.trim() ? JSON.parse(raw) : {}
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as JsonObject
    }
  } catch {
    // preserve empty object fallback for malformed historical arguments
  }
  return {}
}

function inspectToolResultError(raw: unknown): { isError: boolean; errorMessage?: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { isError: false }
  const obj = raw as Record<string, unknown>
  if (obj.ok !== false) return { isError: false }
  const reason = typeof obj.error === 'string' && obj.error.trim()
    ? obj.error.trim()
    : typeof obj.reason === 'string' && obj.reason.trim()
      ? obj.reason.trim()
      : 'tool_returned_ok_false'
  return { isError: true, errorMessage: reason }
}

function serializeAgentToolResult(result: unknown): string {
  if (result && typeof result === 'object' && 'content' in result) {
    const content = (result as { content?: Message['content'] }).content
    const text = content !== undefined ? extractTextContent(content) : ''
    if (text) return text
  }
  if (typeof result === 'string' && result) return result
  try {
    return JSON.stringify(result ?? { ok: false, error: 'Tool call did not execute' })
  } catch {
    return JSON.stringify({ ok: false, error: 'Tool call did not execute' })
  }
}

function toChatTurnMessages(messages: readonly Message[]): ChatTurnMessage[] {
  const out: ChatTurnMessage[] = []
  for (const msg of messages) {
    if (msg.role === 'system') continue
    if (msg.role === 'user') {
      out.push({ role: 'user', content: extractTextContent(msg.content) })
      continue
    }
    if (msg.role === 'assistant') {
      const textParts: string[] = []
      const toolCalls: NonNullable<Extract<ChatTurnMessage, { role: 'assistant' }>['toolCalls']> = []
      for (const block of msg.content) {
        if (block.type === 'text') {
          textParts.push(block.text)
        } else if (block.type === 'toolCall') {
          toolCalls.push({
            callId: block.id,
            name: block.name,
            argumentsJson: JSON.stringify(block.arguments ?? {}),
          })
        }
      }
      out.push({
        role: 'assistant',
        content: textParts.join('\n'),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      })
      continue
    }
    if (msg.role === 'toolResult') {
      out.push({
        role: 'tool',
        callId: msg.toolCallId,
        name: msg.toolName,
        output: extractTextContent(msg.content),
      })
    }
  }
  return out
}

function toPiMessages(
  rows: readonly Pick<DurableTranscriptMessage, 'role' | 'content' | 'toolCalls' | 'toolCallId' | 'toolName' | 'isError' | 'createdAt'>[],
  model: Model<'openai-completions'>,
): Message[] {
  // Index toolResult rows by callId so every assistant.toolCalls block is immediately followed by
  // its matching tool results (also repairs out-of-order legacy transcripts prior to P1-1).
  const toolRowIndexByCallId = new Map<string, number>()
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]!
    if (r.role === 'tool' && r.toolCallId && !toolRowIndexByCallId.has(r.toolCallId)) {
      toolRowIndexByCallId.set(r.toolCallId, i)
    }
  }
  const makeToolResult = (
    row: Pick<DurableTranscriptMessage, 'content' | 'toolCallId' | 'toolName' | 'isError' | 'createdAt'>,
  ): ToolResultMessage => ({
    role: 'toolResult',
    toolCallId: row.toolCallId ?? '',
    toolName: row.toolName ?? 'unknown',
    content: [{ type: 'text', text: row.content }],
    isError: Boolean(row.isError),
    timestamp: row.createdAt,
  })
  const consumedToolIndices = new Set<number>()
  const out: Message[] = []
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!
    if (row.role === 'user') {
      out.push({ role: 'user', content: row.content, timestamp: row.createdAt })
      continue
    }
    if (row.role === 'assistant') {
      const content: Array<TextContent | ToolCall> = []
      if (row.content) content.push({ type: 'text', text: row.content })
      const calls = row.toolCalls ?? []
      for (const tc of calls) {
        content.push({
          type: 'toolCall',
          id: tc.callId,
          name: tc.name,
          arguments: parseJsonObjectSafe(tc.argumentsJson),
        })
      }
      const hasTools = calls.length > 0
      const assistant: AssistantMessage = {
        role: 'assistant',
        content,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: emptyPiUsage(),
        stopReason: hasTools ? 'toolUse' : 'stop',
        timestamp: row.createdAt,
      }
      out.push(assistant)
      for (const tc of calls) {
        const matchIdx = toolRowIndexByCallId.get(tc.callId)
        if (matchIdx !== undefined && !consumedToolIndices.has(matchIdx)) {
          consumedToolIndices.add(matchIdx)
          out.push(makeToolResult(rows[matchIdx]!))
        }
      }
      continue
    }
    if (consumedToolIndices.has(i)) continue
    out.push(makeToolResult(row))
  }
  return out
}

function makeInterruptedToolPayload(toolName: string, callId: string): string {
  return JSON.stringify({
    ok: false,
    interrupted: true,
    replayPolicy: 'unsafe',
    tool: toolName,
    callId,
    error: 'Tool execution was interrupted by a process crash or restart and may have partially run. Verify current state before retrying.',
  })
}

export function createChatModelPortStreamFn(
  modelPort: ChatModelPort,
  opts: {
    tools?: readonly HarnessLoopTool[]
    sensitivity?: 'normal' | 'l4' | 'unknown'
    defaultSystemPrompt?: string
    remainingTimeoutMs?: () => number | undefined
    onAssistantResponse?: (msg: { text: string; toolCalls: DurableTranscriptToolCall[] }) => void
  } = {},
): StreamFn {
  const toolSpecs: ToolDefinitionSpec[] = (opts.tools ?? []).map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }))

  return (model, transcript: TranscriptContext, streamOptions) => {
    const stream = createAssistantMessageEventStream()

    queueMicrotask(async () => {
      const startedAt = Date.now()
      try {
        if (streamOptions?.signal?.aborted) {
          const abortedMsg: AssistantMessage = {
            role: 'assistant',
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: emptyPiUsage(),
            stopReason: 'aborted',
            errorMessage: 'Aborted before request',
            timestamp: startedAt,
          }
          stream.push({ type: 'error', reason: 'aborted', error: abortedMsg })
          stream.end(abortedMsg)
          return
        }

        const instructions = getCurrentSystemPrompt(transcript.messages) || opts.defaultSystemPrompt || ''
        const turnMessages = toChatTurnMessages(transcript.messages)
        const remaining = opts.remainingTimeoutMs?.()

        const response = await modelPort.turn({
          instructions,
          messages: turnMessages,
          tools: toolSpecs,
          sensitivity: opts.sensitivity ?? 'normal',
          ...(remaining !== undefined ? { timeoutMs: Math.max(1_000, remaining) } : {}),
        })

        // Write-ahead durability: persist assistant message BEFORE allowing tool calls to begin.
        opts.onAssistantResponse?.({
          text: response.text,
          toolCalls: response.toolCalls.map((tc) => ({
            callId: tc.callId,
            name: tc.name,
            argumentsJson: tc.argumentsJson || '{}',
          })),
        })

        const content: Array<TextContent | ToolCall> = []
        if (response.text) {
          content.push({ type: 'text', text: response.text })
        }
        for (const tc of response.toolCalls) {
          content.push({
            type: 'toolCall',
            id: tc.callId,
            name: tc.name,
            arguments: parseJsonObjectSafe(tc.argumentsJson || '{}'),
          })
        }

        const usage: Usage = {
          input: response.usage.inputTokens,
          output: response.usage.outputTokens,
          cacheRead: response.usage.cachedInputTokens,
          cacheWrite: 0,
          totalTokens: response.usage.totalTokens,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        }

        const stopReason = response.toolCalls.length > 0 ? 'toolUse' : 'stop'
        const assistantMessage: AssistantMessage = {
          role: 'assistant',
          content,
          api: model.api,
          provider: model.provider,
          model: response.model || model.id,
          usage,
          stopReason,
          timestamp: startedAt,
        }

        stream.push({ type: 'start', partial: assistantMessage })
        if (response.text) {
          stream.push({
            type: 'text_delta',
            contentIndex: 0,
            delta: response.text,
            partial: assistantMessage,
          })
        }
        stream.push({ type: 'done', reason: stopReason, message: assistantMessage })
        stream.end(assistantMessage)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const errorMsg: AssistantMessage = {
          role: 'assistant',
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: emptyPiUsage(),
          stopReason: streamOptions?.signal?.aborted ? 'aborted' : 'error',
          errorMessage: message,
          timestamp: startedAt,
        }
        stream.push({
          type: 'error',
          reason: streamOptions?.signal?.aborted ? 'aborted' : 'error',
          error: errorMsg,
        })
        stream.end(errorMsg)
      }
    })

    return stream
  }
}

export class HarnessAgentLoop {
  readonly sessionId: string
  private readonly options: HarnessAgentLoopOptions
  private readonly toolsByName: Map<string, HarnessLoopTool>
  private readonly durableStore?: DurableLoopStore
  private readonly maxTurns: number
  private readonly budgetTokens: number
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
  private stoppedReason: HarnessAgentLoopResult['stoppedReason'] = 'completed'
  private timedOut = false
  private lastText = ''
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

          // Write-ahead checkpoint BEFORE tool side effects execute.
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
            const formatted = this.options.formatToolOutput
              ? this.options.formatToolOutput(rawSerialized, {
                  turn: this.turns + 1,
                  toolName: tool.name,
                  toolCallId,
                })
              : rawSerialized
            const doneAt = this.nowMs()
            const errInfo = inspectToolResultError(raw)
            this.durableStore?.completeToolCheckpoint({
              sessionId: this.sessionId,
              toolCallId,
              status: errInfo.isError ? 'error' : 'completed',
              resultJson: formatted,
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

    const streamFn = createChatModelPortStreamFn(this.options.modelPort, {
      tools,
      sensitivity: this.options.sensitivity ?? 'normal',
      defaultSystemPrompt: this.options.systemPrompt,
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
        systemPrompt: this.options.systemPrompt ?? '',
        model: buildPiModel(this.modelId),
        tools: agentTools,
        ...(initialMessages.length > 0 ? { messages: initialMessages } : {}),
      },
      streamFn,
      beforeToolCall: this.options.beforeToolCall
        ? async (ctx) => this.options.beforeToolCall!(ctx.toolCall.name, ctx.args)
        : undefined,
      finishTurn: async (turn) => {
        this.turns += 1
        this.inputTokens += turn.message.usage.input
        this.cachedInputTokens += turn.message.usage.cacheRead
        this.outputTokens += turn.message.usage.output
        this.totalTokens += turn.message.usage.totalTokens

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
          },
        })

        if (this.timedOut || (this.timeoutMs !== undefined && Math.max(0, this.nowMs() - this.startedAt) >= this.timeoutMs)) {
          this.timedOut = true
          this.stoppedReason = 'timeout'
          return { action: 'end' }
        }
        if (this.budgetTokens > 0 && this.totalTokens >= this.budgetTokens) {
          this.stoppedReason = 'budget_exceeded'
          return { action: 'end' }
        }
        if (this.turns >= this.maxTurns && turn.toolResults.length > 0) {
          this.stoppedReason = 'max_turns'
          return { action: 'end' }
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
        // Persist transcript row + checkpoint synchronously when tool.execute was bypassed
        // (unknown tool, schema-invalid args, beforeToolCall block, truncated response, or abort).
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
    // Deferred persistence: written in `agent.subscribe` on `message_end` when `pi-agent-core`
    // drains `steeringQueue` strictly AFTER in-flight tool results are persisted.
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
    this.agent.state.model = buildPiModel(modelId)
  }

  private resetCounters(): void {
    this.startedAt = this.nowMs()
    this.turns = 0
    this.inputTokens = 0
    this.cachedInputTokens = 0
    this.outputTokens = 0
    this.totalTokens = 0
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
      }, this.timeoutMs)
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
      stoppedReason: finalReason,
      resumed: meta.resumed,
      replayedTools: meta.replayedTools,
      interruptedTools: meta.interruptedTools,
      ...(this.errorMessage !== undefined ? { errorMessage: this.errorMessage } : {}),
    }
  }

  private async closeDanglingToolCalls(
    store: DurableLoopStore,
    transcript: readonly DurableTranscriptMessage[],
    interruptedTools: string[],
    skipAssistantIdx = -1,
  ): Promise<boolean> {
    const recordedToolCallIds = new Set<string>()
    for (const row of transcript) {
      if (row.role === 'tool' && row.toolCallId) {
        recordedToolCallIds.add(row.toolCallId)
      }
    }
    let mutated = false
    for (let i = 0; i < transcript.length; i += 1) {
      if (i === skipAssistantIdx) continue
      const row = transcript[i]!
      if (row.role !== 'assistant' || !row.toolCalls?.length) continue
      for (const tc of row.toolCalls) {
        if (recordedToolCallIds.has(tc.callId)) continue
        const ckpt = store.getToolCheckpoint(this.sessionId, tc.callId)
        const ts = this.nowMs()
        if (ckpt?.status === 'completed') {
          store.appendTranscriptMessage(
            this.sessionId,
            {
              role: 'tool',
              content: ckpt.resultJson ?? '{}',
              toolCallId: tc.callId,
              toolName: tc.name,
              isError: false,
            },
            ts,
          )
        } else if (ckpt?.status === 'error') {
          store.appendTranscriptMessage(
            this.sessionId,
            {
              role: 'tool',
              content: ckpt.resultJson ?? JSON.stringify({ ok: false, error: ckpt.errorMessage ?? 'Tool failed prior to crash' }),
              toolCallId: tc.callId,
              toolName: tc.name,
              isError: true,
            },
            ts,
          )
        } else {
          const payload = makeInterruptedToolPayload(tc.name, tc.callId)
          if (!ckpt) {
            store.beginToolCheckpoint({
              sessionId: this.sessionId,
              toolCallId: tc.callId,
              toolName: tc.name,
              argsJson: tc.argumentsJson,
              replayPolicy: 'unsafe',
              nowMs: ts,
            })
          }
          store.completeToolCheckpoint({
            sessionId: this.sessionId,
            toolCallId: tc.callId,
            status: 'interrupted',
            resultJson: payload,
            errorMessage: 'interrupted_by_restart',
            nowMs: this.nowMs(),
          })
          store.appendTranscriptMessage(
            this.sessionId,
            { role: 'tool', content: payload, toolCallId: tc.callId, toolName: tc.name, isError: true },
            this.nowMs(),
          )
          interruptedTools.push(tc.callId)
          await this.emit({ type: 'tool_interrupted', toolName: tc.name, toolCallId: tc.callId })
        }
        recordedToolCallIds.add(tc.callId)
        mutated = true
      }
    }
    return mutated
  }

  async run(prompt: string): Promise<HarnessAgentLoopResult> {
    this.resetCounters()
    const now = this.nowMs()
    const interruptedTools: string[] = []

    if (this.durableStore) {
      const existing = this.durableStore.loadTranscript(this.sessionId)
      if (existing.length > 0) {
        // Close any dangling assistant.toolCalls left by a prior mid-tool crash BEFORE appending
        // the new user message so providers never reject the session with HTTP 400.
        const repaired = await this.closeDanglingToolCalls(this.durableStore, existing, interruptedTools)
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
      // Write-ahead user prompt before hitting the LLM.
      this.durableStore.appendTranscriptMessage(this.sessionId, { role: 'user', content: prompt }, this.nowMs())
    }

    return this.executeWithTimer(() => this.agent.prompt(prompt), {
      resumed: false,
      replayedTools: [],
      interruptedTools,
    })
  }

  /**
   * Resumes an interrupted session strictly from persisted `durable_transcript` +
   * `durable_tool_checkpoints` (`pi-durable` crash recovery semantics):
   * - If the final row is an `assistant` reply with no pending tool calls, returns it directly.
   * - For any tool call missing a persisted `tool` result:
   *   - Completed/error checkpoint -> materializes cached result without re-running.
   *   - Pending/missing + `replay: 'safe'` -> safely re-executes read-only tool.
   *   - Pending/missing + `replay: 'unsafe'` (default) -> marks `interrupted` and feeds a
   *     clear notice back to the model so it verifies state instead of blindly duplicating side effects.
   * - Calls `Agent.continue()` to retry any interrupted LLM turn or continue after tool reconciliation.
   */
  async resume(): Promise<HarnessAgentLoopResult> {
    if (!this.durableStore) {
      throw new Error(`Cannot resume session '${this.sessionId}' without a durableStore`)
    }
    this.resetCounters()
    const replayedTools: string[] = []
    const interruptedTools: string[] = []

    const transcript = this.durableStore.loadTranscript(this.sessionId)
    if (transcript.length === 0) {
      throw new Error(`No durable transcript found to resume for session '${this.sessionId}'`)
    }

    // Track last non-empty assistant text in case resume completes immediately or hits error.
    for (let i = transcript.length - 1; i >= 0; i -= 1) {
      const row = transcript[i]!
      if (row.role === 'assistant' && row.content.trim()) {
        this.lastText = row.content.trim()
        break
      }
    }

    // Find the last assistant message that appears after the last user message.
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
          turns: 0,
          totalTokens: 0,
          resumed: true,
        })
        return {
          text: this.lastText,
          turns: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          stoppedReason: 'completed',
          resumed: true,
          replayedTools,
          interruptedTools,
        }
      }
    }

    const store = this.durableStore
    return this.executeWithTimer(async (signal) => {
      // Repair any earlier dangling toolCalls (e.g., legacy transcript where a user row followed assistant.toolCalls).
      await this.closeDanglingToolCalls(
        store,
        transcript,
        interruptedTools,
        lastAssistantIdx > lastUserIdx ? lastAssistantIdx : -1,
      )
      if (lastAssistantIdx > lastUserIdx) {
        const lastAssistant = transcript[lastAssistantIdx]!
        const calls = lastAssistant.toolCalls ?? []
        const recordedToolCallIds = new Set<string>()
        for (let i = lastAssistantIdx + 1; i < transcript.length; i += 1) {
          const row = transcript[i]!
          if (row.role === 'tool' && row.toolCallId) {
            recordedToolCallIds.add(row.toolCallId)
          }
        }

        for (const tc of calls) {
          if (signal.aborted) return
          if (recordedToolCallIds.has(tc.callId)) continue
          const ckpt = store.getToolCheckpoint(this.sessionId, tc.callId)
          const now = this.nowMs()

          if (ckpt?.status === 'completed') {
            store.appendTranscriptMessage(
              this.sessionId,
              {
                role: 'tool',
                content: ckpt.resultJson ?? '{}',
                toolCallId: tc.callId,
                toolName: tc.name,
                isError: false,
              },
              now,
            )
            continue
          }
          if (ckpt?.status === 'error') {
            store.appendTranscriptMessage(
              this.sessionId,
              {
                role: 'tool',
                content: ckpt.resultJson ?? JSON.stringify({ ok: false, error: ckpt.errorMessage ?? 'Tool failed prior to crash' }),
                toolCallId: tc.callId,
                toolName: tc.name,
                isError: true,
              },
              now,
            )
            continue
          }

          const tool = this.toolsByName.get(tc.name)
          const replayPolicy: ToolReplayPolicy =
            tool?.replay === 'safe' && ckpt?.replayPolicy !== 'unsafe'
              ? 'safe'
              : 'unsafe'

          if (tool && replayPolicy === 'safe') {
            const params = parseJsonObjectSafe(tc.argumentsJson)
            if (this.options.beforeToolCall) {
              const gate = await this.options.beforeToolCall(tc.name, params)
              if (signal.aborted) return
              if (gate?.block) {
                const blockedReason = gate.reason || 'Tool execution was blocked'
                const blockedPayload = JSON.stringify({ ok: false, blocked: true, error: blockedReason })
                if (!ckpt) {
                  store.beginToolCheckpoint({
                    sessionId: this.sessionId,
                    toolCallId: tc.callId,
                    toolName: tc.name,
                    argsJson: tc.argumentsJson,
                    replayPolicy: 'safe',
                    nowMs: now,
                  })
                }
                const doneAt = this.nowMs()
                store.completeToolCheckpoint({
                  sessionId: this.sessionId,
                  toolCallId: tc.callId,
                  status: 'error',
                  errorMessage: blockedReason,
                  resultJson: blockedPayload,
                  nowMs: doneAt,
                })
                store.appendTranscriptMessage(
                  this.sessionId,
                  { role: 'tool', content: blockedPayload, toolCallId: tc.callId, toolName: tc.name, isError: true },
                  doneAt,
                )
                continue
              }
            }
            store.beginToolCheckpoint({
              sessionId: this.sessionId,
              toolCallId: tc.callId,
              toolName: tc.name,
              argsJson: tc.argumentsJson,
              replayPolicy: 'safe',
              nowMs: now,
            })
            try {
              const raw = await tool.execute(params, { toolCallId: tc.callId, signal })
              if (signal.aborted) return
              const rawSerialized = typeof raw === 'string' ? raw : JSON.stringify(raw ?? {})
              const formatted = this.options.formatToolOutput
                ? this.options.formatToolOutput(rawSerialized, { turn: 0, toolName: tc.name, toolCallId: tc.callId })
                : rawSerialized
              const doneAt = this.nowMs()
              const errInfo = inspectToolResultError(raw)
              store.completeToolCheckpoint({
                sessionId: this.sessionId,
                toolCallId: tc.callId,
                status: errInfo.isError ? 'error' : 'completed',
                resultJson: formatted,
                ...(errInfo.isError ? { errorMessage: errInfo.errorMessage } : {}),
                nowMs: doneAt,
              })
              store.appendTranscriptMessage(
                this.sessionId,
                { role: 'tool', content: formatted, toolCallId: tc.callId, toolName: tc.name, isError: errInfo.isError },
                doneAt,
              )
            } catch (error) {
              if (signal.aborted) return
              const errMsg = error instanceof Error ? error.message : String(error)
              const errPayload = JSON.stringify({ ok: false, error: errMsg })
              const doneAt = this.nowMs()
              store.completeToolCheckpoint({
                sessionId: this.sessionId,
                toolCallId: tc.callId,
                status: 'error',
                errorMessage: errMsg,
                resultJson: errPayload,
                nowMs: doneAt,
              })
              store.appendTranscriptMessage(
                this.sessionId,
                { role: 'tool', content: errPayload, toolCallId: tc.callId, toolName: tc.name, isError: true },
                doneAt,
              )
            }
            replayedTools.push(tc.callId)
            await this.emit({ type: 'tool_replayed', toolName: tc.name, toolCallId: tc.callId })
          } else {
            const payload = makeInterruptedToolPayload(tc.name, tc.callId)
            if (!ckpt) {
              store.beginToolCheckpoint({
                sessionId: this.sessionId,
                toolCallId: tc.callId,
                toolName: tc.name,
                argsJson: tc.argumentsJson,
                replayPolicy: 'unsafe',
                nowMs: now,
              })
            }
            store.completeToolCheckpoint({
              sessionId: this.sessionId,
              toolCallId: tc.callId,
              status: 'interrupted',
              resultJson: payload,
              errorMessage: 'interrupted_by_restart',
              nowMs: this.nowMs(),
            })
            store.appendTranscriptMessage(
              this.sessionId,
              { role: 'tool', content: payload, toolCallId: tc.callId, toolName: tc.name, isError: true },
              this.nowMs(),
            )
            interruptedTools.push(tc.callId)
            await this.emit({ type: 'tool_interrupted', toolName: tc.name, toolCallId: tc.callId })
          }
        }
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
