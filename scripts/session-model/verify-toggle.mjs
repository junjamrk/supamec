// A pending automatic send stops as soon as the owner mutes or lowers the level, even for a moment,
// and concurrent re-checks still send a due card exactly once.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { withDemo, until } from './demo-driver.mjs'

await withDemo(['--verify-sources', '--cards'], async ({ api, command, stateDir }) => {
  await api('sources/slack.user/install', 'POST', {})
  const dm = await until(async () => (await api('sessions')).sessions
    .find(s => s.source?.id === 'slack' && s.kind === 'person' && s.canDeliver), 'connected direct message')
  const path = 'sessions/' + encodeURIComponent(dm.id)
  const deliveries = async () => (await api(path + '/deliveries')).items
  const decide = (card, body) => api(path + '/deliveries/' + encodeURIComponent(card.id) + '/decision', 'POST', { version: card.version, ...body })
  const visible = card => decide(card, { decision: 'visible', continuousMs: 1000 })
  const sent = async () => {
    await command('receipts')
    return JSON.parse(readFileSync(join(stateDir, 'receipts.json'), 'utf8')).length
  }
  const clear = async () => {
    for (const card of (await deliveries()).filter(d => d.state === 'draft')) await decide(card, { decision: 'reject' })
  }
  const setDefault = level => api('policy/autonomy', 'PUT', { action: 'reply_1to1', audience: 'known_1to1', level })
  async function armed(seconds) {
    const prior = new Set((await deliveries()).map(d => d.id))
    await command('dm')
    const card = await until(async () => (await deliveries())
      .find(d => !prior.has(d.id) && d.state === 'draft' && d.level === 'auto_undo'), 'auto_undo card')
    let view
    for (let i = 0; i < seconds; i++) {
      view = await visible(card)
      await sleep(1000)
    }
    return { card, view }
  }

  await sleep(1500)
  await clear()
  await setDefault('auto_undo')
  const before = await sent()
  const toggles = {
    mute: [() => api(path, 'PATCH', { muted: true }), () => api(path, 'PATCH', { muted: false })],
    'session level': [() => api(path, 'PATCH', { level: 'ask' }), () => api(path, 'PATCH', { level: null })],
    'default level': [() => setDefault('ask'), () => setDefault('auto_undo')],
  }
  for (const [name, [lower, restore]] of Object.entries(toggles)) {
    const { card } = await armed(3)
    await lower()
    await restore()
    const after = (await deliveries()).find(d => d.id === card.id)
    assert.deepEqual([after.level, after.state], ['ask', 'draft'], name + ' left the card armed')
    await clear()
    console.log('PASS a brief', name, 'change turned the pending automatic send into ask')
  }
  assert.equal(await sent(), before)

  const { card, view } = await armed(59)
  assert.equal(view.state, 'draft')
  await Promise.all([visible(card), ...Array.from({ length: 8 }, (_, i) => api(path, 'PATCH', { pinned: i % 2 === 0 }))])
  // The client keeps reporting visibility while the card is on screen.
  let final = (await deliveries()).find(d => d.id === card.id)
  for (let i = 0; i < 10 && final.state === 'draft'; i++) {
    await Promise.all([visible(card).catch(() => null), api(path, 'PATCH', { pinned: i % 2 === 0 })])
    await sleep(1000)
    final = (await deliveries()).find(d => d.id === card.id)
  }
  assert.equal(final.state, 'confirmed', JSON.stringify(final))
  await sleep(1500)
  assert.equal(await sent(), before + 1)
  console.log('PASS the last visible second and eight concurrent re-checks sent the due card once')
})
