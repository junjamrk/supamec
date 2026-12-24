import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultInstall, installApp } from './default-install.ts'

const worker = `
export async function onAction(id, args, sdk) {
  await sdk.storage.set('ran', id)
  return { ok: true, ran: id }
}
`
const money = (involvesMoney: boolean, tradingMode: string) => ({ involvesMoney, tradingMode, currency: 'USD', maxAmountPerAction: 5000, maxDailyAmount: 9000 })
const amount = { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'] }

test('under --observe-only an approved paper order is filled, and nothing that leaves the Mac is even asked about', async t => {
  const core = await defaultInstall(t, undefined, ['--observe-only'])
  await installApp(t, core, 'desk', {
    workerEntryPath: 'worker/index.mjs', permissions: { egressDomains: ['api.example.com', 'broker.example.com'] },
    actions: [
      { id: 'paper', title: 'Paper order', description: 'Buys on paper.', kind: 'financial_order', defaultAutonomy: 'ask', monetary: money(false, 'paper_simulation'), inputJsonSchema: amount },
      { id: 'live', title: 'Live order', description: 'Buys for real.', kind: 'financial_order', defaultAutonomy: 'ask', monetary: money(true, 'live_ask_every_time'), egressDomains: ['broker.example.com'], inputJsonSchema: amount },
      { id: 'post', title: 'Post', description: 'Posts a message.', kind: 'external_write', egressDomains: ['api.example.com'], defaultAutonomy: 'ask', inputJsonSchema: { type: 'object', properties: {} } },
    ],
  }, { 'worker/index.mjs': worker })
  const invoke = async (actionId: string, args: object) => (await core.post('/api/apps/v2/desk/actions/invoke', { actionId, args })).body

  const asked = await invoke('paper', { amount: 1850 })
  assert.equal(asked.outcome, 'pending_owner_approval', JSON.stringify(asked))
  const done = (await core.post(`/api/apps/v2/desk/actions/${asked.actionLogId}/decision`, { decision: 'approve' })).body
  assert.deepEqual([done.outcome, done.data?.ran], ['executed', 'paper'], JSON.stringify(done))

  for (const [id, args] of [['live', { amount: 10 }], ['post', {}]] as const) {
    const refused = await invoke(id, args)
    assert.equal(refused.outcome, 'denied', id)
    assert.match(refused.reason, /只看模式/u)
  }
})
