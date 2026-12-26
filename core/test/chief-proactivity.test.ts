import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { ChiefAgent } from '../chief/agent.ts'
import { createChiefTools, registerChiefToolsInRegistry, toModelToolSpecs } from '../chief/tools.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'
import { UnifiedLoopLedger as OpenLoopsEngine } from '../proactivity/unified-loops.ts'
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
  assert.equal(preCal.channel, 'interrupt')
  assert.equal(preCal.coalescedDigestId, undefined)
  assert.deepEqual(preCal.suppressedBy, [])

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

  // Deferred Agency keeps <=1 active card per conversation and never sends it.
  const coordinator = new DeferredAgencyCoordinator(store)
  const card1 = coordinator.process({
    owner,
    conversationKey: dm,
    stream: dm,
    project: 'Core',
    title: '发布确认卡',
    initiativeLevel: 4,
    sourceRef: msg('da_1'),
    preDraftText: '已核对指标，建议放行',
    nowMs,
  })
  assert.equal(card1?.autoSent, false)

  const card2 = coordinator.process({
    owner,
    conversationKey: dm,
    stream: dm,
    project: 'Core',
    title: '发布确认卡（补充证据）',
    initiativeLevel: 4,
    sourceRef: msg('da_2'),
    nowMs: nowMs + 1_000,
  })
  assert.equal(card2?.cardId, card1?.cardId)
  assert.ok(card2?.evidence.includes(msg('da_2')))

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

it('a negative reading keeps the request open', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'm7-chief-proactivity-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const clock = new VirtualClock('2026-12-07T10:00:00.000Z')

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
