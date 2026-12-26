import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { VirtualClock } from '../clock.ts'
import { DirectoryAppRuntime } from '../extensions/directory-app-runtime.ts'
import { validateAppDirectory } from '../extensions/directory-app-manifest.ts'
import type { AppHotReloadEvent } from '../extensions/app-hot-reloader.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundStore } from '../outbound/intents.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import { EgressBroker } from '../security/egress-broker.ts'
import { migrate } from '../storage/migrate.ts'
import { MIGRATIONS } from '../storage/migrations/index.ts'
import { defaultInstall, installApp, until } from './default-install.ts'

// The model in formal/app-actions, played against the real gate, worker process and proxy.
// Each test named `<finding>: …` is an order of events that model found to break the code of its time.

const workerCode = (version: number) => `
const wait = ms => new Promise(done => setTimeout(done, ms))
export async function onPoll() { await wait(500); return { items: [] } }
export async function onAction(id, args, sdk) {
  if (args.think) await wait(args.think)
  const answer = await sdk.fetch('https://api.broker.test/orders', { method: 'POST', body: JSON.stringify({ version: ${version}, order: args.order }) })
  return { ok: answer.ok }
}
`

async function broker(t: TestContext) {
  const root = mkdtempSync('/tmp/app-model-')
  const db = new DatabaseSync(join(root, 'core.sqlite'))
  migrate(db, MIGRATIONS)
  const clock = new VirtualClock(new Date('2026-12-24T10:00:00Z'))
  const seen: Array<{ version: number; order: string }> = []
  const server = { answer: async (_order: string) => ({ statusCode: 200, body: '' }) }
  const egressBroker = new EgressBroker({
    socketPath: join(root, 'e.sock'), caCertDir: join(root, 'certs'), allowedDomains: [], sessionTokenSecret: 'a-secret-for-this-test',
    dnsResolver: async () => ['93.184.216.34'],
    upstreamHandler: async req => { const sent = JSON.parse(String(req.body)); seen.push(sent); return server.answer(sent.order) },
  })
  await egressBroker.listenLoopback(0)
  const gate = new OutboundGate({
    store: new OutboundStore(db), clock, breaker: new AutoSendBreaker(db), channelRouter: new OutboundChannelRouter(), sessionAllowed: () => () => true,
    connector: { write: async () => ({ state: 'denied' }), reconcile: async () => ({ state: 'unknown' }) },
  })
  const start = () => new DirectoryAppRuntime({
    owner: 'alice', stateDir: join(root, 'state'), db, egressBroker, outboundGate: gate, nowMs: () => clock.now().getTime(),
    sandboxMode: process.platform === 'darwin' ? 'seatbelt' : 'none',
  })
  const app = { runtime: start() }
  t.after(async () => { await app.runtime.close(); await egressBroker.close(); db.close(); rmSync(root, { recursive: true, force: true }) })

  const dir = join(root, 'src')
  const save = (path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text) }
  save('app.json', JSON.stringify({
    protocol: 'supamec.app.v2', id: 'trader', name: 'Trader', version: '1.0.0', author: 'T', description: 'Trades.', provenance: 'owner_authored',
    tabs: [{ id: 'main', title: 'Main', entryPath: 'ui/index.html' }], workerEntryPath: 'worker/index.mjs',
    actions: ['buy', 'sell'].map(id => ({
      id, title: id, description: 'Trades.', kind: 'financial_order', risk: 'money', defaultAutonomy: 'ask',
      spendLimits: { currency: 'USD', maxAmountPerAction: 100, maxDailyAmount: 200 }, egressDomains: ['api.broker.test'],
    })),
    permissions: { egressDomains: ['api.broker.test'] },
  }))
  save('ui/index.html', '<p>x</p>')
  save('worker/index.mjs', workerCode(1))
  const { manifest } = validateAppDirectory(dir)
  await app.runtime.registerOrReloadDirectoryApp({ owner: 'alice', directoryPath: dir, manifest, approvedPermissions: manifest.permissions, nowMs: 0 })

  const decide = (actionLogId: string, decision: 'approve' | 'did_not_happen') =>
    app.runtime.decideAction({ owner: 'alice', appId: 'trader', actionLogId, decision, acknowledgedRedLines: true })
  return {
    app, seen, server, clock, gate, dir, save, decide,
    restart: async () => { await app.runtime.close(); app.runtime = start() },
    outcome: (id: string) => app.runtime.storage.getAction('alice', id)?.outcome,
    order: async (order: string, args: object = {}, actionId = 'buy') => {
      const asked = await app.runtime.invokeGatedAction({ owner: 'alice', appId: 'trader', actionId, caller: 'app_worker', args: { amount: 60, order, ...args } })
      assert.equal(asked.outcome, 'pending_owner_approval', asked.reason)
      return asked.actionLogId
    },
    /** The row a stopped Core leaves behind after the request had left, as written by the process `pid`. */
    leftBehind: (pid: number) => app.runtime.storage.recordAction({
      owner: 'alice', appId: 'trader', actionId: 'buy', caller: 'chief', outcome: 'executing', simulatedPaper: false, involvesMoney: true,
      currency: 'USD', amount: 60, day: '2026-12-24', args: {},
      result: { _execLease: { pid, gateId: 'before', startedAt: 0 }, _sentWrite: { method: 'POST', host: 'api.broker.test', path: '/orders' } },
    }).actionLogId,
  }
}

