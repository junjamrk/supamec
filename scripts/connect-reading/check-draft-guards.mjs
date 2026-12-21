// The delayed reader sees older requests too. Only the latest unanswered one may receive a card.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { until, withDemo } from '../session-model/demo-driver.mjs'
import { addReader, demoReading, install } from './check-wait.mjs'
import { inject } from './inject.mjs'
import { direct, signature } from './traffic.mjs'

async function noSend({ command, stateDir, rows }) {
  assert.equal(rows("SELECT idempotency_key FROM personal_outbound_intents WHERE project LIKE 'session/%'").length, 0)
  await command('receipts')
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, 'receipts.json'), 'utf8')), [])
}

await withDemo(demoReading, async ctx => {
  const { api, rows, command } = ctx
  const dm = text => inject(command, [{room:'dm', text}], 2000)
  const waiting = () => rows("SELECT event FROM reading_items WHERE judge_wait='no_reading_source'").length
  const calls = () => rows("SELECT id FROM model_usage WHERE stage IN ('deep','judge')").length
  const completed = count => until(() =>
    rows('SELECT event FROM reading_items WHERE deep_at IS NOT NULL AND projected_at IS NOT NULL').length === count,
    'deep read and projection ' + count)
  await install(ctx)
  await dm(direct)
  await until(() => waiting() === 1, 'first pending')
  await dm(signature)
  await until(() => waiting() === 2, 'newer pending')
  const room = (await api('sessions')).sessions.find(s => s.source?.id === 'slack' && s.kind === 'person')
  const patch = body => api('sessions/' + encodeURIComponent(room.id), 'PATCH', body)
  await patch({level:'auto_undo'})
  await addReader(ctx)
  await completed(2)
  await inject(command, [], 2000)
  await until(() => rows('SELECT event FROM reading_items WHERE digest_at IS NOT NULL').length === 2, 'first digest')
  assert.equal(calls(),4)
  await noSend(ctx)
  console.log('PASS a delayed reply cannot attach to a superseded request even in the same conversation')
  await patch({muted:true})
  await dm(direct)
  await until(() => rows("SELECT event FROM reading_items WHERE rules='muted' AND judged_at IS NULL").length === 1, 'muted message')
  await pause(400)
  assert.equal(calls(),4)
  await noSend(ctx)
  console.log('PASS muted conversation has no new decision, analysis or draft')
  await patch({muted:false,level:'observe'})
  await dm(direct)
  await completed(3)
  await noSend(ctx)
  console.log('PASS observe-only prevents an otherwise eligible inbound card')
  await patch({level:'auto_undo'})
  await api('stop','POST',{ stopped:true, reason:'local-demo' })
  await dm(direct)
  await completed(4)
  await noSend(ctx)
  await command('restart')
  await until(async () => (await api('sources')).items.some(s => s.id === 'slack.user' && s.phase === 'connected'), 'restore')
  assert.equal((await api('stop')).stopped, true)
  await api('stop','POST',{ stopped:false, reason:'local-demo' })
  await pause(500)
  await noSend(ctx)
  console.log('PASS stop blocks the draft, restart and resume never authorize a send')
})

await withDemo(demoReading, async ctx => {
  await install(ctx)
  await inject(ctx.command, [{room:'dm',text:direct}])
  await until(() => ctx.rows("SELECT event FROM reading_items WHERE judge_wait='no_reading_source'").length, 'waiting')
  await ctx.api('sources/slack.user/disconnect', 'POST', {})
  await addReader(ctx)
  await pause(800)
  assert.equal(ctx.rows("SELECT id FROM model_usage WHERE stage IN ('deep','judge')").length,0)
  await noSend(ctx)
  console.log('PASS disconnect before reader activation prevents any decision, analysis or draft')
})
