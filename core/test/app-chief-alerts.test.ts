import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { defaultInstall, installApp, until } from './default-install.ts'

const AGENT = resolve(import.meta.dirname, 'app-coding-agent.mjs')
const worker = `
export async function onAction(id, args, sdk) {
  if (id === 'close_position') return { ok: true, sold: args.symbol }
  sdk.emitChange({ eventName: args.eventName, summary: args.summary, ref: 'stock:NVDA', status: 'new' })
  return { ok: true }
}
`

test('an alert the app declared reaches the chief, who uses the app by name and the owner decides', async t => {
  const core = await defaultInstall(t, state => {
    writeFileSync(join(state, 'config.json'), JSON.stringify({ runtime: { acpAgents: [{ name: 'coder', command: process.execPath, args: [AGENT] }] } }))
  })
  const { body: { specs } } = await core.get('/api/harness/specs')
  const chief = specs.find((spec: { role: string }) => spec.role === 'chief')
  assert.equal((await core.patch('/api/harness/specs/' + encodeURIComponent(chief.specId), { runtime_id: 'acp:coder', model: '' })).status, 200)
  await installApp(t, core, 'desk', {
    workerEntryPath: 'worker/index.mjs', permissions: { notifications: true },
    alerts: [{ eventName: 'stop_loss_crossed', title: 'Stop loss', description: 'A price fell below the line you set.' }],
    actions: [
      { id: 'tick', title: 'Tick', description: 'Reports a change.', kind: 'local_state', defaultAutonomy: 'silent_auto', exposeToChief: false },
      {
        id: 'close_position', title: 'Close', description: 'Sells on paper.', kind: 'financial_order', defaultAutonomy: 'ask',
        spendLimits: { currency: 'USD', maxAmountPerAction: 500 },
        inputJsonSchema: { type: 'object', properties: { symbol: { type: 'string' }, amount: { type: 'number' } }, required: ['symbol', 'amount'] },
      },
    ],
  }, { 'worker/index.mjs': worker })
  const tick = (eventName: string, summary: string) => core.post('/api/apps/v2/desk/actions/invoke', { actionId: 'tick', args: { eventName, summary } })
  const said = async (): Promise<string[]> => {
    const { sessions } = (await core.get('/api/sessions')).body
    const { id } = sessions.find((s: { kind: string }) => s.kind === 'superagent')
    return (await core.get('/api/sessions/' + encodeURIComponent(id))).body.messages.map((m: { text: string }) => m.text)
  }

  const script = JSON.stringify({ rounds: [[{ op: 'call', name: 'use_tool', args: { name: 'app_desk__close_position', arguments: { symbol: 'NVDA', amount: 120 } } }]] })
  await tick('price_moved', 'Only stored')
  await tick('stop_loss_crossed', `NVDA fell below 100 @@${script}@@`)
  const answer = await until(async () => (await said()).find(text => text.includes('report')), 'the chief to report', 60_000)
  const { report: [asked] } = JSON.parse(answer)
  assert.equal(asked.outcome, 'pending_owner_approval', answer)
  assert.equal((await said()).length, 1, 'an ordinary change does not wake the chief')

  const db = new DatabaseSync(join(core.state, 'super-agent.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const verdicts = await until(() => {
    const rows = db.prepare("SELECT kind, note FROM decision_logs WHERE source_id = 'app:desk' ORDER BY rowid").all().map(row => `${row.kind} ${row.note}`)
    return rows.length === 2 && rows
  }, 'the inbox worker to settle both events')
  assert.deepEqual(verdicts.sort(), ['silence reason=stored', 'wake reason=app_alert'])

  const { items } = (await core.get('/api/apps/v2/desk/actions')).body
  const pending = items.find((item: { actionId: string }) => item.actionId === 'close_position')
  assert.deepEqual([pending.caller, pending.outcome, pending.amount], ['chief', 'pending_owner_approval', 120])
  const done = await core.post(`/api/apps/v2/desk/actions/${pending.actionLogId}/decision`, { decision: 'approve' })
  assert.deepEqual([done.body.outcome, done.body.data.sold], ['executed', 'NVDA'])
})
