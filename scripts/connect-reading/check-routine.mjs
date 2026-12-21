import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { until } from '../session-model/demo-driver.mjs'
import { isolate } from './core.mjs'
import { startFixture } from './fixture-server.mjs'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
const requests = []
const server = await startFixture({ respond(body) {
  const { evidence } = JSON.parse(body.messages.at(-1).content)
  requests.push({ body, evidence })
  if (body.model === 'malformed') return {}
  if (evidence.instructions === 'Remain silent.') return { message: null }
  return { message: evidence.task === 'daily_checkin' ? 'Private check-in for owner' : 'One new check-in' }
} })
const core = await isolate({ allow: [server.url] })
const { api, rows, stop } = core
const start = () => core.start({ chiefModel: {
  model: 'offline-chief', async turn() { assert.fail('Invoked the interactive Chief') },
} })
const setReader = async (model = 'fixture-a') => {
  const { id } = await api('models/connections', 'POST', { name: model, models: [model], baseUrl: server.url, wireApi: 'chat' })
  await api('models/connections/uses', 'PUT', { purpose: 'reading', selected: { id, kind: 'provider', model } })
}
const setPause = paused => api('models/reading/limits', 'PATCH', { paused })
const list = async () => (await api('routines')).items
const path = task => 'routines/' + task.routineId
const run = (task, status) => api(path(task) + '/run', 'POST', {}, status)
const history = async task => (await api(path(task) + '/runs')).items
const show = async task => (await api(path(task))).routine
const recovered = async task => until(async () => {
  const [item] = await history(task)
  return item?.state === 'completed' && item
}, 'recovered occurrence')
try {
  await start()
  const builtins = await list()
  const briefing = builtins.find(r => r.match?.builtin === 'briefing')
  const look = builtins.find(r => r.match?.builtin === 'look_around')
  assert(briefing && look)
  await run(briefing)
  await run(look)
  assert.equal((await show(briefing)).averageUsage, undefined)
  const plan = { ...briefing.plan, instructions: 'Write one sentence.', silentWhenIdle: false }
  await api(path(briefing), 'PATCH', { plan })
  assert.equal((await run(briefing)).result.result, 'No new activity.')
  assert.equal((await history(briefing))[0].usage.calls, 0)
  assert.equal(requests.length, 0)
  console.log('PASS default briefing and look-around, edited non-silent briefing with no content: zero calls')
  const { routine: daily } = await api('routines', 'POST', {
    kind: 'daily_checkin', agentSpecId: briefing.agentSpecId, title: 'Release check-in',
    plan: { ...plan, origin: 'owner', instructions: 'Ask what remains.', resultsTo: { session: true, briefing: true } },
  })
  const noSource = await run(daily)
  assert.equal(noSource.result.state, 'waiting')
  assert.equal(noSource.routine.readingWait, 'no_reading_source')
  assert.equal(noSource.routine.averageUsage, undefined)
  const [pending] = await history(daily)
  assert.equal(pending.state,'waiting')
  assert.equal(pending.readingWait, 'no_reading_source')
  await stop()
  await start()
  assert.equal((await show(daily)).readingWait, 'no_reading_source')
  assert.equal(requests.length, 0)
  await setReader()
  const awake = await recovered(daily)
  assert.equal(awake.occurrenceKey, pending.occurrenceKey)
  assert.equal(awake.usage.calls, 1)
  assert.equal((await show(daily)).readingWait, undefined)
  assert.equal(requests.length, 1)
  console.log('PASS missing reader waits through restart; selection executes the same daily check-in once')
  const summary = await run(briefing)
  assert.equal(summary.result.result, 'One new check-in')
  assert.equal(requests[1].evidence.task, 'briefing')
  assert(!JSON.stringify(requests[1]).includes('Private check-in for owner'))
  assert(!requests[1].body.tools?.length)
  const { input, output, cached } = server.calls[1]
  const [metered] = await history(briefing)
  assert.deepEqual(metered.usage, { calls: 1, input, output, cached, costUsd: null, unreported: 0, estimated: 0 })
  const empty = await run(briefing)
  assert.equal(requests.length, 2)
  assert.equal(empty.result.result, 'No new activity.')
  const expected = { runs: 3, calls: 1 / 3, input: input / 3, output: output / 3, cached: cached / 3,
    costUsd: null, estimatedRuns: 0, unreportedRuns: 0 }
  assert.deepEqual(empty.routine.averageUsage, expected)
  assert.deepEqual((await list()).find(r => r.routineId === briefing.routineId).averageUsage, expected)
  const ledger = rows("SELECT origin, purpose, stage, routineRun FROM model_usage ORDER BY seq")
  assert.deepEqual(ledger.map(row => row.purpose), ['daily_checkin', 'automation'])
  assert(ledger.every(row => row.origin === 'reading' && row.stage === 'digest' && /^[a-f0-9]{64}$/.test(row.routineRun)))
  console.log('PASS one changed briefing in three edited runs; metered totals and averages match the provider; no tools or private row body')
  await setPause(true)
  assert.equal((await run(daily)).routine.readingWait, 'paused')
  assert.equal((await show(daily)).averageUsage.runs, 1)
  await stop()
  await start()
  assert.deepEqual((await show(briefing)).averageUsage, expected)
  assert.equal((await show(daily)).readingWait, 'paused')
  assert.equal(requests.length, 2)
  await setPause(false)
  await recovered(daily)
  assert.equal((await show(daily)).averageUsage.runs, 2)
  assert.equal(requests.length, 3)
  console.log('PASS pause blocks scheduled reading, does not count as an empty run, unpause completes once; totals survive restart')
  await setReader('malformed')
  assert.equal((await run(daily)).routine.readingWait, 'invalid_response')
  await stop()
  await start()
  await pause(400)
  assert.equal(requests.length, 4)
  await setReader('fixture-b')
  const repaired = await recovered(daily)
  assert.equal(repaired.usage.calls, 2)
  assert.equal(requests.length, 5)
  assert.equal(rows('SELECT 1 FROM personal_outbound_intents').length, 0)
  assert.equal(rows('SELECT 1 FROM outbound_intents').length, 0)
  console.log('PASS invalid provider reply waits without a retry loop; replacement completes once and both physical attempts are counted')
  await api(path(briefing), 'PATCH', { plan: { ...plan, instructions: 'Remain silent.' } })
  const before = requests.length
  assert.equal((await run(briefing)).result.state, 'idle')
  assert.equal(requests.length, before + 1)
  await stop()
  await start()
  assert.equal((await run(briefing)).result.state, 'idle')
  assert.equal(requests.length, before + 1)
  await run(daily)
  assert.equal((await run(briefing)).result.state, 'idle')
  assert.equal(requests.length, before + 3)
  console.log('PASS silent result survives restart; unchanged rows do not call again, a new contribution wakes the edited briefing')
  await setPause(true)
  assert.equal((await run(daily)).routine.readingWait, 'paused')
  const pausedCount = async () => (await api('models/reading/limits')).waiting
    .filter(row => row.reason === 'paused').reduce((n, item) => n + item.count, 0)
  assert.equal(await pausedCount(), 1)
  const changed = await api(path(daily), 'PATCH', { plan: { ...daily.plan, instructions: 'Changed instructions.' } })
  assert.equal(changed.routine.readingWait, undefined)
  assert.equal(await pausedCount(), 0)
  assert.equal((await history(daily))[0].state, 'interrupted')
  await api(path(daily), 'PATCH', { plan: daily.plan })
  assert.equal((await show(daily)).readingWait, undefined)
  assert.equal(await pausedCount(), 0)
  const calls = (await api('models/usage')).totals.calls
  const { routine: temporary } = await api('routines', 'POST', {
    kind: 'daily_checkin', agentSpecId: daily.agentSpecId, title: 'Remove after pausing', plan: daily.plan,
  })
  assert.equal((await run(temporary)).routine.readingWait, 'paused')
  assert.equal(await pausedCount(), 1)
  await api(path(temporary), 'DELETE')
  assert.equal(await pausedCount(), 0)
  await stop()
  await start()
  assert.equal(await pausedCount(), 0)
  assert.equal((await api('models/usage')).totals.calls, calls)
  assert.equal((await history(daily))[0].state, 'interrupted')
  console.log('PASS waiting count 1 -> 0 across edit, undo of edit, deletion and restart, no usage lost')
  await setPause(false)
  await pause(180)
  assert.equal(requests.length, before + 3)
  console.log('PASS edited instructions cannot inherit an occurrence waiting under the old plan')
  await setPause(true)
  assert.equal((await run(daily)).routine.readingWait, 'paused')
  const [queued] = await history(daily)
  await api(path(daily), 'PATCH', { state: 'paused' })
  await setPause(false)
  await pause(180)
  assert.equal(requests.length, before + 3)
  assert.equal(await pausedCount(), 1)
  await api(path(daily), 'PATCH', { state: 'active' })
  const completed = await recovered(daily)
  assert.equal(completed.occurrenceKey, queued.occurrenceKey)
  assert.equal(await pausedCount(), 0)
  assert.equal(requests.length, before + 4)
  await stop()
  await start()
  await pause(160)
  assert.equal(requests.length, before + 4)
  console.log('PASS resume after global recovery only runs the re-enabled automation once, same occurrence after restart')
} finally {
  await stop()
  await server.close()
}
