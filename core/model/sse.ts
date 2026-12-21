import type { ChatTurnUsage, ToolCallItem } from '../ports.ts'

export const MIN_RETRY_AFTER_MS = 250
export const MAX_RETRY_AFTER_MS = 60_000
export const DEFAULT_BACKOFF_MS = [2000, 8000] as const

export function retryAfterDelayMs(header: string | null, attempt: number, nowMs = Date.now()): number {
  const fallback = DEFAULT_BACKOFF_MS[Math.min(attempt, DEFAULT_BACKOFF_MS.length - 1)]!
  if (!header) return fallback
  const trimmed = header.trim()
  if (!trimmed) return fallback
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const ms = Math.round(Number(trimmed) * 1000)
    if (Number.isFinite(ms)) return Math.max(MIN_RETRY_AFTER_MS, Math.min(MAX_RETRY_AFTER_MS, ms))
  }
  const dateMs = Date.parse(trimmed)
  if (Number.isFinite(dateMs)) {
    return Math.max(MIN_RETRY_AFTER_MS, Math.min(MAX_RETRY_AFTER_MS, dateMs - nowMs))
  }
  return fallback
}

/** Aggregates SSE `/v1/responses` streams into one JSON response when a gateway streams non-streaming calls. */
export async function aggregateSseResponsesBody(response: Response): Promise<unknown> {
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  if (!contentType.includes('text/event-stream')) return response.json()
  const text = await response.text()
  let responseId = 'resp_sse_agg'
  let model = 'unknown'
  let outputText = ''
  let completed: Record<string, unknown> | null = null
  let usage: Record<string, unknown> | undefined
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    try {
      const evt = JSON.parse(payload) as Record<string, unknown>
      const type = String(evt.type ?? '')
      const resp = evt.response as Record<string, unknown> | undefined
      if (resp && typeof resp.id === 'string') responseId = resp.id
      if (resp && typeof resp.model === 'string') model = resp.model
      if (resp && resp.usage && typeof resp.usage === 'object') usage = resp.usage as Record<string, unknown>
      if (type === 'response.output_text.delta' && typeof evt.delta === 'string') outputText += evt.delta
      else if (type === 'response.completed' && resp && Array.isArray(resp.output)) completed = resp
    } catch { /* ignore malformed SSE comments/chunks */ }
  }
  if (completed) return { ...completed, ...(usage && { usage }) }
  return {
    id: responseId,
    object: 'response',
    model,
    status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: outputText }] }],
    ...(usage && { usage }),
  }
}

export type SseStreamFormat = 'responses' | 'chat' | 'anthropic' | 'auto'

export type ParsedSseStreamEvent =
  | { type: 'text_delta', delta: string, model?: string }
  | { type: 'reasoning_delta', delta: string, model?: string }
  | { type: 'tool_call', call: ToolCallItem, model?: string }
  | { type: 'usage', usage: ChatTurnUsage, model?: string }
  | { type: 'done', text: string, toolCalls: ToolCallItem[], usage: ChatTurnUsage, model?: string }
  | { type: 'error', error: string, model?: string }

export interface SseFrame {
  event?: string
  data: string
}

