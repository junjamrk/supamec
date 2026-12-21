// All spending, attempted work and findings come from the isolated live daemon and loopback fixtures.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getReadingReceipts } from '../../core/api/routes/reading.contract.ts'
import { conversationDecision } from '../../core/reading/rubric.ts'
import { until, withDemo } from '../session-model/demo-driver.mjs'
import { inject, replay } from './check-day.mjs'
import { addReader, demoReading, install } from './check-wait.mjs'
import { examples, toItem } from './corpus.mjs'
import { isolate } from './core.mjs'
import { installPrograms } from './fixture-program.mjs'
import { startFixture } from './fixture-server.mjs'
import { historyRows } from './history-fixture.mjs'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
const path = 'models/reading/receipts'
const drift = []
const report = api => async (query = '') => getReadingReceipts.spec.response.parse(await api(path + query))
const volume = ({ calls, input, output }) => ({ calls, input, output })
function matchesLedger(receipt, ledger) {
  assert.equal(receipt.from, ledger.from)
  assert.equal(receipt.through, ledger.through)
  for (const field of ['calls','input','output','cached','measured','estimated','unreported','priced']) {
    assert.equal(receipt.totals[field], ledger.totals[field], field)
    assert.equal(receipt.items.reduce((n, row) => n + row[field], 0), ledger.totals[field], field)
    assert.equal(receipt.totals.reading[field] + receipt.totals.owner[field], receipt.totals[field], field)
  }
  if (receipt.totals.costUsd !== ledger.totals.costUsd) drift.push(['partial cost', ledger.totals.costUsd, receipt.totals.costUsd])
}
const morning = new Date(2026, 11, 10, 6).getTime()
const args = demoReading.map(arg => arg.startsWith('--at=') ? '--at=' + morning : arg)
await withDemo(args, async ctx => {
  const { api, command, rows } = ctx
  const get = report(api)
  assert.deepEqual((await get()).items, [])
  for (const invalid of ['?days=2', '?stage=graph', '?model=', '?owner=foreign']) {
    await api(path + invalid, 'GET', undefined, 400)
  }
  const { received, flow } = await replay(ctx)
  const before = rows('SELECT id FROM model_usage ORDER BY seq')
  const today = await get()
  matchesLedger(today, await api('models/usage'))
  assert.deepEqual(today.models, ['fixture-a'])
  assert.equal(today.items.length, 1)
  const [row] = today.items
  assert.equal(row.origin, 'reading')
  assert.equal(row.source, 'slack')
  assert.equal(row.messages, received)
  assert.deepEqual(volume(row), volume(flow.total))
  assert.equal(row.tasks, 3)
  assert.equal(row.deadlines, 1)
  assert.equal(row.changes, 2)
  assert.equal(row.links, 2)
  assert.equal(row.knowledge, 1)
  assert.equal(row.briefs, 1)
  assert.equal(row.measured, row.calls)
  assert.equal(row.costUsd, null)
  assert.equal(today.totals.owner.calls, 0)
  assert.equal(today.totals.messages, received)
  console.log('PASS one source, each message and finding counted once across three stages', JSON.stringify(row))

  for (const stage of ['judge','digest','deep','history']) {
    const filtered = await get('?stage=' + stage)
    assert.equal(filtered.totals.messages, flow[stage].items)
    assert.deepEqual(volume(filtered.totals), volume(flow[stage]))
    // Improving a title does not transfer the discovery from its original judge to the detail call.
    assert.equal(filtered.totals.tasks, stage === 'judge' ? 3 : 0)
    assert.equal(filtered.totals.changes, stage === 'digest' ? 2 : 0)
    assert.deepEqual(filtered.models, today.models)
  }
  assert.deepEqual(await get('?model=fixture-a'), today)
  const missing = await get('?model=not-used')
  assert.deepEqual(missing.models, today.models)
  assert.deepEqual(missing.items, [])
  assert.equal(missing.totals.messages, 0)
  assert.deepEqual(rows('SELECT id FROM model_usage ORDER BY seq'), before)
  await inject(command, [], 9 * 3600_000)
  assert.equal((await get()).totals.calls, 0)
  const week = await get('?days=7')
  assert.deepEqual(week.items, today.items)
  matchesLedger(week, await api('models/usage?days=7'))
  await api('sources/slack.user/disconnect', 'POST', {})
  const disconnected = await get('?days=7')
  assert.equal(disconnected.totals.messages, 0)
  assert.equal(disconnected.totals.tasks, 0)
  assert.deepEqual(volume(disconnected.totals), volume(row))
  console.log('PASS local day and week, model and stage filters, zero added calls, erased evidence leaves only spending')
})

