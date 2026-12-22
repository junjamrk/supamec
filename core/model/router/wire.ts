import { createRequire } from 'node:module'
import type {
  ChatTurnMessage,
  ChatTurnRequest,
  ChatTurnResponse,
  StreamChunk,
  ToolCallItem,
} from '../../ports.ts'
import { breakpoint, cachedText, cacheMessages, chatMessages, explicitChat, responsesCache } from '../prompt-cache.ts'
import { DEFAULT_OPENAI_BASE_URL } from './discovery.ts'
import { ModelFailure } from '../structured.ts'
import type {
  AiSdkRuntime,
  NormalizedProvider,
  ResolvedRouteCandidate,
} from './types.ts'

const requireFromHere = createRequire(import.meta.url)

let cachedAiSdk: AiSdkRuntime | null = null
export function loadAiSdk(): AiSdkRuntime {
  if (cachedAiSdk) return cachedAiSdk
  const ai = requireFromHere('ai') as AiSdkRuntime['ai']
  const { createOpenAI } = requireFromHere('@ai-sdk/openai') as { createOpenAI: AiSdkRuntime['createOpenAI'] }
  const { createAnthropic } = requireFromHere('@ai-sdk/anthropic') as { createAnthropic: AiSdkRuntime['createAnthropic'] }
  const { createOpenAICompatible } = requireFromHere('@ai-sdk/openai-compatible') as { createOpenAICompatible: AiSdkRuntime['createOpenAICompatible'] }
  cachedAiSdk = { ai, createOpenAI, createAnthropic, createOpenAICompatible }
  return cachedAiSdk
}

// Suppress verbose AI SDK console warnings when falling back on compatible providers.
;(globalThis as Record<string, unknown>).AI_SDK_LOG_WARNINGS = false

export function parseJsonObjectSafe(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = raw.trim() ? JSON.parse(raw) : {}
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // fallback to empty object
  }
  return {}
}

export function parseResponsesTurn(payload: unknown, fallbackModel: string, latencyMs: number): ChatTurnResponse {
  const obj = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
  const textParts: string[] = []
  const toolCalls: ToolCallItem[] = []
  if (Array.isArray(obj.output)) {
    for (const raw of obj.output) {
      if (!raw || typeof raw !== 'object') continue
      const item = raw as Record<string, unknown>
      if (item.type === 'function_call') {
        const callId = String(item.call_id ?? item.id ?? `call_${toolCalls.length + 1}`)
        const name = String(item.name ?? '')
        const args = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {})
        if (name) toolCalls.push({ callId, name, argumentsJson: args })
      } else if (item.type === 'message' && Array.isArray(item.content)) {
        for (const block of item.content) {
          if (!block || typeof block !== 'object') continue
          const b = block as Record<string, unknown>
          if ((b.type === 'output_text' || b.type === 'text') && typeof b.text === 'string') {
            textParts.push(b.text)
          }
        }
      }
    }
  } else if (typeof obj.output_text === 'string') {
    textParts.push(obj.output_text)
  }
  const u = (obj.usage && typeof obj.usage === 'object' ? obj.usage : {}) as Record<string, unknown>
  const inputDetails = (u.input_tokens_details && typeof u.input_tokens_details === 'object'
    ? u.input_tokens_details
    : {}) as Record<string, unknown>
  const inputTokens = Number(u.input_tokens ?? 0) || 0
  const outputTokens = Number(u.output_tokens ?? 0) || 0
  const cachedInputTokens = Number(inputDetails.cached_tokens ?? 0) || 0
  const totalTokens = Number(u.total_tokens ?? (inputTokens + outputTokens)) || (inputTokens + outputTokens)
  return {
    text: textParts.join(''),
    toolCalls,
    usage: { inputTokens, cachedInputTokens, outputTokens, totalTokens },
    model: typeof obj.model === 'string' && obj.model ? obj.model : fallbackModel,
    latencyMs,
  }
}

