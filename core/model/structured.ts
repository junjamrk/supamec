import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, mkdirSync, writeFileSync, linkSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { ModelPort, ModelRequest } from '../ports.ts'
import { isPrivateLanOrTailscaleHost } from './provider-catalog.ts'
import { cachedText, chatMessages, responsesCache } from './prompt-cache.ts'
import { interrupted, type AttemptMeter } from './router/accounting.ts'
import {
  aggregateSseResponsesBody,
  DEFAULT_BACKOFF_MS,
  iterateSseFrames,
  parseSseStream,
  retryAfterDelayMs,
  type ParsedSseStreamEvent,
  type SseFrame,
  type SseStreamFormat,
} from './sse.ts'

export {
  aggregateSseResponsesBody,
  iterateSseFrames,
  parseSseStream,
  retryAfterDelayMs,
  type ParsedSseStreamEvent,
  type SseFrame,
  type SseStreamFormat,
}

export const approvedModel = z.object({
  endpoint: z.string().url().refine(value => {
    const rawHost = /^https?:\/\/(\[[\da-f:.]+\]|[^\/:@%]+)(?::\d{1,5})?(?:\/|$)/iu.exec(value.trim())?.[1]?.toLowerCase()
    if (!rawHost) return false
    const u = new URL(value)
    return !u.username && !u.password && !u.search && !u.hash &&
      (u.protocol === 'https:' || (u.protocol === 'http:' && (
        ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
        || (isPrivateLanOrTailscaleHost(rawHost) && u.hostname === rawHost)
      )))
  }, 'Use an HTTPS or local/LAN model endpoint'),
  model: z.string().trim().min(1),
  firstParty: z.boolean(),
  tokenEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
  wireApi: z.enum(['chat', 'responses', 'anthropic']).optional(),
  headers: z.record(z.string().min(1), z.string()).optional(),
}).strict()

export async function safeCancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // Never let a sync or async body.cancel() throw mask the HTTP status code.
  }
}

export async function abortableSleep(
  sleepFn: (ms: number) => Promise<unknown>,
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  const makeAbort = () =>
    signal?.reason instanceof Error ? signal.reason : Object.assign(new Error('Aborted'), { name: 'AbortError' })
  if (signal?.aborted) throw makeAbort()
  if (!signal) {
    await sleepFn(ms)
    return
  }
  if (sleepFn === delay) {
    await delay(ms, undefined, { signal })
    return
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(makeAbort())
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve()
      .then(() => sleepFn(ms))
      .then(
        () => { signal.removeEventListener('abort', onAbort); resolve() },
        (err) => { signal.removeEventListener('abort', onAbort); reject(err) },
      )
  })
}

export function extractJsonText(raw: string): string {
  const trimmed = raw.trim()
  // Try raw JSON first (objects, arrays, and JSON scalars/strings) so valid JSON containing
  // embedded markdown code fences is never corrupted.
  if (trimmed.length > 0) {
    try {
      JSON.parse(trimmed)
      return trimmed
    } catch { /* inspect fenced blocks below */ }
  }
  const fenced = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(trimmed)
  if (fenced?.[1]) return fenced[1].trim()
  const embeddedFence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  if (embeddedFence?.[1]) {
    const candidate = embeddedFence[1].trim()
    if (candidate.startsWith('{') || candidate.startsWith('[')) return candidate
  }
  return trimmed
}

