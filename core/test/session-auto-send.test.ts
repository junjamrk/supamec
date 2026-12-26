import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import type { Change, Ref } from '../domain.ts'
import { handleInbound } from '../sessions/inbound.ts'
import { sessionAllowed } from '../sessions/authority.ts'
import { sessionDirectory } from '../sessions/providers.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutOfBandActionReviewer } from '../outbound/reviewer.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import { PerceptionJudge } from '../perception/judge.ts'
import { ReadingWork } from '../reading/work.ts'
import { AgentJudge } from '../reading/agent-judge.ts'
import { decodeChat } from '../reading/codecs.ts'
import type { DecisionRequest } from '../reading/decision.ts'
import { ShadowAutonomyCalibrator } from '../policy/shadow-calibration.ts'
import { AUTO_UNDO_WINDOW_MS } from '../policy/autonomy.ts'
import { UNATTENDED_EXPIRATION_MS } from '../policy/gate-rules.ts'
import { SourceDelivery } from '../connectors/source-delivery.ts'
import { Store } from '../storage/store.ts'
import { TelegramUserConnector } from '../../packs/telegram/connector.ts'
import { workPack } from '../../packs/work/index.ts'

const owner = 'owner'
const ref = (kind: string, id: string): Ref => ('ref:slack/demo/' + kind + '/' + id) as Ref
const member = ref('participant', 'owner')
const peer = ref('participant', 'suqing')
const dm = ref('conversation', 'dm-suqing')
const text = (value: string) => ({ type: 'text' as const, spans: [{ type: 'text' as const, text: value }] })