export function parseChatCompletionsTurn(payload: unknown, fallbackModel: string, latencyMs: number): ChatTurnResponse {
  const obj = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
  const choices = Array.isArray(obj.choices) ? obj.choices : []
  const first = (choices[0] && typeof choices[0] === 'object' ? choices[0] : {}) as Record<string, unknown>
  const msg = (first.message && typeof first.message === 'object' ? first.message : {}) as Record<string, unknown>
  const text = typeof msg.content === 'string' ? msg.content : ''
  const toolCalls: ToolCallItem[] = []
  if (Array.isArray(msg.tool_calls)) {
    for (const raw of msg.tool_calls) {
      if (!raw || typeof raw !== 'object') continue
      const tc = raw as Record<string, unknown>
      const fn = (tc.function && typeof tc.function === 'object' ? tc.function : {}) as Record<string, unknown>
      const name = String(fn.name ?? '')
      if (!name) continue
      toolCalls.push({
        callId: String(tc.id ?? `call_${toolCalls.length + 1}`),
        name,
        argumentsJson: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
      })
    }
  }
  const u = (obj.usage && typeof obj.usage === 'object' ? obj.usage : {}) as Record<string, unknown>
  const details = (u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object'
    ? u.prompt_tokens_details
    : {}) as Record<string, unknown>
  const inputTokens = Number(u.prompt_tokens ?? 0) || 0
  const outputTokens = Number(u.completion_tokens ?? 0) || 0
  const cachedInputTokens = Number(details.cached_tokens ?? 0) || 0
  const totalTokens = Number(u.total_tokens ?? (inputTokens + outputTokens)) || (inputTokens + outputTokens)
  return {
    text,
    toolCalls,
    usage: { inputTokens, cachedInputTokens, outputTokens, totalTokens },
    model: typeof obj.model === 'string' && obj.model ? obj.model : fallbackModel,
    latencyMs,
  }
}

export function parseAnthropicTurn(payload: unknown, fallbackModel: string, latencyMs: number): ChatTurnResponse {
  const obj = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
  const textParts: string[] = []
  const toolCalls: ToolCallItem[] = []
  if (Array.isArray(obj.content)) {
    for (const raw of obj.content) {
      if (!raw || typeof raw !== 'object') continue
      const block = raw as Record<string, unknown>
      if (block.type === 'text' && typeof block.text === 'string') {
        textParts.push(block.text)
      } else if (block.type === 'tool_use') {
        const name = String(block.name ?? '')
        if (name) {
          toolCalls.push({
            callId: String(block.id ?? `call_${toolCalls.length + 1}`),
            name,
            argumentsJson: JSON.stringify(block.input ?? {}),
          })
        }
      }
    }
  }
  const u = (obj.usage && typeof obj.usage === 'object' ? obj.usage : {}) as Record<string, unknown>
  const inputTokens = Number(u.input_tokens ?? 0) || 0
  const outputTokens = Number(u.output_tokens ?? 0) || 0
  const cachedInputTokens = Number(u.cache_read_input_tokens ?? 0) || 0
  const totalTokens = inputTokens + outputTokens
  return {
    text: textParts.join(''),
    toolCalls,
    usage: { inputTokens, cachedInputTokens, outputTokens, totalTokens },
    model: typeof obj.model === 'string' && obj.model ? obj.model : fallbackModel,
    latencyMs,
  }
}

export function encodeResponsesInput(messages: readonly ChatTurnMessage[]): unknown[] {
  const items: unknown[] = []
  for (const m of messages) {
    if (m.role === 'user') {
      items.push({ role: 'user', content: [{ type: 'input_text', text: m.content }] })
    } else if (m.role === 'assistant') {
      if (m.content) {
        items.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: m.content }] })
      }
      for (const tc of m.toolCalls ?? []) {
        items.push({ type: 'function_call', call_id: tc.callId, name: tc.name, arguments: tc.argumentsJson })
      }
    } else {
      items.push({ type: 'function_call_output', call_id: m.callId, output: m.output })
    }
  }
  return items
}

export function encodeChatMessages(instructions: string, messages: readonly ChatTurnMessage[]) {
  const out: { role: string; content: string | null; tool_calls?: object[]; tool_call_id?: string }[] = instructions ? [{ role: 'system', content: instructions }] : []
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.content })
    else if (m.role === 'assistant') {
      out.push({
        role: 'assistant',
        content: m.content || null,
        ...(m.toolCalls?.length
          ? {
              tool_calls: m.toolCalls.map(tc => ({
                id: tc.callId,
                type: 'function',
                function: { name: tc.name, arguments: tc.argumentsJson },
              })),
            }
          : {}),
      })
    } else {
      out.push({ role: 'tool', tool_call_id: m.callId, content: m.output })
    }
  }
  return out
}

export function encodeAnthropicMessages(messages: readonly ChatTurnMessage[]) {
  const out: { role: string; content: string | object[] }[] = []
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content })
    } else if (m.role === 'assistant') {
      const content: object[] = []
      if (m.content) content.push({ type: 'text', text: m.content })
      for (const tc of m.toolCalls ?? []) {
        content.push({
          type: 'tool_use',
          id: tc.callId,
          name: tc.name,
          input: parseJsonObjectSafe(tc.argumentsJson),
        })
      }
      out.push({ role: 'assistant', content })
    } else {
      out.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: m.callId, content: m.output }],
      })
    }
  }
  return out
}

