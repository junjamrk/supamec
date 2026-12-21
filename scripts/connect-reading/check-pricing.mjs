// Exercise the daemon's provider settings, reader, chief router, SDK and both receipt APIs.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { z } from 'zod'
import { isolate } from './core.mjs'

async function checkPricing() {
  const million = 1_000_000
  const rates = (costPerMillionInputTokens, costPerMillionOutputTokens) =>
    ({ costPerMillionInputTokens, costPerMillionOutputTokens })
  const normal = { prompt_tokens: 10, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4 } }
  const cases = [
    ['unpriced', {}, normal, null],
    ['missing-output', rates(million), normal, null],
    ['missing-input', rates(undefined, 2 * million), normal, null],
    ['free', rates(0, 0), normal, 0],
    ['free-output', rates(million, 0), normal, 10],
    ['free-input', rates(0, 2 * million), normal, 6],
    ['paid', rates(million, 2 * million), normal, 16],
    ['input-only', rates(million), { ...normal, completion_tokens: 0 }, 10],
    ['output-only', rates(undefined, 2 * million), { prompt_tokens: 0, completion_tokens: 3 }, 6],
    ['derived-input', rates(million, 2 * million), { completion_tokens: 3, total_tokens: 13 }, 16],
    ['derived-output', rates(million, 2 * million), { prompt_tokens: 10, total_tokens: 13 }, 16],
    ['estimated-null', rates(million), { prompt_tokens: 10, completion_tokens: null }, null],
    ['estimated-empty', rates(million, 2 * million), {}, row => row.input + 2 * row.output],
    ['estimated-input', rates(undefined, 2 * million), { completion_tokens: 3 }, null],
    ['estimated-output', rates(million), { prompt_tokens: 10 }, null],
    ['estimated-both', rates(million, 2 * million), undefined, row => row.input + 2 * row.output],
    ['estimated-free', rates(0, 0), undefined, 0],
  ]
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const text = JSON.stringify({ ok: true })
  let calls = 0
  const server = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/chat/completions')
    assert.equal(req.method, 'POST')
    const parts = []
    for await (const part of req) parts.push(part)
    const { model, stream } = JSON.parse(Buffer.concat(parts).toString())
    calls++
    if (model === 'in-flight') {
      entered.resolve()
      await release.promise
    }
    const sample = cases.find(([id]) => model === id)
    const usage = sample ? sample[2] : normal
    const common = { id: 'chatcmpl-fixed', model, created: 1 }
    const message = { role: 'assistant', content: text }
    if (stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (choices, usage) => res.write('data: ' +
        JSON.stringify({ ...common, object: 'chat.completion.chunk', choices, usage }) + '\n\n')
      send([{ index: 0, delta: message, finish_reason: null }])
      send([{ index: 0, delta: {}, finish_reason: 'stop' }])
      if (usage) send([], usage)
      res.end('data: [DONE]\n\n')
    } else {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ...common, object: 'chat.completion', usage,
        choices: [{ index: 0, message, finish_reason: 'stop' }] }))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1'
  const core = await isolate({ allow: [baseUrl] })
  const { createModelRouter } = await import('../../core/model/router.ts')
  const { createOpenAICompatible } = (await import('../../core/model/router/wire.ts')).loadAiSdk()
  const temporaryKeychain = { path: join(core.root, 'prices.keychain'), password: randomBytes(32).toString('hex') }
  const connection = 'models/connections'
  const details = model => ({ name: model, baseUrl, wireApi: 'chat', models: [model] })
  const chat = model => ({ model, instructions: 'Respond', messages: [{ role: 'user', content: 'Test' }], tools: [], sensitivity: 'normal' })
  const get = model => core.api('models/usage?model=' + model)
  const receipt = model => core.api('models/reading/receipts?model=' + model)

  async function stream(router, req) {
    for await (const part of router.streamTurn(req)) if (part.type === 'done') return part.response
    throw new Error('No final stream frame')
  }

  function equalUsage(usage, row) {
    assert.equal(usage.costUsd, row.costUsd ?? undefined, row.model)
    assert.equal(usage.inputTokens, row.input)
    assert.equal(usage.cachedInputTokens, row.cached)
    assert.equal(usage.outputTokens, row.output)
    assert.equal(usage.totalTokens, row.input + row.output)
  }

  try {
    const daemon = await core.start({ temporaryKeychain })
    const chief = daemon.roleRouters.chief
    const telemetry = []
    const options = { stateDir: core.stateDir, role: 'chief', getUsage: () => chief.requireUsage(),
      onTelemetry: event => telemetry.push(event) }
    const sdk = createOpenAICompatible({ baseURL: baseUrl, name: 'loop' })
    for (const [model, pricing, usage, expected] of cases) {
      const provider = await core.api(connection, 'POST', { ...details(model), ...pricing })
      const selected = { kind: 'provider', id: provider.id, model }
      await core.api(connection + '/uses', 'PUT', { purpose: 'reading', selected })
      const reader = await daemon.readingModels().extract({
        purpose: 'pricing', stage: 'digest', instruction: 'Respond', evidence: ['Test'],
        output: z.object({ ok: z.literal(true) }), tokens: 64,
      }, { sensitivity: 'normal', source: 'loop' })
      assert.equal(reader.status, 'answered', model + ' ' + reader.reason)
      const req = chat(provider.id + ':' + model)
      const router = createModelRouter(options)
      const responses = [await chief.turn(req), await stream(router, req)]
      router.registerSdkProvider(provider.id, sdk)
      responses.push(await router.turn(req), await stream(router, req))
      const rows = (await get(model)).items.toReversed()
      assert.equal(rows.length, 1 + responses.length)
      assert.equal(rows[0].id, reader.call)
      assert.equal(rows[0].origin, 'reading')
      assert(rows.slice(1).every(row => row.origin === 'owner' && row.outcome === 'ok'))
      for (const row of rows) {
        assert.equal(row.measurement, model.startsWith('estimated-') ? 'estimated' : 'measured', model)
        if (model === 'derived-input') assert.equal(row.input, 10)
        else if (usage?.prompt_tokens == null) assert(row.input > 0)
        else assert.equal(row.input, usage.prompt_tokens)
        if (model === 'derived-output') assert.equal(row.output, 3)
        else if (usage?.completion_tokens == null) assert(row.output > 0)
        else assert.equal(row.output, usage.completion_tokens)
        assert.equal(row.cached, usage?.prompt_tokens_details?.cached_tokens ?? 0)
        assert.equal(row.costUsd, typeof expected === 'function' ? expected(row) : expected, model)
      }
      responses.forEach((response, index) => equalUsage(response.usage, rows[index + 1]))
      assert.equal(telemetry.length, responses.length - 1)
      telemetry.splice(0).forEach((event, index) => equalUsage(event, rows[index + 2]))
      const { totals } = await receipt(model)
      assert.equal(totals.reading.costUsd, rows[0].costUsd)
      assert.equal(totals.costUsd, expected === null ? null : rows.reduce((sum, row) => sum + row.costUsd, 0))
      assert.equal(totals.priced, expected === null ? 0 : rows.length)
      console.log('PASS', model, JSON.stringify({ calls: rows.length, priced: totals.priced, costUsd: totals.costUsd }))
    }

    const model = 'cached'
    const provider = await core.api(connection, 'POST', details(model))
    const req = chat(provider.id + ':' + model)
    for (const [cachedInputPerMillionUsd, cost] of [[0, 12], [million / 2, 14], [undefined, 16]]) {
      const modelPricing = { [model]: { inputPerMillionUsd: million, outputPerMillionUsd: 2 * million, cachedInputPerMillionUsd } }
      const router = createModelRouter({ ...options, modelPricing })
      assert.equal((await router.turn(req)).usage.costUsd, cost)
      router.registerSdkProvider(provider.id, sdk)
      assert.equal((await stream(router, req)).usage.costUsd, cost)
      const rows = (await get(model)).items.slice(0, 2)
      assert(rows.every(row => row.costUsd === cost))
    }
    console.log('PASS cached input free, discounted or billed at standard input price exactly once')

    const pending = details('in-flight')
    const item = await core.api(connection, 'POST', { ...pending, ...rates(million, 2 * million) })
    const original = chief.turn(chat(item.id + ':in-flight'))
    await Promise.race([entered.promise, original.then(() => assert.fail('No in-flight call'))])
    try {
      await core.api(connection + '/' + item.id, 'PUT', { ...pending, revision: item.revision })
    } finally { release.resolve() }
    assert.equal((await original).usage.costUsd, 16)
    assert.equal((await chief.turn(chat(item.id + ':in-flight'))).usage.costUsd, undefined)
    const mixed = await receipt('in-flight')
    assert.equal(mixed.totals.priced, 1)
    assert.equal(mixed.totals.costUsd, null)
    console.log('PASS in-flight rate survives provider edit, removed prices stay unknown, mixed receipt has no false total')

    const report = await core.api('models/usage?limit=500')
    assert.equal(report.totals.calls, calls)
    assert.equal(report.items.length, calls)
    assert.equal(report.totals.priced, report.items.filter(row => row.costUsd !== null).length)
    assert.equal((await core.api('models/reading/receipts')).totals.costUsd, null)
    await core.stop()
    await core.start({ temporaryKeychain })
    assert.deepEqual(await core.api('models/usage?limit=500'), report)
    console.log('PASS loopback, one persistent receipt per call, restart', JSON.stringify(report.totals))
  } finally {
    release.resolve()
    await core.stop()
    server.closeAllConnections()
    server.close()
  }
}

if (import.meta.main) await checkPricing()
