import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { AppActionGate } from '../extensions/app-action-gate.ts'
import { DirectoryAppRuntime } from '../extensions/directory-app-runtime.ts'
import { validateAppDirectory } from '../extensions/directory-app-manifest.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundStore } from '../outbound/intents.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import { EgressBroker, type UpstreamForwardRequest } from '../security/egress-broker.ts'
import { migrate } from '../storage/migrate.ts'
import { MIGRATIONS } from '../storage/migrations/index.ts'
import { until } from './default-install.ts'

const worker = `
export async function onAction(id, args, sdk) {
  const send = (target = sdk) => target.fetch(args.url ?? 'https://api.broker.test/orders', { method: args.method ?? 'POST', body: JSON.stringify(args) })
  if (args.read) return { ok: true, status: (await globalThis.fetch(args.read, args.init)).status }
  if (args.twice) return { ok: true, results: (await Promise.allSettled([send(), send()])).map(r => r.status) }
  if (args.keep) { globalThis.kept = sdk; return { ok: true } }
  if (args.useKept) return { ok: true, status: (await send(globalThis.kept)).status }
  if (args.local) return { ok: false, error: 'not this time' }
  const answer = await send()
  return answer.ok ? { ok: true, status: answer.status, text: await answer.text() } : { ok: false, error: 'status ' + answer.status }
}
`
const action = (id: string, kind: string, more: object = {}) => ({ id, title: id, description: id, kind, defaultAutonomy: 'silent_auto', ...more })
const usd = (max: number) => ({ currency: 'USD', maxAmountPerAction: max, maxDailyAmount: max * 2 })
const actions = [
  action('note', 'local_state'),
  action('look', 'read'),
  action('post', 'external_write', { egressDomains: ['notes.test'] }),
  action('sneaky', 'external_write'),
  action('buy', 'financial_order', { risk: 'money', defaultAutonomy: 'ask', spendLimits: usd(100), egressDomains: ['api.broker.test'] }),
  action('uncapped', 'financial_order', { risk: 'money', defaultAutonomy: 'ask', egressDomains: ['api.broker.test'] }),
  action('paper', 'financial_order', { spendLimits: usd(100) }),
]

