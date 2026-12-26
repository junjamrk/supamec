import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { SourceDelivery } from '../connectors/source-delivery.ts'
import { parseRef, type Change, type Ref } from '../domain.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { bindingOf } from '../outbound/intent-policy.ts'
import { type OutboundIntentRecord } from '../outbound/intent-types.ts'
import { OutOfBandActionReviewer } from '../outbound/reviewer.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { TimerService } from '../proactivity/scheduler/timers.ts'
import type { FollowUp } from '../reading/follow-up.ts'
import { AUTO_UNDO_WINDOW_MS, type AutonomyLevel } from '../policy/autonomy.ts'
import { UNATTENDED_EXPIRATION_MS } from '../policy/gate-rules.ts'
import { conversation, sessionAllowed } from '../sessions/authority.ts'
import { pendingCards } from '../sessions/cards.ts'
import { deliveryDraft, prepareDelivery } from '../sessions/delivery.ts'
import { handleInbound } from '../sessions/inbound.ts'
import type { UserSessionConnector } from '../ports.ts'
import { sessionDirectory } from '../sessions/providers.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { unconfirmedNotices } from '../sessions/unconfirmed-sends.ts'
import { Store } from '../storage/store.ts'
import { officeSession } from '../../packs/office-sources/session.ts'
import { SlackUserConnector } from '../../packs/slack/connector.ts'
import { slackReadScopes, slackWriteScope } from '../../packs/slack/manifest.ts'
import { TelegramUserConnector } from '../../packs/telegram/connector.ts'
import { workPack } from '../../packs/work/index.ts'

