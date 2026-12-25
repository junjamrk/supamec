import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { ChiefAgent, buildChiefInstructions } from '../chief/agent.ts'
import { createChiefTools, registerChiefToolsInRegistry, toModelToolSpecs } from '../chief/tools.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'
import { UnifiedLoopLedger as OpenLoopsEngine } from '../proactivity/unified-loops.ts'
import { READ_ONLY_PRE_RESEARCH_TOOLS } from '../proactivity/deferred-agency.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef, type Change } from '../domain.ts'
import type { ChatModelPort, ChatTurnRequest } from '../ports.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { DatabaseSync } from 'node:sqlite'
import {
  DeferredAgencyCoordinator,
} from '../proactivity/engine.ts'
import {
  ensureRoutinesAndAttentionSchema,
  RoutineScheduler,
} from '../proactivity/routines.ts'
import {
  AmbientEngagement,
  collapseNoResponse,
  NO_RESPONSE,
  resolveGroupAddressing,
} from '../proactivity/ambient-engagement.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { createFrontAppTracker, updatePresenceSnapshot } from '../proactivity/live.ts'
import {
  evaluateAntiPingPong,
  hasAiAvatarMarker,
} from '../proactivity/anti-pingpong.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { PeopleIndex } from '../../packs/work/people-index.ts'
import { Store } from '../storage/store.ts'

const owner = 'alice'
const tenant = 'demo'
const me = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: '100001' })
const peer = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: '200002' })
const dm = formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: 'oc_dm_9' })
const secretRoom = formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: 'oc_l4_9' })
const msg = (id: string) => formatRef({ platform: 'feishu', tenant, kind: 'message', nativeId: id })

function textMsg(id: string, stream: typeof dm, text: string, at: string, isSelf = false): Change {
  return {
    id: msg(id),
    kind: 'message.created',
    stream,
    author: isSelf ? me : peer,
    authorKind: 'human',
    isSelf,
    occurredAt: at,
    content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] },
  }
}

