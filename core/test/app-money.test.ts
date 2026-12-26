import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { validateAppDirectory } from '../extensions/directory-app-manifest.ts'
import { DirectoryAppRuntime } from '../extensions/directory-app-runtime.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundStore } from '../outbound/intents.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import { migrate } from '../storage/migrate.ts'
import { MIGRATIONS } from '../storage/migrations/index.ts'
import { until } from './default-install.ts'

// Limits, approvals and restarts of what an app may do. What reaches a server is in app-outbound-writes.test.ts,
// and the order of events in app-actions-model.test.ts.

const worker = `
export async function onAction(id, args, sdk) {
  const ran = (await sdk.storage.get('ran')) ?? []
  await sdk.storage.set('ran', [...ran, args.name])
  return { ok: true }
}
`
const action = (id: string, more: object) => ({ id, title: id, description: id, ...more })
const limits = { spendLimits: { currency: 'USD', maxAmountPerAction: 80, maxDailyAmount: 100 } }
const actions = [
  action('buy', { kind: 'financial_order', risk: 'money', defaultAutonomy: 'ask', ...limits }),
  action('paper', { kind: 'financial_order', defaultAutonomy: 'silent_auto', ...limits }),
  action('note', { kind: 'local_state', defaultAutonomy: 'auto_undo' }),
]

async function desk(t: TestContext) {
  const root = mkdtempSync('/tmp/app-money-')
  const db = new DatabaseSync(join(root, 'core.sqlite'))
  migrate(db, MIGRATIONS)
  const clock = new VirtualClock(new Date('2026-12-24T10:00:00Z'))
  const start = () => new DirectoryAppRuntime({
    owner: 'alice', stateDir: join(root, 'state'), db, nowMs: () => clock.now().getTime(),
    sandboxMode: process.platform === 'darwin' ? 'seatbelt' : 'none',
    outboundGate: new OutboundGate({
      store: new OutboundStore(db), clock, breaker: new AutoSendBreaker(db), channelRouter: new OutboundChannelRouter(), sessionAllowed: () => () => true,
      connector: { write: async () => ({ state: 'denied' }), reconcile: async () => ({ state: 'unknown' }) },
    }),
  })
  const app = { runtime: start() }
  t.after(async () => { await app.runtime.close(); db.close(); rmSync(root, { recursive: true, force: true }) })
  const dir = join(root, 'src')
  for (const [path, text] of Object.entries({
    'app.json': JSON.stringify({
      protocol: 'supamec.app.v2', id: 'desk', name: 'Desk', version: '1.0.0', author: 'T', description: 'Orders.', provenance: 'owner_authored',
      tabs: [{ id: 'main', title: 'Main', entryPath: 'ui/index.html' }], workerEntryPath: 'worker/index.mjs', actions,
    }),
    'ui/index.html': '<p>x</p>', 'worker/index.mjs': worker,
  })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  const { manifest, snapshotSha256 } = validateAppDirectory(dir)
  const install = { owner: 'alice', directoryPath: dir, manifest, approvedPermissions: manifest.permissions, nowMs: 0 }
  // About one random installation id in 300 reads as a card number and makes every action ask, so this one is fixed.
  app.runtime.storage.upsertInstall({ ...install, appId: 'desk', provenance: 'owner_authored', snapshotSha256, installationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })
  await app.runtime.registerOrReloadDirectoryApp(install)

  const ask = (actionId: string, args: Record<string, unknown>, more: object = {}) =>
    app.runtime.invokeGatedAction({ owner: 'alice', appId: 'desk', actionId, caller: 'chief', args, ...more })
  const approve = (asked: { actionLogId: string }, more: object = { acknowledgedRedLines: true }) =>
    app.runtime.decideAction({ owner: 'alice', appId: 'desk', actionLogId: asked.actionLogId, decision: 'approve', ...more })
  return {
    clock, ask, approve,
    restart: async () => { await app.runtime.close(); app.runtime = start() },
    outcome: (row: { actionLogId: string }) => app.runtime.storage.getAction('alice', row.actionLogId)?.outcome,
    /** What the app really did, in order. */
    ran: () => app.runtime.storage.kvGet<string[]>('alice', 'desk', 'ran') ?? [],
  }
}

test('money always asks, and an app cannot get past a limit by naming a smaller amount', async t => {
  const { ask, approve, ran } = await desk(t)
  const order = { name: 'a', quantity: 5, limitPrice: 18 }
  for (const id of ['buy', 'paper']) {
    const small = await ask(id, order, { structuredAmount: { currency: 'USD', amount: 9 } })
    assert.equal(small.outcome, 'denied', `${id}: 90 USD presented as 9`)
    assert.equal((await ask(id, { name: 'a', quantity: 5 })).outcome, 'denied', `${id}: no amount at all`)
  }
  const asked = await ask('buy', { ...order, quantity: 1 }, { sessionLevel: 'silent_auto' })
  assert.equal(asked.outcome, 'pending_owner_approval')
  await assert.rejects(approve(asked, {}), /acknowledgedRedLines/u)
  assert.deepEqual(ran(), [])
  assert.equal((await approve(asked)).outcome, 'executed')
  assert.deepEqual(ran(), ['a'])
})

test('two at once do not pass the daily limit, whether they run by themselves or are approved', async t => {
  const { clock, ask, approve, ran } = await desk(t)
  const outcomes = (rows: { outcome: string }[]) => rows.map(row => row.outcome).sort()
  assert.deepEqual(outcomes(await Promise.all(['a', 'b'].map(name => ask('paper', { name, amount: 60 })))), ['denied', 'executed'])
  const yesterday = await ask('buy', { name: 'c', amount: 60 })
  await clock.advanceBy(24 * 3_600_000)
  const today = await ask('buy', { name: 'd', amount: 60 })
  assert.deepEqual(outcomes(await Promise.all([approve(yesterday), approve(today)])), ['denied', 'executed'])
  assert.equal(ran().length, 2)
})

test('after a restart what was waiting to be undone runs once, and what waited for the owner can still be approved', async t => {
  const { clock, restart, ask, approve, outcome, ran } = await desk(t)
  const undoable = await ask('note', { name: 'note' }), order = await ask('buy', { name: 'order', amount: 10 })
  assert.deepEqual([undoable.outcome, order.outcome], ['scheduled_auto_undo', 'pending_owner_approval'])
  await restart()
  await approve(order)
  assert.deepEqual([ran(), outcome(undoable)], [['order'], 'scheduled_auto_undo'], 'it can still be undone')
  await clock.advanceBy(60_000)
  for (let i = 0; i < 2; i++) {
    await restart()
    await until(() => outcome(undoable) === 'executed', 'the undo time to end')
  }
  assert.deepEqual(ran(), ['order', 'note'])
})
