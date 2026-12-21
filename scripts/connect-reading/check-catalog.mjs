// Exercise the shipped catalog and loopback scanner with disposable servers only.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { join } from 'node:path'
import {
  guessProvider, isLocalEndpoint, localServices, providerPresets, providerPresetSchema,
} from '../../core/model/provider-catalog.ts'

async function checkCatalog() {
  assert.equal(process.env.MEC_NETWORK_DISABLED, '1', 'Use the isolated fixture runner')
  assert.equal(providerPresets.length, 43)
  const byId = new Map(providerPresets.map(preset => [preset.id, preset]))
  assert.equal(byId.size, providerPresets.length)
  const projected = providerPresets.flatMap(preset => preset.endpoints)
  assert.equal(projected.length, 81)
  for (const preset of providerPresets) {
    assert.deepEqual(Object.keys(preset).sort(), ['docsUrl', 'endpoints', 'id', 'name'])
    assert.equal(providerPresetSchema.safeParse({ ...preset, models: [] }).success, false)
    assert.equal(new URL(preset.docsUrl).protocol, 'https:')
    for (const endpoint of preset.endpoints) {
      assert.deepEqual(Object.keys(endpoint).sort(), ['baseUrl', 'wireApi'])
      if (preset.id === 'sub2api') {
        assert.equal(guessProvider(endpoint.baseUrl), undefined)
      } else {
        assert.equal(guessProvider(endpoint.baseUrl)?.baseUrl, endpoint.baseUrl)
      }
    }
  }
  console.log('PASS 43 unique presets, 81 protocol endpoints, no built-in models, keys or runnable placeholder URL')

  // Optionally compare every projection with the licensed source from the read-only temporary clone.
  if (process.argv[2]) {
    const cindy = process.argv[2]
    for (const file of ['LICENSE', 'NOTICE']) {
      assert(readFileSync(join(cindy, file)).equals(readFileSync(new URL('../../third_party/cindy/' + file, import.meta.url))))
    }
    const bytes = readFileSync(join(cindy, 'packages/model-providers/catalog/providers.json'))
    assert.equal(createHash('sha256').update(bytes).digest('hex'), 'fb04dbab991038f9753d2ab5fb4218586320408561b8e3270303ecc1f725299b')
    const { presets } = JSON.parse(bytes.toString('utf8'))
    assert.deepEqual([...byId.keys()], presets.map(item => item.id))
    let total = 0
    for (const { id, name, docsUrl, runtimes } of presets) {
      const item = byId.get(id)
      assert.equal(item.name, name)
      assert.equal(item.docsUrl, docsUrl)
      const expected = new Set()
      for (const [runtime, entry] of Object.entries(runtimes)) {
        const wire = entry.wireProtocol ?? { 'claude-code': 'anthropic-messages', codex: 'openai-responses' }[runtime]
        const kind = { 'anthropic-messages': 'anthropic', 'openai-chat': 'chat', 'openai-responses': 'responses' }[wire]
        assert(kind)
        const url = entry.baseUrl + (kind === 'anthropic' ? '/v1' : '')
        expected.add(kind + ' ' + url)
        total++
      }
      const actual = item.endpoints.map(row => row.wireApi + ' ' + row.baseUrl)
      assert.equal(actual.length, expected.size)
      assert.deepEqual(new Set(actual), expected)
    }
    console.log('PASS every name, documentation URL and', total, 'source runtime definitions, LICENSE and NOTICE verified')
  }

  const remote = 'https://api.example.invalid'
  for (const [suffix, expected] of [
    ['/chat/completions', { wireApi: 'chat' }],
    ['/responses', { wireApi: 'responses' }],
    ['/messages', { wireApi: 'anthropic' }],
    ['/models', { wireApi: 'chat' }],
    ['/decisions', { wireApi: 'chat', decision: 'openai' }],
    ['/systemone', { wireApi: 'chat', decision: 'systemone' }],
  ]) {
    for (const path of ['', '/v1', '/api/paas/v4', '/v1beta/openai', '/api/v3']) {
      const baseUrl = remote + path
      assert.deepEqual(guessProvider(baseUrl + suffix + '/'), { baseUrl, ...expected })
      assert.equal(guessProvider(baseUrl)?.baseUrl, baseUrl)
    }
  }
  assert.deepEqual(guessProvider('https://api.anthropic.com'), { baseUrl: 'https://api.anthropic.com/v1', wireApi: 'anthropic' })
  assert.deepEqual(guessProvider('https://api.openai.com/v1/models'), { baseUrl: 'https://api.openai.com/v1', wireApi: 'responses' })
  assert.equal(guessProvider('https://open.bigmodel.cn')?.baseUrl, 'https://open.bigmodel.cn/api/paas/v4')
  assert.equal(guessProvider('https://openrouter.ai')?.baseUrl, 'https://openrouter.ai/api/v1')
  assert.equal(guessProvider('http://localhost:11434')?.baseUrl, 'http://127.0.0.1:11434/v1')
  assert.equal(guessProvider('https://api.openai.com/v1/chat/completions')?.wireApi, 'chat')
  console.log('PASS 30 versioned and unversioned operation URLs and host-specific defaults preserve endpoint paths')

  for (const input of [
    'invalid', 'ftp://127.0.0.1', 'http://api.example.invalid', 'http://localhost.example.invalid',
    'http://127.1', 'https://127.0.0.1.', 'https://127.0.0.2', 'http://[::ffff:127.0.0.1]', 'https://[::ffff:7f00:1]',
    'https://0177.0.0.1', 'https://0x7f000001', 'https://2130706433', 'https://%31%32%37.0.0.1/',
    'https://localhost.', 'https://other.localhost/', 'https://10.0.0.1/', 'https://192.168.1.2/',
    'https://[::]/', 'https://169.254.169.254/', 'http://host@localhost', 'https://@localhost',
    'https://a:b@api.example.invalid', 'http://localhost?x', 'http://127.0.0.1#', 'https://api.example.invalid?',
    'http://localhost:0/', 'https://127.0.0.1\\@api.example.invalid', 'https://local\nhost/',
  ]) {
    assert.equal(guessProvider(input), undefined)
    assert.equal(isLocalEndpoint(input), false)
  }
  assert.equal(isLocalEndpoint('https://localhost.example.invalid/v1'), false)
  assert.equal(isLocalEndpoint('https://127.0.0.1.example.invalid/v1'), false)
  assert.equal(isLocalEndpoint('https://[::1]/v1'), true)
  assert.equal(isLocalEndpoint('http://127.0.0.1:1234/v1'), true)
  assert.equal(guessProvider('http://LOCALHOST:1234/v1/models')?.baseUrl, 'http://127.0.0.1:1234/v1')
  console.log('PASS reject non-loopback HTTP, private hosts, ambiguous IP spellings, credentials, query and fragments')

  const calls = []
  const waiting = []
  const server = http.createServer((req, res) => {
    calls.push({ method: req.method, url: req.url, sensitive: ['authorization', 'x-api-key', 'cookie'].some(h => h in req.headers) })
    if (req.url === '/redirect/models') return res.writeHead(302, { location: '/unexpected' }).end()
    if (req.url === '/wrong/models') return res.end('{"data":[{}]}')
    if (req.url === '/oversize/models') return res.end(' '.repeat(1_048_577) + '{"data":[]}')
    if (req.url === '/stuck/models') return
    if (req.url === '/broken/models') return res.destroy()
    if (!/^\/test[0-4]\/v1\/models$/.test(req.url)) return res.writeHead(500).end()
    waiting.push(res)
    if (waiting.length === 5) {
      for (const item of waiting) item.end('{"data":[]}')
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const origin = 'http://localhost:' + server.address().port
    const row = name => ({ name, baseUrl: origin + '/' + name, wireApi: 'chat' })
    const targets = Array.from({ length: 5 }, (_, index) => row('test' + index + '/v1'))
    const found = await localServices(targets)
    assert.deepEqual(found, targets.map(item => ({ ...item, baseUrl: item.baseUrl.replace('localhost', '127.0.0.1') })))
    assert.equal(calls.length, 5)
    assert(calls.every(item => item.method === 'GET' && item.url.endsWith('/models') && !item.sensitive))
    const started = Date.now()
    assert.deepEqual(await localServices(['redirect', 'wrong', 'oversize', 'stuck', 'broken'].map(row)), [])
    assert(Date.now() - started < 4000)
    assert.equal(calls.length, 10)
    assert(calls.every(item => item.method === 'GET' && item.url.endsWith('/models') && !item.sensitive))
    console.log('PASS five concurrent credential-free GET /models calls; reject redirect, bad data, >1 MiB, timeout and dropped connection')
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

if (import.meta.main) await checkCatalog()