it('supports short 1-2 char CJK search_events via LIKE fallback and enforces maxSensitivity filtering', t => {
  const dir = mkdtempSync(join(tmpdir(), 'chief-search-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const clock = new VirtualClock('2026-12-04T06:00:00.000Z')
  const nowIso = clock.now().toISOString()

  store.directory(dm, { ref: dm, kind: 'dm', title: '小林' }, nowIso)
  store.directory(secretRoom, { ref: secretRoom, kind: 'group', title: '高敏群' }, nowIso)
  store.ingest('larkx', textMsg('1', dm, '请帮我过一下审批', '2026-12-04T02:00:00.000Z'), dm, false, nowIso, me)
  store.ingest('larkx', textMsg('2', dm, '好的下午看周报数据', '2026-12-04T02:05:00.000Z', true), dm, false, nowIso, me)
  store.ingest('larkx', textMsg('3', secretRoom, '高敏审批机密内容', '2026-12-04T02:10:00.000Z'), secretRoom, false, nowIso, me)

  // 2-char CJK query works (trigram FTS5 alone would return 0!).
  const hitsAll = store.searchEvents('审批')
  assert.equal(hitsAll.length, 2)
  // 3+ char query uses FTS5 trigram cleanly.
  assert.equal(store.searchEvents('周报数据').length, 1)

  // MCP-isomorphic tool table exposes exactly 6 tools with valid JSON schemas.
  const tools = createChiefTools()
  assert.deepEqual(tools.map(x => x.name), [
    'search_events',
    'get_thread',
    'list_obligations',
    'get_entity_status',
    'manage_memory',
    'create_draft',
  ])
  assert.equal(toModelToolSpecs(tools).length, 6)

  // maxSensitivity: 'normal' blocks l4 room from search_events and get_thread (ready for Phase 2 MCP wrap!).
  const searchTool = tools.find(x => x.name === 'search_events')!
  const filtered = searchTool.execute({ query: '审批' }, {
    owner,
    store,
    clock,
    origin: 'owner_local',
    maxSensitivity: 'normal',
    streamSensitivity: s => (s === secretRoom ? 'l4' : 'normal'),
  }) as { count: number, items: Array<{ stream: string }> }
  assert.equal(filtered.count, 1)
  assert.equal(filtered.items[0]?.stream, dm)
})

it('runs Chief loop with append-only tail meter, restricted memory writes, WAL-only create_draft, and hard turn limit', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'chief-agent-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const clock = new VirtualClock('2026-12-04T06:00:00.000Z')
  const nowIso = clock.now().toISOString()

  store.directory(dm, { ref: dm, kind: 'dm', title: '小林' }, nowIso)
  store.ingest('larkx', textMsg('10', dm, '请帮我核对周报', '2026-12-04T02:00:00.000Z'), dm, false, nowIso, me)
  store.funnel.bumpContextRev(owner, dm, msg('10'), clock.now().getTime())

  let externalSendCalls = 0
  const gate = new OutboundGate({
    store: store.outbound,
    breaker: store.breaker,
    clock,
    contextRevProvider: (o, k) => store.funnel.getContextRev(o, k),
    connector: {
      async write() { externalSendCalls += 1; return { state: 'confirmed', receipt: msg('r1') } },
      async reconcile() { return { state: 'unknown' } },
    },
  })

  // Only the owner writes owner memory (OwnerMemoryWrite.origin is 'owner_local'); it applies directly with undo.
  const direct = store.ownerMemory.writeMemory({
    owner, section: 'user', key: 'digest_style', value: '先给结论', origin: 'owner_local', at: 1100,
  })
  assert.equal(direct.applied, true)
  const undone = store.ownerMemory.undoMemory(owner, direct.record.id, 1200)
  assert.equal(undone?.status, 'reverted')

  const seenRequests: ChatTurnRequest[] = []
  let step = 0
  const mockModel: ChatModelPort = {
    model: 'Aiden/aiu-gpt-6-astra',
    async turn(req) {
      seenRequests.push({ ...req, messages: [...req.messages] })
      step += 1
      if (step === 1) {
        return {
          text: '',
          model: 'Aiden/aiu-gpt-6-astra',
          latencyMs: 5,
          usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 25, totalTokens: 125 },
          toolCalls: [
            { callId: 'tc_1', name: 'search_events', argumentsJson: JSON.stringify({ query: '周报' }) },
            {
              callId: 'tc_2',
              name: 'create_draft',
              argumentsJson: JSON.stringify({
                target: dm, targetKind: 'dm', text: '收到，下午三点前核对完周报发你。',
                sourceRef: msg('10'), audience: [peer],
              }),
            },
          ],
        }
      }
      return {
        text: '已查到小林关于周报的请求，并生成待审批回复草稿（等待你确认后才会发送）。',
        model: 'Aiden/aiu-gpt-6-astra',
        latencyMs: 5,
        usage: { inputTokens: 200, cachedInputTokens: 90, outputTokens: 30, totalTokens: 230 },
        toolCalls: [],
      }
    },
  }

  const chief = new ChiefAgent(mockModel, undefined, () => clock.now().getTime())
  const result = await chief.ask(
    { question: '查一下周报请求并帮我起草回复' },
    { owner, store, clock, origin: 'owner_local', outboundGate: gate, defaultProject: '发布 A' },
  )

  assert.equal(result.stoppedReason, 'completed')
  assert.equal(result.toolCalls.length, 2)
  assert.equal(result.draftKeys.length, 1)
  assert.ok(result.citations.includes(msg('10')))
  // create_draft NEVER sends externally!
  assert.equal(externalSendCalls, 0)
  assert.equal(gate.getIntent(owner, result.draftKeys[0]!)?.state, 'draft')
  // Tail meter injected on tool output without mutating earlier messages!
  const toolMsg = seenRequests[1]!.messages.find(m => m.role === 'tool')
  assert.ok(toolMsg && toolMsg.role === 'tool' && toolMsg.output.includes('[meter turn=1/24'))
  assert.equal(result.meter.cachedInputTokens, 90)

  // Hard maxTurns stops an infinitely tool-calling model cleanly.
  const loopingModel: ChatModelPort = {
    model: 'loop',
    async turn() {
      return {
        text: '', model: 'loop', latencyMs: 1,
        usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, totalTokens: 15 },
        toolCalls: [{ callId: 'x', name: 'list_obligations', argumentsJson: '{}' }],
      }
    },
  }
  const stopped = await new ChiefAgent(loopingModel).ask(
    { question: 'loop', limits: { maxTurns: 2 } },
    { owner, store, clock, origin: 'owner_local' },
  )
  assert.equal(stopped.stoppedReason, 'max_turns')
  assert.equal(stopped.meter.turns, 2)
})