export function toAiSdkMessages(messages: readonly ChatTurnMessage[]): unknown[] {
  const out: unknown[] = []
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content })
    } else if (m.role === 'assistant') {
      const parts: Array<
        | { type: 'text', text: string }
        | { type: 'tool-call', toolCallId: string, toolName: string, input: unknown }
      > = []
      if (m.content) parts.push({ type: 'text', text: m.content })
      for (const tc of m.toolCalls ?? []) {
        parts.push({
          type: 'tool-call',
          toolCallId: tc.callId,
          toolName: tc.name,
          input: parseJsonObjectSafe(tc.argumentsJson),
        })
      }
      out.push({ role: 'assistant', content: parts })
    } else {
      out.push({
        role: 'tool',
        content: [{
          type: 'tool-result',
          toolCallId: m.callId,
          toolName: m.name,
          output: { type: 'text', value: m.output },
        }],
      })
    }
  }
  return out
}

export function toAiSdkTools(tools: readonly ChatTurnRequest['tools'][number][]): Record<string, unknown> {
  const { ai } = loadAiSdk()
  const out: Record<string, unknown> = {}
  for (const t of tools) {
    out[t.name] = ai.tool({
      description: t.description,
      inputSchema: ai.jsonSchema(t.parameters),
    })
  }
  return out
}

export function makeCompatStreamChunk(chunk: StreamChunk, extra: Record<string, unknown> = {}): StreamChunk {
  return { ...chunk, ...extra } as StreamChunk
}

export function buildHttpRequestForCandidate(
  providers: ReadonlyMap<string, NormalizedProvider>,
  candidate: ResolvedRouteCandidate,
  req: ChatTurnRequest,
  stream: boolean,
): { endpoint: string, headers: Record<string, string>, body: string } {
  const prov = providers.get(candidate.providerId)
  if (!prov) throw new ModelFailure('route')

  const automatic = responsesCache(prov.baseUrl, candidate.model)
  const supportsCache = prov.kind === 'anthropic' || prov.baseUrl === DEFAULT_OPENAI_BASE_URL ||
    'cache_control' in automatic || (candidate.wireApi === 'chat' && explicitChat(prov.baseUrl, candidate.model)) ||
    !!prov.cacheReportedModels?.has(candidate.model)
  const messages = req.selectMessages?.(supportsCache) ?? req.messages

  const headers: Record<string, string> = {
    'content-type': 'application/json',
  }

  if (prov.kind === 'anthropic') {
    headers['anthropic-version'] = headers['anthropic-version'] ?? '2023-06-01'
    const endpoint = `${prov.baseUrl}/messages`
    const thinkingBudgetTokens =
      req.effort === 'low' ? 1024
        : req.effort === 'medium' ? 4096
          : req.effort === 'high' ? 16_384
            : req.effort === 'max' ? 32_768
              : undefined
    const maxTokens = thinkingBudgetTokens !== undefined
      ? Math.max(4096, thinkingBudgetTokens + 2048)
      : 4096
    const body = JSON.stringify({
      model: candidate.model,
      max_tokens: maxTokens,
      ...(req.instructions ? { system: cachedText(req.instructions) } : {}),
      ...(req.selectMessages ? breakpoint() : {}),
      messages: req.selectMessages ? encodeAnthropicMessages(messages) : cacheMessages(encodeAnthropicMessages(messages)),
      ...(req.tools.length
        ? {
            tools: req.tools.map((t, index) => ({
              ...(!req.instructions && index === req.tools.length - 1 ? breakpoint() : {}),
              name: t.name,
              description: t.description,
              input_schema: t.parameters,
            })),
          }
        : {}),
      ...(thinkingBudgetTokens !== undefined
        ? { thinking: { type: 'enabled', budget_tokens: thinkingBudgetTokens } }
        : {}),
      ...(stream ? { stream: true } : {}),
    })
    return { endpoint, headers, body }
  }

  const mappedReasoningEffort = req.effort
    ? (req.effort === 'max' ? 'high' : req.effort)
    : undefined

  if (candidate.wireApi === 'responses') {
    const endpoint = `${prov.baseUrl}/responses`
    const body = JSON.stringify({
      model: candidate.model,
      instructions: req.instructions,
      input: encodeResponsesInput(messages),
      ...automatic,
      ...(req.tools.length
        ? {
            tools: req.tools.map(t => ({
              type: 'function',
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            })),
          }
        : {}),
      ...(mappedReasoningEffort ? { reasoning: { effort: mappedReasoningEffort } } : {}),
      ...(stream ? { stream: true } : {}),
    })
    return { endpoint, headers, body }
  }

  const endpoint = `${prov.baseUrl}/chat/completions`
  const body = JSON.stringify({
    model: candidate.model,
    ...(req.selectMessages ? automatic : {}),
    messages: chatMessages(prov.baseUrl, candidate.model, encodeChatMessages(req.instructions, messages), undefined, !!req.selectMessages),
    ...(req.tools.length
      ? {
          tools: req.tools.map(t => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: t.parameters },
          })),
        }
      : {}),
    ...(mappedReasoningEffort ? { reasoning_effort: mappedReasoningEffort } : {}),
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  })
  return { endpoint, headers, body }
}
