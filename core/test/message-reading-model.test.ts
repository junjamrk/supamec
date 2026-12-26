import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { InboxWorker } from '../connectors/inbox-worker.ts'
import { UnifiedInbox } from '../connectors/unified-inbox.ts'
import type { Change } from '../domain.ts'
import { createSuperAgentDaemon } from '../main.ts'
import { DecisionLogStore } from '../proactivity/scheduler/decision-log.ts'
import { Store } from '../storage/store.ts'
import { bootBrain } from './brain-daemon-fixture.ts'

// The model in formal/message-reading, played against the real Core. Only the source and the agent's answers are scripted.
// README.md there maps each failure to the step that prevents it and the check that takes that step out again.

const pause = (ms: number) => new Promise(done => setTimeout(done, ms))
function gate() { let open = () => {}; const opened = new Promise<void>(done => { open = done }); return { open, opened } }

/** Core with one direct conversation, whose source pushes what is new and gives the rest as history, as Slack does. */
async function desk(t: TestContext, delivery: 'push' | 'poll' = 'push') {
  const core = await bootBrain(t, call => ({ summary: 'a question', quote: (JSON.parse(call.evidence) as { text: string }).text, dueAt: null,
    replyText: 'In the shared folder.', replyRisk: 'clear', settles: true }))
  const { clock, conversation } = core
  // A real timer does not wait for what it starts. The virtual one does, and a held step would stop the clock.
  const schedule = clock.schedule.bind(clock)
  clock.schedule = (ms, task) => schedule(ms, () => { void task() })
  const source = {
    rows: [] as Change[],
    /** Held while the source goes through its history. */
    scan: Promise.resolve(),
    scanning: false,
    me: async () => {},
    push: (_row: Change) => {},
    drop: () => {},
  }
  conversation.adapter.capabilities = { ...conversation.adapter.capabilities, send: true, realtime: true }
  const connector = conversation.adapter.connect(undefined as never) as unknown as Record<string, any>
  const me = connector.me as () => Promise<unknown>
  Object.assign(connector, {
    deliveryMode: delivery, pollIntervalMs: 5_000, watchResume: 'history', ownerDeliveryEnabled: true,
    async me() { await source.me(); return me() },
    probe: async () => ({ live: 'push', history: 'range', actions: { send: 'user' } }),
    confirmHead: async (_room: unknown, row: Change) => source.rows.at(-1)?.id === row.id,
    async backfill(_room: unknown, from: string, to: string) {
      source.scanning = true
      try { await source.scan } finally { source.scanning = false }
      return { items: source.rows.filter(row => row.occurredAt >= from && row.occurredAt <= to), gaps: [] }
    },
    async *watch(_cursor: unknown, signal: AbortSignal) {
      const waiting: Change[] = []
      let wake = () => {}, open = true
      source.push = row => { waiting.push(row); wake() }
      source.drop = () => { open = false; wake() }
      signal.addEventListener('abort', source.drop)
      while (open) {
        while (waiting.length) yield waiting.shift()!
        if (open) await new Promise<void>(done => { wake = done })
      }
    },
  })

  let written = 0
  /** The other person writes. `offline`: the source has it, and nothing tells Core. */
  async function writes(text: string, { offline = false } = {}) {
    await clock.advanceBy(1_000)
    const id = conversation.msgRef.replace(/om_1$/u, 'om_' + ++written) as Change['id']
    const row: Change = { id, kind: 'message.created', stream: conversation.room, author: conversation.peer, authorKind: 'human', isSelf: false,
      occurredAt: clock.now().toISOString(), cursor: JSON.stringify([conversation.room, written, id]),
      content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] } }
    source.rows.push(row)
    if (!offline) source.push(row)
    return row
  }

  /** Seconds pass one by one, and what they start gets its turn. */
  async function passes(seconds: number) {
    for (let i = 0; i < seconds; i++) { await clock.advanceBy(1_000); await pause(5) }
  }

  function view(store: Store) {
    const db = store.rawDb
    const eventually = async (check: () => unknown, what: string) => {
      for (let i = 0; i < 300; i++) {
        if (check()) return
        await passes(1)
      }
      throw Error('timed out waiting for ' + what)
    }
    return {
      store, eventually,
      reading: (id: string) => db.prepare('SELECT * FROM reading_items WHERE event=?').get(id),
      stored: (id: string) => !!db.prepare('SELECT 1 FROM events WHERE id=?').get(id),
      entry: (id: string) => db.prepare("SELECT status, json_extract(payload_json,'$.receipt.live') live FROM inbox_entries WHERE external_id=?").get(id),
      replies: (id: string) => store.outbound.listIntents(core.owner).filter(intent => intent.sourceRef?.includes(id)),
      /** The inbox worker takes an arrival whose handling waits for the network, as the renewal of a subscription does. */
      holdWorker() {
        const runtime = store.context.services.inboxSourceRuntime!, held = gate(), now = clock.now().getTime()
        runtime.renewSourceSubscription = () => held.opened
        runtime.inbox.enqueue({ owner: core.owner, sourceId: 'calendar', externalId: 'renewal', occurredAtMs: now, receivedAtMs: now,
          trustDomain: { domainId: 'calendar', trusted: true, localOnly: false, sensitivity: 'normal' },
          payload: { kind: 'timer_due', timerId: 'renewal', timerKind: 'subscription_renewal', scheduledForMs: now, firedAtMs: now, delayedByMs: 0, coalescedMissCount: 0 } })
        return held.open
      },
    }
  }
  const signIn = (store: Store) => { store.context.services.readingModels = core.reader; store.context.services.resumeReading() }

  let running = { daemon: core.daemon, stateDir: core.stateDir }
  /** Core dies here. Another one starts on the files as they are at this moment. */
  async function crash(release?: () => void) {
    const stateDir = mkdtempSync(join(tmpdir(), 'reading-crash-'))
    cpSync(running.stateDir, stateDir, { recursive: true, filter: path => !path.endsWith('.sock') })
    release?.()
    await running.daemon.stop()
    const daemon = createSuperAgentDaemon({ config: { stateDir, apiPort: 0, observeOnly: false }, sourceAdapters: [conversation.adapter], clock })
    t.after(async () => { await daemon.stop(); rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
    running = { daemon, stateDir }
    await daemon.start()
    const store = (daemon.dreamEngine() as unknown as { store: Store }).store
    signIn(store)
    return view(store)
  }
  async function connect() {
    await core.connectConversation()
    await core.api('/api/outbound/mode', { body: { liveWrites: true } })
    signIn(core.store)
  }
  return { ...core, ...view(core.store), source, connector, writes, passes, connect, crash }
}

test('a reply the owner discarded is not written again when Core dies before the reader has closed the message', async t => {
  const core = await desk(t)
  await core.connect()
  const { services } = core.store.context, draft = services.readingDraft!, hold = gate()
  let handed = false
  services.readingDraft = async input => { const key = await draft(input); handed = true; await hold.opened; return key }
  const row = await core.writes('Where is the checklist?')
  await core.eventually(() => handed, 'the reply')
  const [reply] = core.replies(row.id)
  assert.ok(reply)
  core.store.outbound.discardDraft(core.owner, reply.idempotencyKey, core.clock.now().getTime(), 'owner_discarded')
  assert.equal(core.reading(row.id)!.deep_at, null)
  const after = await core.crash(hold.open)
  await after.eventually(() => after.reading(row.id)?.deep_at, 'the message to be read again')
  assert.equal(after.replies(row.id).length, 1)
})

test('a message missed while Core was off is read, also when Core dies again during the scan that looks for it', async t => {
  const core = await desk(t)
  await core.connect()
  const missed = await core.writes('Where is the checklist?', { offline: true })
  const scan = gate()
  core.source.scan = scan.opened.then(() => { throw Error('connection reset') })
  const second = await core.crash()
  await core.passes(120)
  assert.ok(core.source.scanning)
  const pushed = await core.writes('And the template?')
  await second.eventually(() => second.stored(pushed.id), 'the pushed message')
  assert.equal(second.stored(missed.id), false)
  const third = await core.crash(() => { core.source.scan = Promise.resolve(); scan.open() })
  await third.eventually(() => third.reading(missed.id)?.judged_at, 'the missed message')
})

test('first-scan: a message that arrives during the first scan after a start is read as live', async t => {
  const core = await desk(t)
  await core.connect()
  await core.passes(5)
  const scan = gate()
  core.source.scan = scan.opened
  const after = await core.crash()
  await after.eventually(() => core.source.scanning, 'the scan')
  const row = await core.writes('Where is the checklist?')
  await after.eventually(() => after.entry(row.id), 'the message')
  assert.equal(after.entry(row.id)!.live, 1)
  scan.open()
  await after.eventually(() => after.reading(row.id)?.judged_at, 'the message to be read')
  assert.equal(after.reading(row.id)!.lane, 'live', 'It was read as history')
})

test('restart: a live message is still live when Core dies before the inbox worker takes it', async t => {
  const core = await desk(t)
  await core.connect()
  const release = core.holdWorker()
  const row = await core.writes('Where is the checklist?')
  await core.eventually(() => core.stored(row.id), 'the message')
  assert.deepEqual({ ...core.entry(row.id) }, { status: 'queued', live: 1 })
  const after = await core.crash(release)
  await after.eventually(() => after.reading(row.id)?.judged_at, 'the message to be read')
  assert.equal(after.reading(row.id)!.lane, 'live', 'It was read as history')
})

test('reconnect: a live message is still live when the source reconnects before the inbox worker takes it', async t => {
  const core = await desk(t)
  await core.connect()
  const release = core.holdWorker()
  t.after(release)
  const row = await core.writes('Where is the checklist?')
  await core.eventually(() => core.stored(row.id), 'the message')
  core.source.drop()
  await core.eventually(() => core.reading(row.id), 'the source to reconnect')
  release()
  await core.eventually(() => core.reading(row.id)!.judged_at, 'the message to be read')
  assert.equal(core.reading(row.id)!.lane, 'live', 'It was read as history')
})

/** A polled source that has been connected for a while, with the owner's answer about reading its history. */
async function polled(t: TestContext, history: 'approved' | 'declined') {
  const core = await desk(t, 'poll')
  await core.connect()
  await core.api('/api/sources/' + core.conversation.adapter.id + '/history-consent', { body: { decision: history } })
  await core.passes(90)
  const prompt = await core.writes('Is this read at once?')
  await core.eventually(() => core.reading(prompt.id)?.judged_at, 'a message shown at once')
  assert.equal(core.reading(prompt.id)!.lane, 'live')
  return core
}

test('late: a message still hidden when its minute of overlap has passed is read as live', async t => {
  const core = await polled(t, 'approved')
  const row = await core.writes('Where is the checklist?'), hidden = core.source.rows.pop()!
  await core.clock.advanceBy(2 * 3_600_000)
  await core.passes(10)
  core.source.rows.push(hidden)
  await core.eventually(() => core.reading(row.id)?.judged_at, 'the message to be read')
  assert.equal(core.reading(row.id)!.lane, 'live', 'It was read as history')
})

test('lost: a late message is fetched even with history declined, including after a restart', async t => {
  const core = await polled(t, 'declined')
  const before = await core.writes('Before permission')
  before.occurredAt = '2026-12-24T08:59:59.000Z'
  const connected = await core.writes('Where is the checklist?')
  let hidden = core.source.rows.pop()!
  await core.passes(90)
  core.source.rows.push(hidden)
  await core.passes(150)
  const restarted = await core.writes('And the template?')
  hidden = core.source.rows.pop()!
  await core.passes(90)
  const after = await core.crash()
  await core.passes(90)
  core.source.rows.push(hidden)
  await core.passes(150)
  const later = await core.writes('Is this still read?')
  await after.eventually(() => after.reading(later.id)?.judged_at, 'a message shown at once')
  assert.equal(after.stored(before.id), false, 'read past the consent boundary')
  assert.ok(after.stored(connected.id), 'never fetched while connected')
  assert.equal(after.reading(restarted.id)?.lane, 'live', 'lost or treated as history after restart')
})

test('edited: a live message sent again with other text stays live', async t => {
  const core = await desk(t)
  await core.connect()
  const row = await core.writes('Where is the checklist?')
  await core.eventually(() => core.reading(row.id)?.deep_at, 'the message to be read')
  assert.equal(core.reading(row.id)!.lane, 'live')
  await core.clock.advanceBy(1_000)
  core.source.push({ ...row, content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: 'Where is the new checklist?' }] }] } })
  const edit = () => core.store.rawDb.prepare("SELECT * FROM reading_items WHERE event LIKE ? || '@%'").get(row.id)
  await core.eventually(() => edit()?.judged_at, 'the new text to be read')
  assert.equal(edit()!.lane, 'live', 'It was read as history')
})