it('enforces AmbientEngagement policies, quiescence batching, atomic observed->received with SoR guard, 5-tier addressing, and NO_RESPONSE collapse', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ambient-judge-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const db = (store as unknown as { db: DatabaseSync }).db

  let nowMs = 1_750_000_000_000
  const room = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'conversation', nativeId: 'oc_amb_1' })
  const judge = new AmbientEngagement(db, {
    defaultGroupPolicy: 'mentions_only',
    defaultBotPolicy: 'group_updates',
    quiescenceMs: 10_000,
    nowMs: () => nowMs,
  })

  // Unaddressed message under mentions_only is ignored
  const ignored = judge.observeMessage({
    owner,
    stream: room,
    eventId: 'ev_1',
    senderId: peer,
    text: '大家中午吃什么',
    ownerRefs: [me],
    ownerNames: ['Alice'],
    nowMs,
  })
  assert.equal(ignored.accepted, false)
  assert.equal(ignored.reason, 'mentions_only_unaddressed')

  // Bot under group_updates is collapsed (context-only, never engaged)
  const botUpdate = judge.observeMessage({
    owner,
    stream: room,
    eventId: 'ev_bot_1',
    senderId: 'bot_ci',
    authorKind: 'bot',
    text: 'CI build passed',
    nowMs,
  })
  assert.equal(botUpdate.status, 'collapsed')

  // Switch group to every_message and bot to treat_like_person
  judge.setGroupPolicy(owner, room, { groupPolicy: 'every_message', botPolicy: 'treat_like_person', nowMs })

  // AI avatar marker (including 〔AI分身〕) is blocked by anti-ping-pong
  const markerSkip = judge.observeMessage({
    owner,
    stream: room,
    eventId: 'ev_marker',
    senderId: peer,
    text: '已同步发布单 〔AI分身〕',
    nowMs,
  })
  assert.equal(markerSkip.accepted, false)

  // Observe message without SoR evidence -> fails silent even if judge tries to engage!
  judge.observeMessage({
    owner,
    stream: room,
    eventId: 'ev_no_sor',
    senderId: peer,
    text: '请看下线上告警',
    sorEvidenceRefs: [],
    nowMs,
  })
  // Quiescence debounce blocks evaluation before 10s
  const tooEarly = await judge.evaluateRoom(owner, room, {
    nowMs: nowMs + 3_000,
    judge: () => ({ engage: true, reason: 'alert', triggerEventId: 'ev_no_sor' }),
  })
  assert.equal(tooEarly.evaluated, false)

  // After quiescence: SoR evidence absent -> fails silent & atomically collapses (zero row leak)
  const noSorRes = await judge.evaluateRoom(owner, room, {
    nowMs: nowMs + 15_000,
    judge: () => ({ engage: true, reason: 'alert', triggerEventId: 'ev_no_sor' }),
  })
  assert.equal(noSorRes.engaged, false)
  assert.equal(noSorRes.reason, 'missing_sor_evidence_fail_silent')
  assert.equal(judge.getObservation(owner, room, 'ev_no_sor')?.status, 'collapsed')

  // An unavailable reader leaves the row pending until an explicit resume.
  nowMs += 16_000
  judge.observeMessage({
    owner,
    stream: room,
    eventId: 'ev_no_judge',
    senderId: peer,
    text: 'OnCall 单 #41 需要确认',
    sorEvidenceRefs: ['sor:oncall:41'],
    nowMs,
  })
  const noJudgeRes = await judge.evaluateRoom(owner, room, { nowMs: nowMs + 15_000 })
  assert.equal(noJudgeRes.engaged, false)
  assert.equal(noJudgeRes.reason, 'waiting_for_reader')
  assert.equal(noJudgeRes.evaluated, false)
  assert.equal(noJudgeRes.collapsed, false)
  assert.equal(judge.getObservation(owner, room, 'ev_no_judge')?.status, 'observed')
  assert.deepEqual(await judge.flushReadyRooms(owner, { nowMs: nowMs + 16_000 }), [])
  judge.resumePending(owner)
  const retried = await judge.evaluateRoom(owner, room, {
    nowMs: nowMs + 17_000,
    judge: () => ({ engage: false, reason: 'unrelated', triggerEventId: null }),
  })
  assert.equal(retried.collapsed, true)
  assert.equal(retried.engaged, false)
  assert.equal(retried.reason, 'unrelated')
  assert.equal(judge.getObservation(owner, room, 'ev_no_judge')?.status, 'collapsed')

  // Add message with valid SoR evidence -> atomically flips observed -> received
  nowMs += 20_000
  judge.observeMessage({
    owner,
    stream: room,
    eventId: 'ev_with_sor',
    senderId: peer,
    text: 'OnCall 单 #42 需要确认回滚',
    sorEvidenceRefs: ['sor:oncall:42'],
    nowMs,
  })
  const engaged = await judge.evaluateRoom(owner, room, {
    nowMs: nowMs + 12_000,
    judge: () => ({ engage: true, reason: 'Verified SoR oncall #42', triggerEventId: 'ev_with_sor' }),
  })
  assert.equal(engaged.engaged, true)
  assert.equal(engaged.triggerEventId, 'ev_with_sor')
  assert.deepEqual(engaged.promotedIds, ['ev_with_sor'])
  assert.equal(judge.getObservation(owner, room, 'ev_with_sor')?.status, 'received')

  // Deterministic 5-tier group addressing + NO_RESPONSE zero-bubble collapse
  const participants = [
    { sessionId: 'sess_1', agentSpecId: 'spec_oncall', participantRef: me, displayName: 'Alice', role: 'oncall' },
  ]
  assert.equal(resolveGroupAddressing({ text: 'hi', targetSessionId: 'sess_1', participants }).tier, 1)
  assert.equal(resolveGroupAddressing({ text: 'hi', mentions: [me], participants }).tier, 2)
  assert.equal(resolveGroupAddressing({ text: '@Alice 看一下', participants }).tier, 3)
  assert.equal(resolveGroupAddressing({ text: '@oncall 介入', participants }).tier, 4)
  assert.equal(resolveGroupAddressing({ text: '@所有人 填写统计', participants }).tier, 5)
  assert.equal(resolveGroupAddressing({ text: '@所有人 填写统计', participants }).broadcast, true)
  assert.deepEqual(collapseNoResponse(NO_RESPONSE), { suppressed: true, text: null })
  assert.deepEqual(collapseNoResponse('   '), { suppressed: true, text: null })
  assert.deepEqual(collapseNoResponse('有效回复'), { suppressed: false, text: '有效回复' })
})