await withDemo([...args, '--archive', '--hold-history'], async ctx => {
  const { api, command } = ctx
  const get = report(api)
  const past = () => get('?stage=history')
  await addReader(ctx)
  await install(ctx)
  try {
    await until(async () => (await past()).totals.pending > 0, 'pending archive')
    const held = await past()
    assert.equal(held.totals.messages, 0)
    assert.equal(held.totals.pending, 1)
  } finally { await command('release-history') }
  const count = historyRows().length
  await until(async () => (await api('models/reading/history')).items
    .some(r => r.source === 'slack' && r.progress?.complete === count), 'finished archive', 30000)
  const archive = await past()
  matchesLedger(archive, await api('models/usage'))
  assert.equal(archive.totals.messages, count)
  assert.equal(archive.totals.tasks, 1)
  assert.equal(archive.totals.deadlines, 1)
  for (const stage of ['judge','digest','deep']) assert.equal((await get('?stage=' + stage)).totals.calls, 0)
  for (const stage of ['history','judge','digest','deep']) {
    const receipts = (await get('?stage=' + stage)).totals.calls
    const details = (await api('models/usage?stage=' + stage)).totals.calls
    if (receipts !== details) drift.push([stage, details, receipts])
  }
  console.log('PASS pending archive reports no read messages, complete history stays out of live stage filters', JSON.stringify(archive.items))
})

const measured = await startFixture({ respond: body => body.model === 'invalid-fixture' ? {} : undefined })
const estimated = await startFixture({ report: false })
const core = await isolate({ allow: [measured.url, estimated.url] })
const { api } = core
const get = report(api)
installPrograms(core.bin, { programs: ['claude'], adapter: false, report: false })
const provider = {
  id: 'fixed', baseUrl: measured.url, kind: 'openai-compatible', wireApi: 'chat', defaultModel: 'priced',
  costPerMillionInputTokens: 1_000_000, costPerMillionOutputTokens: 1_000_000,
}
writeFileSync(join(core.stateDir, 'providers.json'), JSON.stringify({
  version: 1, activeProviderId: provider.id, activeModel: provider.defaultModel, customProviders: [provider],
}))
try {
  const daemon = await core.start()
  const turn = usageContext => daemon.roleRouters.chief.turn({
    model: 'fixed:priced', instructions: 'Respond', messages: [{ role: 'user', content: 'fixture' }],
    tools: [], sensitivity: 'normal', usageContext,
  })
  await turn({ origin: 'owner', purpose: 'chief', source: 'hidden-owner-label' })
  await turn({ origin: 'reading', stage: 'digest', purpose: 'nightly' })
  await turn({ origin: 'reading', stage: 'digest', purpose: 'automation', routineRun: 'test-run', source: 'hidden-routine-label' })
  const priced = await get()
  matchesLedger(priced, await api('models/usage'))
  assert.equal(priced.totals.costUsd, priced.totals.input + priced.totals.output)
  assert.equal(priced.items.length, 2)
  assert(priced.items.every(row => row.source === null))
  assert.equal(priced.totals.owner.calls, 1)
  assert.equal(priced.totals.reading.calls, 2)
  assert(!JSON.stringify(priced).includes('hidden-'))
  const decision = conversationDecision(examples.slice(0, 1).map(toItem))
  const ask = params => daemon.readingModels().decide(decision, { source: 'second', sensitivity: 'normal', ...params })
  await addReader({ api, provider: measured.url }, 'invalid-fixture')
  assert.equal((await ask()).status, 'unavailable')
  await addReader({ api, provider: estimated.url }, 'unpriced')
  assert.equal((await ask({ role: 'shadow' })).status, 'answered')
  const second = (await get()).items.find(row => row.source === 'second')
  assert.equal(second.messages, 0)
  assert.equal(second.calls, 2)
  assert.equal(second.failed, 1)
  assert.equal(second.estimated, 1)
  await api('models/connections/uses', 'PUT', {
    purpose: 'reading', selected: { kind: 'program', id: 'claude-code', model: '' }, subscriptionAcknowledged: true,
  })
  assert.equal((await ask({ source: 'first' })).status, 'answered')
  const mixed = await get()
  matchesLedger(mixed, await api('models/usage'))
  assert.equal(mixed.totals.owner.costUsd, priced.totals.owner.costUsd)
  assert.equal(mixed.totals.priced, 3)
  assert.equal(mixed.totals.costUsd, null)
  assert.equal(mixed.totals.unreported, 1)
  assert.equal(mixed.items.find(row => row.source === 'first').unreported, 1)
  const key = mixed.models.find(name => name.includes('Claude Code'))
  if (!key || mixed.models.includes('')) drift.push(['default CLI filter', mixed.models])
  else {
    const filter = '?model=' + encodeURIComponent(key)
    matchesLedger(await get(filter), await api('models/usage' + filter))
    assert.equal((await get(filter)).totals.calls, 1)
  }
  assert.deepEqual((await get('?model=priced')).items, priced.items)
  assert.deepEqual((await get('?model=priced')).models, mixed.models)
  assert.equal((await get('?stage=judge&model=unpriced')).totals.calls, 1)
  console.log('PASS owner, background and connector totals, failed and shadow charges, missing price and unreported temporary CLI', JSON.stringify(mixed.items))
  await core.stop()
  await core.start()
  assert.deepEqual(await get(), mixed)
  assert.deepEqual(drift, [])
  console.log('PASS usage matches each history and live filter, partial price is unknown, default CLI is selectable')
  console.log('PASS restart preserves exact totals without adding spending')
} finally {
  await core.stop()
  await measured.close()
  await estimated.close()
}
