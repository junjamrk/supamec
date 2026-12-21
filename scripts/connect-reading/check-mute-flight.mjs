import assert from 'node:assert/strict'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { Store } from '../../core/storage/store.ts'
import { until, withDemo } from '../session-model/demo-driver.mjs'
import { addReader, demoReading, install } from './check-wait.mjs'
import { inject } from './inject.mjs'
import { direct, moved, signature } from './traffic.mjs'

// Stand in only for the existing low-confidence card. Mute through owner feedback while
// the reader is in flight. Neither the reading jobs nor any responses are manufactured.
async function feedback({ stateDir, rows, api }, action) {
  const [item] = rows(`SELECT i.*,e.data FROM reading_items i JOIN events e ON i.event=e.id ORDER BY i.received DESC LIMIT 1`)
  const sender = JSON.parse(item.data).author
  assert(sender)
  const store = new Store(join(stateDir, 'super-agent.sqlite'))
  let id
  try {
    id = store.funnel.upsertCandidate({
      owner: item.owner, project: 'fixture', stream: item.stream, sender, anchor: item.event,
      tier:'L3',sourceKind:'chat_low_conf',entityKey:null,template:null,title:'Earlier mention',
      quote:'Earlier mention',reason:'Earlier mention',confidence:'low',urgency:'soon',dueAt:null,
      evidence:[{kind:'event',ref:item.event}],occurredAt:item.occurred,updatedAt:item.received,
    }).id
  } finally { store.close() }
  const { mute } = await api('funnel/' + encodeURIComponent(id) + '/feedback', 'POST', { action })
  assert(mute.active)
  assert.equal(mute.target, action === 'mute_sender' ? sender : item.stream)
}

const runs = [
  ['judge', 'mute_sender', 'group', signature],
  ['judge', 'mute_stream', 'group', signature],
  ['deep', 'mute_sender', 'dm', direct],
  ['digest', 'mute_stream', 'group', moved],
]
for (const [stage, action, room, text] of runs) {
  await withDemo([...demoReading, '--compare-reading', '--hold-reading=' + stage], async ctx => {
    const { rows, command, api } = ctx
    await install(ctx)
    await addReader(ctx)
    await addReader(ctx, 'fixture-b', 'shadow')
    const meter = () => rows('SELECT model,stage,role,outcome FROM model_usage ORDER BY seq')
    const active = () => meter().find(call => call.stage === stage && call.model === 'fixture-a')
    const snapshot = () => rows('SELECT rules,judged_at,judge_wait,deep_at,deep_wait,digest_at,digest_wait,draft FROM reading_items')
    try {
      await inject(command, [{ room, text }])
      await until(() => active()?.outcome === 'pending', 'pending ' + stage)
      if (stage !== 'judge') assert(meter().some(row => row.role === 'shadow' && row.outcome === 'ok'))
      await feedback(ctx, action)
      const before = meter().length
      await command('release-reading')
      await until(() => active()?.outcome === 'ok' && snapshot().some(row => row.rules || row[stage + '_wait'] || row[stage === 'judge' ? 'judged_at' : stage + '_at']), 'settled and processed')
      await pause(350)
      console.log(stage, action, JSON.stringify(meter()), JSON.stringify(snapshot()))
      assert.equal(meter().length, before, 'New dispatch after quick mute')
      const [row] = snapshot()
      assert.equal(row[stage === 'judge' ? 'judged_at' : stage + '_at'], null)
      assert(!row.draft)
      assert.equal(rows("SELECT kind FROM reading_findings WHERE kind='change'").length, 0)
      if (stage === 'judge') {
        assert.equal(rows('SELECT * FROM reading_pairs').length, 0)
        assert.equal(rows('SELECT * FROM chat_signals').length, 0)
      }
      assert.equal((await api('models/reading/receipts')).totals.reading.calls, before)
      await command('restart')
      await pause(700)
      assert.equal(meter().length, before)
      console.log('PASS', stage, action, 'paid once and no more dispatch, stale projection, draft or restart replay')
    } finally { await command('release-reading') }
  })
}
