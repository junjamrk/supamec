// Serves one side of the step-2 visual comparison with a frozen clock and no animation.
//   --prototype                     the approved prototype at SUPAMEC_PROTO_PORT (default 5179)
//   --web=<url> [--record=<file>]   a running demo Web server (demo.mjs); --record keeps every Core GET response it served
//   (default)                       the real public/ files over the parity Core in parity-core.mjs (PARITY_LANG=en for
//                                   the demo's English content); every response is
//                                   parsed with Core's own route contract at startup, so a shape change fails loudly
import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { serveStatic, webSite } from '../../core/remote/static-site.ts'

const port = Number(process.env.VISUAL_PORT ?? 5181)
const option = name => process.argv.find(arg => arg.startsWith('--' + name + '='))?.slice(name.length + 3)
const prototype = process.argv.includes('--prototype')
const demoWeb = option('web')
const record = option('record')
const reference = 'http://127.0.0.1:' + Number(process.env.SUPAMEC_PROTO_PORT ?? 5179)
const freeze = `
<style>
  *, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }
  #sx-switcher { display: none !important }
</style>
<script>
  const fixed = 1797445767563
  window.Date = class extends Date {
    constructor(...args) { super(...(args.length ? args : [fixed])) }
    static now() { return fixed }
  }
  window.setInterval = () => 0
</script>`

const site = webSite()
const parity = !prototype && !demoWeb ? await loadParityCore() : null
const seed = parity ? await localSeed() : ''
const recorded = {}

async function localSeed() {
  const { localState } = await import('./parity-core.mjs')
  const [key, value] = [JSON.stringify(localState.key), JSON.stringify(JSON.stringify(localState.value))]
  return `<script>if (!localStorage.getItem(${key})) localStorage.setItem(${key}, ${value})</script>`
}

async function loadParityCore() {
  const { discover } = await import('../api-contract/discover.ts')
  const { parityResponses } = await import('./parity-core.mjs')
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const routes = (await discover(root)).routes.filter(({ route }) => route.spec.method === 'GET')
  // A literal route wins over a templated one (`/api/routines/results` before `/api/routines/{id}`).
  const holes = route => route.spec.path.split('{').length
  const match = path => routes.filter(({ route }) => new RegExp('^' + route.spec.path.replace(/\{[^}]+\}/g, '[^/]+') + '$').test(path))
    .sort((a, b) => holes(a.route) - holes(b.route))[0]
  const responses = new Map()
  for (const [key, body] of Object.entries(parityResponses(process.env.PARITY_LANG))) {
    const path = key.split('?')[0]
    const found = match(path)
    if (!found) throw Error('No Core route serves ' + key)
    const parsed = found.route.spec.response?.safeParse(body)
    if (parsed && !parsed.success) throw Error(key + ' does not match ' + found.operationId + ': ' + parsed.error.message.slice(0, 800))
    responses.set(key, body)
  }
  return responses
}

createServer(async (req, res) => {
  const send = (type, body, status = 200) => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' })
    res.end(body)
  }
  try {
    if (req.headers.host !== '127.0.0.1:' + port) return send('text/plain', 'Forbidden', 403)
    const url = new URL(req.url, 'http://127.0.0.1')
    if (demoWeb) {
      if (url.pathname === '/' && req.method === 'GET') {
        return send('text/html; charset=utf-8', (await (await fetch(demoWeb)).text()).replace('</head>', freeze + '</head>'))
      }
      const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(await Array.fromAsync(req))
      const headers = { ...req.headers, host: new URL(demoWeb).host, origin: demoWeb }
      if (req.headers.referer) headers.referer = demoWeb + new URL(req.headers.referer).pathname
      const abort = new AbortController()
      res.once('close', () => abort.abort())
      const response = await fetch(demoWeb + url.pathname + url.search, { method: req.method, headers, body, redirect: 'manual', signal: abort.signal })
      res.writeHead(response.status, Object.fromEntries([...response.headers].filter(([key]) => !['content-encoding', 'content-length', 'transfer-encoding'].includes(key))))
      const keep = record && req.method === 'GET' && url.pathname.startsWith('/core/api/') && url.pathname !== '/core/api/events' && response.ok
      const chunks = []
      if (response.body) for await (const chunk of response.body) {
        res.write(chunk)
        if (keep) chunks.push(chunk)
      }
      if (keep) {
        recorded[url.pathname.slice('/core'.length) + url.search] = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        writeFileSync(record, JSON.stringify(recorded, null, 1))
      }
      return res.end()
    }
    // The only write the comparison answers: an undo card's visibility pulse returns the stored card unchanged.
    const pulse = parity && req.method === 'POST' && /^\/core\/api\/sessions\/[^/]+\/deliveries\/[^/]+\/decision$/.exec(url.pathname)
    if (pulse) {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString('utf8') || '{}')
      const detail = parity.get(url.pathname.slice('/core'.length).replace(/\/deliveries\/.*$/, ''))
      if (body.decision === 'visible' && detail?.delivery) return send('application/json', JSON.stringify(detail.delivery))
    }
    if (req.method !== 'GET') return send('application/json', '{"error":"The visual comparison is read-only"}', 405)
    if (url.pathname === '/') {
      const html = prototype ? await (await fetch(reference)).text() : readFileSync(site.pages.get('/'), 'utf8')
      return send('text/html; charset=utf-8', html.replace('</head>', freeze + seed + '</head>'))
    }
    if (prototype) {
      const response = await fetch(reference + url.pathname + url.search, { redirect: 'error' })
      return send(response.headers.get('content-type') ?? 'text/plain', Buffer.from(await response.arrayBuffer()), response.status)
    }
    if (url.pathname === '/core/api/health') return send('application/json', '{"ok":true}')
    if (url.pathname === '/core/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(': connected\n\n')
      return
    }
    if (url.pathname.startsWith('/core/api/')) {
      const key = url.pathname.slice('/core'.length) + url.search
      const body = parity.get(key) ?? parity.get(key.split('?')[0])
      return body === undefined ? send('application/json', '{"error":"Not in the parity Core"}', 404) : send('application/json', JSON.stringify(body))
    }
    if (!serveStatic(req, res, site, url.pathname)) send('text/plain', 'Not found', 404)
  } catch (error) {
    if (res.headersSent) res.destroy()
    else send('text/plain', String(error), 500)
  }
}).listen(port, '127.0.0.1', () => process.stdout.write('http://127.0.0.1:' + port + '/\n'))
