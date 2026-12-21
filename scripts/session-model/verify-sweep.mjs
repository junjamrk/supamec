// One pending automatic send that fails does not hold back the others. The 15-second sweep settles each card
// on its own: the card behind the failing one still goes out, the failing card waits for the owner at ask (its
// session shows "needs you"), and nothing is sent twice. Real Core, its real maintenance timer, Slack fixture.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { withDemo, until } from './demo-driver.mjs'

await withDemo(['--verify-sources', '--cards'], async ({ api, command, stateDir }) => {
  await api('sources/slack.user/install', 'POST', {})
  const sessions = async () => (await api('sessions')).sessions
  const dm = await until(async () => (await sessions())
    .find(s => s.source?.id === 'slack' && s.kind === 'person' && s.canDeliver), 'connected direct message')
  const group = (await sessions()).find(s => s.source?.id === 'slack' && s.kind === 'group')
  const route = s => 'sessions/' + encodeURIComponent(s.id)
  const deliveries = async s => (await api(route(s) + '/deliveries')).items
  const decide = (s, card, body) =>
    api(route(s) + '/deliveries/' + encodeURIComponent(card.id) + '/decision', 'POST', { version: card.version, ...body })
  const find = async (s, card) => (await deliveries(s)).find(d => d.id === card.id)
  const sent = async () => {
    await command('receipts')
    return JSON.parse(readFileSync(join(stateDir, 'receipts.json'), 'utf8'))
  }
  async function arm(s, name) {
    const prior = new Set((await deliveries(s)).map(d => d.id))
    await command(name)
    return until(async () => (await deliveries(s)).find(d => !prior.has(d.id) && d.state === 'draft'), name + ' card')
  }

  await until(async () => (await deliveries(dm)).some(d => d.messageId && d.state === 'draft'), 'first live card')
  for (const card of (await deliveries(dm)).filter(d => d.state === 'draft')) await decide(dm, card, { decision: 'reject' })
  for (const s of [dm, group]) await api(route(s), 'PATCH', { level: 'auto_undo' })
  // The first automatic reply in the group is a first contact; the owner approves it, as in verify-audience.
  const first = await arm(group, 'group')
  assert(first.redLines.includes('first_contact'))
  await decide(group, first, { decision: 'approve', acknowledgedRedLines: true })
  await until(async () => (await sent()).length === 1, 'the approved first contact')

  const failing = await arm(dm, 'dm')
  const behind = await arm(group, 'group')
  assert.deepEqual([failing.level, behind.level], ['auto_undo', 'auto_undo'])
  // Both windows elapse while the source is recovering, so no pulse sends them: only the sweep can.
  await command('hold-recovery')
  await command('break-claim-dm')
  for (let visible = 0; visible < 62_000; visible += 2000) {
    for (const [s, card] of [[dm, failing], [group, behind]]) await decide(s, card, { decision: 'visible', continuousMs: 2000 })
    await sleep(2000)
  }
  for (const [s, card] of [[dm, failing], [group, behind]]) {
    assert.deepEqual([(await find(s, card)).state, (await find(s, card)).undo.phase], ['draft', 'elapsed'])
  }
  const before = (await sent()).length
  await command('release-recovery')

  // Two sweeps at most: the card behind the failing one is sent.
  const settled = await until(async () => (await find(group, behind)).state === 'confirmed', 'the card behind the failing one', 34_000)
    .catch(async error => {
      console.log('after two sweeps:', JSON.stringify({ failing: await find(dm, failing), behind: await find(group, behind) }))
      throw error
    })
  assert(settled)
  const held = await find(dm, failing)
  assert.deepEqual([held.state, held.level], ['draft', 'ask'])
  assert.equal((await sessions()).find(s => s.id === dm.id).attention, 'needs')
  console.log('PASS the card behind a failing card was sent by the sweep; the failing card waits for the owner at ask')

  // Further sweeps send nothing more, and the held card does not go out on its own once the fault clears.
  await command('heal-claim')
  await sleep(32_000)
  const after = await sent()
  assert.equal(after.length, before + 1)
  assert.equal(after.at(-1).channel, 'CLAUNCH')
  assert.deepEqual([(await find(dm, failing)).state, (await find(group, behind)).state], ['draft', 'confirmed'])
  const approved = await decide(dm, await find(dm, failing), { decision: 'approve' })
  assert.equal(approved.state, 'confirmed')
  assert.equal((await sent()).length, before + 2)
  console.log('PASS two more sweeps sent nothing twice; the held card went out once, when the owner approved it')
})
