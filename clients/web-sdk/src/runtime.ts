/** Transport for the generated `coreApi`: JSON requests and server-sent event streams over fetch. */
export interface CoreTransportOptions {
  /**
   * Core origin: `http://127.0.0.1:8766` on the Mac, or the remote-access address on the owner's tailnet
   * (e.g. `https://mac.tailnet.ts.net:8767`) from another device.
   */
  readonly baseUrl: string
  /** The owner API token on the Mac; a paired device token (`smd_…`) for the remote-access address. */
  readonly token: string
  readonly fetch?: typeof fetch
}

export type QueryValue = string | number | boolean | undefined

export interface RequestInit {
  readonly query?: Readonly<Record<string, QueryValue>>
  readonly body?: unknown
}

export interface StreamOptions {
  readonly lastEventId?: string
  readonly signal?: AbortSignal
}

export interface CoreEvent<E> {
  readonly id?: string
  readonly event: E
}

export interface CoreTransport {
  json<T>(method: string, path: string, init?: RequestInit): Promise<T>
  events<E extends { type: string }>(method: string, path: string, init?: RequestInit & StreamOptions): AsyncIterable<CoreEvent<E>>
}

/** A non-2xx answer. `body` is the decoded `ApiError` when the Core sent one. */
export class CoreApiError extends Error {
  readonly status: number
  readonly body: unknown
  constructor(status: number, body: unknown) {
    super(typeof body === 'object' && body && 'error' in body ? String(body.error) : `Core returned HTTP ${status}`)
    this.status = status
    this.body = body
  }
}

export function createCoreTransport(options: CoreTransportOptions): CoreTransport {
  const send = options.fetch ?? fetch
  const request = async (method: string, path: string, accept: string, init: RequestInit & StreamOptions = {}) => {
    const url = new URL(path, options.baseUrl)
    for (const [name, value] of Object.entries(init.query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value))
    }
    const headers: Record<string, string> = { Accept: accept, 'X-MEC-Token': options.token, Authorization: `Bearer ${options.token}` }
    if (init.body !== undefined) headers['Content-Type'] = 'application/json'
    if (init.lastEventId) headers['Last-Event-ID'] = init.lastEventId
    const response = await send(url, {
      method,
      headers,
      redirect: 'error',
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    })
    if (!response.ok) throw new CoreApiError(response.status, await response.json().catch(() => undefined))
    return response
  }
  return {
    async json<T>(method: string, path: string, init?: RequestInit): Promise<T> {
      return await (await request(method, path, 'application/json', init)).json() as T
    },
    async *events<E extends { type: string }>(method: string, path: string, init?: RequestInit & StreamOptions) {
      const response = await request(method, path, 'text/event-stream', init)
      if (!response.body) return
      for await (const frame of parseEventStream(response.body)) {
        const data = frame.data === '' ? null : JSON.parse(frame.data) as unknown
        yield { ...(frame.id ? { id: frame.id } : {}), event: { type: frame.name, data } as unknown as E }
      }
    },
  }
}

interface Frame { id?: string, name: string, data: string }

/** Parses `text/event-stream` with the WHATWG dispatch rules. */
export async function* parseEventStream(body: ReadableStream<Uint8Array>): AsyncGenerator<Frame> {
  const decoder = new TextDecoder()
  let buffer = ''
  let id: string | undefined
  let name = 'message'
  let data: string[] = []
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const raw of lines) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (line === '') {
        if (data.length > 0) yield { ...(id ? { id } : {}), name, data: data.join('\n') }
        name = 'message'
        data = []
        continue
      }
      if (line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon < 0 ? line : line.slice(0, colon)
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /u, '')
      if (field === 'event') name = value
      else if (field === 'id') id = value
      else if (field === 'data') data.push(value)
    }
  }
}
