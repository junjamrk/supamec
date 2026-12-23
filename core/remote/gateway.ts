import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { legacyHeaderPrefix } from '../bootstrap/legacy-compat.ts'
import type { RemoteDevice } from './devices.ts'
import { remoteRouteAllowed } from './route-policy.ts'
import { serveStatic, type StaticSite } from './static-site.ts'

/**
 * The remote-access listener. It runs on its own loopback port, which `tailscale serve` publishes on
 * the tailnet. Nothing about a request here is trusted because of where it came from: the loopback
 * peer is just Tailscale's proxy. Every API request needs a paired device token; the device's route
 * policy is checked; then the request is handed to the normal API as the owner, with the device's
 * credentials and every forwarded or identity header removed. The mobile companion's static files
 * are the one exception: they carry no data, so a phone can open `/mobile` before it holds a token.
 */

export type RemoteDispatch = (req: IncomingMessage, res: ServerResponse) => void

export interface RemoteGatewayOptions {
  port: number
  allowedOrigins: readonly string[]
  authenticate: (token: string, nowMs: number, login: string | null) => RemoteDevice | null
  ownerToken: string
  dispatch: RemoteDispatch
  nowMs: () => number
  /** Static files served without a token (the mobile companion). */
  site?: StaticSite | null
  /** This listener's own public origin; the companion's same-origin requests carry it. */
  selfOrigin?: () => string | null
}

const REMOTE_DEVICE = Symbol('supamec.remoteDevice')
type MarkedRequest = IncomingMessage & { [REMOTE_DEVICE]?: string }

/** The paired device a request arrived from, or null for local requests. */
export function remoteDeviceOf(req: IncomingMessage): string | null {
  return (req as MarkedRequest)[REMOTE_DEVICE] ?? null
}

const ALLOWED_HEADERS = 'authorization, x-mec-token, content-type, accept, last-event-id, cache-control'
const ALLOWED_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS'
const STRIPPED_PREFIXES = ['x-mec-', legacyHeaderPrefix, 'tailscale-', 'x-forwarded-', 'sec-fetch-']
const STRIPPED_HEADERS = ['authorization', 'cookie', 'origin', 'referer', 'forwarded', 'x-real-ip']

/** Failed sign-ins: per client and in total, so guessing tokens stalls quickly. */
class FailureLimiter {
  private readonly perKey = new Map<string, { failures: number[], blockedUntil: number }>()
  private globalFailures: number[] = []
  private globalBlockedUntil = 0

  retryAfterMs(key: string, nowMs: number): number {
    const entry = this.perKey.get(key)
    return Math.max(0, (entry?.blockedUntil ?? 0) - nowMs, this.globalBlockedUntil - nowMs)
  }

  fail(key: string, nowMs: number): void {
    const entry = this.perKey.get(key) ?? { failures: [], blockedUntil: 0 }
    entry.failures = [...entry.failures.filter(t => nowMs - t < 60_000), nowMs]
    if (entry.failures.length >= 5) entry.blockedUntil = nowMs + 5 * 60_000
    this.perKey.delete(key)
    this.perKey.set(key, entry)
    if (this.perKey.size > 1000) this.perKey.delete(this.perKey.keys().next().value!)
    this.globalFailures = [...this.globalFailures.filter(t => nowMs - t < 60_000), nowMs]
    if (this.globalFailures.length >= 30) this.globalBlockedUntil = nowMs + 60_000
  }

  succeed(key: string): void {
    this.perKey.delete(key)
  }
}

function header(req: IncomingMessage, name: string): string | null {
  const value = req.headers[name]
  const first = Array.isArray(value) ? value[0] : value
  return typeof first === 'string' && first.trim() ? first.trim() : null
}

function presentedToken(req: IncomingMessage): string | null {
  const auth = header(req, 'authorization')
  if (auth && /^bearer\s+/iu.test(auth)) return auth.replace(/^bearer\s+/iu, '').trim() || null
  return header(req, 'x-mec-token')
}

function refuse(res: ServerResponse, status: number, error: string, code: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra })
  res.end(JSON.stringify({ error, code }))
}

export class RemoteGateway {
  private readonly opts: RemoteGatewayOptions
  private readonly limiter = new FailureLimiter()
  private server: Server | null = null

  constructor(opts: RemoteGatewayOptions) {
    this.opts = opts
  }

  get listening(): boolean {
    return this.server?.listening ?? false
  }

  async listen(): Promise<number> {
    if (this.server?.listening) return this.boundPort()
    const server = createServer((req, res) => this.handle(req, res))
    server.headersTimeout = 15_000
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => { server.off('listening', ready); reject(error) }
      const ready = () => { server.off('error', failed); resolve() }
      server.once('error', failed).once('listening', ready).listen(this.opts.port, '127.0.0.1')
    })
    this.server = server
    return this.boundPort()
  }

  async close(): Promise<void> {
    const server = this.server
    this.server = null
    if (!server?.listening) return
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }

  private boundPort(): number {
    const address = this.server?.address()
    if (!address || typeof address === 'string') throw new Error('Remote access listener has no address')
    return address.port
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const method = (req.method ?? 'GET').toUpperCase()
    let pathname: string
    try {
      pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    } catch {
      return refuse(res, 400, 'Invalid path', 'invalid_path')
    }
    if (!pathname.startsWith('/api/')) {
      if (this.opts.site && serveStatic(req, res, this.opts.site, pathname)) return
      return refuse(res, 404, 'Not found', 'not_found')
    }
    const origin = header(req, 'origin')
    if (origin && origin !== this.opts.selfOrigin?.()) {
      if (!this.opts.allowedOrigins.includes(origin)) return refuse(res, 403, 'Origin not allowed', 'origin_not_allowed')
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Vary', 'Origin')
      if (method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Methods': ALLOWED_METHODS,
          'Access-Control-Allow-Headers': ALLOWED_HEADERS,
          'Access-Control-Max-Age': '600',
        })
        res.end()
        return
      }
    }
    const nowMs = this.opts.nowMs()
    const client = header(req, 'x-forwarded-for')?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown'
    const wait = this.limiter.retryAfterMs(client, nowMs)
    if (wait > 0) return refuse(res, 429, 'Too many failed sign-ins', 'rate_limited', { 'Retry-After': String(Math.ceil(wait / 1000)) })
    const token = presentedToken(req)
    const device = token ? this.opts.authenticate(token, nowMs, header(req, 'tailscale-user-login')) : null
    if (!device) {
      this.limiter.fail(client, nowMs)
      return refuse(res, 401, 'Device token required', 'device_token_required')
    }
    this.limiter.succeed(client)
    let path: string[]
    try {
      path = pathname.split('/').map(decodeURIComponent)
    } catch {
      return refuse(res, 400, 'Invalid path', 'invalid_path')
    }
    if (!remoteRouteAllowed(method, path)) return refuse(res, 403, 'Not available from a paired device', 'remote_forbidden')

    for (const name of Object.keys(req.headers)) {
      const lower = name.toLowerCase()
      if (STRIPPED_HEADERS.includes(lower) || STRIPPED_PREFIXES.some(prefix => lower.startsWith(prefix))) delete req.headers[name]
    }
    req.headers.host = `127.0.0.1:${req.socket.localPort}`
    req.headers.authorization = `Bearer ${this.opts.ownerToken}`
    req.headers['x-mec-token'] = this.opts.ownerToken
    ;(req as MarkedRequest)[REMOTE_DEVICE] = device.deviceId
    this.opts.dispatch(req, res)
  }
}