/*
 * Ties the TLA+ model in formal/outbound-send to the code: the real reader, permit, gate and store, with only the
 * source, the clock and the reviewer's answer supplied. Each `finding-*` test replays an ordering the model once found.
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
    /** What the source shows when it is asked later. */
    shows: true,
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
    beforePost: async () => {},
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
      async write(intent, _grant, _audience, canWrite) {
        await step.beforePost()
        if (canWrite && !canWrite()) return { state: 'denied' }
        return source.write(intent.idempotencyKey!, intent.op?.kind === 'send' ? intent.op.text : '')
      },
      reconcile: async key => {
        source.asked.push(key)
        return source.shows && source.arrived.length ? { state: 'confirmed', receipt: ref('message', 'sent-1') } : { state: 'unknown' }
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
      followUp: async () => {
        const sessionId = (await session()).id
        const matterId = 'delivery'
        new UnifiedMatterLedger(store.rawDb).upsertMatter({ owner, matterId, title: 'Delivery', primarySessionId: sessionId, nowMs: now() })
        const { timerId } = new TimerService(store.rawDb).schedule({ owner, kind: 'follow_up', matterId, sessionId, dueAtMs: now(), nowMs: now() })
        store.context.services.readingLane = () => ({ scope: { session: sessionId, connector: 'slack', sessionOwner: member, stream: dm } } as never)
        const row = history[1]!
        return [row, { kind: 'reminder', scope: 'dm', version: 'fixture', event: row.id, matterId, timerId }] as const
      },
      read: (row: Change, followUp?: FollowUp) => handleInbound({
        ...deps, owner, source: 'slack', member, row, at: now(), version: 'fixture', sensitivity: 'normal',
        verify: async () => true, changed() {},
      } as never, {
        owner, connector: 'slack', member, stream: dm, version: 'fixture', event: row.id, rev: undefined, receivedAt: now(),
        followUp, replyText: followUp ? 'Did it arrive?' : 'The blue one.', replyRisk: 'clear', model: 'fixture', needsOwner: true, current: () => true, stillAllowed: () => true,
      } as never),
      /** What a scheduled task leaves for the owner to post, as `reviewInChat` in bootstrap/execute-automation.ts does. */
      schedule: async () => {
        const entry = (await conversation(deps, owner, (await session()).id))!
        const sourceRef = JSON.stringify(['automation', entry.record.id, 'routine', 'today'])
        const draft = await deliveryDraft(store, sourceService as never, entry, 'Weekly summary.', sourceRef, 'ask', 'scheduled')
        await prepareDelivery(gate, { ...draft, runId: 'automation-1', sourceRef, initiatedBy: 'agent', sessionLevel: entry.record.level,
          provenance: [{ kind: 'entity', ref: sourceRef as Ref, sensitivity: 'unknown' }] }, entry)
      },
      /** What the conversation says to the owner about a message nobody confirmed. */
      told: async () => {
        const directory = await sessionDirectory(deps, owner)
        const { record, seed } = directory.get(directory.attribute({ stream: dm })[0]!)!
        return { attention: record.attention, notices: unconfirmedNotices(store, owner, seed as never, now()).map(({ title }) => title) }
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
  it('a chat message on a non-source channel waits visibly for its receipt, without another send', async t => {
    const room = lab(t)
    const core = room.boot()
    await room.asked(core, 'ask')
    await room.clock.advanceBy(6000)
    let calls = 0
    let visible = false
    const gate = new OutboundGate({
      store: core.store.outbound, clock: room.clock, breaker: core.store.breaker,
      connector: {
        async write() { calls++; return { state: 'unknown' } },
        async reconcile() { return visible ? { state: 'confirmed', receipt: ref('message', 'received') } : { state: 'unknown' } },
      },
    })
    const draft = gate.createDraft({
      owner, initiatedBy: 'owner', project: 'session/' + (await core.session()).id, sourceRef: 'manual',
      target: dm, targetKind: 'dm', op: { kind: 'send', text: 'The blue one.' },
      knowledgeRevisions: [], audience: [peer], grantVersion: 'manual', ownerHasSentToTarget: true,
      provenance: [{ kind: 'conversation', ref: dm, sensitivity: 'normal' }],
    })
    const sent = await gate.approveAndSubmit(owner, draft.idempotencyKey, { ...bindingOf(draft), acknowledgedRedLines: true })
    assert.equal(sent.state, 'unknown')
    await gate.sweepAutoUndo(owner)
    assert.equal((await core.told()).notices.length, 1)
    visible = true
    await room.clock.advanceBy(60_000)
    await gate.sweepAutoUndo(owner)
    assert.equal((await core.told()).notices.length, 0)
    assert.equal(gate.getIntent(owner, draft.idempotencyKey)?.state, 'confirmed')
    assert.equal(calls, 1)
  })

  it('a matter timer and an incoming question never send two answers to the same conversation head', async t => {
    const room = lab(t)
    const core = room.boot()
    const question = await room.asked(core, 'auto_undo')
    const reminder = await core.followUp()
    const [reply, follow] = await Promise.all([core.read(question), core.read(...reminder)])
    assert.ok(reply)
    assert.ok(follow)
    await room.clock.advanceBy(AUTO_UNDO_WINDOW_MS)
    await Promise.all([follow, reply].map(key => core.gate.tryExecuteAutoUndo(owner, key)))
    assert.equal(room.source.arrived.length, 1)
    assert.match(room.source.arrived[0]!, /The blue one/)
  })

  it('a claimed reminder holds the answer for its owner until the conversation moves on', async t => {
    const room = lab(t)
    const core = room.boot()
    const question = await room.asked(core, 'auto_undo')
    await core.read(...await core.followUp())
    await room.clock.advanceBy(AUTO_UNDO_WINDOW_MS)
    await core.gate.sweepAutoUndo(owner)
    assert.match(room.source.arrived[0]!, /Did it arrive/)
    await core.read(question)
    await room.clock.advanceBy(AUTO_UNDO_WINDOW_MS)
    await core.gate.sweepAutoUndo(owner)
    assert.equal(room.source.arrived.length, 1)
    assert.equal(core.onTheOwnersList(), 1)
    const newer = room.says(peer, 'Is it green or blue?')
    core.archive(newer)
    await core.read(newer)
    await room.clock.advanceBy(AUTO_UNDO_WINDOW_MS)
    await core.gate.sweepAutoUndo(owner)
    assert.equal(room.source.arrived.length, 2)
  })

  it('sleep during channel checks hands back a claimed reply before the provider sees it', async t => {
    const room = lab(t)
    const core = room.boot()
    await core.read(await room.asked(core, 'auto_undo'))
    await room.clock.advanceBy(AUTO_UNDO_WINDOW_MS)
    room.step.beforePost = async () => {
      assert.equal(core.draft().state, 'submitted')
      await room.clock.advanceBy(UNATTENDED_EXPIRATION_MS)
    }
    await core.gate.sweepAutoUndo(owner)
    assert.deepEqual(room.source.arrived, [])
    assert.equal(core.onTheOwnersList(), 1)
    await core.gate.sweepAutoUndo(owner)
    assert.deepEqual(room.source.arrived, [])
    assert.equal((await core.approve(core.draft())).state, 'confirmed')
    assert.equal(room.source.arrived.length, 1)
  })

  for (const level of ['ask', 'auto_undo'] as const) it(`retires the ${level} reminder if its matter closes during channel checks`, async t => {
    const room = lab(t)
    const core = room.boot()
    await room.asked(core, 'auto_undo')
    await core.read(...await core.followUp())
    await room.clock.advanceBy(AUTO_UNDO_WINDOW_MS)
    if (level === 'ask') {
      await core.setLevel(level)
      await core.gate.sweepAutoUndo(owner)
      assert.equal(core.draft().autonomy, 'ask')
    }
    room.step.beforePost = async () => {
      assert.equal(core.draft().state, 'submitted')
      new UnifiedMatterLedger(core.store.rawDb).resolveMatter({
        owner, matterId: 'delivery', reason: 'completed', nowMs: room.now(),
      })
    }
    if (level === 'ask') await core.approve(core.draft())
    else await core.gate.sweepAutoUndo(owner)
    assert.deepEqual(room.source.arrived, [])
    assert.equal(core.onTheOwnersList(), 0)
    assert.equal(core.draft().state, 'denied')
  })

  for (const change of ['level', 'initiative', 'message']) {
    it(`the writer observes a change to the ${change} during channel checks`, async t => {
      const room = lab(t)
      const core = room.boot()
      await core.read(await room.asked(core, 'auto_undo'))
      await room.clock.advanceBy(AUTO_UNDO_WINDOW_MS)
      room.step.beforePost = async () => {
        assert.equal(core.draft().state, 'submitted')
        if (change === 'level') await core.setLevel('ask')
        else if (change === 'initiative') core.gate.getPolicyGate()!.setDial(owner, 'global', 'initiative', 0)
        else core.archive(room.says(peer, 'Found it.'))
      }
      await core.gate.sweepAutoUndo(owner)
      assert.deepEqual(room.source.arrived, [])
      assert.equal(core.draft().autonomy, 'ask')
    })
  }

  const acts: Record<string, (core: Core, room: ReturnType<typeof lab>) => unknown> = {
    'cancels it': core => core.gate.rejectDraft(owner, core.draft().idempotencyKey),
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

  it('calls the reviewer and the source once when two sweeps and the owner work on the same draft', async t => {
    const room = lab(t)
    let reviews = 0
    room.step.review = async () => { reviews += 1; return true }
    const core = room.boot()
    await core.read(await room.asked(core, 'auto_undo'))
    await room.clock.advanceBy(AUTO_UNDO_WINDOW_MS)
    await Promise.allSettled([
      core.gate.sweepAutoUndo(owner), core.gate.sweepAutoUndo(owner), core.approve(core.draft()),
    ])
    assert.equal(room.source.arrived.length, 1)
    assert.equal(core.draft().state, 'confirmed')
    assert.equal(reviews, 1)
  })
})

describe('findings of the model, replayed', () => {
  it('finding-silent-restart: a silent reply caught in review by a restart reaches the owner', async t => {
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

  it('finding-silent-error: a silent reply whose check throws reaches the owner', async t => {
    const room = lab(t)
    room.step.snapshot = async () => { throw new Error('database is busy') }
    const core = room.boot()
    await core.read(await room.asked(core, 'silent_auto')).catch(() => {})
    await core.gate.sweepAutoUndo(owner)
    assert.ok(room.source.arrived.length === 1 || core.onTheOwnersList() === 1, "neither sent nor on the owner's list after an error")
  })

  it('finding-late: a reply is not sent by itself more than 30 minutes after it was written', async t => {
    const room = lab(t)
    const core = room.boot()
    await core.read(await room.asked(core, 'auto_undo'))
    room.step.delayMs = 1200
    // The Mac sleeps while the gate waits out the source's sending interval.
    room.step.pause = async () => { await room.clock.advanceBy(8 * 3_600_000); room.step.delayMs = 0 }
    await room.clock.advanceBy(AUTO_UNDO_WINDOW_MS)
    await core.gate.sweepAutoUndo(owner)
    assert.deepEqual(room.source.arrived, [], 'sent eight hours late')
    assert.equal(core.onTheOwnersList(), 1)
  })

  it('finding-handback: a reply handed back to the owner stays for the owner to decide', async t => {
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
  async function stoppedWhileSending(t: TestContext, scheduled = false, shows = true) {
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
    Object.assign(room.source, { answers: true, shows })
    const second = room.boot()
    // The order of bootstrap/connectors.ts and bootstrap/runtime.ts: recovery first, then the sources.
    await second.gate.recoverOnStartup(owner)
    assert.equal(second.draft().state, 'unknown')
    await assert.rejects(second.gate.resendUnknown(owner, second.draft().idempotencyKey), /Connect the source first/)
    second.connect()
    return { room, core: second }
  }

  it('finding-never-asked: after a restart the source is asked whether the message arrived', async t => {
    const { room, core } = await stoppedWhileSending(t)
    await core.gate.sweepAutoUndo(owner)
    assert.equal(core.draft().state, 'confirmed', `recorded as ${core.draft().state}, the source was ${room.source.asked.length ? 'asked' : 'never asked'}`)
  })

  it('finding-second-copy: "resend" after a restart does not deliver a scheduled post twice', async t => {
    const { room, core } = await stoppedWhileSending(t, true)
    const { action, intent } = await core.gate.resendUnknown(owner, core.draft().idempotencyKey)
    assert.deepEqual([action, intent.state], ['mark_sent', 'confirmed'])
    assert.equal(room.source.arrived.length, 1, `arrived ${room.source.arrived.length} times`)
  })

  it('finding-resend: the owner can send the reply that "resend" puts in front of them', async t => {
    const { core } = await stoppedWhileSending(t, false, false)
    await core.gate.sweepAutoUndo(owner)
    assert.equal(core.draft().state, 'unknown')
    const told = await core.told()
    assert.equal(told.attention, 'needs')
    assert.match(told.notices.join(), /可能已经发出/)
    const { intent } = await core.gate.resendUnknown(owner, core.draft().idempotencyKey)
    assert.equal(core.onTheOwnersList(), 1)
    assert.equal((await core.approve(intent)).state, 'confirmed')
  })
})

/** Each server keeps what it accepted and stops answering after that. `connect` is one start of Core. */
const servers = {
  slack(now: () => number) {
    const rows: Record<string, unknown>[] = []
    const server = { down: false }
    const api = {
      async call(method: string, args: Record<string, string> = {}) {
        if (server.down) throw new Error('offline')
        if (method === 'auth.test') return { ok: true, team_id: 'T1', user_id: 'UME', response_metadata: { scopes: [...slackReadScopes, slackWriteScope] } }
        const channel = { id: 'DPEER1', is_im: true, user: 'UPEER' }
        if (method === 'users.conversations') return { ok: true, channels: [channel] }
        if (method === 'conversations.info') return { ok: true, channel }
        if (method === 'users.info') return { ok: true, user: { id: args.user, team_id: 'T1', profile: { display_name: 'Lin' } } }
        if (method === 'conversations.history') return { ok: true, messages: rows.filter(row => Number(row.ts) >= Number(args.oldest) && Number(row.ts) <= Number(args.latest)) }
        assert.equal(method, 'chat.postMessage')
        rows.unshift({ type: 'message', user: 'UME', ts: (now() / 1000).toFixed(6), text: args.text })
        return new Promise(() => {})
      },
      async *events() {},
    }
    return { server, rows, target: 'ref:slack/T1/conversation/DPEER1' as Ref, connect: () => new SlackUserConnector({
      installation: { teamId: 'T1', userId: 'UME', scopes: [...slackReadScopes, slackWriteScope], userToken: 'xoxp-x', appToken: 'xapp-x' },
      config: { excludeConversations: [] }, api, owner, writeEnabled: true, now, current: () => true,
    } as never) }
  },
  telegram(now: () => number) {
    const rows: Record<string, unknown>[] = []
    const server = { down: false }
    const reach = <T>(value: T) => { if (server.down) throw new Error('offline'); return value }
    const api = {
      me: async () => reach({ id: '1', label: 'me' }), dialogs: async () => reach([{ id: '11', kind: 'user', title: 'A' }]),
      history: async () => reach(rows), messages: async () => reach([]),
      async send(peerId: string, text: string) {
        rows.unshift({ id: rows.length + 1, peer: peerId, date: Math.floor(now() / 1000), sender: '1', out: true, text, entities: [] })
        return new Promise(() => {})
      },
      async *updates() {}, close: async () => {},
    }
    return { server, rows, target: undefined, connect: () => new TelegramUserConnector({
      installation: { userId: '1', label: 'me', apiId: 1, session: 's' }, config: { excludePeers: [], includeBroadcastChannels: false },
      api, owner, writeEnabled: true, isCurrent: () => true, now,
    } as never) }
  },
  office(now: () => number) {
    const rows: Change[] = []
    const server = { down: false }
    const target = 'ref:dingtalk/t/conversation/c1' as Ref, me = 'ref:dingtalk/t/participant/me' as Ref
    const reader = {
      me: async () => ({ owner: me, grantVersion: 'g1' }), resolve: async (ref: Ref) => ref, conversation: async () => ({ ref: target, kind: 'dm' }),
      probe: async () => ({ live: 'push', history: 'range', actions: {} }),
      backfill: async () => server.down ? { items: [], gaps: [{ from: '', to: '', reason: 'offline' }] } : { items: rows, gaps: [] },
      streams: async () => ({ items: [target], gaps: [] }), revoke: async () => {},
    }
    return { server, rows, target, connect: () => officeSession({ reader: reader as never, active: () => true, deliver: async (stream, text) => {
      rows.unshift({ id: 'ref:dingtalk/t/message/' + rows.length as Ref, stream, author: me, authorKind: 'human', isSelf: true, kind: 'message.created',
        occurredAt: new Date(now()).toISOString(), content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] } })
      return new Promise(() => {})
    } }) }
  },
}

describe('a source answers for a message an earlier Core sent', () => {
  for (const [name, open] of Object.entries(servers)) {
    it(`${name}: finds it, says when it is not there, and does not answer when it cannot be read`, async () => {
      let now = Date.parse('2026-12-10T04:00:00.000Z')
      const { server, rows, target, connect } = open(() => now)
      const channelId = 'source.' + name
      async function start() {
        const connector = connect() as UserSessionConnector
        const { items } = await connector.streams()
        const { owner: member, grantVersion: version } = await connector.me()
        const { platform } = parseRef(member)
        const router = new OutboundChannelRouter()
        const delivery = new SourceDelivery({ connector, member, version, installation: 'i1', writable: true, adapter: {
          id: name, platform, connectorId: name, identity: 'owner', capabilities: { send: true }, risk: { level: 'low' },
        } } as never, new VirtualClock(now), router)
        const stream = target ?? items[0]!
        return { writer: router.getWriter(channelId)!, stream, grant: (await delivery.route(stream)).grantVersion }
      }
      const { writer: first, stream, grant } = await start()
      const sent = { target: stream, op: { kind: 'send' as const, text: 'The blue one.' }, grant, at: now }
      const message = { channel: channelId, kind: 'send', target: stream, payload: {}, redLines: [], idempotencyKey: 'key-1', op: sent.op }
      let expired = false
      const held = await first.write(message, grant, undefined, () => {
        queueMicrotask(() => { expired = true })
        return !expired
      })
      assert.equal(held.state, 'denied')
      assert.equal(rows.length, 0, 'expired during the account or room check')
      void first.write(message, grant)
      for (let i = 0; i < 20 && !rows.length; i++) await settle()
      assert.equal(rows.length, 1)

      now += 90_000
      const { writer: second } = await start()
      assert.equal((await second.reconcile!('key-1', sent)).state, 'confirmed')
      assert.equal((await second.reconcile!('key-2', { ...sent, op: { kind: 'send', text: 'The green one.' } })).state, 'unknown')
      server.down = true
      await assert.rejects(second.reconcile!('key-1', sent))
    })
  }
})
