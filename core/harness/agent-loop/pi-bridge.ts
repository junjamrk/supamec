import type { StreamFn } from '@earendil-works/pi-agent-core'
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
import type {
  ChatModelPort,
  ChatTurnMessage,
  ChatTurnRequest,
  ChatTurnUsage,
  StreamChunk,
  ToolCallItem,
  ToolDefinitionSpec,
} from '../../ports.ts'
import { LcmContextManager, mergeAdjacentSameRoleMessages } from '../lcm.ts'
import type { DurableTranscriptMessage, DurableTranscriptToolCall } from '../schema.ts'
import { compactContextMessages, sanitizeAndInjectStylePlaybook } from './compaction.ts'
import type { ContextCompactionResult, HarnessLoopTool } from './types.ts'

export function emptyPiUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

export function buildPiModel(modelId: string, contextWindow = 128_000): Model<'openai-completions'> {
  return {
    id: modelId || 'default',
    name: modelId || 'default',
    api: 'openai-completions',
    // Requests go through ChatModelPort via a custom streamFn; pi never dials this endpoint.
    provider: 'supamec',
    baseUrl: '',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 8_192,
  }
}

export function extractTextContent(content: Message['content']): string {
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

export function parseJsonObjectSafe(raw: string): JsonObject {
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

export function inspectToolResultError(raw: unknown): { isError: boolean; errorMessage?: string } {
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

export function serializeAgentToolResult(result: unknown): string {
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

export function toChatTurnMessages(messages: readonly Message[]): ChatTurnMessage[] {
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

export function toPiMessages(
  rows: readonly Pick<DurableTranscriptMessage, 'role' | 'content' | 'toolCalls' | 'toolCallId' | 'toolName' | 'isError' | 'createdAt'>[],
  model: Model<'openai-completions'>,
): Message[] {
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

export function makeInterruptedToolPayload(toolName: string, callId: string): string {
  return JSON.stringify({
    ok: false,
    interrupted: true,
    replayPolicy: 'unsafe',
    tool: toolName,
    callId,
    error: 'Tool execution was interrupted by a process crash or restart and may have partially run. Verify current state before retrying.',
  })
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : Object.assign(new Error('Aborted'), { name: 'AbortError' }),
    )
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : Object.assign(new Error('Aborted'), { name: 'AbortError' }))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v) },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e) },
    )
  })
}

