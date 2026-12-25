import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { VirtualClock } from '../clock.ts'
import type { Change, Ref } from '../domain.ts'
import { OutboundGate } from '../outbound/gate.ts'
import type { OutboundIntentRecord } from '../outbound/intents.ts'
import { OutOfBandActionReviewer } from '../outbound/reviewer.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import { PerceptionJudge } from '../perception/judge.ts'
import { AUTO_UNDO_WINDOW_MS, type AutonomyLevel } from '../policy/autonomy.ts'
import { UNATTENDED_EXPIRATION_MS } from '../policy/gate-rules.ts'
import { conversation, sessionAllowed } from '../sessions/authority.ts'
import { pendingCards } from '../sessions/cards.ts'
import { deliveryDraft, prepareDelivery } from '../sessions/delivery.ts'
import { handleInbound } from '../sessions/inbound.ts'
import { sessionDirectory } from '../sessions/providers.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { Store } from '../storage/store.ts'
import { workPack } from '../../packs/work/index.ts'

/*
 * Ties the TLA+ model in formal/outbound-send to the code: the real reader, permit, gate and store, with only the
 * source, the clock and the reviewer's answer supplied. A test marked `expectFailure` replays a finding of the model.
 * The pattern is the way it fails today. Once the defect
 * is fixed the test reports itself: remove the mark and update the model.
 */
const owner = 'owner'
const ref = (kind: string, id: string) => ('ref:slack/demo/' + kind + '/' + id) as Ref
const member = ref('participant', 'owner')
const peer = ref('participant', 'peer')
const dm = ref('conversation', 'dm')
const channel = 'source.fixture'