it('upgrades AttentionEngine (kb_people_v2 VIP, quota, 7d calibration, suppression, coalesced digest, single-device & StateProbe), Deferred Agency <=1 card, and 〔AI分身 · hN〕 matching', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'attention-v3-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const db = (store as unknown as { db: DatabaseSync }).db
  const nowMs = Date.parse('2026-12-07T02:00:00.000Z') // Monday 10:00 Asia/Shanghai
  const dualBrain = new DualBrainKB({ store, baseDir: join(dir, 'brains') })
  t.after(() => dualBrain.close())
  const people = new PeopleIndex({ owner, store, dualBrain })
  await people.upsertPerson({
    owner, participantRef: peer, canonicalName: 'Boss Lin', role: 'VP',
    vipWeight: 2.5, sourceRef: msg('vip'), at: nowMs,
  })

  const attention = new AttentionEngine(db, {
    people,
    timeZone: 'Asia/Shanghai',
    interruptPerWorkday: 8,
    calibrateDays: 7,
    calibrateMinSamples: 10,
    calibrateMinPositiveRate: 0.8,
    nowMs: () => nowMs,
  })

  // Q81 去掉了打扰闸门的评分锁：全新安装、一条评价都没有，紧急的事项也照样打断。
  // 这一条不写台账，免得占用下面要核对的当日打断名额。
  const preCal = attention.evaluate({
    owner,
    senderId: peer,
    intent: 'decision',
    ddlHours: 1,
    confidence: 1,
    scopeKey: dm,
    ref: 'm_precal',
    title: 'VIP 请求审批',
    now: nowMs,
  }, { recordLedger: false })
  assert.equal(preCal.vipWeight, 2.5)
  assert.equal(preCal.score, 15) // 2.5 * 3 * 2 * 1
  assert.equal(preCal.rawChannel, 'interrupt')
  assert.equal(attention.getCalibrationStatus(owner, nowMs).totalSamples, 0)
  assert.equal(preCal.calibrationPending, false)
  assert.equal(preCal.channel, 'interrupt')
  assert.equal(preCal.coalescedDigestId, undefined)
  assert.deepEqual(preCal.suppressedBy, [])

  // Seed 9 positive + 1 negative = 90% (>=80%) across 10 calibration samples -> unlocks!
  for (let i = 0; i < 9; i += 1) {
    attention.recordCalibrationSample(owner, true, { nowMs: nowMs - (10 - i) * 3_600_000 })
  }
  attention.recordCalibrationSample(owner, false, { nowMs: nowMs - 1_000 })
  const calStatus = attention.getCalibrationStatus(owner, nowMs)
  assert.equal(calStatus.unlocked, true)
  assert.equal(calStatus.positiveRate, 0.9)

  // StateProbe presence updates via proactivity/live.ts replace osascript polling
  const tracker = createFrontAppTracker({ enabled: false, owner, attentionEngine: attention, nowMs: () => nowMs })
  const snap = updatePresenceSnapshot(owner, {
    frontApp: 'Feishu',
    inMeeting: false,
    micActive: false,
    locked: false,
    idleSeconds: 5,
    canNotify: true,
    canNotifyAt: nowMs,
    updatedAt: nowMs,
  }, { nowMs, attentionEngine: attention, tracker })
  assert.equal(tracker.isNativeProbeActive(), true)
  assert.equal(snap.source, 'state_probe')
  assert.equal(attention.selectDeliveryTarget(owner, undefined, nowMs), 'mac')

  // Meeting / micActive / locked / HID idle suppress or reroute to remote + record coalesced digest
  const inMeetingDec = attention.evaluate({
    owner,
    senderId: peer,
    intent: 'decision',
    ddlHours: 1,
    scopeKey: dm,
    ref: 'm_mtg',
    title: '会议中消息',
    presence: { inMeeting: true, micActive: true, updatedAt: nowMs, canNotify: true, canNotifyAt: nowMs },
    now: nowMs,
  })
  assert.equal(inMeetingDec.channel, 'digest')
  assert.ok(inMeetingDec.suppressedBy.includes('meeting'))
  assert.ok(inMeetingDec.suppressedBy.includes('mic_active'))
  assert.equal(inMeetingDec.delivery, 'remote')

  // Dynamic daily quota (E3): resolve active daily budget; next non-P0 interrupt is throttled & coalesced, while P0 breaks through!
  const activeBudget = attention.evaluate({ owner, senderId: peer, intent: 'decision', ddlHours: 1, now: nowMs }, { recordLedger: false }).dynamicDailyBudget
  for (let i = 0; i < activeBudget; i += 1) {
    const okDec = attention.evaluate({
      owner,
      senderId: peer,
      intent: 'decision',
      ddlHours: 1,
      scopeKey: `${dm}:${i}`,
      ref: `m_q_${i}`,
      title: `紧急决策 ${i}`,
      presence: { frontApp: 'Feishu', inMeeting: false, micActive: false, locked: false, idleSeconds: 1, canNotify: true, canNotifyAt: nowMs, updatedAt: nowMs },
      now: nowMs,
    })
    assert.equal(okDec.channel, 'interrupt')
    assert.equal(okDec.delivery, 'mac')
  }
  const quotaExceeded = attention.evaluate({
    owner,
    senderId: peer,
    intent: 'decision',
    judgedWorse: true,
    weighWaiting: true,
    scopeKey: `${dm}:${activeBudget}`,
    ref: `m_q_${activeBudget}`,
    title: '超出动态注意力配额合并',
    presence: { frontApp: 'Feishu', inMeeting: false, micActive: false, locked: false, idleSeconds: 1, canNotify: true, canNotifyAt: nowMs, updatedAt: nowMs },
    now: nowMs,
  })
  const deadline = attention.evaluate({
    owner,
    senderId: peer,
    intent: 'decision',
    ddlHours: 1,
    scopeKey: `${dm}:${activeBudget}`,
    ref: 'm_deadline',
    title: '超出动态注意力配额合并',
    presence: { frontApp: 'Feishu', inMeeting: false, micActive: false, locked: false, idleSeconds: 1, canNotify: true, canNotifyAt: nowMs, updatedAt: nowMs },
    now: nowMs,
  })
  assert.equal(deadline.channel, 'interrupt', 'a busy day never hides a deadline that falls before the briefing')
  assert.equal(quotaExceeded.quotaExceeded, true)
  assert.equal(quotaExceeded.channel, 'digest')

  const p0Breakthrough = attention.evaluate({
    owner,
    intent: 'inform',
    isP0: true,
    scopeKey: 'p0-oncall',
    ref: 'm_p0',
    title: 'P0 线上故障',
    presence: { inMeeting: true, locked: true, updatedAt: nowMs, canNotify: true, canNotifyAt: nowMs },
    now: nowMs,
  })
  assert.equal(p0Breakthrough.channel, 'interrupt')

  // Coalesced items are preserved in CoalescedDigestSummary (never silently dropped). Q81 removed the
  // rating lock, so the fresh-install VIP item above is no longer one of them.
  const coalesced = attention.getCoalescedDigestSummary(owner)
  assert.equal(coalesced.totalCount, 2)
  assert.deepEqual(coalesced.entries.map(entry => entry.ref).sort(), ['m_mtg', `m_q_${activeBudget}`])

  // Deferred Agency: Level 4 dispatches read-only helper and keeps <=1 active card per conversation, autoSent=false
  const coordinator = new DeferredAgencyCoordinator(store)
  let helperSawReadOnly = false
  const card1 = await coordinator.process({
    owner,
    conversationKey: dm,
    stream: dm,
    project: 'Core',
    title: '发布确认卡',
    initiativeLevel: 4,
    sourceRef: msg('da_1'),
    preDraftText: '已核对指标，建议放行',
    nowMs,
    runReadOnlyHelper: ({ readOnly, allowedTools }) => {
      helperSawReadOnly = readOnly && !allowedTools.includes('create_draft')
      return { evidence: ['kb:release-checklist', 'metric:error-rate-0.01%'] }
    },
  })
  assert.equal(helperSawReadOnly, true)
  assert.equal(card1?.autoSent, false)
  assert.equal(card1?.preResearchDispatched, true)

  const card2 = await coordinator.process({
    owner,
    conversationKey: dm,
    stream: dm,
    project: 'Core',
    title: '发布确认卡（补充证据）',
    initiativeLevel: 4,
    sourceRef: msg('da_2'),
    nowMs: nowMs + 1_000,
    runReadOnlyHelper: () => ({ evidence: ['ci:green'] }),
  })
  assert.equal(card2?.cardId, card1?.cardId)
  assert.ok(card2?.evidence.includes('ci:green'))

  // anti-ping-pong matches both 〔AI分身〕 and 〔AI分身〕 / 〔AI分身 · h2〕
  assert.equal(hasAiAvatarMarker('收到，已确认 〔AI分身〕'), true)
  assert.equal(hasAiAvatarMarker('收到，已确认 〔AI分身〕'), true)
  assert.equal(hasAiAvatarMarker('收到，已确认 〔AI分身 · h12〕'), true)
  const h1Blocked = evaluateAntiPingPong({
    owner,
    stream: dm,
    messageId: msg('h1_echo'),
    authorKind: 'human',
    isSelf: false,
    text: '自动同步结果 〔AI分身〕',
    nowMs,
  }, db)
  assert.equal(h1Blocked.blocked, true)
  assert.equal(h1Blocked.reason, 'ai_avatar_marker')
})

