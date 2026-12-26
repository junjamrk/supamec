import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { serveStatic, webSite } from '../../core/remote/static-site.ts'
import { coreTarget, proxyToCore } from './core-proxy.ts'

/**
 * SupaMec web client for the owner's own Mac: static files plus a same-origin proxy to Core.
 * It holds no state of its own; every read and action is a Core API call. Loopback only.
 *
 *   npm run web:dev            → http://127.0.0.1:5178   (desk)
 *                                http://127.0.0.1:5178/mobile (mobile companion preview)
 *
 * Environment: SUPAMEC_WEB_PORT (5178), SUPAMEC_CORE_URL (http://127.0.0.1:8766),
 * MEC_CORE_TOKEN or MEC_STATE_DIR (token file `<state>/api-token`, default ~/.mec).
 */

const port = Number(process.env.SUPAMEC_WEB_PORT ?? 5178)
const core = coreTarget()
const site = webSite()
// srcdoc inherits its parent's CSP. Only this opaque, local proxy can host inline app scripts.
const sandbox = readFileSync(new URL('./public/app-sandbox.html', import.meta.url))
const sandboxPolicy = [
  "sandbox allow-scripts", "frame-ancestors 'self'", "default-src 'none'", "frame-src 'none'",
  "script-src 'unsafe-inline' data:", "style-src 'unsafe-inline'", "connect-src 'none'", "form-action 'none'",
  "base-uri 'none'", "object-src 'none'", "worker-src 'none'",
].join('; ')

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

/** Only pages this server served may call it: no other site, no DNS-rebound host name. */
function sameOrigin(req: IncomingMessage): boolean {
  const host = req.headers.host ?? ''
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false
  const origin = req.headers.origin
  if (origin !== undefined && origin !== `http://${host}`) return false
  return req.headers['sec-fetch-site'] !== 'cross-site'
}

const server = createServer((req, res) => {
  if (!sameOrigin(req)) return json(res, 403, { error: 'Forbidden origin' })
  let pathname: string
  try {
    pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
  } catch {
    return json(res, 400, { error: 'Invalid path' })
  }
  if (pathname === '/app-sandbox.html' && (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      'Content-Security-Policy': sandboxPolicy, 'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff', 'X-DNS-Prefetch-Control': 'off',
    })
    return res.end(req.method === 'HEAD' ? undefined : sandbox)
  }
  if (pathname.startsWith('/core/api/')) {
    const search = new URL(req.url ?? '/', 'http://127.0.0.1').search
    return proxyToCore(req, res, core, pathname.slice('/core'.length) + search)
  }
  if (serveStatic(req, res, site, pathname)) return
  json(res, 404, { error: 'Not found' })
})

server.listen(port, '127.0.0.1', () => {
  console.log(JSON.stringify({ ready: true, web: `http://127.0.0.1:${port}`, mobile: `http://127.0.0.1:${port}/mobile`, core: core.url.origin }))
})
