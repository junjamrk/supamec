import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { setTimeout as pause } from 'node:timers/promises'
import { until } from '../session-model/demo-driver.mjs'
import { isolate } from './core.mjs'
import { installPrograms } from './fixture-program.mjs'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
const core = await isolate()
const { api, rows, stop } = core
const cli = installPrograms(core.bin, { programs: ['codex'], adapter: false })
// This disposable program never reports token measurements.
writeFileSync(cli.codex, `#!${process.execPath}
const args = process.argv.slice(2)
if (args[0] === '--version') console.log('codex 2.5.0')
else if (args.join(' ') === 'login status') console.error('Logged in')
else if (args[0] === 'exec') {
  const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))
  if (input.evidence?.task !== 'daily_checkin') process.exit(2)
  const text = JSON.stringify({message: 'What remains on the release?'})
  console.log(JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text}}))
  console.log(JSON.stringify({type: 'turn.completed'}))
} else process.exit(2)`)
const start = () => core.start({ chiefModel: {
  model: 'offline-chief', async turn() { assert.fail('Invoked the interactive Chief') },
} })
const limit = estimatedCalls => api('models/reading/limits', 'PATCH', {
  estimatedCalls, subscriptionPercent: 10, reservePercent: 25,
})
const attempts = () => rows("SELECT sourceKind, stage, purpose, measurement, outcome FROM model_usage WHERE purpose='daily_checkin'")
try {
  await start()
  await api('models/connections/uses', 'PUT', {
    purpose: 'reading', selected: { kind: 'program', id: 'codex', model: 'fixture-a' }, subscriptionAcknowledged: true,
  })
  const briefing = (await api('routines')).items.find(row => row.match?.builtin === 'briefing')
  const { routine } = await api('routines', 'POST', {
    kind: 'daily_checkin', title: 'Check-in', agentSpecId: briefing.agentSpecId,
    plan: { ...briefing.plan, origin: 'owner', instructions: 'Check the release.' },
  })
  const path = 'routines/' + routine.routineId
  const list = async () => (await api(path + '/runs')).items
  const status = async () => (await api(path)).routine
  // One allowed subscription call, reserved in full for judgments.
  await limit(10)
  const held = await api(path + '/run', 'POST', {})
  assert.equal(held.result.state, 'waiting')
  assert.equal(held.routine.readingWait, 'limit')
  assert.equal(held.routine.averageUsage, undefined)
  assert.deepEqual(attempts(), [])
  const [pending] = await list()
  await stop()
  await start()
  assert.equal((await status()).readingWait, 'limit')
  assert.deepEqual(attempts(), [])
  console.log('PASS fixed CLI with one reserved call: daily check-in holds without spending, including after restart')
  await limit(40)
  await until(async () => (await list())[0]?.state === 'completed', 'increased limit')
  const [complete] = await list()
  assert.equal(complete.occurrenceKey, pending.occurrenceKey)
  assert.deepEqual(complete.usage, { calls: 1, input: null, output: null, cached: null, costUsd: null, estimated: 0, unreported: 1 })
  assert.deepEqual((await status()).averageUsage, {
    runs: 1, calls: 1, input: null, output: null, cached: null, costUsd: null, estimatedRuns: 0, unreportedRuns: 1,
  })
  await limit(50)
  await pause(180)
  assert.deepEqual(attempts().map(row => Object.values(row)), [['subscription', 'digest', 'daily_checkin', 'unreported', 'ok']])
  console.log('PASS higher cap resumes the same occurrence once; missing CLI token counts remain unknown in both views')
} finally { await stop() }