test('reply-dropped: a reply refused because something it used changed is written again', async t => {
  const core = await desk(t)
  await core.connect()
  const { services } = core.store.context, draft = services.readingDraft!
  let handing = 0
  services.readingDraft = async input => { handing++; try { return await draft(input) } finally { handing = -1 } }
  core.source.me = async () => {
    if (handing !== 1) return
    handing = -1
    core.store.knowledgeJournal.setMemoryPaused(core.owner, true, core.clock.now().getTime())
  }
  const row = await core.writes('Where is the checklist?')
  await core.eventually(() => core.reading(row.id)?.deep_at ?? core.reading(row.id)?.deep_wait, 'the message to be read')
  assert.ok(core.reading(row.id)!.judged_at)
  assert.ok(core.replies(row.id).some(({ state }) => state !== 'denied') || core.reading(row.id)!.deep_wait, 'No reply, and nothing says so')
})

test('not-counted: a live message of a conversation kept on this Mac is shown as not read', async t => {
  const core = await desk(t)
  await core.connect()
  // What the reader answers when a conversation must stay on this Mac.
  Object.assign(core.reader, { decide: async () => ({ status: 'unavailable', reason: 'privacy' }) })
  core.source.drop()
  const missed = await core.writes('Where is the checklist?', { offline: true })
  await core.eventually(() => core.reading(missed.id)?.judge_wait, 'the missed message to wait')
  const row = await core.writes('And the template?')
  await core.eventually(() => core.reading(row.id), 'the live message')
  await core.passes(60)
  assert.equal(core.reading(row.id)!.lane, 'live')
  const { sessions } = await core.api('/api/sessions') as { sessions: { id: string; kind: string }[] }
  const { reading } = await core.api('/api/sessions/' + encodeURIComponent(sessions.find(s => s.kind === 'person')!.id))
  assert.deepEqual(reading, [{ code: 'local_only', count: 1 }], 'The message is not mentioned')
})