function lab(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'outbound-order-'))
  const clock = new VirtualClock(Date.parse('2026-12-10T04:00:00.000Z'))
  const now = () => clock.now().getTime()
  const history: Change[] = []
  const source = {
    arrived: [] as string[],
    asked: [] as string[],
    answers: true,
    /** Settles when the source has accepted a message; the test decides when Core hears about it. */
    async write(key: string, body: string) {
      source.arrived.push(body)
      if (!source.answers) return new Promise<never>(() => {})
      return { state: 'confirmed' as const, receipt: ref('message', 'sent-' + source.arrived.length) }
    },
  }
  const step = {
    review: async () => true,
    permitted: () => {},
    snapshot: undefined as undefined | (() => Promise<never>),
    pause: async (_ms: number) => {},
    delayMs: 0,
  }

  /** One run of Core over the same database file. */
  function boot() {
    const store = new Store(join(folder, 'core.db'))
    store.context.packRegistry.register(workPack)
    store.outbound.registerChannel({ channelId: channel, packId: 'fixture', kind: 'im', displayName: 'Fixture' })
    const channelRouter = new OutboundChannelRouter()
    const connect = () => channelRouter.registerWriter({
      channelId: channel,
      autoSendDelayMs: () => step.delayMs,
      write: intent => source.write(intent.idempotencyKey!, intent.op?.kind === 'send' ? intent.op.text : ''),
      reconcile: async key => {
        source.asked.push(key)
        return source.arrived.length ? { state: 'confirmed', receipt: ref('message', 'sent-1') } : { state: 'unknown' }
      },
    })
    const sourceService = {
      installed: () => [], canDeliver: () => true, matchesDelivery: () => true,
      route: async () => ({ sendChannel: channel, grantVersion: 'source:fixture', confirmHead: async (row: Change) => history.at(-1)?.id === row.id }),
    }
    const gate: OutboundGate = new OutboundGate({
      store: store.outbound, clock, breaker: store.breaker, channelRouter,
      connector: { write: assert.fail, reconcile: assert.fail },
      sleep: ms => step.pause(ms),
      ...(step.snapshot && { snapshotProvider: step.snapshot }),
      sessionAllowed: async (intent, mode) => {
        const permit = await sessionAllowed(deps, owner, intent, mode)
        step.permitted()
        return permit
      },
      independentReviewer: new OutOfBandActionReviewer({
        nowMs: now,
        evaluator: async request => ({
          reviewerContextId: 'review:' + request.reviewId, reviewerModelId: 'fixture', approved: await step.review(), redlines: [],
          citedRuleIds: [], citedFactIds: request.scopedFacts.map(fact => fact.factId),
          citations: request.scopedFacts.map(fact => ({ itemId: fact.factId, quote: fact.content })), explanation: 'fixture',
        }),
      }),
    })
    const deps = { store, clock, sourceService, gate, policyGate: gate.getPolicyGate() } as unknown as
      Parameters<typeof sessionAllowed>[0] & Record<string, unknown>
    store.directory(dm, { ref: dm, kind: 'dm', title: 'Peer', members: [member, peer] }, clock.now().toISOString())
    const session = async () => {
      const directory = await sessionDirectory(deps, owner)
      return directory.get(directory.attribute({ stream: dm })[0]!)!.record
    }
    let open = true
    const stop = () => { if (open) { open = false; store.close() } }
    t.after(stop)
    return {
      store, gate, connect, session, stop,
      setLevel: async (level: AutonomyLevel) => new SessionPreferences(store.rawDb).apply(await session(), { level }, now()),
      archive: (row: Change) => { assert.ok(store.transaction(() => store.ingest('slack', row, dm, true, row.occurredAt, member))) },
      read: (row: Change) => handleInbound({
        ...deps, owner, source: 'slack', member, row, at: now(), version: 'fixture', sensitivity: 'normal',
        judge: new PerceptionJudge(store.rawDb), verify: async () => true, changed() {},
      } as never, {
        owner, connector: 'slack', member, stream: dm, version: 'fixture', event: row.id, rev: undefined, receivedAt: now(),
        replyText: 'The blue one.', replyRisk: 'clear', model: 'fixture', needsOwner: true, current: () => true, stillAllowed: () => true,
      } as never),
      /** What a scheduled task leaves for the owner to post, as `reviewInChat` in bootstrap/execute-automation.ts does. */
      schedule: async () => {
        const entry = (await conversation(deps, owner, (await session()).id))!
        const sourceRef = JSON.stringify(['automation', entry.record.id, 'routine', 'today'])
        const draft = await deliveryDraft(store, sourceService as never, entry, 'Weekly summary.', sourceRef, 'ask', 'scheduled')
        await prepareDelivery(gate, { ...draft, runId: 'automation-1', sourceRef, initiatedBy: 'agent', sessionLevel: entry.record.level,
          provenance: [{ kind: 'entity', ref: sourceRef as Ref, sensitivity: 'unknown' }] }, entry)
      },
      approve: ({ idempotencyKey, draftRevision, knowledgeRevisions, audience, grantVersion }: OutboundIntentRecord) =>
        gate.approveAndSubmit(owner, idempotencyKey, { draftRevision, knowledgeRevisions, audience, grantVersion, acknowledgedRedLines: true }),
      /** The draft that answers the question, whatever became of it. */
      draft: () => store.outbound.listIntents(owner)[0]!,
      onTheOwnersList: () => [...pendingCards(store, owner)].filter(({ attention }) => attention === 'needs').length,
    }
  }

  function says(author: Ref, body: string): Change {
    const row: Change = {
      id: ref('message', 'm' + (history.length + 1)), stream: dm, author, authorKind: 'human', isSelf: author === member,
      kind: 'message.created', conversationKind: 'dm', occurredAt: clock.now().toISOString(),
      content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: body }] }] },
    }
    history.push(row)
    return row
  }

  /** A conversation the owner has spoken in, on `level`, with a question waiting to be read. */
  async function asked(core: ReturnType<typeof boot>, level: AutonomyLevel) {
    core.connect()
    for (const [author, body] of [[member, 'Hello'], [peer, 'I am the peer']] as const) {
      core.archive(says(author, body))
      await clock.advanceBy(1000)
    }
    await core.setLevel(level)
    await clock.advanceBy(1000)
    const question = says(peer, 'Which edition of the manual?')
    core.archive(question)
    return question
  }

  t.after(() => rmSync(folder, { recursive: true, force: true }))
  return { clock, now, source, step, boot, says, asked }
}