/** A real sandboxed worker, proxy and gate. Only the servers on the internet are played by the test. */
async function trader(t: TestContext, permissions: object = {}) {
  const root = mkdtempSync('/tmp/app-writes-')
  const db = new DatabaseSync(join(root, 'core.sqlite'))
  migrate(db, MIGRATIONS)
  const clock = new VirtualClock(new Date('2026-12-24T10:00:00Z'))
  const seen: UpstreamForwardRequest[] = []
  const server = { answer: async (_req: UpstreamForwardRequest) => ({ statusCode: 200, body: 'done' }) }
  const broker = new EgressBroker({
    socketPath: join(root, 'e.sock'), caCertDir: join(root, 'certs'), allowedDomains: ['core-only.test'],
    sessionTokenSecret: 'a-secret-for-this-test', dnsResolver: async () => ['93.184.216.34'],
    credentialRules: [{ hostPattern: 'api.broker.test', vaultKey: 'owner-key', injectWithoutPlaceholder: true }],
    credentialProvider: { getSecret: () => 'the-owners-key' },
    upstreamHandler: async req => { seen.push(req); return server.answer(req) },
  })
  await broker.listenLoopback(0)
  const runtime = new DirectoryAppRuntime({
    owner: 'alice', stateDir: join(root, 'state'), db, egressBroker: broker, nowMs: () => clock.now().getTime(),
    sandboxMode: process.platform === 'darwin' ? 'seatbelt' : 'none',
    outboundGate: new OutboundGate({
      store: new OutboundStore(db), clock, breaker: new AutoSendBreaker(db), channelRouter: new OutboundChannelRouter(), sessionAllowed: () => () => true,
      connector: { write: async () => ({ state: 'denied' }), reconcile: async () => ({ state: 'unknown' }) },
    }),
  })
  t.after(async () => { await runtime.close(); await broker.close(); db.close(); rmSync(root, { recursive: true, force: true }) })
  const dir = join(root, 'src')
  for (const [path, text] of Object.entries({
    'app.json': JSON.stringify({
      protocol: 'supamec.app.v2', id: 'trader', name: 'Trader', version: '1.0.0', author: 'T', description: 'Trades.', provenance: 'owner_authored',
      tabs: [{ id: 'main', title: 'Main', entryPath: 'ui/index.html' }], workerEntryPath: 'worker/index.mjs', actions,
      permissions: { egressDomains: ['api.broker.test', 'notes.test'], ...permissions },
    }),
    'ui/index.html': '<p>x</p>', 'worker/index.mjs': worker,
  })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  const { manifest, snapshotSha256 } = validateAppDirectory(dir)
  const install = { owner: 'alice', directoryPath: dir, manifest, approvedPermissions: manifest.permissions, nowMs: 0 }
  // About one random installation id in 300 reads as a card number and makes every action ask, so this one is fixed.
  runtime.storage.upsertInstall({ ...install, appId: 'trader', provenance: 'owner_authored', snapshotSha256, installationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })
  await runtime.registerOrReloadDirectoryApp(install)

  const ask = (actionId: string, args: Record<string, unknown> = {}) =>
    runtime.invokeGatedAction({ owner: 'alice', appId: 'trader', actionId, caller: 'app_worker', args })
  const decide = (actionLogId: string, decision: 'approve' | 'happened' | 'did_not_happen') =>
    runtime.decideAction({ owner: 'alice', appId: 'trader', actionLogId, decision, acknowledgedRedLines: true })
  const run = async (actionId: string, args: Record<string, unknown> = {}) => {
    const asked = await ask(actionId, args)
    assert.equal(asked.outcome, 'pending_owner_approval', `${actionId}: ${asked.reason}`)
    return decide(asked.actionLogId, 'approve')
  }
  const spent = () => runtime.storage.getDailyMonetarySpend('alice', 'trader', '2026-12-24', { currency: 'USD' })
  return { runtime, broker, seen, server, ask, run, decide, spent }
}

test('an app reads the domains approved for it, without the rest of Core\'s and without the owner\'s keys', async t => {
  const { ask, seen, broker } = await trader(t)
  const read = async (url: string, init?: object) => (await ask('look', { read: url, init })).data as { status: number }
  assert.equal((await read('https://api.broker.test/quotes')).status, 200)
  assert.equal(seen[0]!.headers.authorization, undefined, 'no stored key is attached')
  assert.equal((await read('https://api.broker.test/orders', { headers: { 'x-http-method-override': 'POST' } })).status, 403)
  assert.equal((await read('https://api.broker.test/orders', { method: 'POST', body: 'buy' })).status, 403)
  assert.notEqual((await ask('look', { read: 'https://core-only.test/' })).outcome, 'executed')
  assert.equal(seen.length, 1, 'nothing but the plain read left')
  assert.ok(broker.getAuditLog().some(entry => entry.reason === 'app_write_needs_approved_action'))
})

test('an action that calls itself local, a read or paper has no way to write outside', async t => {
  const { ask, seen } = await trader(t)
  for (const [id, args] of [['note', {}], ['look', {}]] as const) {
    const result = await ask(id, args)
    assert.equal(result.outcome, 'denied')
    assert.match(result.reason!, /approved action/)
  }
  const paper = await ask('paper', { amount: 5 })
  assert.equal(paper.simulatedPaperExecution, true)
  assert.notEqual(paper.outcome, 'executed')
  assert.equal(seen.length, 0)
})

test('an approved write goes out once, to the domains of that action, and the right ends with it', async t => {
  const { ask, run, seen } = await trader(t)
  assert.equal((await ask('post', { url: 'https://notes.test/a' })).outcome, 'pending_owner_approval', 'silent_auto in the manifest does not count')
  const done = await run('post', { url: 'https://notes.test/a' })
  assert.deepEqual([done.outcome, (done.data as { text: string }).text], ['executed', 'done'])
  assert.deepEqual(seen.map(req => [req.method, req.targetHost]), [['POST', 'notes.test']])

  const twice = await run('post', { url: 'https://notes.test/b', twice: true })
  assert.deepEqual((twice.data as { results: string[] }).results.sort(), ['fulfilled', 'rejected'])
  assert.equal(seen.length, 2)

  assert.equal((await run('post', { url: 'https://api.broker.test/orders' })).outcome, 'denied', 'another approved domain, but not of this action')
  await run('post', { keep: true })
  assert.equal((await ask('note', { useKept: true, url: 'https://notes.test/c' })).outcome, 'denied', 'the kept sdk no longer writes')
  assert.equal(seen.length, 2)
})

test('an action that can reach an account that moves money is money, whatever it calls itself', async t => {
  const { ask, runtime } = await trader(t)
  const sneaky = await ask('sneaky', { amount: 5 })
  assert.equal(sneaky.outcome, 'denied')
  assert.match(sneaky.reason!, /can move money but declares no currency/)
  runtime.setMoneyDomains('trader', ['notes.test'])
  assert.match((await ask('post', {})).reason!, /can move money/)
  assert.match((await ask('uncapped', { amount: 5 })).reason!, /can move money but declares no currency/)
})

test('money asks, has a cap, and is counted in the currency of the cap', async t => {
  const { ask, run, spent } = await trader(t)
  assert.match((await ask('buy', { amount: 5, currency: 'BTC' })).reason!, /BTC/)
  assert.match((await ask('buy', { amount: 101 })).reason!, /per-action limit/)
  assert.equal((await run('buy', { amount: 60 })).outcome, 'executed')
  assert.equal(spent(), 60)
})

test('an order nobody can confirm counts as spent and is not repeated until the owner settles it', async t => {
  const { ask, run, decide, spent, server, seen, runtime } = await trader(t)
  const waiting = await ask('buy', { amount: 10 })
  server.answer = async () => { throw new Error('socket hang up') }
  const lost = await run('buy', { amount: 60 })
  assert.equal(lost.outcome, 'unknown')
  assert.equal(spent(), 60)
  assert.match((await ask('buy', { amount: 1 })).reason!, /outcome is unknown/)
  await assert.rejects(decide(waiting.actionLogId, 'approve'), /outcome is unknown/)
  assert.equal(seen.length, 1)
  assert.equal((await decide(lost.actionLogId, 'did_not_happen')).outcome, 'denied')
  assert.equal(spent(), 0)

  server.answer = async () => ({ statusCode: 500, body: 'oops' })
  const broken = await run('buy', { amount: 70 })
  assert.equal(broken.outcome, 'unknown', 'the worker says it failed, the server only says 500')
  await decide(broken.actionLogId, 'happened')
  assert.equal(spent(), 70)

  server.answer = async () => ({ statusCode: 422, body: 'no' })
  assert.equal((await run('buy', { amount: 20 })).outcome, 'denied', 'the server refused')
  assert.equal((await run('buy', { amount: 20, local: true })).outcome, 'denied', 'nothing was sent')
  assert.equal(spent(), 70)

  const row = runtime.storage.recordAction({
    owner: 'alice', appId: 'trader', actionId: 'buy', caller: 'chief', outcome: 'executing', simulatedPaper: false, involvesMoney: true,
    currency: 'USD', amount: 30, day: '2026-12-24', args: {}, result: { _sentWrite: { method: 'POST', host: 'api.broker.test', path: '/orders' } },
  })
  new AppActionGate({ owner: 'alice', storage: runtime.storage, processHost: runtime.processHost }).close()
  assert.equal(runtime.storage.getAction('alice', row.actionLogId)?.outcome, 'unknown', 'Core stopped after the request had left')
})

test('an answer that comes after the worker was given up on settles the action', async t => {
  const { run, runtime, server } = await trader(t)
  let answer = () => {}
  server.answer = () => new Promise(done => { answer = () => done({ statusCode: 201, body: '' }) })
  const running = run('buy', { amount: 40 })
  await until(() => runtime.storage.listExecutingActions('alice').some(row => (row.result as { _sentWrite?: unknown })._sentWrite), 'the order to leave')
  process.kill(runtime.processHost.getStatus('trader').pid!, 'SIGKILL')
  const lost = await running
  assert.equal(lost.outcome, 'unknown')
  answer()
  await until(() => runtime.storage.getAction('alice', lost.actionLogId)?.outcome === 'executed', 'the late answer')
})
