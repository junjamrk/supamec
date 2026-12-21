// Real daemon, isolated home and owner database, fixed loopback HTTP responses only.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { z } from 'zod'
import { isolate } from './core.mjs'
import { startFixture } from './fixture-server.mjs'

const entered = Promise.withResolvers(), resume = Promise.withResolvers()
const server = await startFixture({ respond: async body => {
  if (body.model === 'delayed') {
    entered.resolve()
    await resume.promise
  }
  return { ok: true }
} })
async function busyServer() {
  let calls = 0
  const busy = createServer((req, res) => {
    req.resume()
    calls++
    res.writeHead(429, { 'retry-after': '0' }).end()
  })
  busy.listen(0, '127.0.0.1')
  await once(busy, 'listening')
  return {
    url: 'http://127.0.0.1:' + busy.address().port + '/v1',
    get calls() { return calls },
    close() { busy.closeAllConnections(); busy.close() },
  }
}
const retry = await busyServer()
const core = await isolate({ allow: [server.url, retry.url] })
const { createModelRouter, ModelBudgetError, ModelPolicyViolationError } = await import('../../core/model/router.ts')
const { ModelFailure } = await import('../../core/model/structured.ts')
const { loadAiSdk } = await import('../../core/model/router/wire.ts')
const { withEvaluationModel } = await import('../../core/tools/eval/usage.ts')

const source = {
  id: 'loop', baseUrl: server.url, kind: 'openai-compatible', wireApi: 'chat',
  defaultModel: 'sample', costPerMillionInputTokens: 1_000_000, costPerMillionOutputTokens: 1_000_000,
}
writeFileSync(join(core.stateDir, 'providers.json'), JSON.stringify({
  version: 1, activeProviderId: source.id, activeModel: source.defaultModel,
  customProviders: [source, { ...source, id: 'busy', baseUrl: retry.url }],
}))
const runId = randomUUID()
const runKey = createHash('sha256').update(runId).digest('hex')
const owner = { origin: 'owner', purpose: 'request' }
const reading = { origin: 'reading', purpose: 'decision', stage: 'judge' }
const chat = { runId, instructions: 'Respond', messages: [{ role: 'user', content: 'test' }], tools: [], sensitivity: 'normal' }
const structured = {
  runId, instructions: 'Respond', context: 'sample', sensitivity: 'normal', purpose: 'decision',
  schemaName: 'result', promptVersion: 'test', output: z.object({ ok: z.boolean() }),
}
const settings = gateway => writeFileSync(join(core.stateDir, 'config.json'), JSON.stringify({
  owner: 'reading-test', timeZone: 'UTC', gateway,
}))
const toggle = paused => core.api('models/reading/limits', 'PATCH', { paused })
const receipt = () => core.api('models/usage')
const limited = promise => assert.rejects(promise, ModelBudgetError)
async function stream(router, req) {
  for await (const frame of router.streamTurn(req)) if (frame.type === 'done') return frame.response
  throw new Error('Missing final frame')
}