test('an order approved while its app is being switched off is not sent', async t => {
  const { app, order, decide, seen } = await broker(t)
  const id = await order('a')
  await app.runtime.wakeAppProcess('trader', 'open_ui')
  const off = app.runtime.disableApp('trader')
  const result = await decide(id, 'approve')
  await off
  assert.equal(result.outcome, 'denied')
  assert.equal(seen.length, 0)
})

test('idle-stop: a poll that ends during an order does not stop the order', async t => {
  const { app, order, decide, seen } = await broker(t)
  const id = await order('a', { think: 7_000 })
  const poll = app.runtime.processHost.runScheduledSourcePoll('trader', 'quotes')
  await until(() => app.runtime.processHost.getStatus('trader').state === 'running', 'the poll to wake the app')
  const running = decide(id, 'approve')
  await poll
  const result = await running
  assert.deepEqual([result.outcome, seen.length], ['executed', 1], `The order was cut off: ${result.reason}`)
})

test('newer-code: an order runs the code it was approved for', async t => {
  const { order, decide, save, seen } = await broker(t)
  const id = await order('a')
  const running = decide(id, 'approve')
  save('worker/index.mjs', workerCode(2))
  await running
  assert.deepEqual(seen.filter(sent => sent.version !== 1), [], 'The order was sent by other code than the approved one')
})

test('older-code: a new version of the worker is loaded although the folder was briefly invalid', async t => {
  const { app, order, decide, save, dir, seen } = await broker(t)
  const events: AppHotReloadEvent['type'][] = []
  app.runtime.hotReloader.onEvent(event => { events.push(event.type) })
  await app.runtime.wakeAppProcess('trader', 'open_ui')
  await sleep(500)
  renameSync(join(dir, 'ui/index.html'), join(dir, 'page.html'))
  save('worker/index.mjs', workerCode(2))
  await until(() => events.includes('reload_error'), 'the folder to be refused')
  await sleep(500)
  renameSync(join(dir, 'page.html'), join(dir, 'ui/index.html'))
  await until(() => events.includes('hot_reload'), 'the new version to be taken')
  await decide(await order('a'), 'approve')
  assert.deepEqual(seen.map(sent => sent.version), [2], 'The order was sent by other code than the approved one')
})

test('sent-over-unknown: a second order is held once the outcome of the first is unknown', async t => {
  const { order, decide, server, seen, outcome } = await broker(t)
  const first = await order('a'), second = await order('b', { think: 1_500 }, 'sell')
  server.answer = async order => { if (order === 'a') throw new Error('socket hang up'); return { statusCode: 200, body: '' } }
  const running = [decide(first, 'approve'), decide(second, 'approve')]
  await running[0]
  assert.deepEqual([outcome(first), seen.length], ['unknown', 1])
  await running[1]
  assert.deepEqual([outcome(second), seen.length], ['denied', 1], 'The second order left')
})

test('late-answer: an order the server confirms is not kept as denied', async t => {
  const { app, order, decide, server, outcome } = await broker(t)
  let answer = () => {}
  server.answer = () => new Promise(done => { answer = () => done({ statusCode: 201, body: '' }) })
  const id = await order('a')
  const running = decide(id, 'approve')
  await until(() => app.runtime.storage.listExecutingActions('alice').some(row => (row.result as { _sentWrite?: unknown })._sentWrite), 'the order to leave')
  process.kill(app.runtime.processHost.getStatus('trader').pid!, 'SIGKILL')
  assert.equal((await running).outcome, 'unknown')
  await assert.rejects(decide(id, 'did_not_happen'), /has not answered yet/)
  answer()
  await until(() => outcome(id) === 'executed', 'the answer of the server to be kept')
})

