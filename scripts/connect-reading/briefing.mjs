// Share one exact fixture and independent ledger checks across the two user interfaces.
import assert from 'node:assert/strict'
import { until } from '../session-model/demo-driver.mjs'
import { ask, budget, connect } from './check-limits.mjs'
import { inject } from './inject.mjs'
import { moved, decisionFor } from './traffic.mjs'

export const path = row => 'routines/' + row.routineId
export const summary = decisionFor(moved).change
export const tokens = usage => (usage.input + usage.output).toLocaleString('en-US', { maximumFractionDigits: 2 })

export async function prepareBriefing(ctx, estimates = false) {
  const { api, rows, command } = ctx
  const { set, view } = budget(ctx)
  const run = row => api(path(row) + '/run', 'POST', {})
  await connect(ctx)
  await ask(api)
  if (estimates) {
    const program = (await api('runtimes/programs')).programs.find(item => item.id === 'codex')
    assert(program?.specId)
    const { run } = await api('harness/runs', 'POST', { title: 'Testing the unreported count' })
    await api('harness/runs/' + run.runId + '/agents', 'POST', {
      specId: program.specId, prompt: 'Confirm the request', autoStart: true,
    })
    await until(async () => (await api('models/reading/receipts')).totals.owner.unreported > 0, 'fixed ACP call')
  }
  const routines = (await api('routines')).items
  const briefing = routines.find(row => row.match?.builtin === 'briefing')
  const look = routines.find(row => row.match?.builtin === 'look_around')
  await api(path(look), 'PATCH', { plan: { ...look.plan, instructions: 'Find new requests.' } })
  const edited = (await run(look)).routine
  assert.equal(edited.averageUsage.runs, 1)
  assert.equal(edited.averageUsage.calls, 0)
  const { routine: daily } = await api('routines', 'POST', {
    kind: 'daily_checkin', agentSpecId: briefing.agentSpecId, title: 'Release check-in',
    plan: { ...briefing.plan, origin: 'owner', instructions: 'Ask what remains.', silentWhenIdle: true,
      resultsTo: { session: true, briefing: false } },
  })
  const first = await run(daily)
  assert.equal(first.result.state, 'idle')
  assert.equal(first.routine.averageUsage.calls, 1)
  const [measured] = rows("SELECT input,output,cached,measurement FROM model_usage WHERE purpose='daily_checkin'")
  assert.equal(measured.measurement, estimates ? 'estimated' : 'measured')
  for (const key of ['input','output','cached']) assert.equal(first.routine.averageUsage[key], measured[key])
  await inject(command, [{ room: 'group', text: moved }], 60000)
  const results = async () => (await api('routines/results')).items
  const preview = await until(async () => (await results()).find(row => row.text === summary), 'authorized preview')
  await api('models/reading/depth', 'PATCH', { session: preview.sessionId, level: 'digest' })
  const before = await view()
  await set({ dailyTokens: Math.floor(before.used / .5) })
  assert.equal((await view()).mode, 'no_deep')
  await run(briefing)
  const issue = (await results()).find(row => row.kind === 'briefing')
  assert(issue.lines.every(row => !row.note))
  assert.deepEqual(issue.readingLines.flatMap(row => row.note?.kind ?? []).sort(), ['depth','limit','usage'])
  const usage = issue.readingLines.find(row => row.note?.kind === 'usage').note
  if (estimates) {
    assert.equal(usage.owner.unreported, 1)
    assert.equal(usage.reading.estimated, usage.reading.calls)
    assert.equal(first.routine.averageUsage.estimatedRuns, 1)
  }
  const { totals } = await api('models/reading/receipts')
  for (const origin of ['owner','reading']) {
    const [ledger] = rows('SELECT count(*) calls,sum(input) input,sum(output) output,sum(cached) cached FROM model_usage WHERE origin=?', origin)
    for (const key of ['calls','input','output','cached']) {
      assert.equal(usage[origin][key], ledger[key])
      assert.equal(usage[origin][key], totals[origin][key])
    }
    console.log('PASS daily note = receipts = SQLite', origin, JSON.stringify(ledger))
  }
  await inject(command, [], 60000)
  await set({ paused: true })
  const paused = await run(daily)
  assert.equal(paused.result.state, 'waiting')
  assert.equal(paused.routine.readingWait, 'paused')
  assert.deepEqual(paused.routine.averageUsage, first.routine.averageUsage)
  const [waiting, idle] = (await api(path(daily) + '/runs')).items
  assert.equal(waiting.state, 'waiting')
  assert.equal(waiting.usage, undefined)
  assert.equal(idle.usage.calls, 1)
  assert.equal(tokens(idle.usage), tokens(measured))
  assert((await results()).some(row => row.note?.kind === 'limit' && row.note.mode === 'paused'))
  console.log('PASS one', measured.measurement, 'run and an unbilled wait; no activity on edited builtin', JSON.stringify(first.routine.averageUsage))
  return { usage, edited, daily: paused.routine, session: preview.sessionId }
}