async function exercise() {
  settings({ maxDailyCalls: 1 })
  let { roleRouters: routers } = await core.start()
  assert.equal((await receipt()).totals.calls, 0)
  assert.equal((await routers.triage.generateStructured(structured)).ok, true)
  assert.equal(routers.chief.budget(runId).calls, 0)
  assert.equal(routers.chief.budget(runId, 'reading').run.calls, 1)
  const first = routers.chief.turn({ ...chat, model: 'loop:delayed' })
  await Promise.race([entered.promise, first.then(() => assert.fail('No pending request'))])
  try {
    assert.equal(routers.chief.budget(runId).pending, 1)
    assert.equal((await receipt()).items[0].outcome, 'pending')
    await limited(routers.triage.generateStructured({ ...structured, usageContext: owner }))
    await limited(stream(routers.fast, chat))
    assert.equal(server.calls.length, 1)
  } finally {
    resume.resolve()
  }
  const accepted = await first
  const spend = server.calls[1].input + server.calls[1].output
  assert.equal(accepted.usage.totalTokens, spend)
  const snapshot = routers.chief.budget(runId)
  assert.equal(snapshot.tokens, spend)
  assert.equal(snapshot.run.costUsd, spend)
  assert.equal(snapshot.pending, 0)
  const original = await receipt()
  assert.equal(original.totals.calls, 2)
  assert(!JSON.stringify(original).includes(runId))
  assert(!JSON.stringify(original).includes(runKey))
  assert.deepEqual(core.rows('SELECT DISTINCT runKey FROM model_usage').map(row => row.runKey), [runKey])
  await core.stop()
  routers = (await core.start()).roleRouters
  assert.deepEqual(routers.chief.budget(runId), snapshot)
  assert.deepEqual(await receipt(), original)
  await limited(routers.chief.turn(chat))
  const sdk = routers.chief.resolveSdkModel('loop', 'sample', { runId })
  await limited(loadAiSdk().ai.generateText({ model: sdk, prompt: 'blocked' }))
  assert.equal(server.calls.length, 2)
  assert.equal((await routers.chief.generateStructured({ ...structured, usageContext: reading })).ok, true)
  assert.equal(routers.triage.budget(runId).run.calls, 2)
  assert.deepEqual(routers.chief.budget(runId), snapshot)
  console.log('PASS pending consumes one daily slot across roles, restart, SDK/stream/structured refusals, origin isolation, hashed run IDs')

  await toggle(true)
  await assert.rejects(routers.triage.generateStructured(structured), { message: 'paused' })
  assert.equal(server.calls.length, 3)
  await core.stop()
  settings({ maxDailyTokens: spend })
  routers = (await core.start()).roleRouters
  await limited(routers.chief.turn(chat))
  await assert.rejects(routers.triage.turn(chat), { message: 'paused' })
  assert.equal(server.calls.length, 3)
  await core.stop()
  settings({ maxDailyTokens: spend + 1_000 })
  routers = (await core.start()).roleRouters
  const evalOptions = { role: 'triage', model: 'loop:sample' }
  assert.equal((await withEvaluationModel(evalOptions, model => model.generate(structured))).ok, true)
  const evaluation = (await receipt()).items[0]
  assert.equal(evaluation.origin, 'owner')
  assert.equal(evaluation.purpose, 'evaluation')
  assert.equal(routers.chief.budget(runId).run.calls, 2)
  assert.equal(routers.triage.budget(runId).run.calls, 2)
  await assert.rejects(routers.triage.turn(chat), { message: 'paused' })
  await toggle(false)
  await stream(routers.triage, chat)
  assert.equal(routers.triage.budget(runId).run.calls, 3)
  assert.equal(server.calls.length, 5)
  console.log('PASS explicit token limit and pause persist, raising resumes, foreground evaluation while reading paused uses the same owner database')

  const ledger = routers.chief.requireUsage()
  const options = { role: 'chief', stateDir: core.stateDir, getUsage: () => ledger, sleep: async () => {} }
  const total = routers.chief.budget(runId)
  const cost = createModelRouter({ ...options, maxDailyCostUsd: total.costUsd })
  await limited(cost.turn(chat))
  const byRun = createModelRouter({ ...options, maxRunTokens: total.run.tokens })
  await limited(byRun.generateStructured(structured))
  const priced = createModelRouter({ ...options, maxRunCostUsd: total.run.costUsd })
  await limited(stream(priced, chat))
  assert.equal(server.calls.length, 5)
  await stream(priced, { ...chat, runId: randomUUID() })
  assert.equal(server.calls.length, 6)
  const held = createModelRouter({ ...options, maxDailyCalls: total.calls + 2,
    fallbacks: [{ providerId: 'loop', model: 'sample' }] })
  await limited(held.turn({ ...chat, model: 'busy:sample' }))
  assert.equal(retry.calls, 1)
  assert.equal(server.calls.length, 6)
  assert.equal((await receipt()).items[0].outcome, 'failed')
  assert.equal((await receipt()).totals.calls, retry.calls + server.calls.length)
  console.log('PASS daily and cross-session run cost/token limits, distinct runs, one failed physical 429 at last slot, zero retry or fallback sends')

  const noLedger = createModelRouter({ role: 'chief', stateDir: core.stateDir })
  await assert.rejects(noLedger.turn(chat), ModelFailure)
  await assert.rejects(noLedger.generateStructured(structured), ModelFailure)
  await assert.rejects(stream(noLedger, chat), ModelFailure)
  const uncoupled = noLedger.resolveSdkModel('loop', 'sample')
  await assert.rejects(loadAiSdk().ai.generateText({ model: uncoupled, prompt: 'blocked' }), ModelFailure)
  const denied = createModelRouter({ ...options, isFirstPartyModel: () => false })
  await assert.rejects(denied.turn({ ...chat, sensitivity: 'l4' }), ModelPolicyViolationError)
  assert.throws(() => denied.resolveSdkModel('loop', 'sample', { sensitivity: 'unknown' }), ModelPolicyViolationError)
  for (const invalid of [{ maxDailyCalls: NaN }, { maxDailyTokens: -1 }, { maxRunCostUsd: Infinity }]) {
    assert.throws(() => createModelRouter({ ...options, ...invalid }), z.ZodError)
  }
  assert.equal(server.calls.length, 6)
  assert.equal((await receipt()).totals.calls, 7)
  console.log('PASS missing ledger, invalid limits and sensitivity refusals create zero HTTP/SDK calls or receipts')

  // Seed only the old thresholds as synthetic ledger history. The next send uses the real HTTP router.
  ledger.db.exec('BEGIN')
  try {
    for (let i = 0; i < 2_001; i++) {
      ledger.begin({ sourceKind: 'local', context: owner, provider: 'synthetic', model: 'history' })
        .settle('ok', { kind: 'measured', input: 4000, output: 1, cached: 0 })
    }
    ledger.db.exec('COMMIT')
  } catch (error) {
    ledger.db.exec('ROLLBACK')
    throw error
  }
  await core.stop()
  settings({})
  routers = (await core.start()).roleRouters
  assert(routers.chief.budget().calls > 2_000)
  assert(routers.chief.budget().tokens > 8_000_000)
  await routers.chief.turn(chat)
  assert.equal(server.calls.length, 7)
  console.log('PASS no implicit call or token ceiling after synthetic historical receipts above both removed defaults')
}

try {
  await exercise()
} finally {
  resume.resolve()
  await core.stop()
  retry.close()
  await server.close()
}