const settle = () => new Promise(resolve => setImmediate(resolve))

describe('the send flow keeps the order the model checks', () => {
  type Core = ReturnType<ReturnType<typeof lab>['boot']>
  const acts: Record<string, (core: Core, room: ReturnType<typeof lab>) => unknown> = {
    'cancels it': core => core.gate.rejectDraft(owner, core.draft().idempotencyKey),
    'edits it': core => core.gate.editDraft(owner, core.draft().idempotencyKey, { kind: 'send', text: 'The green one.' }),
    'stops all sending and resumes': core => { core.gate.setStop(owner, true); core.gate.setStop(owner, false) },
    'lowers the level': (core, room) => lower(core, room, 'ask'),
    'lowers the level and restores it': (core, room) => { lower(core, room, 'ask'); lower(core, room, 'auto_undo') },
    'turns live sending off': core => core.gate.setRuntimeMode(owner, { liveWrites: false } as never),
    'has a newer message stored': (core, room) => core.archive(room.says(peer, 'Never mind, found it.')),
  }
  // The act has to land in one tick, so the session is looked up beforehand.
  const sessions = new WeakMap<Core, Awaited<ReturnType<Core['session']>>>()
  function lower(core: Core, room: ReturnType<typeof lab>, level: AutonomyLevel) {
    new SessionPreferences(core.store.rawDb).apply(sessions.get(core)!, { level }, room.now())
  }

  for (const moment of ['during the review', 'between the last permit and the claim'] as const) {
    it(`sends nothing when, ${moment}, the owner takes the draft back or the conversation moves on`, async t => {
      for (const [name, act] of Object.entries(acts)) {
        const room = lab(t)
        const core = room.boot()
        await core.read(await room.asked(core, 'auto_undo'))
        sessions.set(core, await core.session())
        await room.clock.advanceBy(AUTO_UNDO_WINDOW_MS)
        let acted = 0
        const once = () => { if (!acted++) act(core, room) }
        room.step.review = async () => {
          if (moment === 'during the review') once()
          else room.step.permitted = once
          return true
        }
        await core.gate.sweepAutoUndo(owner)
        assert.ok(acted, name + ' never happened')
        assert.deepEqual(room.source.arrived, [], name)
        const { state, autonomy } = core.draft()
        assert.ok(state === 'denied' || (state === 'draft' && autonomy === 'ask'), `${name}: ended as ${state}, ${autonomy}`)
      }
    })
  }

  it('calls the source once when two sweeps and the owner work on the same draft', async t => {
    const room = lab(t)
    const core = room.boot()
    await core.read(await room.asked(core, 'auto_undo'))
    await room.clock.advanceBy(AUTO_UNDO_WINDOW_MS)
    await Promise.allSettled([
      core.gate.sweepAutoUndo(owner), core.gate.sweepAutoUndo(owner), core.approve(core.draft()),
    ])
    assert.equal(room.source.arrived.length, 1)
    assert.equal(core.draft().state, 'confirmed')
  })
})