it('M7 Chief & Proactivity: ConversationalEvidenceContract preserves code/JSON, embeds verbatim memory & subagents, emits semantic patternSlug + verbal_correction, continues from wakeup, and shares reading answers with open loops', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'm7-chief-proactivity-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const clock = new VirtualClock('2026-12-07T10:00:00.000Z')

  // 1. READ_ONLY_PRE_RESEARCH_TOOLS includes repo_search & file_read; DeferredAgency enforces maxSensitivity
  assert.ok(READ_ONLY_PRE_RESEARCH_TOOLS.includes('repo_search'))
  assert.ok(READ_ONLY_PRE_RESEARCH_TOOLS.includes('file_read'))

  // A negative reading does not clear the matching request or advance its timer.
  const loops = new OpenLoopsEngine(store.rawDb, { nowMs: () => clock.now().getTime() })
  const seeded = loops.upsertLoop({
    owner,
    stream: dm,
    dedupeKey: 'loop:m7:triage',
    state: 'pending_me',
    direction: 'i_owe',
    title: 'Confirm deployment',
    triggerMsgTs: clock.now().getTime() - 10_000,
    nowMs: clock.now().getTime() - 10_000,
  })
  const triageRes = loops.applyThreadMessage({
    answered: false, dedupeKey: seeded.dedupeKey,
    owner,
    stream: dm,
    direction: 'out',
    text: 'Copy that, looking shortly',
    msgTs: clock.now().getTime(),
  })
  assert.equal(triageRes.classification, 'not_answered')
  assert.deepEqual(triageRes.affectedLoops, [])
  assert.equal(loops.getLoop(seeded.loopId)?.state, 'pending_me')

  // 3. buildChiefInstructions embeds verbatim <memory_ctx_...> and <available_subagents> without line-by-line "- " truncation
  const rawMemoryCtx = '<memory_ctx_abc>\n## Work Context\nLine 1\nLine 2\n</memory_ctx_abc>'
  const subagentsXml = '<available_subagents>\n  <subagent id="coder" role="coder"/>\n</available_subagents>'
  const instr = buildChiefInstructions([], 2000, ['search_events'], '', {
    rawMemoryContext: rawMemoryCtx,
    subagentsIndexBlock: subagentsXml,
  })
  assert.ok(instr.includes(rawMemoryCtx))
  assert.ok(!instr.includes('- <memory_ctx_abc>'))
  assert.ok(instr.includes(subagentsXml))

  // 4. ChiefAgent: ConversationalEvidenceContract preserves code/JSON + emits verbal_correction + semantic patternSlug + continueFromWakeup
  const seenSignals: Array<{ kind: string; payload: Record<string, unknown> }> = []
  let capturedInstructions = ''
  let capturedContext = ''
  let proactiveTurnAnswer = ''
  const chiefModel: ChatModelPort = {
    model: 'aiden/aiu-chief-fp',
    async turn(req: ChatTurnRequest) {
      capturedInstructions = req.instructions
      capturedContext = req.messages.findLast(m => m.role === 'user')?.content ?? ''
      const last = req.messages[req.messages.length - 1]
      const txt = last && 'content' in last ? last.content : ''
      if (txt.includes('Wakeup')) {
        return {
          text: '已收到后台子任务汇报，继续处理完毕。',
          toolCalls: [],
          usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 8, totalTokens: 18 },
          model: 'aiden/aiu-chief-fp',
          latencyMs: 1,
        }
      }
      return {
        text: '问题已修复。\n```ts\nexport const ok = true\n```\n{"status":"ok"}',
        toolCalls: [],
        usage: { inputTokens: 12, cachedInputTokens: 0, outputTokens: 14, totalTokens: 26 },
        model: 'aiden/aiu-chief-fp',
        latencyMs: 1,
      }
    },
  }
  const toolPlane = new UnifiedToolPlane()
  registerChiefToolsInRegistry(toolPlane, createChiefTools())
  const chief = new ChiefAgent(chiefModel, createChiefTools(), () => clock.now().getTime(), 'boot_m7', {
    toolRegistry: toolPlane,
    onLearningSignal: (sig) => {
      seenSignals.push({ kind: sig.kind, payload: sig.payload as Record<string, unknown> })
    },
    onProactiveTurn: (p) => {
      proactiveTurnAnswer = p.answer
    },
  })

  // Legacy owner_memory should NOT be double-injected when memoryRouter is provided, and system_observation + firstParty reads private brain
  store.ownerMemory.writeMemory({
    owner,
    section: 'fact',
    key: 'legacy_key_should_not_inject',
    value: 'LEGACY_DOUBLE_INJECT_VALUE',
    sourceRef: 'legacy:1',
    origin: 'owner_local',
    at: clock.now().getTime(),
  })
  let routerCalledWithCaller = ''
  let routerCalledWithAppliesTo: readonly string[] | undefined
  const askRes = await chief.ask(
    { question: '以后请记住不要再用旧接口，帮我修一下限流器代码', sensitivity: 'l4' },
    {
      owner,
      store,
      clock,
      origin: 'system_observation',
      defaultProject: 'proj-alpha',
      workspaceRoot: dir,
      firstPartyModel: true,
      agentSpecSync: {
        formatAvailableSubagentsPrompt: () => subagentsXml,
      },
      memoryRouter: {
        async assemblePromptContext(args) {
          routerCalledWithCaller = args.caller ?? ''
          routerCalledWithAppliesTo = args.appliesTo
          return {
            promptText: rawMemoryCtx,
            citations: [{ brain: 'work', slug: 'rate-limit', trustTag: 'owner_verified', sensitivity: 'normal' }],
            claims: [],
          }
        },
      },
    },
  )

  assert.equal(routerCalledWithCaller, 'owner')
  assert.deepEqual(routerCalledWithAppliesTo, ['proj-alpha'])
  assert.ok(capturedContext.includes(rawMemoryCtx))
  assert.ok(!capturedInstructions.includes(rawMemoryCtx))
  assert.ok(!capturedContext.includes('LEGACY_DOUBLE_INJECT_VALUE'))
  assert.ok(capturedInstructions.includes(subagentsXml))
  assert.ok(!capturedInstructions.includes('LEGACY_DOUBLE_INJECT_VALUE'))
  assert.ok(askRes.answer.includes('```ts'))
  assert.ok(askRes.answer.includes('{"status":"ok"}'))
  assert.equal(seenSignals.some(s => s.kind === 'verbal_correction'), false)

  // Owner local turn emits verbal_correction
  await chief.ask(
    { question: '以后请记住不要再用旧接口，改用新接口', sensitivity: 'normal' },
    {
      owner,
      store,
      clock,
      origin: 'owner_local',
      defaultProject: 'proj-alpha',
      workspaceRoot: dir,
    },
  )
  assert.ok(seenSignals.some(s => s.kind === 'verbal_correction'))
  const traj = seenSignals.find(s => s.kind === 'harness_trajectory')
  assert.ok(traj)
  assert.ok(typeof traj.payload.patternSlug === 'string' && traj.payload.patternSlug.length > 0)
  assert.notEqual(traj.payload.patternSlug, askRes.runId)

  // continueFromWakeup reloads Chief session and emits onProactiveTurn
  await chief.continueFromWakeup(askRes.sessionId!, [
    {
      id: 'wk_1',
      targetSessionId: askRes.sessionId!,
      priority: 5,
      sourceSessionId: 'child_1',
      kind: 'child_completed',
      payload: { result: 'tests passed' },
      dedupeKey: null,
      createdAt: clock.now().getTime(),
      deliveredAt: null,
    },
  ])
  assert.ok(proactiveTurnAnswer.includes('已收到后台子任务汇报'))
})

