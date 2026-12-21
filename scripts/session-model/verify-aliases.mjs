import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { selectConfiguredPacks } from '../../packs/optional-messaging.ts'
import { telegramConfig } from '../../packs/telegram/manifest.ts'
import { until, withDemo } from './demo-driver.mjs'

function select(connectors, file = connectors, enabled = []) {
  return selectConfiguredPacks({ connectors, file: { connectors: file }, enabled, explicitList: true, saved: new Map() })
}

for (const [id, field, first, second] of [
  ['slack', 'excludeConversations', 'CLAUNCH', 'DSUQING'],
  ['telegram', 'excludePeers', '-42', '74'],
]) {
  const key = id + '.user'
  const old = { enabled: false, [field]: [first] }
  const current = { enabled: true, [field]: [second] }
  const disabled = { [key]: old }
  assert.deepEqual(select({ [id]: old }).connectors, disabled)
  assert.deepEqual(select({ [id]: old, [key]: {} }).connectors, disabled)
  assert.deepEqual(select({ [key]: current }).connectors, { [key]: current })
  assert.deepEqual(select({ [key]: current }).ids, [])
  assert.deepEqual(select({ [id]: current }, undefined, [id]).ids, ['work'])
  assert.deepEqual(select({ [id]: old, [key]: current }, undefined, [id]).ids, [])

  const both = { [id]: old, [key]: current }
  const merged = { [key]: { enabled: false, [field]: [first, second] } }
  assert.deepEqual(select(both).connectors, merged)
  assert.deepEqual(select(merged).connectors, merged)
  assert.deepEqual(select({ [key]: current }, { [id]: old }).connectors, merged)
  assert.deepEqual(select({ [id]: current }, { [key]: old }).connectors, merged)
  assert.deepEqual(select({ [key]: {} }, { [key]: old }).connectors, disabled)
  assert.equal(select({ [id]: current, [key]: old }).connectors[key].enabled, false)

  for (const invalid of [{ [field]: first }, { [field]: [first, 'invalid'] }, { enabled: 'false' }, { unknown: true }]) {
    assert.deepEqual(select({ [id]: invalid, [key]: {} }).connectors, { [key]: { enabled: false } })
    assert.deepEqual(select({ [id]: {}, [key]: invalid }).connectors, { [key]: { enabled: false } })
    assert.deepEqual(select({ [key]: current }, { [key]: invalid }).connectors, { [key]: { enabled: false } })
  }
}

const mixed = {
  slack: { excludeConversations: ['CLAUNCH'] }, 'slack.user': { excludeConversations: ['DSUQING', 'CLAUNCH'] },
  telegram: { excludePeers: ['-42'] }, 'telegram.user': { excludePeers: ['74', '-42'] },
  'github.user': { repositories: ['team/a', 'team/b'] }, feishu: { enabled: false },
}
const before = structuredClone(mixed)
assert.deepEqual(select(mixed, { 'github.user': { repositories: ['team/a'] } }).connectors, {
  'slack.user': { excludeConversations: ['CLAUNCH', 'DSUQING'] },
  'telegram.user': { excludePeers: ['-42', '74'] },
  'github.user': { repositories: ['team/a'] }, feishu: { enabled: false },
})
assert.deepEqual(mixed, before)

const broadcasts = { includeBroadcastChannels: true }
const noBroadcasts = { includeBroadcastChannels: false }
const channels = connectors => telegramConfig.parse(select(connectors).connectors['telegram.user']).includeBroadcastChannels
assert.equal(channels({ telegram: broadcasts }), true)
assert.equal(channels({ 'telegram.user': broadcasts }), true)
assert.equal(channels({ telegram: broadcasts, 'telegram.user': {} }), false)
assert.equal(channels({ telegram: noBroadcasts, 'telegram.user': broadcasts }), false)
assert.equal(channels({ telegram: broadcasts, 'telegram.user': noBroadcasts }), false)

await withDemo(['--verify-sources'], async ({ api, command, stateDir }) => {
  async function restart(slack) {
    writeFileSync(join(stateDir, 'config.json'), JSON.stringify({ connectors: { slack, 'slack.user': {} } }))
    await command('restart')
  }
  const source = async () => (await api('sources')).items.find(item => item.id === 'slack.user')
  await restart({ excludeConversations: ['CLAUNCH'] })
  assert.equal((await source()).phase, 'available')
  const installed = await api('sources/slack.user/install', 'POST', {})
  assert.equal(installed.source.phase, 'connected')
  const rooms = (await api('sessions')).sessions.filter(row => row.source?.id === 'slack').map(row => row.kind).sort()
  await restart({ enabled: false })
  const restored = await until(async () => {
    const { phase } = await source()
    return ['connected', 'failed'].includes(phase) && phase
  }, 'Slack restoration')
  const { connectors } = select({ telegram: { enabled: false, excludePeers: ['-42'] }, 'telegram.user': {} })
  const telegram = telegramConfig.parse(connectors['telegram.user'])
  console.log(JSON.stringify({ rooms, restored, telegram }))
  assert.deepEqual(rooms, ['person'])
  assert.equal(restored, 'failed')
  assert.equal(telegram.enabled, false)
  assert.deepEqual(telegram.excludePeers, ['-42'])
})
