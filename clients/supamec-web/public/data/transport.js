/**
 * Browser transport to the SupaMec Core API. Same wire contract as clients/web-sdk (runtime.ts), in
 * plain JS so the page needs no build step:
 *   - on the Mac, the web server proxies `/core/api/*` and adds the owner token itself;
 *   - on a phone, the page is served by the remote-access listener and calls `/api/*` on the same
 *     origin with the paired device token (`smd_…`) it was given in the QR link's `#token=` fragment.
 * Paths are always Core paths (`/api/...`); see core/api/openapi.json for every route.
 */

const DEVICE_TOKEN_KEY = 'supamec.mobile.deviceToken.v1'
const DEVICE_TOKEN = /^smd_[A-Za-z0-9_-]{40,}$/

export class CoreError extends Error {
  constructor(status, body) {
    super(body && typeof body === 'object' && 'error' in body ? String(body.error) : `Core returned HTTP ${status}`)
    this.status = status
    this.body = body
  }
}

/** Reads `#token=` once, keeps it on this device, and removes it from the address bar and history. */
export function captureDeviceToken() {
  const fragment = new URLSearchParams(location.hash.slice(1))
  const offered = fragment.get('token')
  if (fragment.has('token')) {
    if (offered && DEVICE_TOKEN.test(offered)) {
      try { localStorage.setItem(DEVICE_TOKEN_KEY, offered) } catch {}
    }
    fragment.delete('token')
    const rest = fragment.toString()
    history.replaceState(null, '', location.pathname + location.search + (rest ? `#${rest}` : ''))
  }
  try { return localStorage.getItem(DEVICE_TOKEN_KEY) } catch { return null }
}

export function forgetDeviceToken() {
  try { localStorage.removeItem(DEVICE_TOKEN_KEY) } catch {}
}

/**
 * `local`: served by the Mac's web server (proxy adds the owner token).
 * `remote`: served by the remote-access listener; needs the device token.
 */
export async function detectConnection() {
  const deviceToken = captureDeviceToken()
  try {
    const probe = await fetch('/core/api/health', { cache: 'no-store', redirect: 'error' })
    // The Mac web server proxies `/core/*`; the remote-access listener has no such path and answers 404.
    if (probe.status !== 404) return { mode: 'local', base: '/core', token: null }
  } catch {}
  return { mode: 'remote', base: '', token: deviceToken }
}

/** Safari has no async iteration on ReadableStream; read with a reader everywhere. */
async function* chunks(body) {
  const reader = body.getReader()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      yield value
    }
  } finally {
    reader.releaseLock()
  }
}

/** WHATWG event-stream parsing, as in clients/web-sdk `parseEventStream`. */
async function* frames(body) {
  const decoder = new TextDecoder()
  let buffer = ''
  let name = 'message'
  let data = []
  for await (const chunk of chunks(body)) {
    buffer += decoder.decode(chunk, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const raw of lines) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (line === '') {
        if (data.length) yield { name, data: data.join('\n') }
        name = 'message'
        data = []
        continue
      }
      if (line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon < 0 ? line : line.slice(0, colon)
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
      if (field === 'event') name = value
      else if (field === 'data') data.push(value)
    }
  }
}

export function createCore({ base, token }) {
  const headers = (accept, hasBody) => {
    const out = { Accept: accept }
    if (token) {
      out.Authorization = `Bearer ${token}`
      out['X-MEC-Token'] = token
    }
    if (hasBody) out['Content-Type'] = 'application/json'
    return out
  }
  const url = (path, query) => {
    const params = new URLSearchParams()
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null) params.set(k, String(v))
    const qs = params.toString()
    return `${base}${path}${qs ? `?${qs}` : ''}`
  }
  const send = async (method, path, { query, body, signal, accept = 'application/json' } = {}) => {
    const response = await fetch(url(path, query), {
      method,
      headers: headers(accept, body !== undefined),
      cache: 'no-store',
      redirect: 'error',
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    })
    if (!response.ok) throw new CoreError(response.status, await response.json().catch(() => undefined))
    return response
  }
  const json = async (method, path, init) => {
    const response = await send(method, path, init)
    return response.status === 204 ? null : response.json()
  }
  return {
    get: (path, query) => json('GET', path, { query }),
    post: (path, body = {}, query) => json('POST', path, { body, query }),
    put: (path, body = {}) => json('PUT', path, { body }),
    patch: (path, body = {}) => json('PATCH', path, { body }),
    del: path => json('DELETE', path),
    /** Calls `onEvent({ type, data })` per frame until the stream ends or `signal` aborts. */
    async stream(method, path, { body, query, signal, onEvent, onOpen }) {
      const response = await send(method, path, { body, query, signal, accept: 'text/event-stream' })
      if (!response.body) return
      onOpen?.()
      for await (const frame of frames(response.body)) {
        let data = null
        try { data = frame.data === '' ? null : JSON.parse(frame.data) } catch { data = frame.data }
        onEvent({ type: frame.name, data })
      }
    },
  }
}

/**
 * Keeps one `/api/events` subscription open and calls `onChange` (debounced) on every frame.
 * `onState(live)` reports whether the stream is connected.
 */
export function watchCoreEvents(core, onChange, { debounceMs = 700, onState = () => {} } = {}) {
  let controller = null
  let timer = null
  let retry = 1000
  let stopped = false
  const fire = () => {
    clearTimeout(timer)
    timer = setTimeout(onChange, debounceMs)
  }
  const open = async () => {
    if (stopped || document.hidden) return
    controller = new AbortController()
    try {
      await core.stream('GET', '/api/events', {
        signal: controller.signal, onOpen: () => { retry = 1000; onState(true) }, onEvent: fire,
      })
    } catch {}
    onState(false)
    controller = null
    if (!stopped && !document.hidden) setTimeout(open, (retry = Math.min(retry * 2, 30000)))
  }
  const close = () => { controller?.abort(); controller = null }
  document.addEventListener('visibilitychange', () => (document.hidden ? close() : (controller || open(), onChange())))
  window.addEventListener('pagehide', close)
  void open()
  return () => { stopped = true; close(); clearTimeout(timer) }
}
