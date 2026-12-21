// Real browser transport, same-origin proxy, isolated Core and a loopback-only models endpoint.
// This uses inspect only. No saved credential, system keychain, browser profile or external network.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { proxyToCore } from '../../clients/supamec-web/core-proxy.ts'
import { createCore } from '../../clients/supamec-web/public/data/transport.js'
import { isolate } from './core.mjs'
import { leakCheck } from './scan.mjs'

async function checkProxy() {
  assert.equal(process.env.MEC_NETWORK_DISABLED, '1', 'Use the isolated fixture runner')
  const secret = randomBytes(32).toString('hex')
  const scan = leakCheck([secret])
  const logs = []
  const { stdout, stderr } = process
  const writeOut = stdout.write, writeErr = stderr.write
  const original = globalThis.fetch
  const capture = (chunk, encoding, callback) => {
    logs.push(Buffer.from(chunk))
    const done = typeof encoding === 'function' ? encoding : callback
    if (done) queueMicrotask(done)
    return true
  }

  // Capture before issuing the first request. Even a failing assertion must not print request data.
  stdout.write = stderr.write = capture
  let stage = 'startup', passed = false
  let target, core, count, afterStop
  const statuses = []
  const requests = []
  const proxy = createServer((req, res) => {
    scan.clean(req.url)
    scan.clean(JSON.stringify(req.headers))
    if (!target || req.url !== '/core/api/models/connections/inspect') return res.writeHead(404).end()
    proxyToCore(req, res, target, req.url.slice('/core'.length))
  })
  const provider = createServer((req, res) => {
    scan.clean(req.url)
    requests.push([req.method, req.url])
    if (req.method !== 'GET' || req.headers.authorization !== 'Bearer ' + secret) return res.writeHead(401).end()
    if (req.url === '/v1/models') {
      scan.ps()
      return res.end('{"data":[{"id":"fixture-a"}]}')
    }
    if (req.url === '/bad/models') return res.writeHead(400).end(JSON.stringify({ error: secret }))
    if (req.url === '/echo/models') return res.end(JSON.stringify({ data: [{ id: secret }] }))
    if (req.url === '/redirect/models') return res.writeHead(302, { location: '/unexpected' }).end()
    res.writeHead(404).end()
  })

  async function open(server) {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return 'http://127.0.0.1:' + server.address().port
  }

  try {
    const base = await open(proxy), providerUrl = await open(provider)
    core = await isolate({ allow: [base, providerUrl] })
    const daemon = await core.start()
    // The helper keeps its random Core port private. Learn only its origin during our first GET.
    globalThis.fetch = (input, init) => {
      const url = new URL(input)
      if (url.pathname === '/api/models/connections' && url.hostname === '127.0.0.1') {
        target = { url: new URL(url.origin), token: () => daemon.token }
      }
      return original(input, init)
    }
    await core.api('models/connections')
    assert(target)
    globalThis.fetch = async (input, init) => {
      scan.clean(String(input))
      const response = await original(input, init)
      if (String(input).startsWith(base + '/core/')) {
        assert.equal(init.cache, 'no-store')
        assert.equal(init.redirect, 'error')
        assert.equal(response.headers.get('cache-control'), 'no-store')
        scan.clean(JSON.stringify([...response.headers]))
        scan.clean(await response.clone().text())
        statuses.push(response.status)
      }
      return response
    }

    const web = createCore({ base: base + '/core', token: null })
    const path = '/api/models/connections/inspect'
    const inspect = suffix => web.post(path, { baseUrl: providerUrl + suffix, secret })
    stage = 'inference and listing'
    await web.post(path, { baseUrl: providerUrl + '/v1/models', secret, inferOnly: true })
    assert.equal(requests.length, 0)
    assert.deepEqual((await inspect('/v1')).models, ['fixture-a'])
    stage = 'provider rejection, echo and redirect'
    for (const route of ['/bad', '/echo', '/redirect']) {
      await assert.rejects(inspect(route), error => error.status === 502)
    }
    stage = 'invalid requests'
    const value = { baseUrl: providerUrl + '/v1', secret }
    await assert.rejects(web.post(path, { ...value, invalid: true }), error => error.status === 400)
    const broken = await fetch(base + '/core' + path, {
      method: 'POST', cache: 'no-store', redirect: 'error', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(value).slice(0, -1),
    })
    assert.equal(broken.status, 400)
    await broken.body.cancel()
    assert.deepEqual(statuses, [200, 200, 502, 502, 502, 400, 400])
    assert.deepEqual(requests, ['/v1', '/bad', '/echo', '/redirect'].map(suffix => ['GET', suffix + '/models']))
    stage = 'process arguments, logs and disposable state'
    scan.ps()
    count = scan.files(core.root)
    await core.stop()
    afterStop = scan.files(core.root)
    scan.clean(Buffer.concat(logs))
    passed = true
  } catch {
    process.exitCode = 1
  } finally {
    globalThis.fetch = original
    if (!passed) await core?.stop().catch(() => {})
    for (const server of [provider, proxy]) {
      server.closeAllConnections()
      if (server.listening) await new Promise(resolve => server.close(resolve))
    }
    stdout.write = writeOut
    stderr.write = writeErr
  }

  if (!passed) {
    console.error('FAIL while checking', stage)
  } else {
    console.log('PASS real Web transport → Core proxy → isolated Core. Statuses', statuses.join(', '), 'and no-store on all responses')
    console.log('PASS four GET /models calls. No credential echoed by inspection, redirect, malformed JSON or schema rejection')
    console.log('PASS process arguments, logs, URLs, headers and response bodies,', count, 'temporary files before stop and', afterStop, 'after stop')
  }
}

if (import.meta.main) await checkProxy()
