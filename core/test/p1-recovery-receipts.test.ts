import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { actionIntentSchema, parseRef } from '../domain.ts'
import { VirtualClock } from '../clock.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate, type OutboundConnector, type CreateDraftInput } from '../outbound/gate.ts'
import { OutboundStore } from '../outbound/intents.ts'
import { HarnessFacade } from '../harness/facade.ts'
import { DualBrainKB, runGit } from '../knowledge/dual-brain.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import { RuntimeRegistry } from '../runtime/adapter.ts'
import { Store } from '../storage/store.ts'
import { legacyOutboundProofMigration } from '../storage/migrations/048-outbound-proof.ts'
import { createPersonalOpsPack } from '../../packs/personal-ops/index.ts'
import { createResearchPack } from '../../packs/research/index.ts'

function tempDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'supamec-p1-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('P1 archived input and its cursor survive abrupt process exit and replay via the connector', async t => {
  const dir = tempDir(t)
  const dbPath = join(dir, 'state.sqlite')
  const worker = `
    import { ReplayConnector } from './core/connectors/replay.ts'
    import { VirtualClock } from './core/clock.ts'
    import { Store } from './core/storage/store.ts'
    import { SensorBus } from './core/connectors/sensor-bus.ts'
    import { HookBus } from './core/hooks/bus.ts'
    import { createSourcesAndWorkspaceWatcher } from './core/bootstrap/connectors.ts'
    const [dbPath, mode] = process.argv.slice(1)
    const store = new Store(dbPath)
    const clock = new VirtualClock('2030-01-01T00:01:00Z')
    const connector = new ReplayConnector('core/test/fixtures/replay', clock, { pageSize: 1 })
    const bus = new SensorBus({ clock, inboundDebounceMs: 60000 })
    store.rawDb.exec('CREATE TABLE IF NOT EXISTS test_projection(event TEXT NOT NULL)')
    const { sources } = createSourcesAndWorkspaceWatcher({
      options: { clock, dbPath }, ownerForKnowledge: 'fixture', runtimeConnectors: { fixture: connector },
      store, publish() {}, sensorBus: bus, hookBus: new HookBus(), routineScheduler: {},
      async processInboundChange(_source, _member, row) {
        store.rawDb.prepare('INSERT INTO test_projection VALUES (?)').run(row.id)
      },
    })
    for (const source of sources) await source.start()
    if (mode === 'crash') process.exit(23)
    await bus.drain()
    for (const source of sources) await source.stop()
    store.close()
  `
  const run = (mode: string) => spawnSync(process.execPath, ['--input-type=module', '-e', worker, dbPath, mode],
    { encoding: 'utf8', timeout: 30000 })
  const first = run('crash')
  assert.equal(first.status, 23, first.stderr)
  const db = new DatabaseSync(dbPath)
  try {
    const pending = Number(db.prepare('SELECT count(*) AS n FROM pending_inbound_projections').get()!.n)
    assert.ok(pending > 0)
    assert.ok(db.prepare('SELECT 1 FROM sync_cursors_v2 LIMIT 1').get())
    assert.equal(db.prepare('SELECT 1 FROM test_projection').get(), undefined)
    for (const mode of ['restart','restart-again']) {
      const res = run(mode)
      assert.equal(res.status, 0, res.stderr)
      assert.equal(db.prepare('SELECT 1 FROM pending_inbound_projections').get(), undefined)
      const row = db.prepare('SELECT count(*) n, count(DISTINCT event) uniq FROM test_projection').get()!
      assert.equal(row.n, pending)
      assert.equal(row.uniq, pending)
    }
  } finally { db.close() }
})

