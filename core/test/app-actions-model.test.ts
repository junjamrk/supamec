import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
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
import { until } from './default-install.ts'

// The model in formal/app-actions, played against the real gate, worker process and proxy.
// A test marked `expectFailure` is a finding of that model. Once its defect is fixed the test reports a failure:
// remove the mark, and the finding from formal/app-actions/README.md.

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
    actions: [{
      id: 'buy', title: 'Buy', description: 'Buys.', kind: 'financial_order', risk: 'money', defaultAutonomy: 'ask',
      spendLimits: { currency: 'USD', maxAmountPerAction: 100, maxDailyAmount: 200 }, egressDomains: ['api.broker.test'],
    }],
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
    order: async (order: string, args: object = {}) => {
      const asked = await app.runtime.invokeGatedAction({ owner: 'alice', appId: 'trader', actionId: 'buy', caller: 'app_worker', args: { amount: 60, order, ...args } })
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

test('idle-stop: a poll that ends during an order does not stop the order', { expectFailure: /cut off/ }, async t => {
  const { app, order, decide, seen } = await broker(t)
  const id = await order('a', { think: 7_000 })
  const poll = app.runtime.processHost.runScheduledSourcePoll('trader', 'quotes')
  await until(() => app.runtime.processHost.getStatus('trader').state === 'running', 'the poll to wake the app')
  const running = decide(id, 'approve')
  await poll
  const result = await running
  assert.deepEqual([result.outcome, seen.length], ['executed', 1], `The order was cut off: ${result.reason}`)
})

test('newer-code: an order runs the code it was approved for', { expectFailure: /other code/ }, async t => {
  const { order, decide, save, seen } = await broker(t)
  const id = await order('a')
  const running = decide(id, 'approve')
  save('worker/index.mjs', workerCode(2))
  await running
  assert.deepEqual(seen.filter(sent => sent.version !== 1), [], 'The order was sent by other code than the approved one')
})

test('older-code: a new version of the worker is loaded although the folder was briefly invalid', { expectFailure: /other code/ }, async t => {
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

test('sent-over-unknown: a second order is held once the outcome of the first is unknown', { expectFailure: /second order left/ }, async t => {
  const { order, decide, server, seen, outcome } = await broker(t)
  const first = await order('a'), second = await order('b', { think: 1_500 })
  server.answer = async order => { if (order === 'a') throw new Error('socket hang up'); return { statusCode: 200, body: '' } }
  const running = [decide(first, 'approve'), decide(second, 'approve')]
  await running[0]
  assert.deepEqual([outcome(first), seen.length], ['unknown', 1])
  await running[1]
  assert.equal(seen.length, 1, 'The second order left')
})

test('late-answer: an order the server confirms is not kept as denied', { expectFailure: /thrown away/ }, async t => {
  const { app, order, decide, server, outcome } = await broker(t)
  let answer = () => {}
  server.answer = () => new Promise(done => { answer = () => done({ statusCode: 201, body: '' }) })
  const id = await order('a')
  const running = decide(id, 'approve')
  await until(() => app.runtime.storage.listExecutingActions('alice').some(row => (row.result as { _sentWrite?: unknown })._sentWrite), 'the order to leave')
  process.kill(app.runtime.processHost.getStatus('trader').pid!, 'SIGKILL')
  assert.equal((await running).outcome, 'unknown')
  await decide(id, 'did_not_happen').catch(() => undefined)
  answer()
  await sleep(300)
  assert.notEqual(outcome(id), 'denied', 'The answer of the server was thrown away')
})

test('not-told: the owner hears about an order whose outcome was lost in a restart', { expectFailure: /not told/ }, async t => {
  const { app, leftBehind, restart, outcome } = await broker(t)
  const id = leftBehind(spawnSync(process.execPath, ['-e', '']).pid)
  await restart()
  assert.equal(outcome(id), 'unknown')
  assert.ok(app.runtime.listNotifications().some(notice => notice.kind === 'action_unknown'), 'The owner was not told')
})

test('stuck: an order is settled although another program got the old process number', { expectFailure: /still executing/ }, async t => {
  const { leftBehind, restart, outcome } = await broker(t)
  const other = spawn('/bin/sleep', ['60'])
  t.after(() => { other.kill() })
  const id = leftBehind(other.pid!)
  await restart()
  assert.notEqual(outcome(id), 'executing', 'The order is still executing')
})

test('expired: an order shown as waiting for approval can be approved', { expectFailure: /cannot be approved/ }, async t => {
  const { order, decide, clock, gate, outcome } = await broker(t)
  const id = await order('a')
  await clock.advanceBy(31 * 60_000)
  gate.expireUnattended('alice')
  if (outcome(id) !== 'pending_owner_approval') return
  const result = await decide(id, 'approve')
  assert.equal(result.outcome, 'executed', `It was shown as waiting and cannot be approved: ${result.reason}`)
})