/** One direct conversation on an automatic level, with the owner's own reply already in history. */
function conversation(t: { after(fn: () => void): void }, reply: string) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  store.context.packRegistry.register(workPack)
  const clock = new VirtualClock(Date.parse('2026-12-10T04:00:00.000Z'))
  const now = () => clock.now().getTime()
  const sent: string[] = []
  const history: Change[] = []
  const channelRouter = new OutboundChannelRouter()
  const writer = { delayMs: 0 }
  channelRouter.registerWriter({
    channelId: 'source.fixture',
    autoSendDelayMs: () => writer.delayMs,
    async write(intent) {
      const posted = intent.op?.kind === 'send' ? intent.op.text : ''
      sent.push(posted)
      return { state: 'confirmed', receipt: ref('message', 'receipt-' + sent.length) }
    },
  })
  // The source answers from its own history, which can hold a row the live feed never delivered.
  const confirmHead = async (row: Change) => history.at(-1)?.id === row.id
  const route = { confirmHead: undefined as undefined | typeof confirmHead }
  const sourceService = {
    installed: () => [],
    canDeliver: () => true,
    matchesDelivery: () => true,
    route: async () => ({ sendChannel: 'source.fixture', grantVersion: 'source:fixture', ...route }),
  }
  const gate = new OutboundGate({
    store: store.outbound, clock, breaker: store.breaker, channelRouter,
    connector: { write: assert.fail, reconcile: assert.fail },
    sessionAllowed: (intent, mode) => sessionAllowed(deps, owner, intent, mode),
    independentReviewer: new OutOfBandActionReviewer({
      nowMs: now,
      evaluator: req => ({
        reviewerContextId: `clean-reviewer:${req.reviewId}`,
        reviewerModelId: 'fixture-clean-reviewer',
        approved: true,
        redlines: [],
        citedRuleIds: req.ownerRules.map(r => r.ruleId),
        citedFactIds: req.scopedFacts.map(f => f.factId),
        citations: req.scopedFacts.map(f => ({ itemId: f.factId, quote: f.content })),
        explanation: 'Fixture clean-context review approved.',
      }),
    }),
  })
  const deps = { store, clock, sourceService, gate, policyGate: gate.getPolicyGate() } as unknown as
    Parameters<typeof sessionAllowed>[0] & Record<string, unknown>
  store.directory(dm, { ref: dm, kind: 'dm', title: '苏晴', members: [member, peer] }, clock.now().toISOString())

  const add = (author: Ref, body: string): Change => {
    const row: Change = {
      id: ref('message', 'm' + (history.length + 1)), stream: dm, author, authorKind: 'human',
      isSelf: author === member, kind: 'message.created', conversationKind: 'dm',
      occurredAt: clock.now().toISOString(), content: { blocks: [text(body)] },
    }
    history.push(row)
    return row
  }
  const archive = (row: Change) => {
    assert.ok(store.transaction(() => store.ingest('slack', row, dm, true, row.occurredAt, member)))
  }

  /** `queuedMs` is how long the message waited in the reading queue before the twin read it.
   * `releasedMs` ties the reply to a predecessor that finished that long ago, `followUp` makes it a clock-driven nudge. */
  async function arm(prepared?: { queuedMs: number; replyRisk?: string; releasedMs?: number; followUp?: boolean
    sleptMs?: number; historyLane?: boolean }) {
    for (const [author, body] of [[member, '苏晴好'], [peer, '我是苏晴']] as const) {
      await clock.advanceBy(1000)
      archive(add(author, body))
    }
    const request = history[1]!
    const directory = await sessionDirectory(deps, owner)
    const record = directory.get(directory.attribute({ stream: dm })[0]!)!.record
    new SessionPreferences(store.rawDb).apply(record, { level: 'auto_undo' }, now())
    await clock.advanceBy(1000)
    const row = add(peer, '说明书是哪一版？')
    archive(row)
    // `sleptMs` 是这条消息发出后、本机第一次轮询到它之前的那段时间。
    if (prepared?.sleptMs) await clock.advanceBy(prepared.sleptMs)
    const receivedAt = now()
    const lane = { key: 'lane-1', client: { archiveAccess: 'private' }, scope: { owner, project: 'demo', connector: 'slack',
      sessionOwner: member, stream: dm, aliases: [], sensitivity: 'unknown', session: record.id, direct: true, timeZone: 'UTC' } }
    if (prepared?.followUp) store.context.services.readingLane = () => lane as never
    // 催办的那一条在阅读队列里有行。前件办结是不是补读来的，由 taskPermit 判在票据上。
    if (prepared?.followUp) {
      new ReadingWork(store.rawDb).put(lane as never, 'fixture', row.id, '', row.occurredAt, receivedAt, true, true, 'direct')
    }
    if (prepared) await clock.advanceBy(prepared.queuedMs)
    route.confirmHead = confirmHead
    const key = await handleInbound({
      ...deps, owner, source: 'slack', member, row, at: now(), version: 'fixture', sensitivity: 'normal',
      judge: new PerceptionJudge(store.rawDb), verify: async () => true, changed() {},
      model: { model: 'fixed', async generate() {
        return { items: [], ambient: { engage: true, attention: 'needs', triggerEventId: row.id, reason: 'r', replyText: reply } }
      } },
    } as never, prepared && {
      owner, connector: 'slack', member, stream: dm, version: 'fixture', event: row.id, rev: undefined, receivedAt,
      replyText: reply, model: 'fixture-a', needsOwner: true, current: () => true, stillAllowed: () => true,
      replyRisk: prepared.replyRisk,
      ...(prepared.releasedMs !== undefined && { task: { scope: lane.key, version: 'fixture', item: 'item-1',
        anchor: request.id, proof: 'proof-1', completion: row.id, releasedAt: now() - prepared.releasedMs,
        ...(prepared.historyLane && { recovered: true }) } }),
      ...(prepared.followUp && { followUp: { kind: 'time', scope: lane.key, version: 'fixture', event: row.id } }),
    } as never)
    assert.ok(key, '应已拟好草稿')
    return { key, record, row }
  }

  /** The owner answers in their own words, and `verdict` is what the agent makes of it next to the draft. */
  async function answer(body: string, verdict: 'same' | 'different' | undefined) {
    const asked: DecisionRequest[] = []
    store.context.services.judge = new AgentJudge({ fallback: () => undefined, models: () => ({
      describe: () => ({ available: true }),
      async decide(request: DecisionRequest) {
        asked.push(request)
        return verdict ? { status: 'answered', judge: 'agent', call: 'c', usage: {}, answers: decodeChat(request, { items: [{ id: 'sent',
          answers: { reply: verdict }, quotes: { reply: [{ from: 'sent', quote: body }] } }] }) } : { status: 'unavailable', reason: 'provider_error' }
      },
    }) as never })
    await clock.advanceBy(1000)
    const row = add(member, body)
    archive(row)
    await handleInbound({ ...deps, owner, source: 'slack', member, row, at: now(), version: 'fixture', sensitivity: 'normal',
      judge: new PerceptionJudge(store.rawDb), verify: async () => true, changed() {} } as never)
    await new Promise(resolve => setImmediate(resolve))
    return asked
  }

  return { store, clock, gate, sent, add, archive, arm, answer, route, writer, now }
}