test('P1 parent acknowledgement is deferred on failure and preserves batch identities across restart', async t => {
  const dbPath = join(tempDir(t), 'state.sqlite')
  let store = new Store(dbPath)
  let harness = new HarnessFacade({ store: store.harness, wakeupCoalesceMs: 0 })
  const { rootSession: root } = harness.startRun({ owner: 'fixture', title: 'ack test',
    rootSession: { kind: 'chief', runtimeId: 'internal', role: 'chief' } })
  const target = root!.sessionId
  const first = harness.enqueueWakeup({ targetSessionId: target, kind: 'child_completed' })
  harness.registerChiefContinuation(async () => { throw new Error('transient failure') })
  await assert.rejects(harness.flushWakeups(target), /transient failure/)
  assert.equal(harness.listPendingWakeups(target).length, 1)
  await harness.shutdownActiveExecutions()
  store.close()
  store = new Store(dbPath)
  harness = new HarnessFacade({ store: store.harness, wakeupCoalesceMs: 0 })
  try {
    const next = harness.enqueueWakeup({ targetSessionId: target, kind: 'child_completed' })
    const batches: string[][] = []
    harness.registerChiefContinuation(async (_id, batch) => { batches.push(batch.map(w => w.id)) })
    await Promise.all([harness.flushWakeups(target), harness.flushWakeups(target)])
    await harness.flushWakeups(target)
    assert.deepEqual(batches, [[first.id], [next.id]])
    assert.equal(harness.listPendingWakeups(target).length, 0)
  } finally { await harness.shutdownActiveExecutions(); store.close() }
})

test('P1 research receipt reads back exact content from an immutable Git revision', async t => {
  const dir = tempDir(t)
  const kb = new DualBrainKB({ baseDir: join(dir, 'brains') })
  try {
    const router = new OutboundChannelRouter({ publishWorkPage: input => kb.publishWorkPage(input) })
    router.registerPack(createResearchPack())
    const writer = router.getWriter('research_digest')!
    const action = actionIntentSchema.parse({ channel: 'research_digest', kind: 'publish', target: 'p1',
      payload: { slug: 'digests/p1', markdown: 'original fixture result' } })
    assert.equal((await writer.write(action, '')).state, 'denied')
    const result = await writer.write(action, 'fixture-grant')
    assert.equal(result.state, 'confirmed')
    if (result.state !== 'confirmed' || result.evidence?.kind !== 'read_back') assert.fail('missing immutable proof')
    assert.match(result.evidence.version, /^[a-f0-9]{40}$/)
    assert.equal(parseRef(result.receipt).nativeId, 'digests/p1@' + result.evidence.version)
    await writer.write({ ...action, payload: { ...action.payload, markdown: 'later revision' } }, 'fixture-grant')
    const original = runGit(kb.repoDirFor('work'), ['show', result.evidence.version + ':digests/p1.md'])
    assert.ok(original.includes('original fixture result'))
    assert.ok(!original.includes('later revision'))
  } finally { kb.close() }
})

test('P1 isolated calendar read-back and mail acceptance have different outcomes', async () => {
  const startIso = '2030-01-01T01:00:00Z', endIso = '2030-01-01T02:00:00Z'
  const cal = actionIntentSchema.parse({ channel: 'calendar_invite', kind: 'create_event', target: 'fixture',
    payload: { startIso, endIso }, redLines: ['commitment'] })
  const mail = actionIntentSchema.parse({ channel: 'mail_outbound', kind: 'send', target: 'fixture@example.invalid' })
  const writers = createPersonalOpsPack().channelWriters!
  for (const intent of [cal, mail]) {
    assert.deepEqual(await writers.find(w => w.channelId === intent.channel)!.write(intent, 'fixture'),
      { state: 'unsupported', evidence: { kind: 'not_configured' } })
  }
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE events(id TEXT PRIMARY KEY, start TEXT, end TEXT)')
  try {
    const bound = createPersonalOpsPack({ transport: {
      async sendCalendarInvite() { db.prepare('INSERT INTO events VALUES(?,?,?)').run('event-1', startIso, endIso); return { externalId: 'event-1' } },
      async listCalendarEvents() {
        return db.prepare('SELECT * FROM events').all().map(row => ({
          eventId: String(row.id), title: 'fixture', startIso: String(row.start), endIso: String(row.end), attendees: [],
        }))
      },
      async sendMail() { return { messageId: 'provider-request-1' } },
    } }).channelWriters!
    const event = await bound.find(w => w.channelId === cal.channel)!.write(cal, 'fixture')
    assert.equal(event.state, 'confirmed')
    assert.equal(event.evidence?.kind, 'read_back')
    assert.deepEqual(await bound.find(w => w.channelId === mail.channel)!.write(mail, 'fixture'),
      { state: 'unknown', evidence: { kind: 'provider_accepted', reference: 'provider-request-1' } })
  } finally { db.close() }
})


