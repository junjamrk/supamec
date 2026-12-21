/**
 * PROTOTYPE server: throwaway, not production.
 *
 * Serves the real web client (`../public`, untouched on disk) with three substitutions, so a redesign
 * can be judged inside the real shell with its animations, sprites and canvas, without a running Core:
 *   /data/desk-api.js   the client's single data seam, replaced by demo data (fixture-desk-api.js)
 *   /app.js             the real file plus a hook that lets the overlay wrap its render functions
 *   /proto/*            the redesign overlay in this folder (sessions.js, sessions.css, fixture.json)
 *
 *   node clients/supamec-web/prototype/server.ts      then open http://127.0.0.1:5179/
 */
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const ROOT = resolve(HERE, '../../..')
const PUBLIC = join(ROOT, 'clients/supamec-web/public')
const ASSETS = join(ROOT, 'clients/supamec-mac/Resources/assets')
const BRAND = join(ROOT, 'resources/brand')
const port = Number(process.env.SUPAMEC_PROTO_PORT ?? 5179)

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.gif': 'image/gif', '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf', '.woff2': 'font/woff2',
}

/** Appended to app.js at serve time. It runs in that module's scope, so it can rebind its render functions. */
const HOOK = `
;// PROTOTYPE hook, added by clients/supamec-web/prototype/server.ts (not in the real file)
import('/proto/sessions.js').then((m) => m.install({
  ui, $, esc, t, tx, isEn, avatarHtml, roomAvatar, rtCtrl, meCtrl, renderLivingAssistantAvatar,
  renderAll: () => renderAll(),
  original: { renderSidebar, renderStage },
  replace: { renderSidebar: (fn) => { renderSidebar = fn }, renderStage: (fn) => { renderStage = fn } },
})).catch((err) => console.error('prototype overlay failed', err))
`

function text(res: ServerResponse, type: string, body: string) {
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' })
  res.end(body)
}

function file(res: ServerResponse, dir: string, rel: string): boolean {
  const path = resolve(dir, '.' + rel)
  if (path !== dir && !path.startsWith(dir + sep)) return false
  if (!existsSync(path) || !statSync(path).isFile()) return false
  res.writeHead(200, { 'Content-Type': TYPES[extname(path)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' })
  createReadStream(path).pipe(res)
  return true
}

createServer((req, res) => {
  const { pathname } = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (pathname === '/') {
    const html = readFileSync(join(PUBLIC, 'index.html'), 'utf8')
    return text(res, TYPES['.html']!, html.replace('</head>', '  <link rel="stylesheet" href="/proto/sessions.css" />\n</head>'))
  }
  if (pathname === '/app.js') return text(res, TYPES['.js']!, readFileSync(join(PUBLIC, 'app.js'), 'utf8') + HOOK)
  const served =
    pathname === '/data/desk-api.js' ? file(res, HERE, '/fixture-desk-api.js')
    : pathname.startsWith('/proto/') ? file(res, HERE, pathname.slice('/proto'.length))
    : pathname === '/logo.svg' ? file(res, BRAND, '/logo.svg')
    : pathname.startsWith('/assets/') ? file(res, ASSETS, pathname.slice('/assets'.length))
    : pathname.startsWith('/sprites/') ? file(res, join(BRAND, 'sprites'), pathname.slice('/sprites'.length))
    : pathname.startsWith('/brand/') ? file(res, BRAND, pathname.slice('/brand'.length))
    : file(res, PUBLIC, pathname)
  if (!served) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found') }
}).listen(port, '127.0.0.1', () => {
  console.log(JSON.stringify({ ready: true, prototype: `http://127.0.0.1:${port}/` }))
})
