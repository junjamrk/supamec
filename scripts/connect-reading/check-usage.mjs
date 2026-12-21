import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { isolate } from './core.mjs'
import { startFixture } from './fixture-server.mjs'

const metered = await startFixture({ respond: () => ({ accepted: true }) })
const absent = await startFixture({ respond: () => 'unknown count', report: false })
const core = await isolate({ allow: [metered.url, absent.url] })
const routes = [
  ['test', 'chat', metered.url], ['estimate', 'chat', absent.url],
  ['messages', 'anthropic', metered.url], ['responses', 'responses', metered.url],
]
writeFileSync(join(core.stateDir, 'providers.json'), JSON.stringify({
  version: 1, activeProviderId: 'test', activeModel: 'sample',
  customProviders: routes.map(([id, wireApi, baseUrl]) => ({
    id, kind: wireApi === 'anthropic' ? 'anthropic' : 'openai-compatible', baseUrl, wireApi, defaultModel: 'sample',
  })),
}))
const messages = [{ role: 'user', content: 'fixture-usage-only' }]
const request = { instructions: 'One short answer', messages, tools: [], sensitivity: 'normal' }
const sdkUsage = { inputTokens: { total: 19, noCache: 15, cacheRead: 4, cacheWrite: 0 }, outputTokens: { total: 7, text: 7, reasoning: 0 } }
const finishReason = { unified: 'stop', raw: 'stop' }
const sdk = {
  specificationVersion: 'v4',
  languageModel: modelId => ({
    specificationVersion: 'v4', provider: 'test-sdk', modelId, supportedUrls: {},
    async doGenerate() {
      return { content: [{ type: 'text', text: 'Hello.' }], finishReason, usage: sdkUsage, warnings: [] }
    },
    async doStream() {
      return { stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] })
          controller.enqueue({ type: 'text-start', id: 't' })
          controller.enqueue({ type: 'text-delta', id: 't', delta: 'Hello.' })
          controller.enqueue({ type: 'text-end', id: 't' })
          controller.enqueue({ type: 'finish', finishReason, usage: sdkUsage })
          controller.close()
        },
      }) }
    },
  }),
}
async function exercise() {
  const { roleRouters } = await core.start()
  const router = roleRouters.chief
  router.registerSdkProvider('test-sdk', sdk)
  assert.equal((await core.api('models/usage')).totals.calls, 0)
  await core.api('models/usage?days=8', 'GET', undefined, 400)
  await assert.rejects(router.turn({ ...request, sensitivity: 'l4', model: 'test-sdk:model' }))
  assert.equal((await core.api('models/usage')).totals.calls, 0)
  await roleRouters.triage.structured.generate({
    instructions: request.instructions, context: 'input', sensitivity: 'normal', purpose: 'knowledge',
    schemaName: 'accepted', promptVersion: 'test', output: z.object({ accepted: z.boolean() }),
    usageContext: { origin: 'reading', purpose: 'digest', stage: 'digest', session: 'room-a', source: 'input-a' },
  })
  for (const provider of ['test', 'messages', 'responses', 'estimate', 'test-sdk']) {
    await router.turn({ ...request, model: provider + ':sample' })
  }
  for (const provider of ['test','test-sdk']) {
    const chunks = []
    for await (const chunk of router.streamTurn({ ...request, model: provider + ':stream' })) chunks.push(chunk)
    assert(chunks.some(c => c.type === 'text_delta'))
  }
  const report = await core.api('models/usage')
  const all = report.items.toReversed()
  console.log('Usage totals', report.totals)
  assert.equal(all.length, 8)
  assert(all.every(item => item.outcome === 'ok'))
  assert.equal(all[0].session, 'room-a')
  assert.equal(all[0].purpose, 'digest')
  const http = all.filter(item => item.provider !== 'test-sdk' && item.provider !== 'estimate')
  assert.equal(http.length, metered.calls.length)
  assert.equal(absent.calls.length, 1)
  const numbers = ({ input, output, cached }) => [input, output, cached]
  assert.deepEqual(http.map(numbers), metered.calls.map(numbers))
  assert.deepEqual(all.filter(item => item.provider === 'test-sdk').map(numbers), [[19,7,4],[19,7,4]])
  assert.equal(all[4].measurement, 'estimated')
  assert(all[4].input > 0 && all[4].output > 0)
  assert.equal(report.totals.measured, 7)
  assert.equal(report.totals.estimated, 1)
  for (const field of ['input', 'output', 'cached']) {
    assert.equal(report.totals[field], all.reduce((sum, item) => sum + item[field], 0))
    assert.equal(report.totals[field], report.groups.reduce((sum, group) => sum + group[field], 0))
  }
  const page = await core.api('models/usage?limit=3')
  const rest = await core.api('models/usage?before=' + page.next)
  assert.deepEqual(page.items.concat(rest.items), report.items)
  assert.deepEqual(page.totals, report.totals)
  assert.equal((await core.api('models/usage?model=stream')).totals.calls, 2)
  assert.equal((await core.api('models/usage?stage=digest')).totals.calls, 1)
  assert(!JSON.stringify(report).includes('fixture-usage-only'))
  assert.equal(core.rows('SELECT COUNT(*) AS n FROM model_usage')[0].n, 8)
  await core.stop()
  await core.start()
  assert.deepEqual(await core.api('models/usage'), report)
  assert.deepEqual((await core.api('models/usage?days=7')).totals, report.totals)
  console.log('PASS 3 HTTP protocols, structured, SDK, streams, cache, missing usage, policy veto, paging, filtering, restart')
}
try { await exercise() } finally { await core.stop(); await Promise.all([metered.close(), absent.close()]) }