describe('the owner answers instead of the draft', () => {
  const level = (lab: ReturnType<typeof conversation>, id: string) => new SessionPreferences(lab.store.rawDb).list(owner).get(id)?.level

  it('steps an automatic conversation down one level when the answer is a different one', async t => {
    const lab = conversation(t, '蓝色版本。')
    const { key, record } = await lab.arm()
    const [request] = await lab.answer('是绿色那版，蓝色的作废了', 'different')
    assert.deepEqual(JSON.parse(request!.items[0]!.evidence), { text: '是绿色那版，蓝色的作废了', asked: '说明书是哪一版？', draft: '蓝色版本。' })
    assert.equal(level(lab, record.id), 'ask')
    await lab.clock.advanceBy(AUTO_UNDO_WINDOW_MS)
    await lab.gate.tryExecuteAutoUndo(owner, key).catch(() => undefined)
    assert.deepEqual(lab.sent, [])
  })

  it('leaves the level alone when both say the same, or when the agent has no verdict', async t => {
    for (const verdict of ['same', undefined] as const) {
      const lab = conversation(t, '蓝色版本。')
      const { record } = await lab.arm()
      await lab.answer('蓝色的那版哈', verdict)
      assert.equal(level(lab, record.id), 'auto_undo')
    }
  })

  it('suggests a higher level once sampled drafts keep agreeing with the owner', async t => {
    const lab = conversation(t, '蓝色版本。')
    const { record } = await lab.arm()
    new SessionPreferences(lab.store.rawDb).apply(record, { level: 'ask' }, lab.now())
    const shadows = new ShadowAutonomyCalibrator(lab.store.rawDb)
    for (let i = 0; i < 5; i++) {
      await lab.clock.advanceBy(60_000)
      const asked = lab.add(peer, '第' + i + '份呢？')
      lab.archive(asked)
      shadows.recordShadowDraft({ owner, sessionId: record.id, inboundEventId: asked.id, sessionLevel: 'ask', draftText: '也是蓝色。', nowMs: lab.now() })
      await lab.answer('蓝色，同一版', 'same')
    }
    assert.deepEqual(shadows.listOpenSuggestions(owner, record.id).map(s => [s.currentLevel, s.recommendedLevel, s.shadowMatchRate]), [['ask', 'auto_undo', 1]])
  })
})