test('parked: a message is read after one failed call to the source, without a reconnect', async t => {
  const core = await desk(t)
  await core.connect()
  const { decide } = core.reader
  let failures = 1
  Object.assign(core.reader, { decide: async (...args: Parameters<typeof decide>) => {
    if (failures-- > 0) core.source.me = async () => { core.source.me = async () => {}; throw Error('connection reset') }
    return decide.apply(core.reader, args)
  } })
  const row = await core.writes('Where is the checklist?')
  await core.eventually(() => core.reading(row.id)?.judge_wait, 'the failure')
  assert.equal(core.reading(row.id)!.judge_wait, 'permission')
  for (let minute = 0; minute < 60; minute++) { await core.clock.advanceBy(60_000); await pause(2) }
  assert.ok(core.reading(row.id)!.judged_at, 'Nobody tried again for an hour')
})

test('wait-counts: an arrival that waited for its source survives one error', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  let now = Date.parse('2026-12-24T09:00:00.000Z'), waits = 5, failures = 1
  const inbox = new UnifiedInbox(store.rawDb, { nowMs: () => now })
  const { inboxId } = inbox.enqueue({ owner: 'owner', sourceId: 'chat', externalId: 'm1', occurredAtMs: now, receivedAtMs: now,
    trustDomain: { domainId: 'chat', trusted: true, localOnly: false, sensitivity: 'unknown' },
    payload: { kind: 'poll_item', itemId: 'm1', status: 'new', ref: 'r:m1', title: 'm1' } }).entry
  const worker = new InboxWorker({
    inbox, owner: 'owner', nowMs: () => now, decisionLog: new DecisionLogStore(store.rawDb, { nowMs: () => now }), onError() {}, schedule: () => () => {},
    handle() {
      if (waits-- > 0) return { state: 'later', reason: 'source_not_mounted' }
      if (failures-- > 0) throw new Error('once')
      return { state: 'woke', reason: 'direct' }
    },
  })
  t.after(() => worker.stop())
  for (let i = 0; i < 8; i++) { await worker.pump(); now += 6_000 }
  assert.equal(inbox.getEntry(inboxId)!.status, 'processed', 'It was given up at its first error')
})