test('calendar read-back keeps a conflicting title or recipient list open', async () => {
  const startIso='2030-01-01T01:00:00Z', endIso='2030-01-01T02:00:00Z'
  const intent = actionIntentSchema.parse({channel:'calendar_invite',kind:'create_event',target:'isolated',
    payload:{title:'Review',startIso,endIso,attendees:['peer@example.invalid']},redLines:['commitment']})
  for (const change of [{title:'Different'}, {attendees:['other@example.invalid']}, {status:'cancelled' as const}]) {
    const writer=createPersonalOpsPack({transport:{
      async sendCalendarInvite(){return {externalId:'one'}},
      async readCalendarEvent(){return {eventId:'one',title:'Review',startIso,endIso,attendees:['peer@example.invalid'],...change}}
    }}).channelWriters!.find(w=>w.channelId==='calendar_invite')!
    const observed=await writer.write(intent,'isolated')
    assert.equal(observed.state,'unknown')
    assert.equal('receipt' in observed,false)
  }
})

test('P1 migration quarantines unverified legacy receipts without resubmission and preserves known evidence', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE personal_outbound_intents(id TEXT, state TEXT, resolved_at INTEGER, data TEXT)')
    const seeded = [
      { id: 'absent' },
      { id: 'research', receipt: 'ref:research/digest/entity/brief' },
      { id: 'calendar', receipt: 'ref:calendar/personal/entity/cal_123456789abc' },
      { id: 'mail', receipt: 'ref:mail/personal/message/provider-id' },
      { id: 'verified', receipt: 'ref:research/digest/entity/actual', evidence: { kind: 'read_back', reference: 'page', version: 'rev' } },
      { id: 'other', receipt: 'ref:im/local/message/abc' },
    ]
    for (const data of seeded) {
      db.prepare("INSERT INTO personal_outbound_intents VALUES(?,'confirmed',123,?)").run(data.id, JSON.stringify(data))
    }
    for (let i = 0; i < 2; i++) {
      db.exec(legacyOutboundProofMigration.sql!)
      for (const item of seeded) {
        const row = db.prepare('SELECT * FROM personal_outbound_intents WHERE id=?').get(item.id)!
        const data = JSON.parse(String(row.data))
        if (item.id === 'verified' || item.id === 'other') {
          assert.equal(row.state, 'confirmed')
          assert.deepEqual(data, item)
        } else {
          assert.equal(row.state, 'unknown')
          assert.equal(row.resolved_at, null)
          assert.equal(data.evidence.kind, 'historical_unverified')
          assert.equal(data.historicalReceipt, item.receipt ?? null)
          assert.equal(data.receipt, undefined)
        }
      }
    }
  } finally { db.close() }
})


