// Exercise the production reading queue and inbound gate with a writable loopback source.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { until, withDemo } from '../session-model/demo-driver.mjs'
import { addReader, demoReading, install } from './check-wait.mjs'
import { inject } from './inject.mjs'
import { addressed, direct, signature } from './traffic.mjs'

await withDemo(demoReading, async ctx => {
  const { api, command, rows, stateDir } = ctx
  const work = () => rows(`SELECT lane,direct,judged_at,judge_wait,deep_at,deep_wait,notified_at,rules,
    json_extract(judgment,'$.should_speak') AS speak FROM reading_items ORDER BY received,event`)
  const calls = stage => rows('SELECT id FROM model_usage WHERE stage=?', stage).length
  const expect = (test, name) => until(test, name, 9000).catch(error => {
    console.log(JSON.stringify({ work: work(), judge: calls('judge'), deep: calls('deep') }))
    throw error
  })
  const sent = async () => {
    await command('receipts')
    return JSON.parse(readFileSync(join(stateDir, 'receipts.json'), 'utf8'))
  }
  await install(ctx)
  await inject(command, [{room: 'dm', text: direct}, {room: 'group', text: signature}], 2000)
  await expect(() => work().filter(item => item.judge_wait === 'no_reading_source').length === 2, 'waiting for a reading source')
  const sessions = (await api('sessions')).sessions.filter(s => s.source?.id === 'slack' && s.canDeliver)
  const route = kind => 'sessions/' + encodeURIComponent(sessions.find(item => item.kind === kind).id)
  const dm = route('person')
  const group = route('group')
  const deliveries = async path => (await api(path + '/deliveries')).items
  const drafts = async path => (await deliveries(path)).filter(row => row.state === 'draft')
  const incoming = async (room, text) => inject(command, [{ room, text }], 2000)
  for (const path of [dm, group]) await api(path, 'PATCH', { level: 'auto_undo' })
  await addReader(ctx)
  const first = await expect(async () => (await drafts(dm))[0], 'direct reply for review')
  assert.equal(first.channel, 'needs')
  assert.equal(first.level, 'ask')
  assert.equal(first.undo, undefined)
  assert.equal(first.text, '我先核对一下记录。')
  await expect(() => work().filter(item => item.deep_at).length === 2, 'unaddressed action read')
  assert.equal(calls('judge'), 2)
  assert.equal(calls('deep'), 2)
  assert.equal(rows('SELECT event_id FROM perception_judgments').length, 0)
  assert.deepEqual(await sent(), [])
  console.log('PASS direct message judged once, one deep call, one manual needs card under auto_undo, no send')

  assert.equal(work().filter(item => item.speak).length, 1)
  assert.equal((await deliveries(group)).length, 0)
  await incoming('group', addressed)
  const mentioned = await expect(async () => (await drafts(group))[0], 'addressed group card')
  assert.equal(mentioned.level, 'ask')
  assert.equal(mentioned.text, first.text)
  assert.equal(mentioned.undo, undefined)
  assert.equal((await drafts(dm))[0].id, first.id)
  assert.equal(calls('judge'), 3)
  assert.equal(calls('deep'), 3)
  assert.deepEqual(await sent(), [])
  console.log('PASS unaddressed group request has no draft, direct mention creates one manual draft, no cross-session replacement')

  await command('restart')
  await expect(async () => (await api('sources')).items.some(s => s.id === 'slack.user' && s.phase === 'connected'), 'source restored')
  await pause(600)
  assert.equal((await drafts(dm))[0].id, first.id)
  assert.equal((await drafts(group))[0].id, mentioned.id)
  assert.equal(calls('judge'), 3)
  assert.equal(calls('deep'), 3)
  assert.deepEqual(await sent(), [])
  console.log('PASS restart preserves both drafts and never repeats decisions or sends')
})
