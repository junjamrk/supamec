import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { withDemo, until } from './demo-driver.mjs'

await withDemo(['--verify-sources', '--cards'], async ({ api, command, stateDir }) => {
  await api('sources/slack.user/install', 'POST', {})
  const room = (await api('sessions')).sessions.find(s => s.kind === 'group' && s.source?.id === 'slack')
  const path = 'sessions/' + encodeURIComponent(room.id)
  const intents = async () => (await api(path + '/deliveries')).items
  const decide = (item, decision, code = 200) => api(path + '/deliveries/' + encodeURIComponent(item.id) + '/decision',
    'POST', { decision, version: item.version, acknowledgedRedLines: true }, code)
  const receipts = async () => {
    await command('receipts')
    return JSON.parse(readFileSync(join(stateDir, 'receipts.json'), 'utf8')).length
  }
  async function inbound(size) {
    await command('audience-' + size)
    const prior = new Set((await intents()).map(i => i.id))
    await command('group')
    const next = await until(async () => (await intents()).find(i => !prior.has(i.id) && i.state !== 'submitting'),
      'group request with ' + size)
    console.log(size, next.level, next.state, next.redLines)
    return next
  }
  await api(path, 'PATCH', { level: 'silent_auto' })
  const first = await inbound('small')
  assert(first.redLines.includes('first_contact'))
  await decide(first, 'approve')
  await until(async () => (await api(path)).messages.some(m => m.isSelf), 'owner read-back')
  assert.equal(await receipts(), 1)
  for (const mode of ['large', 'unverified', 'partial', 'shared']) {
    const item = await inbound(mode)
    assert.equal(item.level, 'ask')
    assert.equal(item.state, 'draft')
    assert(item.redLines.includes('large_audience'))
    assert.equal(await receipts(), 1)
    if (mode === 'large') {
      await command('audience-small')
      await decide(item, 'approve', 409)
    }
    await decide(item, 'reject')
  }
  const small = await inbound('small')
  assert.equal(small.level, 'silent_auto')
  await until(async () => await receipts() === 2, 'known small group follows permitted level')
  assert.equal((await intents()).find(i => i.id === small.id).state, 'confirmed')
  console.log('PASS first-contact, membership change, 100 members, unavailable, partial, shared and small group.')
})
