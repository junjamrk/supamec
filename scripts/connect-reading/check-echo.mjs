// The only seeded state is a synthetic outgoing receipt. Slack, Core, the ledger
// and the provider all use the normal demo paths with a fresh state per run.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as pause } from 'node:timers/promises'
import { OutboundEchoRegistry } from '../../core/outbound/echo.ts'
import { AI_AVATAR_MARKER } from '../../core/proactivity/anti-pingpong.ts'
import { until, withDemo } from '../session-model/demo-driver.mjs'
import { demoReading, addReader, install } from './check-wait.mjs'
import { day, moved, signature } from './traffic.mjs'
import { inject } from './inject.mjs'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
const group = text => ({ room: 'group', text })

async function prepare({ stateDir, rows, api, ...ctx }, compare = false) {
  await install({ api })
  await addReader({ api, ...ctx })
  if (compare) await addReader({ api, ...ctx }, 'fixture-b', 'shadow')
  const file = join(stateDir, 'super-agent.sqlite')
  assert.equal(rows('PRAGMA database_list').find(r => r.name === 'main').file, file)
  function receipt(text, exactId = false) {
    const [{ owner, stream, event, occurred }] = rows('SELECT owner,stream,event,occurred FROM reading_items')
    const db = new DatabaseSync(file, { timeout: 2500 })
    try {
      new OutboundEchoRegistry(db).record({
        owner, stream, createdAt: Date.parse(occurred), messageId: exactId ? event : 'test-receipt',
        text, sendChannel: 'lark_cli_auto',
      })
    } finally { db.close() }
  }
  const usage = () => rows("SELECT id,model,stage,outcome FROM model_usage WHERE origin='reading' ORDER BY seq")
  const state = () => rows(`SELECT rules, judgment IS NOT NULL AS judged, judge_wait, judge_call,
    digest_at IS NOT NULL AS digested, digest_wait, deep_at IS NOT NULL AS deep, draft FROM reading_items`)
  const tasks = async () => (await api('ledger')).pending_me.filter(t => t.systemOfRecord === 'chat')
  async function verifyRestart() {
    const calls = usage()
    await ctx.command('restart')
    await pause(800)
    assert.deepEqual(usage(), calls)
    assert.equal(rows('SELECT 1 FROM chat_work WHERE done=0').length, 0)
    assert.equal(rows("SELECT 1 FROM personal_outbound_intents WHERE project LIKE 'session/%'").length, 0)
  }
  return { receipt, usage, state, tasks, verifyRestart }
}

await withDemo(demoReading, async ctx => {
  const { command } = ctx
  const { receipt, usage, state, tasks, verifyRestart } = await prepare(ctx)
  await inject(command, [day[0].rows[0]])
  await until(() => state()[0]?.digested, 'ordinary group message')
  const initial = usage()
  receipt(moved)
  await inject(command, [group(moved), group('Fixture ' + AI_AVATAR_MARKER)], 2500)
  await until(() => state().filter(s => s.rules === 'echo').length === 2, 'text and marker')
  assert.deepEqual(usage(), initial)
  assert(state().filter(s => s.rules).every(s => !s.judge_call && !s.judged && !s.digested && !s.draft))
  await verifyRestart()
  await inject(command, [group(signature)], 2500)
  await until(async () => (await tasks()).some(t => t.conclusion.includes('签')), 'ordinary request')
  await inject(command, [{ room: 'dm', text: moved }], 2500)
  await until(() => state().filter(s => s.judged && s.digested).length === 3, 'same text in another room')
  assert.equal((await tasks()).length, 1)
  assert.equal(state().length, 5)
  console.log('PASS marker and in-room hash retained without judgment or charge. Same text in a different room read.')
})

for (const [stage, mixed] of [['judge', false], ['judge', true], ['digest', true]]) {
  await withDemo([...demoReading, '--compare-reading', '--hold-reading=' + stage], async ctx => {
    const { command, rows, api } = ctx
    const { receipt, usage, state, tasks, verifyRestart } = await prepare(ctx, true)
    await inject(command, (mixed ? [moved, signature] : [signature]).map(group))
    await until(() => usage().some(r => r.model === 'fixture-a' && r.stage === stage && r.outcome === 'pending'), stage)
    receipt(mixed ? moved : signature, !mixed)
    await command('release-reading')
    await until(() => state().some(s => s.rules === 'echo'), 'late receipt')
    if (mixed) await until(() => state().some(s => s.judged && s.deep && s.digested && !s.rules), 'unaffected request')
    const calls = usage()
    const ignored = state().filter(s => s.rules === 'echo')
    assert.equal(ignored.length, 1)
    assert(!ignored[0].draft && !ignored[0].digested)
    if (stage === 'judge') {
      assert(!ignored[0].judged && !ignored[0].judge_call)
      assert.equal(rows('SELECT 1 FROM reading_pairs').length, Number(mixed))
    }
    assert.equal(calls.filter(r => r.stage === 'judge' && r.model === 'fixture-a').length, 1)
    assert.equal(calls.filter(r => r.stage === 'digest').length, Number(mixed))
    assert(calls.every(r => r.outcome === 'ok'))
    assert.equal(rows("SELECT 1 FROM reading_findings WHERE kind='change'").length, 0)
    if (!mixed) {
      assert.equal(calls.length, 1)
      assert.equal(rows('SELECT 1 FROM chat_signals').length, 0)
    }
    assert.equal((await api('models/reading/receipts')).totals.reading.calls, calls.length)
    await verifyRestart()
    const actual = await tasks()
    assert.equal(actual.length, Number(mixed))
    if (mixed) assert(actual[0].conclusion.includes('签'))
    console.log('PASS late delivery receipt at', stage, { mixed, calls: calls.length, tasks: actual.length })
  })
}
