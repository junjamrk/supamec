import { ProviderOutput } from './provider-output.ts'
import { ModelFailure, safeCancelBody } from '../structured.ts'
import { environmentKeyFor } from './discovery.ts'
import type { SdkTransportContext } from './sdk-transport.ts'
import type { NormalizedProvider } from './types.ts'

type Destination = Pick<SdkTransportContext, 'providers' | 'options' | 'transport'>

function requestSecret(ctx: Destination, provider: NormalizedProvider): string | undefined {
  const { id, baseUrl, authCommand, envKey } = provider
  if (ctx.providers.get(id) !== provider) throw new ModelFailure('route')
  if (!authCommand && !envKey) return undefined
  let value: string | undefined
  try {
    if (authCommand) value = ctx.options.secretFor?.(id, baseUrl, authCommand.args[0])
    else if (envKey && envKey === environmentKeyFor(id, baseUrl)) value = process.env[envKey]
  } catch {
    throw new ModelFailure('route')
  }
  const key = value?.trim()
  if (!key || !/^[!-~]{1,4096}$/u.test(key)) throw new ModelFailure('route')
  return key
}

// Withhold only the suffix that can still become an echoed key in the next
// frame. In particular, an ordinary SSE frame is delivered immediately.
function rejectEcho(secret: string): TransformStream<Uint8Array, Uint8Array> {
  const key = Buffer.from(secret)
  let prefix = Buffer.alloc(0)
  return new TransformStream({
    transform(chunk, controller) {
      const bytes = prefix.length ? Buffer.concat([prefix, chunk]) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length)
      if (bytes.includes(key)) throw new ModelFailure('invalid_output')
      let start = Math.max(0, bytes.length - key.length + 1)
      for (;;) {
        start = bytes.indexOf(key.readUInt8(0), start)
        if (start < 0) {
          start = bytes.length
          break
        }
        if (bytes.subarray(start).equals(key.subarray(0, bytes.length - start))) break
        start++
      }
      if (start > 0) controller.enqueue(bytes.subarray(0, start))
      prefix = Buffer.from(bytes.subarray(start))
    },
    flush(controller) {
      if (prefix.length) controller.enqueue(prefix)
    },
  })
}

async function safeResponse(response: Response, secret?: string): Promise<Response> {
  if (!response.ok) {
    // Neither the provider's error body nor its status text is safe for the SDK's diagnostics.
    await safeCancelBody(response)
    const retryAfter = response.headers.get('retry-after')
    const headers = retryAfter && !(secret && retryAfter.includes(secret)) ? { 'retry-after': retryAfter } : undefined
    return new Response(null, { status: response.status, headers })
  }
  if (!secret) return response
  const type = response.headers.get('content-type')
  const headers = type && !type.includes(secret) ? { 'content-type': type } : undefined
  return new Response(response.body?.pipeThrough(rejectEcho(secret)), { status: response.status, headers })
}

/** Prepare a single physical attempt. SDK providers and retry loops must not retain this function. */
export function providerAttempt(ctx: Destination, provider: NormalizedProvider) {
  const secret = requestSecret(ctx, provider)
  const send: typeof fetch = async (input, init) => {
    const target = new URL(input instanceof Request ? input.url : String(input))
    const base = new URL(provider.baseUrl)
    const path = base.pathname.replace(/\/+$/u, '') + '/'
    if (target.origin !== base.origin || !target.pathname.startsWith(path) || target.username || target.password ||
      ctx.providers.get(provider.id) !== provider) throw new ModelFailure('route')
    const headers = new Headers(init?.headers)
    for (const header of ['authorization', 'x-api-key', 'api-key', 'cookie', 'proxy-authorization', 'host']) {
      headers.delete(header)
    }
    for (const [key, value] of Object.entries(provider.httpHeaders ?? {})) headers.set(key, value)
    if (secret) {
      if (provider.kind === 'anthropic' || provider.wireApi === 'anthropic') headers.set('x-api-key', secret)
      else headers.set('authorization', `Bearer ${secret}`)
    }
    try {
      const response = await ctx.transport(input, { ...init, redirect: 'error', headers })
      return await safeResponse(response, secret)
    } catch (error) {
      if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        throw new DOMException('Provider request interrupted', error.name)
      }
      throw new ModelFailure('transport')
    }
  }
  return { send, output: secret ? new ProviderOutput(secret) : undefined }
}
