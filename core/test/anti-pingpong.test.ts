import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { z } from 'zod'
import { VirtualClock } from '../clock.ts'
import {
  accepted,
  directed,
  intakeEligibility,
  line,
  loadIntakeMemoryContext,
  type ChatLine,
  type ChatScope,
} from '../derive/chat-intake.ts'
import { laneKey } from '../derive/chat-lanes.ts'
import { ChatWorker } from '../derive/chat-worker.ts'
import { formatRef, type Change } from '../domain.ts'
import { OutboundGate, type OutboundConnector } from '../outbound/gate.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import type { ModelPort, ModelRequest, UserSessionConnector } from '../ports.ts'
import { isReadingEcho } from '../reading/evidence.ts'
import { questions, rubricVersion, type Judgment } from '../reading/rubric.ts'
import { ReadingWork } from '../reading/work.ts'
import {
  AI_AVATAR_MARKER,
  countConsecutiveBotTurns,
  evaluateAntiPingPong,
  hasAiAvatarMarker,
  hashEchoContent,
  hashReplyPrefix4Lines,
  stripAiAvatarMarker,
} from '../proactivity/anti-pingpong.ts'
import { Store } from '../storage/store.ts'

const owner = 'owner'
const dm = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'conversation', nativeId: 'dm_1' })
const msg = (id: string) => formatRef({ platform: 'feishu', tenant: 'demo', kind: 'message', nativeId: id })

function createEchoDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE outbound_echo_registry (
      owner TEXT NOT NULL,
      message_id TEXT PRIMARY KEY,
      stream TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      reply_prefix_hash TEXT NOT NULL,
      source_intent_id TEXT,
      send_channel TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
  `)
  return db
}

describe('1-hop anti-ping-pong guard', () => {
  it('blocks messages containing 〔AI分身〕 marker regardless of echo table presence', () => {
    const db = new DatabaseSync(':memory:')
    try {
      const text = `收到，我下午三点前处理。 ${AI_AVATAR_MARKER}`
      assert.equal(hasAiAvatarMarker(text), true)
      assert.equal(stripAiAvatarMarker(text), '收到，我下午三点前处理。')

      const res = evaluateAntiPingPong({
        owner,
        stream: dm,
        messageId: msg('m_1'),
        authorKind: 'human',
        isSelf: false,
        text,
        nowMs: 10_000,
      }, db)

      assert.equal(res.allowIntake, false)
      assert.equal(res.allowAutoReply, false)
      assert.equal(res.blocked, true)
      assert.equal(res.markerDetected, true)
      assert.equal(res.reason, 'ai_avatar_marker')
    } finally {
      db.close()
    }
  })

  it('blocks outbound echoes matched by message_id, content_hash, or 4-line reply_prefix_hash within TTL', () => {
    const db = createEchoDb()
    try {
      const sentText = '第一行结论：发布正常\n第二行：监控无异常\n第三行：已通知值班\n第四行：无需回滚\n第五行：补充细节'
      const nowMs = 50_000
      db.prepare(`
        INSERT INTO outbound_echo_registry(owner, message_id, stream, content_hash, reply_prefix_hash, source_intent_id, send_channel, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        owner,
        msg('echo_1'),
        dm,
        hashEchoContent(sentText),
        hashReplyPrefix4Lines(sentText),
        'intent_1',
        'lark_cli_auto',
        nowMs + 60_000,
        nowMs,
      )

      // 1. Exact messageId echo
      const byId = evaluateAntiPingPong({
        owner,
        stream: dm,
        messageId: msg('echo_1'),
        authorKind: 'human',
        isSelf: true,
        text: '不同文案但同 ID',
        nowMs: nowMs + 1_000,
      }, db)
      assert.equal(byId.allowIntake, false)
      assert.equal(byId.allowAutoReply, false)
      assert.equal(byId.echoMatch, true)
      assert.equal(byId.reason, 'outbound_echo')

      // 2. 4-line reply prefix echo under a new messageId
      const prefixOnly = '第一行结论：发布正常\n第二行：监控无异常\n第三行：已通知值班\n第四行：无需回滚'
      const byPrefix = evaluateAntiPingPong({
        owner,
        stream: dm,
        messageId: msg('echo_2'),
        authorKind: 'human',
        isSelf: true,
        text: prefixOnly,
        nowMs: nowMs + 2_000,
      }, db)
      assert.equal(byPrefix.allowIntake, false)
      assert.equal(byPrefix.allowAutoReply, false)
      assert.equal(byPrefix.echoMatch, true)
      assert.equal(byPrefix.reason, 'outbound_echo')

      // 3. Expired registry entry no longer blocks
      const expired = evaluateAntiPingPong({
        owner,
        stream: dm,
        messageId: msg('echo_1'),
        authorKind: 'human',
        isSelf: false,
        text: '人类新消息',
        nowMs: nowMs + 120_000,
      }, db)
      assert.equal(expired.allowIntake, true)
      assert.equal(expired.allowAutoReply, true)
      assert.equal(expired.reason, 'ok')
    } finally {
      db.close()
    }
  })

  it('blocks bot/agent replies targeting an AI echo and enforces consecutive bot-turn loop guard', () => {
    const db = createEchoDb()
    try {
      const nowMs = 100_000
      db.prepare(`
        INSERT INTO outbound_echo_registry(owner, message_id, stream, content_hash, reply_prefix_hash, source_intent_id, send_channel, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        owner,
        msg('ai_msg_1'),
        dm,
        hashEchoContent(`已同步 ${AI_AVATAR_MARKER}`),
        hashReplyPrefix4Lines(`已同步 ${AI_AVATAR_MARKER}`),
        'intent_2',
        'lark_cli_auto',
        nowMs + 60_000,
        nowMs,
      )

      // Bot reply targeting our AI echo -> blocked immediately
      const botReply = evaluateAntiPingPong({
        owner,
        stream: dm,
        messageId: msg('bot_msg_1'),
        replyTo: msg('ai_msg_1'),
        authorKind: 'bot',
        isSelf: false,
        text: '自动确认已收到',
        nowMs: nowMs + 1_000,
      }, db)
      assert.equal(botReply.allowIntake, false)
      assert.equal(botReply.allowAutoReply, false)
      assert.equal(botReply.reason, 'bot_reply_to_ai_echo')

      // Human reply (non-marker) to AI echo IS allowed for intake (1-hop human response)
      const humanReply = evaluateAntiPingPong({
        owner,
        stream: dm,
        messageId: msg('human_msg_1'),
        replyTo: msg('ai_msg_1'),
        authorKind: 'human',
        isSelf: false,
        text: '好的，我明天上午发你',
        recentTurns: [{ messageId: msg('ai_msg_1'), authorKind: 'human', isSelf: true, text: `已同步 ${AI_AVATAR_MARKER}` }],
        nowMs: nowMs + 2_000,
      }, db)
      assert.equal(humanReply.allowIntake, true)
      assert.equal(humanReply.allowAutoReply, true)
      assert.equal(humanReply.consecutiveBotTurns, 0)

      // Consecutive bot-turn loop guard blocks >= 2 consecutive bot/AI turns
      const turns = [
        { authorKind: 'human' as const, text: '请问发布好了吗' },
        { authorKind: 'human' as const, isSelf: true, text: `处理中 ${AI_AVATAR_MARKER}` },
      ]
      assert.equal(countConsecutiveBotTurns(turns), 1)

      const secondBotTurn = evaluateAntiPingPong({
        owner,
        stream: dm,
        messageId: msg('bot_msg_2'),
        authorKind: 'bot',
        isSelf: false,
        text: '对方机器人自动回复',
        recentTurns: turns,
        nowMs: nowMs + 3_000,
      }, db)
      assert.equal(secondBotTurn.allowIntake, false)
      assert.equal(secondBotTurn.allowAutoReply, false)
      assert.equal(secondBotTurn.consecutiveBotTurns, 2)
      assert.equal(secondBotTurn.reason, 'consecutive_bot_turns')
    } finally {
      db.close()
    }
  })

  it('wires evaluateAntiPingPong into chat-intake and ChatWorker to suppress 1-hop echoes while allowing human replies', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'anti-pingpong-intake-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    const me = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'u_owner' })
    const peer = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'peer_1' })
    const bot = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'bot_1' })
    const nowMs = Date.parse('2026-12-05T10:00:00.000Z')
    const atIso = new Date(nowMs).toISOString()

    // Record our outbound AI echo in outbound_echo_registry
    store.echoRegistry.record({
      owner,
      messageId: msg('echo_live_1'),
      stream: dm,
      text: `第一行：已同步状态\n第二行：等待确认\n第三行：请知悉\n第四行：谢谢\n第五行：补充 ${AI_AVATAR_MARKER}`,
      sourceIntentId: 'intent_live_1',
      sendChannel: 'lark_cli_auto',
      createdAt: nowMs,
    })

    const scope: ChatScope = {
      owner,
      project: 'P1',
      connector: 'feishu-cli',
      sessionOwner: me,
      stream: dm,
      aliases: [],
      sensitivity: 'normal',
    }

    const aiMarkerLine: ChatLine = {
      id: msg('m_marker'),
      author: peer,
      own: false,
      at: atIso,
      text: `请帮忙看下发布单 ${AI_AVATAR_MARKER}`,
      mentions: [me],
    }
    const registryEchoLine: ChatLine = {
      id: msg('echo_live_2'),
      author: me,
      own: true,
      at: new Date(nowMs + 1_000).toISOString(),
      // Matches 4-line reply_prefix_hash without carrying the marker!
      text: '第一行：已同步状态\n第二行：等待确认\n第三行：请知悉\n第四行：谢谢',
      mentions: [],
    }
    const botReplyToEcho: ChatLine = {
      id: msg('m_bot_reply'),
      author: bot,
      own: false,
      authorKind: 'bot',
      replyTo: msg('echo_live_1'),
      at: new Date(nowMs + 2_000).toISOString(),
      text: '自动确认收到',
      mentions: [me],
    }
    const humanReplyToEcho: ChatLine = {
      id: msg('m_human_reply'),
      author: peer,
      own: false,
      authorKind: 'human',
      replyTo: msg('echo_live_1'),
      at: new Date(nowMs + 3_000).toISOString(),
      text: '好的，请帮我核对一下发布单',
      mentions: [me],
    }

    const memCtx = loadIntakeMemoryContext(store, scope, [aiMarkerLine, registryEchoLine, botReplyToEcho, humanReplyToEcho])
    const proofs = new Map<typeof dm, ChatLine>()

    assert.equal(intakeEligibility(aiMarkerLine, scope, 'dm', proofs, memCtx), 'suppressed')
    assert.equal(directed(aiMarkerLine, scope, 'dm', proofs, memCtx), false)
    assert.equal(intakeEligibility(registryEchoLine, scope, 'dm', proofs, memCtx), 'suppressed')
    assert.equal(intakeEligibility(botReplyToEcho, scope, 'dm', proofs, memCtx), 'suppressed')
    assert.equal(intakeEligibility(humanReplyToEcho, scope, 'dm', proofs, memCtx), 'direct')
    assert.equal(directed(humanReplyToEcho, scope, 'dm', proofs, memCtx), true)

    const acceptedSignals = accepted(
      scope,
      'v1',
      'mock-model',
      'dm',
      [aiMarkerLine, registryEchoLine, botReplyToEcho, humanReplyToEcho],
      [],
      [],
      [
        { kind: 'request', anchor: aiMarkerLine.id, refersTo: null, summary: '标记 echo', quote: '请帮忙看下发布单', counterparty: peer, dueAt: null },
        { kind: 'commitment', anchor: registryEchoLine.id, refersTo: null, summary: '前缀 echo', quote: '已同步状态', counterparty: peer, dueAt: null },
        { kind: 'request', anchor: botReplyToEcho.id, refersTo: null, summary: 'Bot 回声', quote: '自动确认收到', counterparty: bot, dueAt: null },
        { kind: 'request', anchor: humanReplyToEcho.id, refersTo: null, summary: '核对发布单', quote: '请帮我核对一下发布单', counterparty: peer, dueAt: null },
      ],
      undefined,
      memCtx,
    )
    assert.equal(acceptedSignals.length, 1)
    assert.equal(acceptedSignals[0]?.anchor, humanReplyToEcho.id)

    // Only the human request may reach judgment or detail extraction.
    const workerDir = mkdtempSync(join(tmpdir(), 'anti-pingpong-worker-'))
    t.after(() => rmSync(workerDir, { recursive: true, force: true }))
    const workerStore = new Store(join(workerDir, 'worker.sqlite'))
    t.after(() => workerStore.close())
    const clock = new VirtualClock(nowMs + 10_000)

    workerStore.directory(dm, { ref: dm, kind: 'dm', title: 'DM 1' }, clock.now().toISOString())
    workerStore.echoRegistry.record({
      owner,
      messageId: msg('echo_worker_1'),
      stream: dm,
      text: '已发送的自动回复',
      sourceIntentId: 'intent_w1',
      sendChannel: 'lark_cli_auto',
      createdAt: nowMs,
    })

    const rows: Change[] = [
      {
        id: msg('echo_worker_1'),
        kind: 'message.created',
        stream: dm,
        author: me,
        authorKind: 'human',
        isSelf: true,
        occurredAt: new Date(nowMs + 100).toISOString(),
        cursor: JSON.stringify(['dm_1', 1, msg('echo_worker_1')]),
        // The service rewrote the text. Only the registered ID can match.
        content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '平台改写的自动回复' }] }] },
      },
      {
        id: msg('peer_marker_1'),
        kind: 'message.created',
        stream: dm,
        author: peer,
        authorKind: 'human',
        isSelf: false,
        occurredAt: new Date(nowMs + 200).toISOString(),
        cursor: JSON.stringify(['dm_1', 2, msg('peer_marker_1')]),
        content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: `对方AI分身消息 ${AI_AVATAR_MARKER}` }] }] },
      },
      {
        id: msg('human_live_1'),
        replyTo: msg('echo_worker_1'),
        kind: 'message.created',
        stream: dm,
        author: peer,
        authorKind: 'human',
        isSelf: false,
        occurredAt: new Date(nowMs + 300).toISOString(),
        cursor: JSON.stringify(['dm_1', 3, msg('human_live_1')]),
        content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '请帮我确认上线时间' }] }] },
      },
      {
        id: msg('bot_reply_worker'),
        replyTo: msg('echo_worker_1'),
        kind: 'message.created',
        stream: dm,
        author: bot,
        authorKind: 'bot',
        isSelf: false,
        occurredAt: new Date(nowMs + 400).toISOString(),
        cursor: JSON.stringify(['dm_1', 4, msg('bot_reply_worker')]),
        content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '机器人自动回复' }] }] },
      },
    ]
    for (const r of rows) {
      workerStore.ingest('feishu-cli', r, dm, true, clock.now().toISOString(), me)
    }

    const client: UserSessionConnector = {
      archiveAccess: 'private',
      async me() { return { owner: me, grantVersion: 'v1' } },
      async resolve() { return dm },
      async streams() { return { items: [dm], gaps: [] } },
      async conversation() { return { ref: dm, kind: 'dm', title: 'DM 1' } },
      async probe() { return { live: 'none', history: 'range', actions: {} } },
      async status() { return { link: 'online' } },
      async *watch() {},
      async backfill() { return { items: [], gaps: [] } },
      async write() { return { state: 'unsupported' } },
      async reconcile() { return { state: 'unknown' } },
      async revoke() {},
      async confirmMessages(_owner, inputRows) { return new Set(inputRows.map(r => r.id)) },
    }
    const human = msg('human_live_1')
    const answers: Judgment = {
      needs_owner: true, worth_knowing: false, commitment: false, urgency: 'normal',
      same_matter: 'none', answered: false, should_speak: true,
    }
    const detail = { summary: '确认上线时间', quote: '请帮我确认上线时间', dueAt: null, replyText: null }
    // Neither an ID collision outside this stream nor a matching text owned by another user is an echo here.
    const otherStream = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'conversation', nativeId: 'dm_other' })
    workerStore.echoRegistry.record({ owner, messageId: human, stream: otherStream, text: detail.quote,
      sourceIntentId: 'other-stream', sendChannel: 'lark_cli_auto', createdAt: nowMs })
    workerStore.echoRegistry.record({ owner: 'other-owner', messageId: msg('other_owner'), stream: dm, text: detail.quote,
      sourceIntentId: 'other-owner', sendChannel: 'lark_cli_auto', createdAt: nowMs })
    const calls: Pick<ModelRequest<unknown>, 'schemaName' | 'promptVersion' | 'usageContext' | 'context'>[] = []
    const spyModel: ModelPort = {
      model: 'spy-judge',
      async generate(req) {
        calls.push(req)
        if (req.usageContext?.stage === 'deep') return req.output.parse(detail)
        return req.output.parse({ items: [{ id: human, answers }] })
      },
    }

    const worker = new ChatWorker(
      workerStore,
      clock,
      { scopeFor: (c, o, s) => c === scope.connector && o === scope.sessionOwner && s === scope.stream ? scope : undefined,
        model: spyModel },
      { 'feishu-cli': client },
      () => true,
    )
    worker.registered('feishu-cli', me, dm, 'v1')
    const arrive = (r: Change) => {
      worker.received('feishu-cli', me, r, clock.now().getTime(), 'v1')
      worker.consider({ connector: 'feishu-cli', member: me, version: 'v1', stream: r.stream, event: r.id, live: true }, clock.now().getTime())
    }
    for (const r of rows) {
      assert.ok(line(r, { includeBots: true }))
      arrive(r)
    }
    worker.start()
    await clock.advanceBy(130_000)
    // A replay of the same grant cannot re-judge or duplicate the accepted request.
    for (const r of rows) arrive(r)
    await clock.advanceBy(130_000)
    await worker.stop()

    const [judge] = calls
    assert.ok(judge)
    const prompt = z.object({
      items: z.array(z.object({ id: z.string(), evidence: z.string() })),
      questions: z.unknown(),
    }).strict().parse(JSON.parse(judge.context))
    assert.deepEqual(prompt.questions, questions)
    assert.deepEqual(prompt.items.map(item => item.id), [human])
    const [subject] = prompt.items
    assert.ok(subject)
    assert.equal(Object.hasOwn(JSON.parse(subject.evidence), 'parent'), false)
    assert.deepEqual(calls.map(req => [req.usageContext?.stage, req.schemaName, req.promptVersion]), [
      ['judge', 'decision_labels', rubricVersion],
      ['deep', 'task_evidence', 'conversation-1-detail'],
    ])
    for (const request of calls) {
      assert.ok(request.context.includes(detail.quote))
      assert.ok(!request.context.includes(AI_AVATAR_MARKER))
      assert.ok(!request.context.includes('平台改写的自动回复'))
    }

    const key = { scope: laneKey(scope), version: 'v1' }
    const work = new ReadingWork(workerStore.rawDb)
    assert.deepEqual(work.get(key, human)?.judgment, answers)
    assert.equal(work.get(key, human)?.judge, spyModel.model)
    for (const row of rows) {
      if (row.id === human) continue
      const entry = work.get(key, row.id)
      assert.equal(entry?.rules, 'echo')
      assert.equal(entry?.judgment, null)
      assert.equal(entry?.judged_at, null)
      assert.ok(workerStore.archive.forAccount(row.id, scope))
    }
    const saved = workerStore.chats.signals(key.scope, key.version)
    assert.deepEqual(saved.map(({ signal }) => [signal.anchor, signal.kind, signal.summary, signal.promptVersion]), [
      [human, 'request', detail.summary, rubricVersion],
    ])
    assert.deepEqual(workerStore.funnel.listObserve(owner).map(row => row.anchor), [human])
    assert.equal(workerStore.chats.hasUnclassified(key.scope, key.version), false)

    const lane = { key: key.scope, scope, client }
    const own: Change = {
      id: msg('own_commitment'), kind: 'message.created', stream: dm, author: me, authorKind: 'human',
      isSelf: true, occurredAt: atIso,
      content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '我明天提交发布单' }] }] },
    }
    assert.equal(isReadingEcho(workerStore, lane, own), false)
    assert.equal(isReadingEcho(workerStore, lane, { ...own, author: bot, authorKind: 'bot', isSelf: false }), false)
    const edit: Change = { ...own, kind: 'message.edited', target: msg('echo_worker_1') }
    assert.equal(isReadingEcho(workerStore, lane, edit), true)
    const artifact: Change = { ...own, id: msg('echo_worker_1'), kind: 'source.observed' }
    assert.equal(isReadingEcho(workerStore, lane, artifact), false)
  })

  it('blocks OutboundGate.executeAutoSend on 1-hop echoes, AI markers, bot replies to echoes, and consecutive bot turns', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'anti-pingpong-gate-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'gate.sqlite'))
    t.after(() => store.close())

    const peer = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'peer_1' })
    const clock = new VirtualClock(1_750_000_000_000)
    const nowMs = clock.now().getTime()
    const autoWrites: string[] = []
    const autoConn: OutboundConnector = {
      async write(_target, _op, key) {
        autoWrites.push(key)
        return { state: 'confirmed', receipt: msg('sent_1') }
      },
      async reconcile() { return { state: 'unknown' } },
    }
    const breaker = new AutoSendBreaker(store.outbound.rawDb, { autoSendEnabled: true })
    const gate = new OutboundGate({
      store: store.outbound,
      connector: autoConn,
      autoSendConnector: autoConn,
      clock,
      breaker,
      echoRegistry: store.echoRegistry,
    })
    gate.getPolicyGate()!.setDial(owner, `contact:${peer}`, 'autonomyLevel', 'silent_auto')
    gate.getPolicyGate()!.setDial(owner, `contact:${peer}`, 'initiative', 2)

    // Seed an outbound echo entry
    store.echoRegistry.record({
      owner,
      messageId: msg('echo_prev'),
      stream: dm,
      text: `已收到 ${AI_AVATAR_MARKER}`,
      sourceIntentId: 'intent_prev',
      sendChannel: 'lark_cli_auto',
      createdAt: nowMs,
    })

    const baseDraft = {
      owner,
      initiatedBy: 'agent' as const,
      project: 'P1',
      target: dm,
      targetKind: 'dm' as const,
      knowledgeRevisions: ['k@1'],
      audience: [peer],
      grantVersion: 'g1',
      provenance: [{ kind: 'conversation' as const, ref: dm, sensitivity: 'normal' as const }],
      ownerHasSentToTarget: true,
      contactRef: peer,
      category: 'checkin',
    }

    // 1. Inbound message carrying 〔AI分身〕 marker
    const markerBlocked = await gate.executeAutoSend({
      ...baseDraft,
      sourceRef: 'inbound/marker',
      op: { kind: 'send', text: '收到' },
      inboundText: `同步一下 ${AI_AVATAR_MARKER}`,
    })
    assert.equal(markerBlocked.executed, false)
    assert.equal(markerBlocked.transportPlan.downgradedReason, 'anti_pingpong_ai_avatar_marker')

    // 2. Inbound messageId matching outbound_echo_registry
    const echoBlocked = await gate.executeAutoSend({
      ...baseDraft,
      sourceRef: msg('echo_prev'),
      op: { kind: 'send', text: '再确认' },
    })
    assert.equal(echoBlocked.executed, false)
    assert.equal(echoBlocked.transportPlan.downgradedReason, 'anti_pingpong_outbound_echo')

    // 3. Auto-reply targeting an outbound AI echo
    const replyToEchoBlocked = await gate.executeAutoSend({
      ...baseDraft,
      sourceRef: 'inbound/bot-echo',
      op: { kind: 'reply', target: msg('echo_prev'), text: '自动回复' },
    })
    assert.equal(replyToEchoBlocked.executed, false)
    assert.equal(replyToEchoBlocked.transportPlan.downgradedReason, 'anti_pingpong_bot_reply_to_ai_echo')

    // 4. Consecutive bot-turn guard >= 2
    const turnsBlocked = await gate.executeAutoSend({
      ...baseDraft,
      sourceRef: 'inbound/turns',
      op: { kind: 'send', text: '继续自动回复' },
      inboundAuthorKind: 'human',
      inboundText: '好的',
      recentTurns: [
        { authorKind: 'bot', text: 'bot 1' },
        { authorKind: 'human', isSelf: true, text: `bot 2 ${AI_AVATAR_MARKER}` },
      ],
    })
    assert.equal(turnsBlocked.executed, false)
    assert.equal(turnsBlocked.transportPlan.downgradedReason, 'anti_pingpong_consecutive_bot_turns')
    assert.equal(autoWrites.length, 0)
  })
})
