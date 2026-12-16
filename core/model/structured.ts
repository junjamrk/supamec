import { createHash,randomUUID } from 'node:crypto'
import { readFileSync,mkdirSync,writeFileSync,linkSync,unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { ChatTurnUsage, ModelPort, ModelRequest, ToolCallItem } from '../ports.ts'

export const approvedModel=z.object({
  endpoint:z.string().url().refine(value=>{
    const u=new URL(value)
    return !u.username && !u.password && !u.search && !u.hash &&
      (u.protocol==='https:' || u.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(u.hostname))
  },'Use an HTTPS or local model endpoint'),
  model:z.string().trim().min(1),firstParty:z.boolean(),tokenEnv:z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
  wireApi:z.enum(['chat','responses','anthropic']).optional(),
  headers:z.record(z.string().min(1),z.string()).optional(),
}).strict()

const MIN_RETRY_AFTER_MS=250
const MAX_RETRY_AFTER_MS=60_000
const DEFAULT_BACKOFF_MS=[2000,8000] as const

export function retryAfterDelayMs(header:string|null,attempt:number,nowMs=Date.now()):number {
  const fallback=DEFAULT_BACKOFF_MS[Math.min(attempt,DEFAULT_BACKOFF_MS.length-1)]!
  if(!header)return fallback
  const trimmed=header.trim()
  if(!trimmed)return fallback
  if(/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const ms=Math.round(Number(trimmed)*1000)
    if(Number.isFinite(ms))return Math.max(MIN_RETRY_AFTER_MS,Math.min(MAX_RETRY_AFTER_MS,ms))
  }
  const dateMs=Date.parse(trimmed)
  if(Number.isFinite(dateMs)) {
    return Math.max(MIN_RETRY_AFTER_MS,Math.min(MAX_RETRY_AFTER_MS,dateMs-nowMs))
  }
  return fallback
}

/** Aggregates SSE `/v1/responses` streams into one JSON response when a gateway streams non-streaming calls. */
export async function aggregateSseResponsesBody(response:Response):Promise<unknown> {
  const contentType=(response.headers.get('content-type') ?? '').toLowerCase()
  if(!contentType.includes('text/event-stream'))return response.json()
  const text=await response.text()
  let responseId='resp_sse_agg'
  let model='unknown'
  let outputText=''
  let completed:Record<string,unknown>|null=null
  let usage:Record<string,unknown>={input_tokens:0,output_tokens:0,total_tokens:0}
  for(const rawLine of text.split(/\r?\n/)) {
    const line=rawLine.trim()
    if(!line.startsWith('data:'))continue
    const payload=line.slice(5).trim()
    if(!payload || payload==='[DONE]')continue
    try {
      const evt=JSON.parse(payload) as Record<string,unknown>
      const type=String(evt.type ?? '')
      const resp=evt.response as Record<string,unknown>|undefined
      if(resp && typeof resp.id==='string')responseId=resp.id
      if(resp && typeof resp.model==='string')model=resp.model
      if(resp && resp.usage && typeof resp.usage==='object')usage=resp.usage as Record<string,unknown>
      if(type==='response.output_text.delta' && typeof evt.delta==='string')outputText+=evt.delta
      else if(type==='response.completed' && resp && Array.isArray(resp.output))completed=resp
    } catch { /* ignore malformed SSE comments/chunks */ }
  }
  return completed ?? {
    id:responseId,object:'response',model,status:'completed',
    output:[{type:'message',role:'assistant',content:[{type:'output_text',text:outputText}]}],
    usage,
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
): AsyncIterable<ParsedSseStreamEvent> {
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  const isEventStream = contentType.includes('text/event-stream')
  if (!isEventStream || !response.body) {
    const payload = (await response.json()) as Record<string, unknown>
    let model = typeof payload.model === 'string' && payload.model ? payload.model : undefined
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
      usage = parseUsageRecord(payload.usage) ?? usage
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
      usage = parseUsageRecord(payload.usage) ?? usage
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
      usage = parseUsageRecord(payload.usage) ?? usage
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

  // Incremental builders for OpenAI Responses function calls
  const respToolCalls = new Map<string, { callId: string, name: string, args: string }>()
  const respItemIdToKey = new Map<string, string>()

  // Incremental builders for OpenAI Chat Completions tool_calls by index
  const chatToolCalls = new Map<number, { callId: string, name: string, args: string }>()
  let chatToolFlushed = false

  // Incremental builders for Anthropic content blocks by index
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
        const parsedUsage = parseUsageRecord(resp.usage)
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
          const parsedUsage = parseUsageRecord(msg.usage)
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
        const deltaUsage = parseUsageRecord(evt.usage)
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
      const parsedUsage = parseUsageRecord(evt.usage)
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

export function extractJsonText(raw:string):string {
  const trimmed=raw.trim()
  const fenced=/^```(?:json)?\s*([\s\S]*?)```$/i.exec(trimmed)
  return fenced?.[1] ? fenced[1].trim() : trimmed
}

function readResponsesOutput(payload:unknown):{content:string|null,refusal?:string|null}|null {
  if(!payload || typeof payload!=='object')return null
  const record=payload as Record<string,unknown>
  if(typeof record.output_text==='string')return {content:record.output_text}
  if(!Array.isArray(record.output))return null
  const parts:string[]=[]
  for(const item of record.output) {
    if(!item || typeof item!=='object')continue
    const entry=item as Record<string,unknown>
    if(entry.type!=='message' || !Array.isArray(entry.content))continue
    for(const block of entry.content) {
      if(!block || typeof block!=='object')continue
      const b=block as Record<string,unknown>
      if(b.type==='refusal' && typeof b.refusal==='string')return {content:null,refusal:b.refusal}
      if((b.type==='output_text' || b.type==='text') && typeof b.text==='string')parts.push(b.text)
    }
  }
  return parts.length ? {content:parts.join('')} : null
}

export class ModelFailure extends Error {
  readonly kind:'route'|'transport'|'invalid_output'|'missing_record'|'refused'
  constructor(kind:ModelFailure['kind']) {super('Structured model: '+kind);this.kind=kind}
}
function toStrictOpenAiSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(toStrictOpenAiSchema)
  if (!node || typeof node !== 'object') return node
  const obj = node as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (k === '$schema') continue
    out[k] = toStrictOpenAiSchema(v)
  }
  if (out.type === 'object' && out.properties && typeof out.properties === 'object' && !Array.isArray(out.properties)) {
    const props = out.properties as Record<string, unknown>
    const existingReq = new Set(Array.isArray(out.required) ? out.required.map(String) : [])
    const allKeys = Object.keys(props)
    const nextProps: Record<string, unknown> = {}
    for (const key of allKeys) {
      const prop = props[key]
      if (!existingReq.has(key) && prop && typeof prop === 'object' && !Array.isArray(prop)) {
        const p = prop as Record<string, unknown>
        const alreadyNull = p.type === 'null'
          || (Array.isArray(p.type) && p.type.includes('null'))
          || (Array.isArray(p.anyOf) && p.anyOf.some(x => x && typeof x === 'object' && (x as Record<string, unknown>).type === 'null'))
        nextProps[key] = alreadyNull ? p : { anyOf: [p, { type: 'null' }] }
      } else {
        nextProps[key] = prop
      }
    }
    out.properties = nextProps
    out.required = allKeys
    out.additionalProperties = false
  }
  return out
}

function schemaOf<T>(req:ModelRequest<T>){
  if(!/^[a-zA-Z0-9_-]{1,64}$/.test(req.schemaName) || !req.promptVersion.trim() || !req.instructions.trim() ||
    !['classify','knowledge','chief','draft','rule'].includes(req.purpose) || !['normal','unknown','l4'].includes(req.sensitivity))throw new ModelFailure('route')
  return zodToJsonSchema(req.output,{$refStrategy:'none',target:'jsonSchema7'})
}
export function modelRecordKey<T>(model:string,req:ModelRequest<T>) {
  return createHash('sha256').update(JSON.stringify([model,req.purpose,req.promptVersion,req.sensitivity,
    req.instructions,req.context,req.schemaName,schemaOf(req)])).digest('hex')
}
export class RecordedModel implements ModelPort {
  readonly model:string
  private records:ReadonlyMap<string,unknown>|string
  constructor(model:string,records:ReadonlyMap<string,unknown>|string){this.model=model;this.records=records}
  async generate<T>(req:ModelRequest<T>):Promise<T> {
    const key=modelRecordKey(this.model,req)
    let raw:unknown
    if(typeof this.records==='string'){
      try {raw=JSON.parse(readFileSync(join(this.records,key+'.json'),'utf8'))}
      catch(error){throw new ModelFailure((error as NodeJS.ErrnoException).code==='ENOENT'?'missing_record':'invalid_output')}
    } else {
      if(!this.records.has(key))throw new ModelFailure('missing_record')
      raw=this.records.get(key)
    }
    const value=req.output.safeParse(raw)
    if(!value.success)throw new ModelFailure('invalid_output')
    return value.data
  }
}
// Recording is explicit. Files contain the validated response, never the input conversation or credential.
export function recordingModel(source:ModelPort,directory:string):ModelPort {
  const replay=new RecordedModel(source.model,directory)
  return {model:source.model,async generate<T>(req:ModelRequest<T>) {
    try{return await replay.generate(req)}catch(e){if(!(e instanceof ModelFailure) || e.kind!=='missing_record')throw e}
    const value=req.output.parse(await source.generate(req))
    mkdirSync(directory,{recursive:true,mode:0o700})
    const dest=join(directory,modelRecordKey(source.model,req)+'.json'),tmp=dest+'.'+randomUUID()
    try{
      writeFileSync(tmp,JSON.stringify(value),{flag:'wx',mode:0o600})
      try{linkSync(tmp,dest)}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e}
    }finally{try{unlinkSync(tmp)}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}}
    return replay.generate(req)
  }}
}
const completion=z.object({choices:z.array(z.object({message:z.object({content:z.string().nullable(),refusal:z.string().nullable().optional()}),finish_reason:z.literal('stop').optional()})).length(1)})

