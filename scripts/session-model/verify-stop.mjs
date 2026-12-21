import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { withDemo, until } from './demo-driver.mjs'

await withDemo(['--verify-sources', '--cards'], async ({api, command, stateDir, rows}) => {
  await api('sources/slack.user/install', 'POST', {})
  const room = (await api('sessions')).sessions.find(s => s.source?.id === 'slack' && s.kind === 'person')
  const path = 'sessions/' + encodeURIComponent(room.id)
  await api(path, 'PATCH', {level: 'auto_undo'})
  const cards = async () => (await api(path + '/deliveries')).items.filter(d => d.state === 'draft')
  const report = async (card, decision = 'visible', status = 200) => api(
    path + '/deliveries/' + encodeURIComponent(card.id) + '/decision', 'POST', {version:card.version, decision}, status)
  const pause = async stopped => {
    const saved = await api('stop', 'POST', {stopped, reason:'local-demo'})
    assert.equal(saved.owner, room.owner)
    assert.equal(saved.stopped, stopped)
    assert.deepEqual(saved, await api('stop'))
  }

  await until(async () => (await cards()).length, 'initial delivery')
  await command('dm')
  const before = await until(async () => (await cards()).find(d => d.level === 'auto_undo'), 'undo window')
  const original = JSON.parse(rows('SELECT data FROM personal_outbound_intents WHERE idempotency_key=?', before.id)[0].data).op.text
  assert.equal(before.text, original + ' 〔AI分身 · h1〕')
  const running = await report(before)
  assert.equal(running.undo.phase, 'counting')
  const pulseAt = async (continuousMs, status = 200) => api(
    path + '/deliveries/' + encodeURIComponent(before.id) + '/decision',
    'POST', {version:before.version, decision:'visible', continuousMs}, status)
  await pulseAt(-1, 400)
  await pulseAt(4001, 400)
  const start = Date.now()
  const honest = await pulseAt(4000)
  assert.ok(honest.undo.visibleMs < 4000)
  await new Promise(resolve => setTimeout(resolve, 380))
  const lostFocus = await pulseAt(0)
  assert.equal(lostFocus.undo.visibleMs, honest.undo.visibleMs)
  await new Promise(resolve => setTimeout(resolve, 250))
  const limited = await pulseAt(120)
  assert.equal(limited.undo.visibleMs, honest.undo.visibleMs + 120)
  console.log('PASS server ceiling and short focus break', running.undo.visibleMs,
    honest.undo.visibleMs, lostFocus.undo.visibleMs, limited.undo.visibleMs, 'in', Date.now() - start, 'ms')
  await pause(true)
  const [paused] = await cards()
  console.log('After pause', {level:paused.level, phase:paused.undo?.phase})
  assert.equal(paused.text, original)
  assert.equal(paused.id, before.id)
  assert.equal(paused.level, 'ask')
  assert.equal(paused.undo, undefined)
  await report(paused, 'approve', 423)
  await command('restart')
  await until(async () => (await api('sources')).items.some(i => i.id === 'slack.user' && i.phase === 'connected'), 'source recovery')
  assert.equal((await api('stop')).stopped, true)
  await pause(false)
  const [resumed] = await cards()
  const pulse = await report(resumed)
  assert.equal(pulse.level, 'ask')
  assert.equal(pulse.undo, undefined)
  assert.equal(pulse.state, 'draft')
  await report(resumed, 'reject')
  await command('dm')
  const fresh = await until(async () => (await cards()).find(d => d.level === 'auto_undo'), 'fresh window')
  assert.equal(fresh.undo.phase, 'waiting')
  assert.notEqual(fresh.id, before.id)
  await report(fresh, 'reject')
  await command('receipts')
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, 'receipts.json'), 'utf8')), [])
  console.log('PASS restart kept the pause. Resuming did not rearm an old draft. A fresh message got a new undo window. No sends.')
})