test('not-told: the owner hears about an order whose outcome was lost in a restart', async t => {
  const { app, leftBehind, restart, outcome } = await broker(t)
  const id = leftBehind(spawnSync(process.execPath, ['-e', '']).pid)
  await restart()
  assert.equal(outcome(id), 'unknown')
  assert.ok(app.runtime.listNotifications().some(notice => notice.kind === 'action_unknown'), 'The owner was not told')
})

test('not-told: a Core that crashed during an order alerts the owner when it is back', async t => {
  const first = await defaultInstall(t)
  await installApp(t, first, 'desk', {
    workerEntryPath: 'worker/index.mjs',
    actions: [{
      id: 'order', title: 'Order', description: 'Orders on paper.', kind: 'financial_order', defaultAutonomy: 'ask',
      spendLimits: { currency: 'USD', maxAmountPerAction: 100 },
    }],
  }, { 'worker/index.mjs': 'export const onAction = () => new Promise(() => {})' })
  const { actionLogId } = (await first.post('/api/apps/v2/desk/actions/invoke', { actionId: 'order', args: { amount: 60 } })).body
  first.post(`/api/apps/v2/desk/actions/${actionLogId}/decision`, { decision: 'approve' }).catch(() => undefined)
  const outcome = async (core: typeof first) =>
    (await core.get('/api/apps/v2/desk/actions')).body.items.find((row: { actionLogId: string }) => row.actionLogId === actionLogId).outcome
  await until(async () => await outcome(first) === 'executing', 'the order to run')
  await first.crash()

  const second = await defaultInstall(t, state => cpSync(first.state, state, { recursive: true, filter: path => !path.endsWith('.sock') }))
  assert.equal(await outcome(second), 'unknown')
  const db = new DatabaseSync(join(second.state, 'super-agent.sqlite'), { readOnly: true })
  t.after(() => db.close())
  await until(() => db.prepare("SELECT 1 FROM outbox_schedule_queue WHERE coalesce_key LIKE 'app:%:action_unknown'").get(), 'the alert')
})

test('stuck: an order is settled although another program got the old process number', async t => {
  const { leftBehind, restart, outcome } = await broker(t)
  const other = spawn('/bin/sleep', ['60'])
  t.after(() => { other.kill() })
  // The other program may also be the new Core itself.
  const ids = [other.pid!, process.pid].map(leftBehind)
  await restart()
  assert.deepEqual(ids.map(outcome), ['unknown', 'unknown'], 'The order is still executing')
})

test('expired: an order shown as waiting for approval can be approved', async t => {
  const { order, decide, clock, gate, outcome, seen } = await broker(t)
  const id = await order('a')
  await clock.advanceBy(31 * 60_000)
  assert.equal(gate.expireUnattended('alice').length, 1)
  assert.equal(outcome(id), 'pending_owner_approval')
  const result = await decide(id, 'approve')
  assert.equal(result.outcome, 'executed', `It was shown as waiting and cannot be approved: ${result.reason}`)
  assert.equal(seen.length, 1)
})

for (const change of ['stop', 'permissions'] as const) {
  test(`${change}: the worker finishes the order before the lifecycle change`, async t => {
    const { app, order, decide, server, seen, outcome } = await broker(t)
    const sent = Promise.withResolvers<void>()
    const response = Promise.withResolvers<{ statusCode: number; body: string }>()
    server.answer = () => { sent.resolve(); return response.promise }
    const id = await order('a')
    const running = decide(id, 'approve')
    await sent.promise
    const changeDone = change === 'stop'
      ? app.runtime.stopIdleAppProcess('trader')
      : app.runtime.decidePermissionRequest({
        owner: 'alice', appId: 'trader', approve: true,
        permissions: { egressDomains: ['api.broker.test', 'reports.broker.test'] },
      })
    await new Promise<void>(resolve => setImmediate(resolve))
    response.resolve({ statusCode: 200, body: '' })
    const [result] = await Promise.all([running, changeDone])
    assert.deepEqual([result.outcome, outcome(id), seen.length], ['executed', 'executed', 1])
    assert.equal(app.runtime.processHost.getStatus('trader').state, change === 'stop' ? 'idle_stopped' : 'running')
  })
}