describe('unattended session sends', () => {
  it('holds an auto_undo reply at ask when the source holds a newer message, and sends when the source confirms the head', async t => {
    const lab = conversation(t, '蓝色版本。')
    const { key } = await lab.arm()
    assert.equal(lab.gate.getIntent(owner, key)?.autonomy, 'auto_undo')

    // The peer withdrew the question while the machine slept: the source has it, the local archive does not.
    lab.add(peer, '不用回了，我已经查到了。')
    await lab.clock.advanceBy(AUTO_UNDO_WINDOW_MS)
    const held = await lab.gate.tryExecuteAutoUndo(owner, key)
    assert.equal(held.executed, false)
    assert.equal(held.reason, 'session_not_allowed')
    assert.deepEqual([held.intent.state, held.intent.autonomy], ['draft', 'ask'])
    assert.deepEqual(lab.sent, [], '会话已经往前走，不能自动发出')

    // The same draft on a conversation whose head the source confirms still goes out on time.
    const fresh = conversation(t, '蓝色版本。')
    const armed = await fresh.arm()
    await fresh.clock.advanceBy(AUTO_UNDO_WINDOW_MS)
    const done = await fresh.gate.tryExecuteAutoUndo(owner, armed.key)
    assert.equal(done.executed, true)
    assert.equal(done.intent.state, 'confirmed')
    assert.deepEqual(fresh.sent.map(value => value.includes('蓝色版本。')), [true])
  })

  it('reports the conversation head from the source history and fails closed when the read throws', async () => {
    const rows: Change[] = [
      { id: ref('message', 'h1'), stream: dm, author: peer, authorKind: 'human', isSelf: false,
        kind: 'message.created', occurredAt: '2026-12-10T04:00:01.000Z', content: { blocks: [text('说明书是哪一版？')] } },
      { id: ref('message', 'h2'), stream: dm, author: peer, authorKind: 'human', isSelf: false,
        kind: 'message.created', occurredAt: '2026-12-10T04:00:30.000Z', content: { blocks: [text('不用回了。')] } },
    ]
    let visible = 1
    let fail = false
    let gaps: { from: string; to: string; reason: string }[] = []
    const connector = {
      async me() { return { owner: member, grantVersion: 'v1' } },
      async probe() { return { live: 'push', history: 'range', actions: { send: 'user' } } },
      async backfill(stream: Ref, from: string, to: string) {
        if (fail) throw new Error('history unavailable')
        assert.ok(to > from, '窗口上界应在消息之后')
        return { items: rows.slice(0, visible).filter(row => row.occurredAt >= from && row.occurredAt <= to), gaps }
      },
    }
    const adapter = {
      id: 'fixture.user', platform: 'slack', connectorId: 'slack', name: 'Fixture', identity: 'owner',
      capabilities: { history: true, realtime: true, send: true, media: false },
      risk: { level: 'low', note: 'test' },
    }
    const link = { adapter, connector, member, version: 'v1', installation: 'i1', writable: true }
    const router = new OutboundChannelRouter()
    const clock = new VirtualClock(Date.parse('2026-12-10T04:01:00.000Z'))
    const delivery = new SourceDelivery(link as never, clock, router)
    const route = await delivery.route(dm)
    assert.equal(await route.confirmHead(rows[0]!), true)
    visible = 2
    assert.equal(await route.confirmHead(rows[0]!), false, '来源已有更新的一条')
    assert.equal(await route.confirmHead(rows[1]!), true)
    visible = 1
    // 来源自己说这一页没读全，就不能拿它证明后面没有更新的消息。
    gaps = [{ from: rows[0]!.occurredAt, to: '2026-12-11T04:01:00.000Z', reason: 'history could not be verified' }]
    assert.equal(await route.confirmHead(rows[0]!), false, '来源报了缺口就不算读到队尾')
    gaps = []
    fail = true
    assert.equal(await route.confirmHead(rows[0]!).catch(() => false), false, '读不到历史就当读不出')
    await delivery.retire()
  })

  it('holds an auto_undo reply at ask when the source cannot report its head', async t => {
    const lab = conversation(t, '蓝色版本。')
    const { key } = await lab.arm()
    lab.route.confirmHead = undefined
    await lab.clock.advanceBy(AUTO_UNDO_WINDOW_MS)
    const held = await lab.gate.tryExecuteAutoUndo(owner, key)
    assert.deepEqual([held.executed, held.intent.autonomy, held.reason], [false, 'ask', 'session_not_allowed'])
    assert.deepEqual(lab.sent, [])
  })
})