describe('findings of the model, replayed', () => {
  it('finding-silent-restart: a silent reply caught in review by a restart reaches the owner', { expectFailure: /neither sent nor on the owner's list after a restart/ }, async t => {
    const room = lab(t)
    const first = room.boot()
    const question = await room.asked(first, 'silent_auto')
    room.step.review = () => new Promise(() => {})
    void first.read(question)
    for (let i = 0; i < 20; i++) await settle()
    assert.deepEqual([first.draft().state, first.draft().autonomy], ['draft', 'silent_auto'])
    first.stop()

    room.step.review = async () => true
    const second = room.boot()
    await second.gate.recoverOnStartup(owner)
    second.connect()
    t.after(second.gate.startUndoTimers(owner, room.clock))
    await second.read(question)
    await second.gate.sweepAutoUndo(owner)
    assert.ok(room.source.arrived.length === 1 || second.onTheOwnersList() === 1, "neither sent nor on the owner's list after a restart")
  })

  it('finding-silent-error: a silent reply whose check throws reaches the owner', { expectFailure: /neither sent nor on the owner's list after an error/ }, async t => {
    const room = lab(t)
    room.step.snapshot = async () => { throw new Error('database is busy') }
    const core = room.boot()
    await core.read(await room.asked(core, 'silent_auto')).catch(() => {})
    await core.gate.sweepAutoUndo(owner)
    assert.ok(room.source.arrived.length === 1 || core.onTheOwnersList() === 1, "neither sent nor on the owner's list after an error")
  })

  it('finding-late: a reply is not sent by itself more than 30 minutes after it was written', { expectFailure: /sent eight hours late/ }, async t => {
    const room = lab(t)
    const core = room.boot()
    await core.read(await room.asked(core, 'auto_undo'))
    room.step.delayMs = 1200
    // The Mac sleeps while the gate waits out the source's sending interval.
    room.step.pause = async () => { await room.clock.advanceBy(8 * 3_600_000); room.step.delayMs = 0 }
    await room.clock.advanceBy(AUTO_UNDO_WINDOW_MS)
    await core.gate.sweepAutoUndo(owner)
    assert.deepEqual(room.source.arrived, [], 'sent eight hours late')
  })

  it('finding-handback: a reply handed back to the owner stays for the owner to decide', { expectFailure: /gone at the next expiry pass/ }, async t => {
    const room = lab(t)
    const core = room.boot()
    await core.read(await room.asked(core, 'auto_undo'))
    await room.clock.advanceBy(UNATTENDED_EXPIRATION_MS + 1000)
    await core.gate.sweepAutoUndo(owner)
    assert.equal(core.onTheOwnersList(), 1)
    core.gate.expireUnattended(owner)
    assert.equal(core.onTheOwnersList(), 1, 'gone at the next expiry pass')
  })

  /** The source has accepted the message, and Core stops before it hears so. */
  async function stoppedWhileSending(t: TestContext, scheduled = false) {
    const room = lab(t)
    const first = room.boot()
    const question = await room.asked(first, 'auto_undo')
    await (scheduled ? first.schedule() : first.read(question))
    await room.clock.advanceBy(AUTO_UNDO_WINDOW_MS)
    room.source.answers = false
    void (scheduled ? first.approve(first.draft()) : first.gate.sweepAutoUndo(owner))
    for (let i = 0; i < 20 && !room.source.arrived.length; i++) await settle()
    assert.equal(first.draft().state, 'submitted')
    first.stop()
    room.source.answers = true
    const second = room.boot()
    // The order of bootstrap/connectors.ts and bootstrap/runtime.ts: recovery first, then the sources.
    await second.gate.recoverOnStartup(owner)
    second.connect()
    await second.gate.sweepAutoUndo(owner)
    return { room, core: second }
  }

  it('finding-never-asked: after a restart the source is asked whether the message arrived', { expectFailure: /the source was never asked/ }, async t => {
    const { room, core } = await stoppedWhileSending(t)
    assert.equal(core.draft().state, 'confirmed', `recorded as ${core.draft().state}, the source was ${room.source.asked.length ? 'asked' : 'never asked'}`)
  })

  it('finding-second-copy: "resend" after a restart does not deliver a scheduled post twice', { expectFailure: /arrived 2 times/ }, async t => {
    const { room, core } = await stoppedWhileSending(t, true)
    if (core.draft().state === 'unknown') {
      await core.approve(core.gate.resolveUnknown(owner, core.draft().idempotencyKey, 'resend').intent)
    }
    assert.equal(room.source.arrived.length, 1, `arrived ${room.source.arrived.length} times`)
  })

  it('finding-resend: the owner can send the reply that "resend" puts in front of them', { expectFailure: /Session delivery unavailable/ }, async t => {
    const { core } = await stoppedWhileSending(t)
    assert.equal(core.draft().state, 'unknown')
    const { intent } = core.gate.resolveUnknown(owner, core.draft().idempotencyKey, 'resend')
    assert.equal(core.onTheOwnersList(), 1)
    assert.equal((await core.approve(intent)).state, 'confirmed')
  })
})