/** Incrementally yields complete SSE frames from a `ReadableStream<Uint8Array>` without buffering the whole body. */
export async function *iterateSseFrames(body: ReadableStream<Uint8Array>): AsyncIterable<SseFrame> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let currentEvent: string | undefined
  let dataLines: string[] = []

  const flushFrame = (): SseFrame | null => {
    if (dataLines.length === 0) {
      currentEvent = undefined
      return null
    }
    const frame: SseFrame = {
      ...(currentEvent ? { event: currentEvent } : {}),
      data: dataLines.join('\n'),
    }
    currentEvent = undefined
    dataLines = []
    return frame
  }

  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (value) {
        buffer += decoder.decode(value, { stream: !done })
      } else if (done) {
        buffer += decoder.decode()
      }

      let nlIdx = buffer.indexOf('\n')
      while (nlIdx >= 0) {
        let line = buffer.slice(0, nlIdx)
        buffer = buffer.slice(nlIdx + 1)
        if (line.endsWith('\r')) line = line.slice(0, -1)

        if (line === '') {
          const frame = flushFrame()
          if (frame) yield frame
        } else if (!line.startsWith(':')) {
          const colonIdx = line.indexOf(':')
          const field = colonIdx >= 0 ? line.slice(0, colonIdx) : line
          let val = colonIdx >= 0 ? line.slice(colonIdx + 1) : ''
          if (val.startsWith(' ')) val = val.slice(1)
          if (field === 'event') currentEvent = val.trim()
          else if (field === 'data') dataLines.push(val)
        }
        nlIdx = buffer.indexOf('\n')
      }

      if (done) {
        if (buffer.length > 0) {
          let line = buffer
          buffer = ''
          if (line.endsWith('\r')) line = line.slice(0, -1)
          if (line.startsWith('data:')) {
            let val = line.slice(5)
            if (val.startsWith(' ')) val = val.slice(1)
            dataLines.push(val)
          }
        }
        const tail = flushFrame()
        if (tail) yield tail
        break
      }
    }
  } finally {
    // Returning from the async iterator early must also stop the producer.
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function emptyUsage(): ChatTurnUsage {
  return { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 }
}

function parseUsageRecord(raw: unknown): ChatTurnUsage | null {
  if (!raw || typeof raw !== 'object') return null
  const u = raw as Record<string, unknown>
  const inputDetails = (u.input_tokens_details && typeof u.input_tokens_details === 'object'
    ? u.input_tokens_details
    : u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object'
      ? u.prompt_tokens_details
      : {}) as Record<string, unknown>
  const inputTokens = Number(u.input_tokens ?? u.prompt_tokens ?? 0) || 0
  const outputTokens = Number(u.output_tokens ?? u.completion_tokens ?? 0) || 0
  const cachedInputTokens = Number(
    inputDetails.cached_tokens ?? u.cache_read_input_tokens ?? 0,
  ) || 0
  const totalTokens = Number(u.total_tokens ?? (inputTokens + outputTokens)) || (inputTokens + outputTokens)
  return { inputTokens, cachedInputTokens, outputTokens, totalTokens }
}

/**
 * Incrementally parses OpenAI Responses, OpenAI Chat Completions, and Anthropic Messages SSE streams
 * without whole-body buffering. Falls back cleanly when a server responds with a single JSON payload.
 */
export async function *parseSseStream(
  response: Response,
  format: SseStreamFormat = 'auto',
  onUsage?: (raw: unknown) => void,
): AsyncIterable<ParsedSseStreamEvent> {
  const report = (raw: unknown) => {
    onUsage?.(raw)
    return parseUsageRecord(raw)
  }
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  const isEventStream = contentType.includes('text/event-stream')
  if (!isEventStream || !response.body) {
    const payload = (await response.json()) as Record<string, unknown>
    const model = typeof payload.model === 'string' && payload.model ? payload.model : undefined
    let text = ''
    let reasoning = ''
    const toolCalls: ToolCallItem[] = []
    let usage = emptyUsage()

    if (Array.isArray(payload.output) || typeof payload.output_text === 'string') {
      if (typeof payload.output_text === 'string') {
        text = payload.output_text
      } else if (Array.isArray(payload.output)) {
        for (const raw of payload.output) {
          if (!raw || typeof raw !== 'object') continue
          const item = raw as Record<string, unknown>
          if (item.type === 'function_call') {
            const name = String(item.name ?? '')
            if (name) {
              toolCalls.push({
                callId: String(item.call_id ?? item.id ?? `call_${toolCalls.length + 1}`),
                name,
                argumentsJson: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
              })
            }
          } else if (item.type === 'message' && Array.isArray(item.content)) {
            for (const block of item.content) {
              if (!block || typeof block !== 'object') continue
              const b = block as Record<string, unknown>
              if ((b.type === 'output_text' || b.type === 'text') && typeof b.text === 'string') text += b.text
            }
          } else if (item.type === 'reasoning' && Array.isArray(item.summary)) {
            for (const s of item.summary) {
              if (s && typeof s === 'object' && typeof (s as Record<string, unknown>).text === 'string') {
                reasoning += String((s as Record<string, unknown>).text)
              }
            }
          }
        }
      }
      usage = report(payload.usage) ?? usage
    } else if (Array.isArray(payload.choices)) {
      const first = (payload.choices[0] && typeof payload.choices[0] === 'object' ? payload.choices[0] : {}) as Record<string, unknown>
      const msg = (first.message && typeof first.message === 'object' ? first.message : {}) as Record<string, unknown>
      if (typeof msg.content === 'string') text = msg.content
      if (typeof msg.reasoning_content === 'string') reasoning = msg.reasoning_content
      if (Array.isArray(msg.tool_calls)) {
        for (const rawTc of msg.tool_calls) {
          if (!rawTc || typeof rawTc !== 'object') continue
          const tc = rawTc as Record<string, unknown>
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
      usage = report(payload.usage) ?? usage
    } else if (Array.isArray(payload.content)) {
      for (const rawBlock of payload.content) {
        if (!rawBlock || typeof rawBlock !== 'object') continue
        const block = rawBlock as Record<string, unknown>
        if (block.type === 'text' && typeof block.text === 'string') text += block.text
        else if (block.type === 'thinking' && typeof block.thinking === 'string') reasoning += block.thinking
        else if (block.type === 'tool_use') {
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
      usage = report(payload.usage) ?? usage
    }

    if (reasoning) yield { type: 'reasoning_delta', delta: reasoning, ...(model ? { model } : {}) }
    if (text) yield { type: 'text_delta', delta: text, ...(model ? { model } : {}) }
    for (const call of toolCalls) yield { type: 'tool_call', call, ...(model ? { model } : {}) }
    yield { type: 'usage', usage, ...(model ? { model } : {}) }
    yield { type: 'done', text, toolCalls, usage, ...(model ? { model } : {}) }
    return
  }

  let detected: Exclude<SseStreamFormat, 'auto'> | null = format === 'auto' ? null : format
  let model: string | undefined
  let fullText = ''
  const completedToolCalls: ToolCallItem[] = []
  let usage: ChatTurnUsage = emptyUsage()

  const respToolCalls = new Map<string, { callId: string, name: string, args: string }>()
  const respItemIdToKey = new Map<string, string>()

  const chatToolCalls = new Map<number, { callId: string, name: string, args: string }>()
  let chatToolFlushed = false

  const anthropicBlocks = new Map<number, { kind: 'text' | 'thinking' | 'tool_use', id?: string, name?: string, inputJson: string }>()

  const flushChatTools = (): ToolCallItem[] => {
    if (chatToolFlushed) return []
    chatToolFlushed = true
    const out: ToolCallItem[] = []
    const keys = [...chatToolCalls.keys()].sort((a, b) => a - b)
    for (const k of keys) {
      const tc = chatToolCalls.get(k)!
      if (!tc.name) continue
      const item: ToolCallItem = {
        callId: tc.callId || `call_${completedToolCalls.length + out.length + 1}`,
        name: tc.name,
        argumentsJson: tc.args || '{}',
      }
      completedToolCalls.push(item)
      out.push(item)
    }
    return out
  }

  let emittedDone = false

  for await (const frame of iterateSseFrames(response.body)) {
    const rawData = frame.data.trim()
    if (!rawData) continue
    if (rawData === '[DONE]') {
      for (const call of flushChatTools()) {
        yield { type: 'tool_call', call, ...(model ? { model } : {}) }
      }
      if (!emittedDone) {
        emittedDone = true
        yield { type: 'done', text: fullText, toolCalls: completedToolCalls, usage, ...(model ? { model } : {}) }
      }
      return
    }

    let evt: Record<string, unknown>
    try {
      const parsed = JSON.parse(rawData) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      evt = parsed as Record<string, unknown>
    } catch {
      continue
    }

    const evtType = String(evt.type ?? frame.event ?? '')

    if (!detected) {
      if (evtType.startsWith('response.') || evt.response !== undefined) detected = 'responses'
      else if (Array.isArray(evt.choices)) detected = 'chat'
      else if (
        evtType === 'message_start'
        || evtType === 'content_block_start'
        || evtType === 'content_block_delta'
        || evtType === 'message_delta'
        || evtType === 'message_stop'
      ) detected = 'anthropic'
    }

    if (evtType === 'error' || evtType === 'response.failed') {
      const errObj = evt.error && typeof evt.error === 'object' ? (evt.error as Record<string, unknown>) : undefined
      const errMsg = String(errObj?.message ?? evt.message ?? 'SSE stream error')
      yield { type: 'error', error: errMsg, ...(model ? { model } : {}) }
      return
    }

    if (detected === 'responses') {
      const resp = evt.response && typeof evt.response === 'object' ? (evt.response as Record<string, unknown>) : undefined
      if (resp && typeof resp.model === 'string' && resp.model) model = resp.model
      if (resp?.usage) {
        const parsedUsage = report(resp.usage)
        if (parsedUsage) {
          usage = parsedUsage
          yield { type: 'usage', usage, ...(model ? { model } : {}) }
        }
      }

      if (evtType === 'response.output_text.delta' && typeof evt.delta === 'string' && evt.delta.length > 0) {
        fullText += evt.delta
        yield { type: 'text_delta', delta: evt.delta, ...(model ? { model } : {}) }
      } else if (
        (evtType === 'response.reasoning_summary_text.delta'
          || evtType === 'response.reasoning.delta'
          || evtType === 'response.reasoning_text.delta')
        && typeof evt.delta === 'string'
        && evt.delta.length > 0
      ) {
        yield { type: 'reasoning_delta', delta: evt.delta, ...(model ? { model } : {}) }
      } else if (evtType === 'response.output_item.added' && evt.item && typeof evt.item === 'object') {
        const item = evt.item as Record<string, unknown>
        if (item.type === 'function_call') {
          const itemId = String(item.id ?? item.call_id ?? `item_${respToolCalls.size + 1}`)
          const callId = String(item.call_id ?? item.id ?? `call_${respToolCalls.size + 1}`)
          const name = String(item.name ?? '')
          const args = typeof item.arguments === 'string' ? item.arguments : ''
          respItemIdToKey.set(itemId, callId)
          respToolCalls.set(callId, { callId, name, args })
        }
      } else if (evtType === 'response.function_call_arguments.delta' && typeof evt.delta === 'string') {
        const rawKey = String(evt.call_id ?? evt.item_id ?? '')
        const key = respItemIdToKey.get(rawKey) ?? rawKey
        const existing = respToolCalls.get(key)
        if (existing) {
          existing.args += evt.delta
        } else if (key) {
          respToolCalls.set(key, { callId: key, name: String(evt.name ?? ''), args: evt.delta })
        }
      } else if (evtType === 'response.function_call_arguments.done') {
        const rawKey = String(evt.call_id ?? evt.item_id ?? '')
        const key = respItemIdToKey.get(rawKey) ?? rawKey
        const entry = respToolCalls.get(key)
        if (entry) {
          if (typeof evt.arguments === 'string' && evt.arguments) entry.args = evt.arguments
          if (typeof evt.name === 'string' && evt.name) entry.name = evt.name
          if (entry.name && !completedToolCalls.some(c => c.callId === entry.callId)) {
            const call: ToolCallItem = {
              callId: entry.callId,
              name: entry.name,
              argumentsJson: entry.args || '{}',
            }
            completedToolCalls.push(call)
            yield { type: 'tool_call', call, ...(model ? { model } : {}) }
          }
        }
      } else if (evtType === 'response.output_item.done' && evt.item && typeof evt.item === 'object') {
        const item = evt.item as Record<string, unknown>
        if (item.type === 'function_call') {
          const callId = String(item.call_id ?? item.id ?? `call_${completedToolCalls.length + 1}`)
          const name = String(item.name ?? '')
          const args = typeof item.arguments === 'string'
            ? item.arguments
            : (respToolCalls.get(callId)?.args ?? JSON.stringify(item.arguments ?? {}))
          if (name && !completedToolCalls.some(c => c.callId === callId)) {
            const call: ToolCallItem = { callId, name, argumentsJson: args || '{}' }
            completedToolCalls.push(call)
            yield { type: 'tool_call', call, ...(model ? { model } : {}) }
          }
        }
      } else if (evtType === 'response.completed' || evtType === 'response.done') {
        if (resp && Array.isArray(resp.output)) {
          for (const raw of resp.output) {
            if (!raw || typeof raw !== 'object') continue
            const item = raw as Record<string, unknown>
            if (item.type === 'function_call') {
              const callId = String(item.call_id ?? item.id ?? `call_${completedToolCalls.length + 1}`)
              const name = String(item.name ?? '')
              if (name && !completedToolCalls.some(c => c.callId === callId)) {
                const call: ToolCallItem = {
                  callId,
                  name,
                  argumentsJson: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
                }
                completedToolCalls.push(call)
                yield { type: 'tool_call', call, ...(model ? { model } : {}) }
              }
            } else if (!fullText && item.type === 'message' && Array.isArray(item.content)) {
              for (const block of item.content) {
                if (!block || typeof block !== 'object') continue
                const b = block as Record<string, unknown>
                if ((b.type === 'output_text' || b.type === 'text') && typeof b.text === 'string') {
                  fullText += b.text
                  yield { type: 'text_delta', delta: b.text, ...(model ? { model } : {}) }
                }
              }
            }
          }
        }
        if (!emittedDone) {
          emittedDone = true
          yield { type: 'done', text: fullText, toolCalls: completedToolCalls, usage, ...(model ? { model } : {}) }
        }
      }
      continue
    }

    if (detected === 'anthropic') {
      if (evtType === 'message_start' && evt.message && typeof evt.message === 'object') {
        const msg = evt.message as Record<string, unknown>
        if (typeof msg.model === 'string' && msg.model) model = msg.model
        if (msg.usage) {
          const parsedUsage = report(msg.usage)
          if (parsedUsage) {
            usage = {
              inputTokens: parsedUsage.inputTokens,
              cachedInputTokens: parsedUsage.cachedInputTokens,
              outputTokens: Math.max(usage.outputTokens, parsedUsage.outputTokens),
              totalTokens: parsedUsage.inputTokens + Math.max(usage.outputTokens, parsedUsage.outputTokens),
            }
            yield { type: 'usage', usage, ...(model ? { model } : {}) }
          }
        }
      } else if (evtType === 'content_block_start' && evt.content_block && typeof evt.content_block === 'object') {
        const idx = Number(evt.index ?? 0)
        const block = evt.content_block as Record<string, unknown>
        if (block.type === 'tool_use') {
          anthropicBlocks.set(idx, {
            kind: 'tool_use',
            id: String(block.id ?? `call_${idx + 1}`),
            name: String(block.name ?? ''),
            inputJson: '',
          })
        } else if (block.type === 'thinking') {
          anthropicBlocks.set(idx, { kind: 'thinking', inputJson: '' })
        } else {
          anthropicBlocks.set(idx, { kind: 'text', inputJson: '' })
        }
      } else if (evtType === 'content_block_delta' && evt.delta && typeof evt.delta === 'object') {
        const idx = Number(evt.index ?? 0)
        const delta = evt.delta as Record<string, unknown>
        const dType = String(delta.type ?? '')
        if (dType === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
          fullText += delta.text
          yield { type: 'text_delta', delta: delta.text, ...(model ? { model } : {}) }
        } else if (dType === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking.length > 0) {
          yield { type: 'reasoning_delta', delta: delta.thinking, ...(model ? { model } : {}) }
        } else if (dType === 'input_json_delta' && typeof delta.partial_json === 'string') {
          const block = anthropicBlocks.get(idx)
          if (block) block.inputJson += delta.partial_json
        }
      } else if (evtType === 'content_block_stop') {
        const idx = Number(evt.index ?? 0)
        const block = anthropicBlocks.get(idx)
        if (block && block.kind === 'tool_use' && block.name) {
          const call: ToolCallItem = {
            callId: block.id || `call_${completedToolCalls.length + 1}`,
            name: block.name,
            argumentsJson: block.inputJson || '{}',
          }
          completedToolCalls.push(call)
          yield { type: 'tool_call', call, ...(model ? { model } : {}) }
        }
      } else if (evtType === 'message_delta' && evt.usage) {
        const deltaUsage = report(evt.usage)
        if (deltaUsage) {
          usage = {
            inputTokens: deltaUsage.inputTokens || usage.inputTokens,
            cachedInputTokens: deltaUsage.cachedInputTokens || usage.cachedInputTokens,
            outputTokens: deltaUsage.outputTokens || usage.outputTokens,
            totalTokens: (deltaUsage.inputTokens || usage.inputTokens) + (deltaUsage.outputTokens || usage.outputTokens),
          }
          yield { type: 'usage', usage, ...(model ? { model } : {}) }
        }
      } else if (evtType === 'message_stop') {
        if (!emittedDone) {
          emittedDone = true
          yield { type: 'done', text: fullText, toolCalls: completedToolCalls, usage, ...(model ? { model } : {}) }
        }
      }
      continue
    }

    // Default / OpenAI Chat Completions SSE
    if (typeof evt.model === 'string' && evt.model) model = evt.model
    if (evt.usage) {
      const parsedUsage = report(evt.usage)
      if (parsedUsage) {
        usage = parsedUsage
        yield { type: 'usage', usage, ...(model ? { model } : {}) }
      }
    }
    const choices = Array.isArray(evt.choices) ? evt.choices : []
    const first = (choices[0] && typeof choices[0] === 'object' ? choices[0] : undefined) as Record<string, unknown> | undefined
    if (first) {
      const delta = (first.delta && typeof first.delta === 'object' ? first.delta : undefined) as Record<string, unknown> | undefined
      if (delta) {
        if (typeof delta.content === 'string' && delta.content.length > 0) {
          fullText += delta.content
          yield { type: 'text_delta', delta: delta.content, ...(model ? { model } : {}) }
        }
        const reasoningDelta = typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string'
            ? delta.reasoning
            : ''
        if (reasoningDelta.length > 0) {
          yield { type: 'reasoning_delta', delta: reasoningDelta, ...(model ? { model } : {}) }
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const rawTc of delta.tool_calls) {
            if (!rawTc || typeof rawTc !== 'object') continue
            const tc = rawTc as Record<string, unknown>
            const idx = Number(tc.index ?? 0)
            const fn = (tc.function && typeof tc.function === 'object' ? tc.function : {}) as Record<string, unknown>
            const existing = chatToolCalls.get(idx) ?? { callId: '', name: '', args: '' }
            if (typeof tc.id === 'string' && tc.id) existing.callId = tc.id
            if (typeof fn.name === 'string' && fn.name) existing.name = fn.name
            if (typeof fn.arguments === 'string') existing.args += fn.arguments
            chatToolCalls.set(idx, existing)
          }
        }
      }
      if (typeof first.finish_reason === 'string' && first.finish_reason) {
        for (const call of flushChatTools()) {
          yield { type: 'tool_call', call, ...(model ? { model } : {}) }
        }
      }
    }
  }

  for (const call of flushChatTools()) {
    yield { type: 'tool_call', call, ...(model ? { model } : {}) }
  }
  if (!emittedDone) {
    yield { type: 'done', text: fullText, toolCalls: completedToolCalls, usage, ...(model ? { model } : {}) }
  }
}