test('arrival: after five failed handoffs the owner sees the wait and reading resumes without reconnecting', async t => {
  const core = await desk(t)
  await core.connect()
  core.store.rawDb.exec(`CREATE TRIGGER fail_arrival BEFORE INSERT ON reading_items WHEN NEW.lane='live'
    BEGIN SELECT RAISE(ABORT, 'reading queue unavailable'); END;`)
  const row = await core.writes('Where is the checklist?')
  await core.eventually(() => Number(core.store.rawDb.prepare('SELECT failure_count FROM inbox_entries WHERE external_id=?').get(row.id)?.failure_count) >= 5,
    'five failed handoffs')
  const { sessions } = await core.api('/api/sessions') as { sessions: { id: string; kind: string }[] }
  const path = '/api/sessions/' + encodeURIComponent(sessions.find(s => s.kind === 'person')!.id)
  assert.deepEqual((await core.api(path)).reading, [{ code: 'arrival_retry', count: 1 }])
  core.store.rawDb.exec('DROP TRIGGER fail_arrival')
  await core.eventually(() => core.reading(row.id)?.judged_at, 'the retry')
  assert.equal(core.reading(row.id)!.lane, 'live')
  assert.deepEqual((await core.api(path)).reading, [])
})

test('sign-in: the same account keeps its pending live work under the new grant', async t => {
  const core = await desk(t)
  await core.connect()
  const { decide } = core.reader
  Object.assign(core.reader, { decide: async () => ({ status: 'unavailable', reason: 'privacy' }) })
  const waiting = await core.writes('Where is the checklist?')
  await core.eventually(() => core.reading(waiting.id)?.judge_wait, 'a paused reading')
  const release = core.holdWorker()
  const queued = await core.writes('And the template?')
  await core.eventually(() => core.entry(queued.id), 'the next message')
  assert.equal(core.entry(queued.id)!.status, 'queued')
  core.connector.me = async () => ({ owner: core.conversation.me, grantVersion: 'renewed' })
  Object.assign(core.reader, { decide })
  const confirm = core.connector.confirmMessages
  core.connector.confirmMessages = async () => new Set()
  const after = await core.crash(release)
  const item = (id: string) => after.store.rawDb.prepare("SELECT * FROM reading_items WHERE event=? AND version='renewed'").get(id)
  await after.eventually(() => item(queued.id)?.judge_wait === 'permission', 'a permission check under the new grant')
  assert.equal(after.replies(queued.id).length, 0)
  core.connector.confirmMessages = confirm
  for (const row of [waiting, queued]) {
    await after.eventually(() => item(row.id)?.judged_at, 'the new grant to read the message')
    assert.equal(item(row.id)!.lane, 'live')
  }
  await after.eventually(() => after.replies(queued.id).length, 'a reply to the newest message')
  assert.equal(after.replies(queued.id).length, 1)
  assert.equal(after.replies(waiting.id).length, 0)
})

test('level: after an autonomy change a draft taken back after handover is replaced', async t => {
  const core = await desk(t)
  await core.connect()
  const gate = core.daemon.outboundGate()!, send = gate.executeAutoSend.bind(gate)
  let changed = false
  gate.executeAutoSend = async input => {
    const result = await send(input)
    if (!changed) {
      changed = true
      const session = input.project.slice('session/'.length)
      await core.api('/api/sessions/' + encodeURIComponent(session), { method: 'PATCH', body: { level: 'draft' } })
    }
    return result
  }
  const row = await core.writes('Where is the checklist?')
  await core.eventually(() => core.reading(row.id)?.deep_at || core.reading(row.id)?.deep_wait, 'the handover')
  assert.ok(changed)
  const { delivery } = await core.api('/api/sessions/' + encodeURIComponent(String(core.reading(row.id)!.session)))
  assert.equal(delivery?.state, 'draft')
  assert.equal(core.replies(row.id).filter(intent => intent.state !== 'denied').length, 1)
})