// 升级到带期限的台账键之后，旧键写下的记录必须仍然算数，否则第一次扫描会把每条逾期
// 事项重新升级一遍，当天的打断名额被旧事项占满，真正快到期的那件反而只进摘要。
it('does not escalate an overdue item again when only the pre-upgrade ledger key recorded it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sla-legacy-key-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const db = (store as unknown as { db: DatabaseSync }).db
  ensureRoutinesAndAttentionSchema(db)

  const nowMs = Date.parse('2026-12-23T02:00:00.000Z')
  const dueAtMs = nowMs - 11 * 86_400_000
  const scheduler = new RoutineScheduler(db, { nowMs: () => nowMs, loops: store.openLoops })
  const loop = store.openLoops.upsertLoop({
    owner, dedupeKey: 'legacy-overdue', state: 'pending_me', direction: 'i_owe', kind: 'commitment',
    title: '旧的逾期事项', dueAt: dueAtMs, slaDueAt: dueAtMs, confidence: 'high', tier: 'L1', nowMs: dueAtMs - 86_400_000,
  })
  const itemId = loop.loopId
  db.prepare(`INSERT INTO attention_ledger (entry_id, owner, day, kind, scope_key, channel, delivery, score, payload_json, created_at)
    VALUES (?, ?, ?, 'coalesced_digest', ?, 'decide', NULL, NULL, ?, ?)`)
    .run('sla_legacy_1', owner, '2026-12-12', `sla:${itemId}:T+24h`,
      JSON.stringify({ itemId, step: 'T+24h', dueAtIso: new Date(dueAtMs).toISOString() }), dueAtMs + 86_400_000)

  const again = await scheduler.runSlaDueScan(owner, nowMs, { timeZone: 'UTC' })
  const overdue = again.filter(item => item.itemId === itemId)
  assert.deepEqual(overdue.map(item => [item.step, item.emitted]), [['T+24h', false]])

  // A new due time is a new escalation, so a rescheduled commitment is still reported once.
  store.openLoops.upsertLoop({
    owner, dedupeKey: 'legacy-overdue', state: 'pending_me', direction: 'i_owe', kind: 'commitment',
    title: '旧的逾期事项', dueAt: nowMs - 2 * 86_400_000, slaDueAt: nowMs - 2 * 86_400_000,
    confidence: 'high', tier: 'L1', nowMs,
  })
  const moved = await scheduler.runSlaDueScan(owner, nowMs, { timeZone: 'UTC' })
  assert.deepEqual(moved.filter(item => item.itemId === itemId).map(item => item.emitted), [true])
})