describe('overdue and backlogged automatic replies', () => {
  it('holds an auto_undo reply at ask once it is past the unattended retention window', async t => {
    const lab = conversation(t, '在的，你现在过来吧。')
    const { key } = await lab.arm()
    await lab.clock.advanceBy(UNATTENDED_EXPIRATION_MS + 1000)
    const held = await lab.gate.tryExecuteAutoUndo(owner, key)
    assert.deepEqual([held.executed, held.reason], [false, 'auto_undo_overdue'])
    assert.deepEqual([held.intent.state, held.intent.autonomy], ['draft', 'ask'])
    assert.deepEqual(lab.sent, [], '三天后开机不能再替本人答应')

    // Just inside the window it still goes out, so an ordinary away send is untouched.
    const fresh = conversation(t, '在的，你现在过来吧。')
    const armed = await fresh.arm()
    await fresh.clock.advanceBy(UNATTENDED_EXPIRATION_MS - 1000)
    const done = await fresh.gate.tryExecuteAutoUndo(owner, armed.key)
    assert.deepEqual([done.executed, done.intent.state], [true, 'confirmed'])
  })

  it('caps a reply at ask when its message waited in the reading queue past the same window', async t => {
    const lab = conversation(t, '在的，你现在过来吧。')
    const stale = await lab.arm({ queuedMs: UNATTENDED_EXPIRATION_MS + 1000, replyRisk: 'clear' })
    assert.equal(lab.gate.getIntent(owner, stale.key)?.autonomy, 'ask')
    assert.deepEqual(lab.sent, [], '积压 14 小时的来信不能自动回')

    const fresh = conversation(t, '在的，你现在过来吧。')
    const quick = await fresh.arm({ queuedMs: 1000, replyRisk: 'clear' })
    assert.equal(fresh.gate.getIntent(owner, quick.key)?.autonomy, 'auto_undo')

    // 催办由时钟触发，本来就绑在几小时前的那条消息上，不算积压。
    const nudge = conversation(t, '想确认一下，新时间是明天下午三点吗？')
    const timed = await nudge.arm({ queuedMs: UNATTENDED_EXPIRATION_MS + 1000, replyRisk: 'clear', followUp: true })
    assert.equal(nudge.gate.getIntent(owner, timed.key)?.autonomy, 'auto_undo')

    // 等前件的回复从放行它的那次办结算起，收信多久以前都一样。
    const released = conversation(t, '在的，你现在过来吧。')
    const ready = await released.arm({ queuedMs: UNATTENDED_EXPIRATION_MS + 1000, replyRisk: 'clear', releasedMs: 1000 })
    assert.equal(released.gate.getIntent(owner, ready.key)?.autonomy, 'auto_undo')

    // 停机数小时后才读到的办结，答案同样不一定还对得上。
    const late = conversation(t, '在的，你现在过来吧。')
    const held = await late.arm({
      queuedMs: UNATTENDED_EXPIRATION_MS + 1000, replyRisk: 'clear', releasedMs: UNATTENDED_EXPIRATION_MS + 1000,
    })
    assert.equal(late.gate.getIntent(owner, held.key)?.autonomy, 'ask')
    assert.deepEqual(late.sent, [], '恢复后才读到的办结不能自动回')
  })

  it('caps a released reply at ask when the completion that released it was recovered after downtime', async t => {
    const offline = conversation(t, '在的，你现在过来吧。')
    const recovered = await offline.arm({ queuedMs: 1000, replyRisk: 'clear', releasedMs: 1000, historyLane: true })
    assert.equal(offline.gate.getIntent(owner, recovered.key)?.autonomy, 'ask')
    assert.deepEqual(offline.sent, [], '停机期间写下的办结，再新也不能放行自动发出')
  })

  it('caps a reply at ask when the message was written past the window ago, however fresh the poll is', async t => {
    const slept = conversation(t, '在的，你现在过来吧。')
    const stale = await slept.arm({ queuedMs: 1000, replyRisk: 'clear', sleptMs: UNATTENDED_EXPIRATION_MS + 1000 })
    assert.equal(slept.gate.getIntent(owner, stale.key)?.autonomy, 'ask')
    assert.deepEqual(slept.sent, [], '休眠八小时后才轮询到的问题不能当成刚收到的')

    const awake = conversation(t, '在的，你现在过来吧。')
    const quick = await awake.arm({ queuedMs: 1000, replyRisk: 'clear', sleptMs: 1000 })
    assert.equal(awake.gate.getIntent(owner, quick.key)?.autonomy, 'auto_undo')
  })
})