function readResponsesOutput(payload: unknown): { content: string | null, refusal?: string | null } | null {
  if (!payload || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  if (typeof record.output_text === 'string') return { content: record.output_text }
  if (!Array.isArray(record.output)) return null
  const parts: string[] = []
  for (const item of record.output) {
    if (!item || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    if (entry.type !== 'message' || !Array.isArray(entry.content)) continue
    for (const block of entry.content) {
      if (!block || typeof block !== 'object') continue
      const b = block as Record<string, unknown>
      if (b.type === 'refusal' && typeof b.refusal === 'string') return { content: null, refusal: b.refusal }
      if ((b.type === 'output_text' || b.type === 'text') && typeof b.text === 'string') parts.push(b.text)
    }
  }
  return parts.length ? { content: parts.join('') } : null
}

export class ModelFailure extends Error {
  readonly kind: 'route' | 'transport' | 'invalid_output' | 'missing_record' | 'refused'
  readonly httpStatus?: number
  readonly quotaExhausted?: boolean
  constructor(
    kind: ModelFailure['kind'],
    detail?: { readonly httpStatus?: number; readonly quotaExhausted?: boolean },
  ) {
    super('Structured model: ' + kind)
    this.kind = kind
    if (detail?.httpStatus !== undefined) this.httpStatus = detail.httpStatus
    if (detail?.quotaExhausted !== undefined) this.quotaExhausted = detail.quotaExhausted
  }
}

/**
 * 缺的是本机程序，不是路由配错。本人要看得懂这句话，而不是一句 route。
 * 只有确实在装的时候才能说在装；没在装就照实说没装上，并说清楚怎么再来一次。
 */
export class ProgramMissingError extends ModelFailure {
  constructor(installing: boolean) {
    super('route')
    this.name = 'ProgramMissingError'
    this.message = installing
      ? '这台机器上要用的本机程序正在后台补装，装好后再问一次。'
      : '这台机器上还缺少转接这个连接要用的本机程序，这次没有装上。到模型连接里点一次「发送测试消息」，产品会再装一次。'
  }
}

export class ModelPolicyViolationError extends ModelFailure {
  readonly code = 'policy_violation' as const
  readonly providerId?: string
  readonly model?: string
  readonly sensitivity: ModelRequest<unknown>['sensitivity']

  constructor(
    message: string,
    details: { providerId?: string, model?: string, sensitivity: ModelRequest<unknown>['sensitivity'] },
  ) {
    super('route')
    this.name = 'ModelPolicyViolationError'
    this.message = message
    this.providerId = details.providerId
    this.model = details.model
    this.sensitivity = details.sensitivity
  }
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

function schemaOf<T>(req: ModelRequest<T>) {
  if (
    !/^[a-zA-Z0-9_-]{1,64}$/.test(req.schemaName) ||
    !req.promptVersion.trim() ||
    !req.instructions.trim() ||
    !['classify', 'decision', 'knowledge', 'chief', 'draft', 'rule'].includes(req.purpose) ||
    !['normal', 'unknown', 'l4'].includes(req.sensitivity)
  ) {
    throw new ModelFailure('route')
  }
  return zodToJsonSchema(req.output, { $refStrategy: 'none', target: 'jsonSchema7' })
}

export function modelRecordKey<T>(model: string, req: ModelRequest<T>) {
  return createHash('sha256').update(JSON.stringify([
    model, req.purpose, req.promptVersion, req.sensitivity,
    req.instructions, req.context, req.schemaName, schemaOf(req),
  ])).digest('hex')
}

export class RecordedModel implements ModelPort {
  readonly model: string
  private records: ReadonlyMap<string, unknown> | string
  constructor(model: string, records: ReadonlyMap<string, unknown> | string) {
    this.model = model
    this.records = records
  }
  async generate<T>(req: ModelRequest<T>): Promise<T> {
    const key = modelRecordKey(this.model, req)
    let raw: unknown
    if (typeof this.records === 'string') {
      try {
        raw = JSON.parse(readFileSync(join(this.records, key + '.json'), 'utf8'))
      } catch (error) {
        throw new ModelFailure((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing_record' : 'invalid_output')
      }
    } else {
      if (!this.records.has(key)) throw new ModelFailure('missing_record')
      raw = this.records.get(key)
    }
    const value = req.output.safeParse(raw)
    if (!value.success) throw new ModelFailure('invalid_output')
    return value.data
  }
}

// Recording is explicit. Files contain the validated response, never the input conversation or credential.
export function recordingModel(source: ModelPort, directory: string): ModelPort {
  const replay = new RecordedModel(source.model, directory)
  return {
    model: source.model,
    async generate<T>(req: ModelRequest<T>) {
      try {
        return await replay.generate(req)
      } catch (e) {
        if (!(e instanceof ModelFailure) || e.kind !== 'missing_record') throw e
      }
      const value = req.output.parse(await source.generate(req))
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const dest = join(directory, modelRecordKey(source.model, req) + '.json')
      const tmp = dest + '.' + randomUUID()
      try {
        writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
        try {
          linkSync(tmp, dest)
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
        }
      } finally {
        try {
          unlinkSync(tmp)
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
        }
      }
      return replay.generate(req)
    },
  }
}

const completion = z.object({
  choices: z.array(z.object({
    message: z.object({
      content: z.string().nullable(),
      refusal: z.string().nullable().optional(),
    }),
    finish_reason: z.literal('stop').optional(),
  })).length(1),
})

function readAnthropicOutput(payload: unknown): { content: string | null, refusal?: string | null } | null {
  if (!payload || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  if (!Array.isArray(record.content)) return null
  const textParts: string[] = []
  for (const rawBlock of record.content) {
    if (!rawBlock || typeof rawBlock !== 'object') continue
    const block = rawBlock as Record<string, unknown>
    if (block.type === 'tool_use' && block.input && typeof block.input === 'object') {
      return { content: JSON.stringify(block.input) }
    }
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text)
    }
  }
  return textParts.length > 0 ? { content: textParts.join('') } : null
}

export class HttpModel implements ModelPort {
  readonly model: string
  private config: z.infer<typeof approvedModel>
  private transport: typeof fetch
  private sleep: (ms: number) => Promise<unknown>
  private tokenProvider?: () => string | undefined
  private beginAttempt?: (body: string) => AttemptMeter
  private checkOutput?: (value: unknown) => void
  constructor(
    config: z.infer<typeof approvedModel>,
    transport: typeof fetch = fetch,
    sleep: (ms: number) => Promise<unknown> = delay,
    tokenProvider?: () => string | undefined,
    beginAttempt?: (body: string) => AttemptMeter,
    checkOutput?: (value: unknown) => void,
  ) {
    this.config = approvedModel.parse(config)
    this.model = this.config.model
    this.transport = transport
    this.sleep = sleep
    this.tokenProvider = tokenProvider
    this.beginAttempt = beginAttempt
    this.checkOutput = checkOutput
  }
  async generate<T>(req: ModelRequest<T>): Promise<T> {
    if (!this.config.firstParty && req.sensitivity !== 'normal') {
      throw new ModelPolicyViolationError('A first-party provider is required', {
        model: this.model, sensitivity: req.sensitivity,
      })
    }
    const token = this.tokenProvider?.() ?? (this.config.tokenEnv ? process.env[this.config.tokenEnv] : undefined)
    if (this.config.tokenEnv && !token) throw new ModelFailure('route')
    const schema = schemaOf(req)
    const wireApi = this.config.wireApi ?? (/\/responses\/?$/i.test(this.config.endpoint) ? 'responses' : /\/messages\/?$/i.test(this.config.endpoint) ? 'anthropic' : 'chat')
    const wireSchema = wireApi === 'responses' ? toStrictOpenAiSchema(schema) : schema
    const messages: { role: 'system' | 'user', content: string }[] = [
      { role: 'system', content: req.instructions },
      { role: 'user', content: req.context },
    ]
    let transient = 0
    for (let repair = 0; repair < 2; repair++) {
      const body = wireApi === 'responses'
        ? JSON.stringify({
            model: this.model,
            instructions: req.instructions,
            ...responsesCache(this.config.endpoint, this.model),
            input: messages.filter(m => m.role === 'user').map(m => ({ role: 'user', content: [{ type: 'input_text', text: m.content }] })),
            text: { format: { type: 'json_schema', name: req.schemaName, strict: true, schema: wireSchema } },
          })
        : wireApi === 'anthropic'
          ? JSON.stringify({
              model: this.model,
              max_tokens: 4096,
              system: cachedText(`${req.instructions}\n\nReturn ONLY a valid JSON object matching JSON schema (${req.schemaName}): ${JSON.stringify(schema)}`),
              messages: messages.filter(m => m.role === 'user').map(m => ({ role: 'user', content: m.content })),
            })
          : JSON.stringify({ model: this.model, messages: chatMessages(this.config.endpoint, this.model, messages), response_format: { type: 'json_schema', json_schema: { name: req.schemaName, strict: true, schema } } })
      const headers: Record<string, string> = wireApi === 'anthropic'
        ? {
            'content-type': 'application/json',
            'anthropic-version': '2023-06-01',
            ...(this.config.headers ?? {}),
            ...(token ? { 'x-api-key': token } : {}),
          }
        : {
            'content-type': 'application/json',
            ...(this.config.headers ?? {}),
            ...(token ? { authorization: 'Bearer ' + token } : {}),
          }
      const extSig = req.signal ?? req.abortSignal
      let payload: unknown
      let meter: AttemptMeter | undefined
      let lastStatus: number | undefined
      for (;;) {
        if (extSig?.aborted) {
          throw extSig.reason instanceof Error ? extSig.reason : Object.assign(new Error('Aborted'), { name: 'AbortError' })
        }
        let response: Response | undefined
        let retry = false
        let waitMs: number | undefined
        lastStatus = undefined
        meter = this.beginAttempt?.(body)
        try {
          response = await this.transport(this.config.endpoint, {
            method: 'POST',
            redirect: 'error',
            signal: extSig ? AbortSignal.any([extSig, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000),
            headers,
            body,
          })
          if (response.status === 429 || (response.status >= 500 && response.status <= 599)) {
            lastStatus = response.status
            if (response.status === 429) meter?.markPreInferenceRejected?.()
            waitMs = retryAfterDelayMs(response.status === 429 ? response.headers.get('retry-after') : null, transient)
            await safeCancelBody(response)
            retry = true
          } else if (!response.ok) {
            lastStatus = response.status
            if (response.status >= 400 && response.status < 500) meter?.markPreInferenceRejected?.()
            await safeCancelBody(response)
            throw new ModelFailure('transport', { httpStatus: response.status })
          } else {
            payload = wireApi === 'responses' ? await aggregateSseResponsesBody(response) : await response.json()
          }
        } catch (error) {
          meter?.finish(interrupted(error, extSig) ? 'interrupted' : error instanceof SyntaxError ? 'invalid' : 'failed')
          if (extSig?.aborted) throw error
          if (error instanceof ModelFailure) throw error
          if (error instanceof SyntaxError && response?.ok) break
          if (!(error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name))) throw new ModelFailure('transport')
          retry = true
        }
        if (!retry) break
        meter?.finish('failed')
        if (transient === 2) {
          throw new ModelFailure('transport', {
            ...(lastStatus !== undefined ? { httpStatus: lastStatus } : {}),
            ...(lastStatus === 429 ? { quotaExhausted: true } : {}),
          })
        }
        const ms = waitMs ?? DEFAULT_BACKOFF_MS[transient]!
        transient++
        await abortableSleep(this.sleep, ms, extSig)
      }
      if (payload && typeof payload === 'object' && 'usage' in payload) meter?.wire(payload.usage)
      const extracted = wireApi === 'responses'
        ? readResponsesOutput(payload)
        : wireApi === 'anthropic'
          ? readAnthropicOutput(payload)
          : (() => {
              const e = completion.safeParse(payload)
              return e.success ? e.data.choices[0]!.message : null
            })()
      if (extracted) {
        const check = (value: unknown) => {
          try { this.checkOutput?.(value) } catch {
            meter?.finish('invalid')
            throw new ModelFailure('invalid_output')
          }
        }
        check(extracted)
        meter?.output(extracted.content ?? extracted.refusal ?? '')
        if (extracted.refusal) {
          meter?.finish('failed')
          throw new ModelFailure('refused')
        }
        let parsed: unknown
        try { parsed = JSON.parse(extractJsonText(extracted.content ?? '')) } catch { /* Reject malformed output below. */ }
        const value = req.output.safeParse(parsed)
        if (parsed !== undefined && value.success) {
          check(value.data)
          meter?.finish('ok')
          return value.data
        }
      }
      meter?.finish('invalid')
      messages.push({ role: 'user', content: 'Return one JSON object matching the supplied schema and no surrounding text.' })
    }
    throw new ModelFailure('invalid_output')
  }
}