test('P1 approving a channel-specific draft retains its outcome across reload and never reconciles via unrelated IM', async t => {
  const dbPath = join(tempDir(t), 'outbound.sqlite')
  const clock = new VirtualClock('2030-01-01T00:00:00Z')
  const owner = 'fixture'
  const target = 'ref:fixture/local/conversation/test'
  const approval = { draftRevision: 1, knowledgeRevisions: [], audience: [], grantVersion: 'fixture-grant', acknowledgedRedLines: true }
  let fallbackCalls = 0
  const fallback: OutboundConnector = {
    async write() { fallbackCalls++; return { state: 'unknown' as const } },
    async reconcile() { fallbackCalls++; return { state: 'confirmed' as const, receipt: 'ref:fixture/local/message/wrong' } },
  }
  const router = new OutboundChannelRouter()
  router.registerPack(createPersonalOpsPack())
  router.unregisterWriter('mail_outbound')
  const makeGate = (db: DatabaseSync) => new OutboundGate({ store: new OutboundStore(db), connector: fallback,
    clock, breaker: new AutoSendBreaker(db), channelRouter: router })
  const draftInput: Omit<CreateDraftInput, 'sourceRef'> = {
    owner, initiatedBy: 'owner' as const, target, targetKind: 'dm' as const, project: 'fixture',
    op: { kind: 'send' as const, text: 'Fixture' }, ...approval, ownerHasSentToTarget: true,
    sendChannel: 'mail_outbound' as const,
  }
  let store = new Store(dbPath)
  try {
    const gate = makeGate(store.rawDb)
    const missing = gate.createDraft({ ...draftInput, sourceRef: 'fixture-missing' })
    assert.equal((await gate.approveAndSubmit(owner, missing.idempotencyKey, approval)).state, 'unsupported')
    router.registerPack(createPersonalOpsPack({ transport: { async sendMail() { return { messageId: 'isolated-provider-id' } } } }))
    const draft = gate.createDraft({ ...draftInput, sourceRef: 'fixture-accepted' })
    const result = await gate.approveAndSubmit(owner, draft.idempotencyKey, approval)
    assert.equal(result.state, 'unknown')
    assert.deepEqual(result.evidence, { kind: 'provider_accepted', reference: 'isolated-provider-id' })
    const interrupted = gate.createDraft({ ...draftInput, sourceRef: 'fixture-interrupted' })
    const outbound = new OutboundStore(store.rawDb)
    outbound.markApproved(owner, interrupted.idempotencyKey, approval, clock.now().getTime(), true)
    outbound.markSubmitted(owner, interrupted.idempotencyKey, clock.now().getTime())
    store.close()
    store = new Store(dbPath)
    const restarted = makeGate(store.rawDb)
    assert.deepEqual(restarted.getIntent(owner, draft.idempotencyKey)?.evidence, result.evidence)
    assert.equal((await restarted.approveAndSubmit(owner, interrupted.idempotencyKey, approval)).state, 'unknown')
    assert.equal(fallbackCalls, 0)
  } finally { store.close() }
})


test('P1 a runtime stream ending without a result returns a blocked child to its parent', async () => {
  const store = new Store(':memory:')
  const registry = new RuntimeRegistry()
  registry.register({
    id: 'codex',
    async probe() { return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_ro'] } },
    async start(input) {
      return { sessionId: input.sessionId, runId: input.runId, runtimeId: 'codex', sandboxTier: input.sandboxTier }
    },
    async *events() {},
    async steer() {}, async abort() {}, async dispose() {},
  })
  const harness = new HarnessFacade({ store: store.harness, runtimeRegistry: registry, wakeupCoalesceMs: 0 })
  try {
    const { run, rootSession } = harness.startRun({ owner: 'fixture', title: 'Interrupted adapter',
      rootSession: { kind: 'chief', runtimeId: 'internal', role: 'chief' } })
    const parentSessionId = rootSession!.sessionId
    const result = await harness.spawn({ runId: run.runId, parentSessionId, mode: 'single', source: 'owner_ui',
      role: 'reviewer', runtimeId: 'codex', sandboxTier: 'seatbelt_ro', prompt: 'Review the local fixture.' })
    const child = result.sessions[0]!
    assert.equal(await harness.waitForSessionIdle(child.sessionId, 5000), true)
    assert.equal(store.harness.getSession(child.sessionId)?.state, 'blocked')
    const notices = harness.listPendingWakeups(parentSessionId)
    assert.deepEqual(notices.map(n => [n.sourceSessionId, n.kind, n.payload.blockedReason]),
      [[child.sessionId, 'child_blocked', 'runtime_stream_closed_without_result']])
  } finally { await harness.shutdownActiveExecutions(); store.close() }
})
