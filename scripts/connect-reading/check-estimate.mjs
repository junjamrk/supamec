// Exercise a full live day and rollover against an isolated Core. Queries use read-only handles.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { getReadingHistory } from '../../core/api/routes/reading.contract.ts'
import { VirtualClock } from '../../core/clock.ts'
import { estimateReading, readingEstimate, readingEstimator } from '../../core/reading/estimate.ts'
import { conversationDecision } from '../../core/reading/rubric.ts'
import { withDemo } from '../session-model/demo-driver.mjs'
import { inject, replay } from './check-day.mjs'
import { demoReading } from './check-wait.mjs'
import { examples, toItem } from './corpus.mjs'
import { isolate } from './core.mjs'
import { installPrograms } from './fixture-program.mjs'
import { startFixture } from './fixture-server.mjs'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
const read = root => new DatabaseSync(join(root, 'super-agent.sqlite'), { readOnly: true, timeout: 2000 })
const hour = 3600_000
const morning = new Date(2026, 11, 10, 6).getTime()
const args = demoReading.map(arg => arg.startsWith('--at=') ? '--at=' + morning : arg)

await withDemo(args, async ctx => {
  const { api, rows } = ctx
  const owner = 'session-demo-owner'
  const db = read(ctx.stateDir)
  const history = async () => getReadingHistory.spec.response.parse(await api('models/reading/history')).items
  const slack = async () => (await history()).find(row => row.source === 'slack')
  try {
    const source = (await api('sources')).items.find(item => item.id === 'slack.user').connectorId
    assert.equal(source, 'slack')
    const initial = await slack()
    assert.equal(initial.progress, null)
    const before = readingEstimate.parse(initial.estimate)
    assert.deepEqual(before, estimateReading(db, owner, source, morning))
    const { messagesPerBatch, windows, deepItems, tokensPerMessage } = before.assumptions
    assert.equal(before.basis, 'starter')
    assert.equal(before.sampleDays, 0)
    assert.equal(before.calls, Math.ceil(before.messages / messagesPerBatch) + windows + deepItems)
    assert.equal(before.tokens, before.messages * tokensPerMessage)
    assert.equal(rows('SELECT count(*) n FROM model_usage')[0].n, 0)
    const { received, flow } = await replay(ctx)
    const actual = { messages: received, calls: flow.total.calls, tokens: flow.total.tokens }
    const relativeError = {}
    for (const key of Object.keys(actual)) {
      relativeError[key] = Math.abs(actual[key] - before[key]) / actual[key]
      assert(relativeError[key] <= 0.5, key)
    }
    console.log('PASS GET /api/models/reading/history before Slack install vs actual fixed day', JSON.stringify({ before, actual, relativeError }))
    assert.deepEqual(estimateReading(db, owner, source, morning + 16 * hour), before)
    const sameDay = await slack()
    assert.deepEqual(sameDay.estimate, before)
    assert.equal(sameDay.progress.total, 0)
    await inject(ctx.command, [], 9 * hour)
    const tomorrow = morning + 24 * hour
    const estimate = readingEstimator(db, owner, tomorrow)
    const known = estimate(source)
    assert.deepEqual(known, {
      ...actual, basis: 'source', messageBasis: 'observed', sampleDays: 1, sampleSources: 1, sampleSourceDays: 1,
      measuredCalls: actual.calls, estimatedCalls: 0, unreportedCalls: 0,
    })
    assert.deepEqual(estimate('new-connector'), { ...known, basis: 'local' })
    assert.deepEqual(estimateReading(db, 'another-owner', source, tomorrow), before)
    await api('models/reading/limits', 'PATCH', { dailyTokens: 1 })
    assert.deepEqual(estimateReading(db, owner, source, tomorrow), known)
    const current = await history()
    assert.deepEqual(current.find(item => item.source === source), { ...sameDay, estimate: known })
    const other = current.find(item => item.source !== source && item.progress === null)
    assert.deepEqual(other.estimate, { ...known, basis: 'local' })
    assert.equal(rows('SELECT count(*) n FROM model_usage')[0].n, actual.calls)
    console.log('PASS one completed source day', JSON.stringify(known), 'partial day ignored, other source gets local mean, no owner leakage or cap clipping')

    await api('sources/slack.user/disconnect', 'POST', {})
    assert.equal(rows('SELECT count(*) n FROM reading_items WHERE source=?', source)[0].n, 0)
    const after = estimateReading(db, owner, source, tomorrow)
    assert.deepEqual(after, { ...known, messages: flow.judge.calls * messagesPerBatch, messageBasis: 'estimated' })
    assert.deepEqual(await slack(), { source, estimate: after, progress: null })
    assert.deepEqual(estimateReading(db, owner, source, morning + 8 * 24 * hour), before)
    console.log('PASS reconnect forecast uses retained physical spending and marks missing message receipts as estimates', JSON.stringify(after))
  } finally { db.close() }
})

