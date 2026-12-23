import { readFileSync } from 'node:fs'
import { request, type IncomingMessage, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * Same-origin proxy from the browser to the local Core: `/core/api/...` → `<core>/api/...`. The owner
 * token is added here, never sent to the page, and never logged. Core must be on loopback.
 */

export interface CoreTarget {
  readonly url: URL
  /** Reads the owner token at request time, so a Core started after this server still works. */
  readonly token: () => string | null
}

export function coreTarget(env: NodeJS.ProcessEnv = process.env): CoreTarget {
  const url = new URL(env.SUPAMEC_CORE_URL?.trim() || 'http://127.0.0.1:8766')
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname)) {
    throw new Error('SUPAMEC_CORE_URL must be a loopback http:// origin')
  }
  const stateDir = env.MEC_STATE_DIR?.trim() || join(homedir(), '.mec')
  const tokenFile = resolve(stateDir.replace(/^~(?=$|\/)/u, homedir()), 'api-token')
  const token = () => {
    const fromEnv = env.MEC_CORE_TOKEN?.trim()
    if (fromEnv) return fromEnv
    try {
      return readFileSync(tokenFile, 'utf8').trim() || null
    } catch {
      return null
    }
  }
  return { url, token }
}

/** Request headers worth forwarding; everything else (cookies, credentials, origin) stays behind. */
const FORWARDED_REQUEST = ['accept', 'content-type', 'content-length', 'last-event-id', 'idempotency-key', 'if-match', 'cache-control']
const FORWARDED_RESPONSE = ['content-type', 'cache-control', 'etag', 'retry-after', 'x-mec-request-id', 'x-mec-brain-fallback']

export function proxyToCore(req: IncomingMessage, res: ServerResponse, target: CoreTarget, corePath: string): void {
  const token = target.token()
  if (!token) {
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({ error: 'Core token not found. Start Core (npm start) or set MEC_CORE_TOKEN.', code: 'core_token_missing' }))
    return
  }
  const headers: Record<string, string> = {
    host: target.url.host,
    'x-mec-token': token,
    authorization: `Bearer ${token}`,
  }
  for (const name of FORWARDED_REQUEST) {
    const value = req.headers[name]
    if (typeof value === 'string') headers[name] = value
  }
  const upstream = request(new URL(corePath, target.url), { method: req.method, headers }, upRes => {
    const out: Record<string, string> = { 'X-Content-Type-Options': 'nosniff' }
    for (const name of FORWARDED_RESPONSE) {
      const value = upRes.headers[name]
      if (typeof value === 'string') out[name] = value
    }
    res.writeHead(upRes.statusCode ?? 502, out)
    upRes.pipe(res)
  })
  upstream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ error: `Core is not reachable at ${target.url.origin}`, code: 'core_unreachable' }))
    } else {
      res.destroy()
    }
  })
  res.on('close', () => upstream.destroy())
  req.pipe(upstream)
}