function readAnthropicOutput(payload:unknown):{content:string|null,refusal?:string|null}|null {
  if(!payload || typeof payload!=='object')return null
  const record=payload as Record<string,unknown>
  if(!Array.isArray(record.content))return null
  const textParts:string[]=[]
  for(const rawBlock of record.content) {
    if(!rawBlock || typeof rawBlock!=='object')continue
    const block=rawBlock as Record<string,unknown>
    if(block.type==='tool_use' && block.input && typeof block.input==='object') {
      return {content:JSON.stringify(block.input)}
    }
    if(block.type==='text' && typeof block.text==='string') {
      textParts.push(block.text)
    }
  }
  return textParts.length>0 ? {content:textParts.join('')} : null
}

export class HttpModel implements ModelPort {
  readonly model:string
  private config:z.infer<typeof approvedModel>
  private transport:typeof fetch
  private sleep:(ms:number)=>Promise<unknown>
  private tokenProvider?:()=>string|undefined
  constructor(config:z.infer<typeof approvedModel>,transport:typeof fetch=fetch,sleep:(ms:number)=>Promise<unknown>=delay,tokenProvider?:()=>string|undefined) {
    this.config=approvedModel.parse(config);this.model=this.config.model;this.transport=transport;this.sleep=sleep;this.tokenProvider=tokenProvider
  }
  async generate<T>(req:ModelRequest<T>):Promise<T> {
    if(!this.config.firstParty && req.sensitivity!=='normal')throw new ModelFailure('route')
    const token=this.tokenProvider?.() ?? (this.config.tokenEnv ? process.env[this.config.tokenEnv] : undefined)
    if(this.config.tokenEnv && !token)throw new ModelFailure('route')
    const schema=schemaOf(req)
    const wireApi=this.config.wireApi ?? (/\/responses\/?$/i.test(this.config.endpoint)?'responses':/\/messages\/?$/i.test(this.config.endpoint)?'anthropic':'chat')
    const wireSchema=wireApi==='responses' ? toStrictOpenAiSchema(schema) : schema
    const messages:{role:'system'|'user',content:string}[]=[{role:'system',content:req.instructions},{role:'user',content:req.context}]
    let transient=0
    for(let repair=0;repair<2;repair++) {
      const body=wireApi==='responses'
        ? JSON.stringify({
            model:this.model,
            instructions:req.instructions,
            input:messages.filter(m=>m.role==='user').map(m=>({role:'user',content:[{type:'input_text',text:m.content}]})),
            text:{format:{type:'json_schema',name:req.schemaName,strict:true,schema:wireSchema}},
          })
        : wireApi==='anthropic'
          ? JSON.stringify({
              model:this.model,
              max_tokens:4096,
              system:`${req.instructions}\n\nReturn ONLY a valid JSON object matching JSON schema (${req.schemaName}): ${JSON.stringify(schema)}`,
              messages:messages.filter(m=>m.role==='user').map(m=>({role:'user',content:m.content})),
            })
          : JSON.stringify({model:this.model,messages,response_format:{type:'json_schema',json_schema:{name:req.schemaName,strict:true,schema}}})
      const headers:Record<string,string> = wireApi==='anthropic'
        ? {
            'content-type':'application/json',
            'anthropic-version':'2023-06-01',
            ...(this.config.headers ?? {}),
            ...(token ? {'x-api-key':token} : {}),
          }
        : {
            'content-type':'application/json',
            ...(this.config.headers ?? {}),
            ...(token ? {authorization:'Bearer '+token} : {}),
          }
      let payload:unknown
      for(;;) {
        let response:Response|undefined,retry=false,waitMs:number|undefined
        try {
          response=await this.transport(this.config.endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(45_000),
            headers,body})
          if(response.status===429 || (response.status>=500 && response.status<=599)){
            waitMs=retryAfterDelayMs(response.status===429 ? response.headers.get('retry-after') : null,transient)
            await response.body?.cancel();retry=true
          }
          else if(!response.ok){await response.body?.cancel();throw new ModelFailure('transport')}
          else payload=wireApi==='responses' ? await aggregateSseResponsesBody(response) : await response.json()
        } catch(error) {
          if(error instanceof ModelFailure)throw error
          if(error instanceof SyntaxError && response?.ok)break
          if(!(error instanceof Error && ['TimeoutError','AbortError'].includes(error.name)))throw new ModelFailure('transport')
          retry=true
        }
        if(!retry)break
        if(transient===2)throw new ModelFailure('transport')
        const ms=waitMs ?? DEFAULT_BACKOFF_MS[transient]!
        transient++
        await this.sleep(ms)
      }
      const extracted=wireApi==='responses'
        ? readResponsesOutput(payload)
        : wireApi==='anthropic'
          ? readAnthropicOutput(payload)
          : (()=>{const e=completion.safeParse(payload);return e.success?e.data.choices[0]!.message:null})()
      if(extracted) {
        if(extracted.refusal)throw new ModelFailure('refused')
        try {
          const value=req.output.safeParse(JSON.parse(extractJsonText(extracted.content ?? '')))
          if(value.success)return value.data
        } catch { /* Retry once using the same schema. */ }
      }
      messages.push({role:'user',content:'Return one JSON object matching the supplied schema and no surrounding text.'})
    }
    throw new ModelFailure('invalid_output')
  }
}