export function createChatModelPortStreamFn(
  modelPort: ChatModelPort,
  opts: {
    runId?: string
    usageContext?: ChatTurnRequest['usageContext']
    tools?: readonly HarnessLoopTool[]
    sensitivity?: 'normal' | 'l4' | 'unknown'
    effort?: 'low' | 'medium' | 'high' | 'max'
    defaultSystemPrompt?: string
    stylePlaybook?: string
    getModel?: () => string
    contextWindowTokens?: number
    compactionThreshold70?: number
    compactionThreshold85?: number
    keepRecentMessages?: number
    getLastInputTokens?: () => number
    lcm?: LcmContextManager
    loadTranscript?: () => DurableTranscriptMessage[]
    onReasoningDelta?: (delta: string) => void | Promise<void>
    onContextCompacted?: (info: Omit<ContextCompactionResult, 'messages' | 'compacted'> & { level: 'soft_70' | 'hard_85' }) => void | Promise<void>
    remainingTimeoutMs?: () => number | undefined
    onAssistantResponse?: (msg: { text: string; toolCalls: DurableTranscriptToolCall[] }) => void
  } = {},
): StreamFn {
  const toolSpecs: ToolDefinitionSpec[] = (opts.tools ?? [])
    .filter((t) => !t.hiddenFromModel)
    .map((t) => ({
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

        const instructions = sanitizeAndInjectStylePlaybook(
          getCurrentSystemPrompt(transcript.messages) || opts.defaultSystemPrompt || '',
          opts.stylePlaybook,
        )
        const rawMessages = toChatTurnMessages(transcript.messages)
        let effectiveMessages = rawMessages
        let selectMessages: ChatTurnRequest['selectMessages']
        let selected = false

        if (opts.lcm && opts.loadTranscript) {
          const lcm = opts.lcm
          const persistedTranscript = opts.loadTranscript()
          if (persistedTranscript.length > 0 || lcm.hasInheritedForkPrefix()) {
            const observedInputTokens = opts.getLastInputTokens?.()
            const assembled = lcm.assembleMessages(instructions, persistedTranscript, { observedInputTokens })
            effectiveMessages = assembled.messages
            let scheduled = false
            selectMessages = supportsCache => {
              selected = true
              const prompt = supportsCache ? assembled.forCache() : assembled
              if (!scheduled && prompt.utilization >= (opts.compactionThreshold70 ?? 0.70)) {
                scheduled = true
                void lcm.scheduleAsyncCompaction(instructions, {
                  observedInputTokens: supportsCache ? prompt.estimatedTokens : observedInputTokens,
                })
              }
              return prompt.messages
            }
          }
        } else if (!opts.lcm) {
          const compaction = compactContextMessages(effectiveMessages, {
            instructions,
            contextWindowTokens: opts.contextWindowTokens ?? model.contextWindow,
            threshold70: opts.compactionThreshold70,
            threshold85: opts.compactionThreshold85,
            keepRecentMessages: opts.keepRecentMessages,
            observedInputTokens: opts.getLastInputTokens?.(),
          })
          effectiveMessages = compaction.messages
          if (compaction.compacted && compaction.level) {
            await opts.onContextCompacted?.({
              level: compaction.level,
              estimatedTokensBefore: compaction.estimatedTokensBefore,
              estimatedTokensAfter: compaction.estimatedTokensAfter,
              clearedToolResults: compaction.clearedToolResults,
              summarizedMessages: compaction.summarizedMessages,
            })
          }
        }

        const remaining = opts.remainingTimeoutMs?.()
        const activeModel = opts.getModel?.() || model.id
        const turnSignal = streamOptions?.signal
        const requestPayload: ChatTurnRequest & { model?: string; runId?: string } = {
          instructions,
          messages: selectMessages ? effectiveMessages : mergeAdjacentSameRoleMessages(effectiveMessages),
          ...(selectMessages ? { selectMessages } : {}),
          usageContext: opts.usageContext ?? { origin: 'owner', purpose: 'assistant' },
          tools: toolSpecs,
          sensitivity: opts.sensitivity ?? 'normal',
          ...(opts.effort ? { effort: opts.effort } : {}),
          ...(activeModel ? { model: activeModel } : {}),
          ...(opts.runId ? { runId: opts.runId } : {}),
          ...(remaining !== undefined ? { timeoutMs: Math.max(1_000, remaining) } : {}),
          ...(turnSignal ? { signal: turnSignal, abortSignal: turnSignal } : {}),
        }

        const onResponse = (text: string, toolCalls: ToolCallItem[]) => {
          if (!selected) selectMessages?.(false)
          opts.onAssistantResponse?.({
            text,
            toolCalls: toolCalls.map(tc => ({
              callId: tc.callId,
              name: tc.name,
              argumentsJson: tc.argumentsJson || '{}',
            })),
          })
        }

        if (typeof modelPort.streamTurn === 'function') {
          let text = ''
          const toolCalls: ToolCallItem[] = []
          let usageCounts: ChatTurnUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 }
          let responseModel = activeModel || model.id
          let startedPushed = false

          const makePartial = (): AssistantMessage => ({
            role: 'assistant',
            content: text ? [{ type: 'text', text }] : [],
            api: model.api,
            provider: model.provider,
            model: responseModel,
            usage: emptyPiUsage(),
            stopReason: 'stop',
            timestamp: startedAt,
          })

          const iter = (modelPort.streamTurn(requestPayload) as AsyncIterable<StreamChunk>)[Symbol.asyncIterator]()
          try {
            while (true) {
              const step = await raceWithAbort(iter.next(), turnSignal)
              if (step.done) break
              const chunk = step.value
              if (turnSignal?.aborted) {
                throw new Error('Aborted during stream')
              }
            if (chunk.type === 'text_delta' && chunk.delta.length > 0) {
              text += chunk.delta
              const partial = makePartial()
              if (!startedPushed) {
                startedPushed = true
                stream.push({ type: 'start', partial })
              }
              stream.push({
                type: 'text_delta',
                contentIndex: 0,
                delta: chunk.delta,
                partial,
              })
            } else if (chunk.type === 'reasoning_delta' && chunk.delta.length > 0) {
              await opts.onReasoningDelta?.(chunk.delta)
            } else if (chunk.type === 'tool_call') {
              toolCalls.push(chunk.call)
            } else if (chunk.type === 'usage') {
              usageCounts = {
                inputTokens: chunk.usage.inputTokens ?? usageCounts.inputTokens,
                cachedInputTokens: chunk.usage.cachedInputTokens ?? usageCounts.cachedInputTokens,
                outputTokens: chunk.usage.outputTokens ?? usageCounts.outputTokens,
                totalTokens: chunk.usage.totalTokens ?? usageCounts.totalTokens,
                ...(chunk.usage.costUsd !== undefined
                  ? { costUsd: chunk.usage.costUsd }
                  : usageCounts.costUsd !== undefined
                    ? { costUsd: usageCounts.costUsd }
                    : {}),
              }
            } else if (chunk.type === 'done' && chunk.response) {
              if (!text && chunk.response.text) text = chunk.response.text
              if (toolCalls.length === 0 && chunk.response.toolCalls.length > 0) {
                toolCalls.push(...chunk.response.toolCalls)
              }
              if (chunk.response.model) responseModel = chunk.response.model
              usageCounts = {
                inputTokens: chunk.response.usage.inputTokens ?? usageCounts.inputTokens,
                cachedInputTokens: chunk.response.usage.cachedInputTokens ?? usageCounts.cachedInputTokens,
                outputTokens: chunk.response.usage.outputTokens ?? usageCounts.outputTokens,
                totalTokens: chunk.response.usage.totalTokens ?? usageCounts.totalTokens,
                ...(chunk.response.usage.costUsd !== undefined
                  ? { costUsd: chunk.response.usage.costUsd }
                  : usageCounts.costUsd !== undefined
                    ? { costUsd: usageCounts.costUsd }
                    : {}),
              }
              }
            }
          } finally {
            if (turnSignal?.aborted) {
              void iter.return?.().catch(() => {})
            }
          }

          onResponse(text, toolCalls)

          const content: Array<TextContent | ToolCall> = []
          if (text) content.push({ type: 'text', text })
          for (const tc of toolCalls) {
            content.push({
              type: 'toolCall',
              id: tc.callId,
              name: tc.name,
              arguments: parseJsonObjectSafe(tc.argumentsJson || '{}'),
            })
          }
          const usage: Usage = {
            input: usageCounts.inputTokens,
            output: usageCounts.outputTokens,
            cacheRead: usageCounts.cachedInputTokens,
            cacheWrite: 0,
            totalTokens: usageCounts.totalTokens || (usageCounts.inputTokens + usageCounts.outputTokens),
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: usageCounts.costUsd ?? 0 },
          }
          const stopReason = toolCalls.length > 0 ? 'toolUse' : 'stop'
          const assistantMessage: AssistantMessage = {
            role: 'assistant',
            content,
            api: model.api,
            provider: model.provider,
            model: responseModel,
            usage,
            stopReason,
            timestamp: startedAt,
          }
          if (!startedPushed) {
            stream.push({ type: 'start', partial: assistantMessage })
            if (text) {
              stream.push({
                type: 'text_delta',
                contentIndex: 0,
                delta: text,
                partial: assistantMessage,
              })
            }
          }
          stream.push({ type: 'done', reason: stopReason, message: assistantMessage })
          stream.end(assistantMessage)
          return
        }

        const response = await raceWithAbort(modelPort.turn(requestPayload), turnSignal)

        onResponse(response.text, response.toolCalls)

        const content: Array<TextContent | ToolCall> = []
        if (response.text) content.push({ type: 'text', text: response.text })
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
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: response.usage.costUsd ?? 0 },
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