const pending = { entered: Promise.withResolvers(), release: Promise.withResolvers() }
const measured = await startFixture({ respond: async body => {
  if (body.model !== 'fixture-b') return
  pending.entered.resolve()
  await pending.release.promise
} })
const absent = await startFixture({ report: false })
const core = await isolate({ allow: [measured.url, absent.url] })
const zone = 'America/Los_Angeles'
const clock = new VirtualClock('2026-03-08T07:59:58Z')
const { api } = core
const request = conversationDecision(examples.slice(0, 1).map(toItem))
const select = selected => api('models/connections/uses', 'PUT', {
  purpose: 'reading', selected, subscriptionAcknowledged: true,
})
const local = async (name, endpoint, model = 'fixture-a') => {
  const { id } = await api('models/connections', 'POST', { name, baseUrl: endpoint, wireApi: 'chat', models: [model] })
  return select({ id, model, kind: 'provider' })
}
installPrograms(core.bin, { programs: ['claude'], adapter: false, report: false })
try {
  const daemon = await core.start({ clock, config: { timeZone: zone } })
  const db = read(core.stateDir)
  try {
    const ask = async (source, extra = {}) => {
      const result = await daemon.readingModels().decide(request, { sensitivity: 'normal', source, ...extra })
      assert.equal(result.status, 'answered')
      return result.usage
    }
    const forecast = (at = clock.now().getTime()) => readingEstimator(db, 'reading-test', at, zone)
    await local('Fixture with usage', measured.url)
    const first = await ask('alpha')
    assert.equal(first.day, '2026-03-07')
    const single = first.input + first.output
    assert(single > 0)
    await ask('alpha', { lane: 'history' })
    await ask('alpha', { origin: 'owner' })
    await ask('alpha', { routineRun: 'test-run' })
    await ask('beta')
    await ask('beta', { role: 'shadow' })
    await ask('beta', { role: 'reference' })
    assert.equal(forecast()('alpha').basis, 'starter')
    await clock.advanceBy(2100)
    const firstDay = forecast()
    assert.equal(firstDay('alpha').calls, 1)
    assert.equal(firstDay('alpha').tokens, single)
    assert.equal(firstDay('beta').calls, 3)
    assert.equal(firstDay('beta').tokens, 3 * single)
    const combined = firstDay('unseen')
    assert.equal(combined.basis, 'local')
    assert.equal(combined.sampleSources, 2)
    assert.equal(combined.sampleDays, 1)
    assert.equal(combined.sampleSourceDays, 2)
    assert.equal(combined.calls, 2)
    assert.equal(combined.tokens, 2 * single)
    console.log('PASS two sources share one local mean, including comparison cost, excluding history, active owner use and automation')

    await local('Fixture without usage', absent.url)
    const missing = await ask('alpha')
    assert.equal(missing.day, '2026-03-08')
    assert.equal(missing.measurement, 'estimated')
    const midnight = Date.parse('2026-03-09T07:00:00Z')
    assert.deepEqual(forecast(midnight - 1)('alpha'), firstDay('alpha'))
    const two = forecast(midnight)('alpha')
    assert.equal(two.sampleDays, 2)
    assert.equal(two.measuredCalls, 1)
    assert.equal(two.estimatedCalls, 1)
    assert.equal(two.tokens, Math.round((single + missing.input + missing.output) / 2))
    await local('Held fixture', measured.url, 'fixture-b')
    const outstanding = ask('alpha')
    try {
      await Promise.race([pending.entered.promise, outstanding.then(() => assert.fail('Fixture did not hold request'))])
      assert.deepEqual(forecast(midnight)('alpha'), firstDay('alpha'))
    } finally {
      pending.release.resolve()
      await outstanding
    }
    assert.equal(forecast(midnight)('alpha').sampleDays, 2)
    console.log('PASS unresolved live reservation hides only its incomplete source-day, settlement restores it')
    await select({ kind: 'program', id: 'claude-code', model: 'fixture-a' })
    assert.equal((await ask('alpha')).measurement, 'unreported')
    const mixed = forecast(midnight)
    assert.equal(mixed('alpha').unreportedCalls, 1)
    assert.equal(mixed('alpha').tokens, null)
    assert.equal(mixed('unseen').tokens, null)
    assert.equal(mixed('beta').tokens, single * 3)
    assert.equal(forecast(Date.parse('2026-03-15T06:59:59Z'))('beta').basis, 'source')
    assert.equal(forecast(Date.parse('2026-03-15T07:00:00Z'))('beta').basis, 'local')
    console.log('PASS 23-hour local day, seven-day cutoff, measured vs estimated usage, fixed CLI tokens stay unknown', JSON.stringify(mixed('alpha')))
  } finally { db.close() }
} finally {
  await core.stop()
  await measured.close()
  await absent.close()
}