describe('quick mutes stop a pending automatic reply', () => {
  /** Only earlier releases made these. */
  const quickMute = ({ store, now }: ReturnType<typeof conversation>, kind: string, target: string) =>
    store.rawDb.prepare("INSERT INTO quick_mutes VALUES ('mute', ?, ?, ?, ?, 1, ?, NULL)").run(owner, kind, target, kind, now())
  for (const [label, target] of [['sender', peer], ['stream', dm]] as const) {
    it(`refuses the pending send after the owner quick-mutes the ${label}`, async t => {
      const lab = conversation(t, '蓝色版本。')
      const { key } = await lab.arm()
      quickMute(lab, label, target)
      await lab.clock.advanceBy(AUTO_UNDO_WINDOW_MS)
      const held = await lab.gate.tryExecuteAutoUndo(owner, key)
      assert.deepEqual([held.executed, held.intent.autonomy], [false, 'ask'])
      assert.deepEqual(lab.sent, [])
    })
  }

  it('holds the pending send as soon as the settings recheck runs', async t => {
    const lab = conversation(t, '蓝色版本。')
    const { key } = await lab.arm()
    quickMute(lab, 'sender', peer)
    const recheck = await lab.gate.recheckAutoUndo(owner)
    assert.deepEqual([recheck.held, recheck.failed], [[key], []])
    assert.equal(lab.gate.getIntent(owner, key)?.autonomy, 'ask')
  })
})

describe('consecutive automatic sends wait out the source interval', () => {
  it('retries a pending reply instead of denying it while the source still owes an interval', async t => {
    const lab = conversation(t, '蓝色版本。')
    const { key } = await lab.arm()
    lab.writer.delayMs = 1200
    await lab.clock.advanceBy(AUTO_UNDO_WINDOW_MS)
    const waiting = await lab.gate.tryExecuteAutoUndo(owner, key)
    assert.deepEqual([waiting.executed, waiting.reason], [false, 'awaiting_send_interval'])
    assert.deepEqual([waiting.intent.state, waiting.intent.autonomy], ['draft', 'auto_undo'])
    assert.equal(lab.sent.length, 0, '间隔未满不抢发')

    lab.writer.delayMs = 0
    const [swept] = await lab.gate.sweepAutoUndo(owner)
    assert.equal(swept?.executed, true)
    assert.deepEqual(lab.sent.map(value => value.includes('蓝色版本。')), [true])
  })

  it('reports the Telegram send interval so the gate can wait before its final recheck', async () => {
    const posted: string[] = []
    let now = Date.UTC(2026, 11, 10, 2)
    let hold: Promise<void> | undefined
    const api = {
      me: async () => ({ id: '1', label: 'me' }),
      dialogs: async () => [{ id: '11', kind: 'user', title: 'A' }],
      history: async () => [],
      messages: async () => [],
      send: async (peerId: string, text: string) => {
        await hold
        posted.push(text)
        return { id: posted.length, peer: peerId, date: Math.floor(now / 1000), sender: '1', out: true, text, entities: [] }
      },
      async *updates() {},
      close: async () => {},
    }
    const connector = new TelegramUserConnector({
      installation: { userId: '1', label: 'me', apiId: 1, session: 's' },
      config: { excludePeers: [], includeBroadcastChannels: false },
      api, owner, writeEnabled: true, isCurrent: () => true, now: () => now,
    } as never)
    const [target] = (await connector.streams()).items
    const { grantVersion } = await connector.me()
    assert.equal(connector.autoSendDelayMs(target!), 0)
    const first = await connector.write(target!, { kind: 'send', text: '收到了。' }, 'key-1', grantVersion)
    assert.equal(first.state === 'denied', false)
    const owed = connector.autoSendDelayMs(target!)
    assert.ok(owed > 0 && owed <= 5000, '连发间隔应如实报出，实际 ' + owed)
    now += owed
    assert.equal(connector.autoSendDelayMs(target!), 0)

    // 第一条还在路上时，第二条要先等一个间隔，不能当成可以立刻发，否则写入会被直接拒掉。
    let release = () => {}
    hold = new Promise<void>(resolve => { release = resolve })
    const flight = connector.write(target!, { kind: 'send', text: '再回一条。' }, 'key-2', grantVersion)
    const inflight = connector.autoSendDelayMs(target!)
    assert.ok(inflight > 0 && inflight <= 5000, '上一条仍在发送就要报出等待，实际 ' + inflight)
    release()
    assert.equal((await flight).state === 'denied', false)
  })
})
