import assert from 'node:assert/strict'
import { InMemoryTestVault } from '../../core/security/vault.ts'
import * as slack from '../session-model/slack-fixture.mjs'

async function connect(owner) {
  const controls = slack.createSlackFixture?.() ?? slack
  const source = controls.createFixtureSlackSource({ empty: true })
  const context = { owner, clock: { now: () => new Date('2026-12-01T01:00:00Z') },
    live: false, writeEnabled: false, vault: new InMemoryTestVault() }
  assert.equal((await source.setup.submit({}, context)).state, 'connected')
  const client = await source.connect(context)
  return { controls, client, async history() {
    return (await client.backfill('ref:slack/TDEMO/conversation/CLAUNCH',
      '2026-12-01T00:00:00Z', '2026-12-01T02:00:00Z')).items.map(row => row.content.blocks[0].spans[0].text)
  } }
}

const first = await connect('owner-1')
const second = await connect('owner-2')
try {
  first.controls.injectSlackMessage('group', '甲')
  second.controls.injectSlackMessage('group', '乙')
  const history = await Promise.all([first.history(), second.history()])
  console.log('两个回环工作区分别收到', JSON.stringify(history))
  assert.deepEqual(history, [['甲'], ['乙']])
  assert.notEqual(first.controls.deliveries, second.controls.deliveries)
  assert.notEqual(first.controls.judgeRequests, second.controls.judgeRequests)
} finally {
  await Promise.all([first.client.close(), second.client.close()])
}
