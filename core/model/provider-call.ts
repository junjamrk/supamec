import { checkProviderOutput } from './router/provider-output.ts'
import { z } from 'zod'
import { cachedText, cacheMessages, chatMessages, responsesCache } from './prompt-cache.ts'
import { ConnectionError, modelId, type ConnectionView } from './connection-types.ts'
import { interrupted, meterTicket } from './router/accounting.ts'
import { providerPricing } from './router/pricing.ts'
import type { UsageContext, UsageLedger } from './usage.ts'

const listResponse = z.object({
  data: z.array(z.object({ id: z.string() })).max(8192),
  capabilities: z.object({ decisions: z.boolean().optional(), systemone: z.boolean().optional() }).optional(),
})
const rawReceipt = z.object({ usage: z.unknown().optional() })

export function authHeaders(wire: ConnectionView['wireApi'], secret?: string): Record<string, string> {
  if (wire === 'anthropic') {
    return { 'anthropic-version': '2023-06-01', ...(secret && { 'x-api-key': secret }) }
  }
  return secret ? { authorization: 'Bearer ' + secret } : {}
}

async function boundedJson(response: Response, secret?: string): Promise<unknown> {
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    const rejected = response.status === 401 || response.status === 403
    throw new ConnectionError(rejected ? 'key_rejected' : 'provider_unreachable', rejected ? 400 : 502)
  }
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 2_097_152) {
        await reader.cancel()
        throw new ConnectionError('provider_invalid', 502)
      }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  const raw = Buffer.concat(chunks).toString('utf8')
  const json: unknown = JSON.parse(raw)
  if (secret) checkProviderOutput(secret, json)
  return json
}

export async function fetchProviderModels(baseUrl: string, wire: ConnectionView['wireApi'], secret?: string) {
  try {
    const response = await fetch(baseUrl + '/models', {
      redirect: 'error', headers: authHeaders(wire, secret), signal: AbortSignal.timeout(10_000),
    })
    const info = listResponse.parse(await boundedJson(response, secret))
    const models = [...new Set(info.data.map(item => item.id).filter(id =>
      modelId.safeParse(id).success && (!secret || !id.includes(secret))))].slice(0, 4096)
    const decision = info.capabilities?.systemone ? 'systemone' : info.capabilities?.decisions ? 'openai' : undefined
    return { models, decision }
  } catch (error) {
    if (error instanceof ConnectionError) throw error
    throw new ConnectionError('provider_unreachable', 502)
  }
}

type Operation = 'chat/completions' | 'messages' | 'responses' | 'decisions' | 'systemone'
interface Call<T> {
  provider: ConnectionView
  model: string
  operation: Operation
  body: Record<string, unknown>
  secret?: string
  context: UsageContext
  ledger: UsageLedger
  signal?: AbortSignal
  started?: (id: string) => void
  outputBound?: number
  decode: (payload: unknown) => T
}

export function providerRequest(body: Record<string, unknown>, model: string, maxOutput = 4096) {
  const encoded = JSON.stringify({ ...body, model })
  return { encoded, bound: Buffer.byteLength(encoded) + maxOutput + 128 }
}

/** One physical attempt, no SDK registry, implicit tool use, redirects, fallback or transport retries. */
export async function callProvider<T>(request: Call<T>): Promise<T> {
  const { provider, model, operation, context, ledger, secret, signal } = request
  const { encoded: body, bound } = providerRequest(request.body, model, request.outputBound)
  signal?.throwIfAborted()
  const headers = { 'content-type': 'application/json', ...authHeaders(provider.wireApi, secret) }
  const ticket = ledger.begin({
    bound,
    provider: provider.id, model, sourceKind: provider.local ? 'local' : 'metered', context,
  })
  request.started?.(ticket.id)
  const meter = meterTicket(ticket, body, providerPricing(provider))
  let received = false
  try {
    const timeout = AbortSignal.timeout(30_000)
    const response = await fetch(provider.baseUrl + '/' + operation, {
      method: 'POST', redirect: 'error', headers, body, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    const raw = await boundedJson(response, secret)
    received = true
    meter.wire(rawReceipt.parse(raw).usage)
    meter.output(JSON.stringify(raw))
    const result = request.decode(raw)
    if (secret) checkProviderOutput(secret, result)
    meter.finish('ok')
    return result
  } catch (error) {
    meter.finish(interrupted(error, signal) ? 'interrupted' : received ? 'invalid' : 'failed')
    throw new ConnectionError(received ? 'provider_invalid' : 'provider_unreachable', 502)
  }
}

const chat = z.object({ choices: z.array(z.object({ message: z.object({ content: z.string().min(1) }) })).min(1) })
const textBlock = z.object({ type: z.string(), text: z.string().optional() })
const anthropic = z.object({ content: z.array(textBlock) })
const responses = z.object({
  output_text: z.string().optional(), output: z.array(z.object({ content: z.array(textBlock).optional() })).optional(),
})

export function compactPrompt(
  { wireApi: wire, baseUrl }: Pick<ConnectionView, 'wireApi' | 'baseUrl'>, model: string,
  { prompt, instruction, prefixLength }: { prompt: string; instruction: string; prefixLength?: number }, tokens: number,
) {
  const messages = [{ role: 'user', content: prompt }]
  if (wire === 'anthropic') {
    return { operation: 'messages' as const, body: { system: cachedText(instruction), messages: cacheMessages(messages, prefixLength), max_tokens: tokens } }
  }
  if (wire === 'responses') {
    return { operation: 'responses' as const, body: { instructions: instruction, ...responsesCache(baseUrl, model), input: messages, max_output_tokens: tokens, store: false } }
  }
  return {
    operation: 'chat/completions' as const,
    body: { messages: chatMessages(baseUrl, model, [{ role: 'system', content: instruction }, ...messages], prefixLength), max_tokens: tokens },
  }
}

export function compactText(wire: ConnectionView['wireApi'], raw: unknown): string {
  let text: string | undefined
  if (wire === 'anthropic') text = anthropic.parse(raw).content.find(part => part.type === 'text')?.text
  else if (wire === 'responses') {
    const parsed = responses.parse(raw)
    text = parsed.output_text ?? parsed.output?.flatMap(item => item.content ?? []).find(part => part.type === 'output_text')?.text
  } else text = chat.parse(raw).choices[0]?.message.content
  if (!text?.trim()) throw new ConnectionError('provider_invalid', 502)
  return text.trim()
}
