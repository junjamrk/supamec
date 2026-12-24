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
import { buildFunnelView } from '../derive/funnel.ts'
import { formatRef, type Change } from '../domain.ts'
import type { ChatModelPort, ChatTurnRequest } from '../ports.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { DatabaseSync } from 'node:sqlite'
import {
  AUTONOMY_MAX_LEVEL,
  buildGradedDigest,
  DeferredAgencyCoordinator,
  ensureProactivitySchema,
  evaluateProactiveTrigger,
  getTriageCheckpoint,
  isDeepCodingApp,
  isWithinQuietHours,
  proactivityDeskMigration,
  upsertTriageCheckpoint,
} from '../proactivity/engine.ts'
import {
  CHECKIN_AUTO_PARK_MS,
  CHECKIN_IDLE_THRESHOLD_MS,
  DAILY_CHECKIN_ALLOWED_TOOLS,
  detectOutboundFollowupIntent,
  ensureRoutinesAndAttentionSchema,
  routinesAndAttentionMigration,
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
  stripAiAvatarMarker,
} from '../proactivity/anti-pingpong.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { PeopleIndex } from '../../packs/work/people-index.ts'
import { chiefSpecId } from '../harness/chief-spec.ts'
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

it('caps proactivity at Level 2, coalesces bursts in 10m window, respects quiet hours & deep-coding focus with P0 breakthrough, and builds graded digest', t => {
  const dir = mkdtempSync(join(tmpdir(), 'proactive-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())

  // 2026-12-04 02:00Z = 10:00 Asia/Shanghai (daytime)
  const dayMs = Date.parse('2026-12-04T02:00:00.000Z')
  // 2026-12-04 15:30Z = 23:30 Asia/Shanghai (quiet hours)
  const nightMs = Date.parse('2026-12-04T15:30:00.000Z')

  assert.equal(isWithinQuietHours(nightMs, '22:00-08:30', 'Asia/Shanghai'), true)
  assert.equal(isWithinQuietHours(dayMs, '22:00-08:30', 'Asia/Shanghai'), false)
  assert.equal(isDeepCodingApp('Cursor'), true)
  assert.equal(isDeepCodingApp('Visual Studio Code'), true)
  assert.equal(isDeepCodingApp('Feishu'), false)

  // Initiative 0..4: Level 4 dispatches Deferred Agency (never unapproved auto-send); direct bypass blocked; Level 3 demands owner approval.
  assert.equal(AUTONOMY_MAX_LEVEL, 4)
  const level4 = evaluateProactiveTrigger(store, { owner, trigger: 'event', tier: 'L1', groupKey: 'g', ref: 'r0', title: 'x', requestedLevel: 4, preDraftText: '草稿内容', nowMs: dayMs })
  assert.equal(level4.action, 'deferred_agency')
  assert.equal(level4.autoSent, false)
  assert.equal(level4.activeCardCount, 1)
  assert.equal(evaluateProactiveTrigger(store, { owner, trigger: 'event', tier: 'L1', groupKey: 'g', ref: 'r0', title: 'x', directAutoSendWithoutGate: true, nowMs: dayMs }).action, 'blocked_auto_send')
  assert.equal(evaluateProactiveTrigger(store, { owner, trigger: 'event', tier: 'L1', groupKey: 'g', ref: 'r0', title: 'x', requestedLevel: 3, nowMs: dayMs }).action, 'require_owner_approval')

  // L3 never pops up; L2 defers to digest.
  assert.equal(evaluateProactiveTrigger(store, { owner, trigger: 'event', tier: 'L3', groupKey: 'g', ref: 'r1', title: 'x', nowMs: dayMs }).action, 'drawer_only')
  assert.equal(evaluateProactiveTrigger(store, { owner, trigger: 'event', tier: 'L2', groupKey: 'g', ref: 'r2', title: 'x', nowMs: dayMs }).action, 'defer_to_digest')

  // Deep-coding focus demotes non-P0 L1 to digest, while P0 breaks through!
  assert.equal(evaluateProactiveTrigger(store, { owner, trigger: 'event', tier: 'L1', groupKey: 'g', ref: 'r3', title: '普通紧急', nowMs: dayMs }, { frontApp: 'Cursor' }).action, 'defer_to_digest')
  const p0 = evaluateProactiveTrigger(store, { owner, trigger: 'event', tier: 'L1', groupKey: 'p0-svc', ref: 'r4', title: 'P0 告警', isP0: true, nowMs: nightMs }, { quietHours: '22:00-08:30', frontApp: 'Cursor' })
  assert.equal(p0.action, 'notify_now')

  // 10-min burst cooldown coalesces repeated L1 triggers for same groupKey (when calibration passed/bypassed).
  const first = evaluateProactiveTrigger(store, { owner, trigger: 'event', tier: 'L1', groupKey: 'oncall-1', ref: 'e1', title: '告警 1', someoneBlocked: true, nowMs: dayMs })
  const burst = evaluateProactiveTrigger(store, { owner, trigger: 'event', tier: 'L1', groupKey: 'oncall-1', ref: 'e2', title: '告警 2', someoneBlocked: true, nowMs: dayMs + 60_000 })
  const after = evaluateProactiveTrigger(store, { owner, trigger: 'event', tier: 'L1', groupKey: 'oncall-1', ref: 'e3', title: '告警 3', someoneBlocked: true, nowMs: dayMs + 11 * 60_000 })
  assert.equal(first.action, 'notify_now')
  assert.equal(burst.action, 'coalesced')
  assert.equal(burst.burstCount, 2)
  assert.equal(after.action, 'notify_now')

  // Graded digest summarizes semantic dispositions (interrupt, ledger, brief, suppress) with zero L0-L3 keys or labels.
  store.rawDb.prepare("INSERT INTO review_learnings(id, owner, section, project, key, proposed_value, reason, source_ref, origin, status, created_at, decided_at) VALUES (?,?,?,?,?,?,?,?,?,'pending',?,NULL)")
    .run('lrn_digest_1', owner, 'fact', 'global', 'release_day', '每周四发布', '群聊高频出现', 'ev1', 'im_inferred', dayMs)
  const cInterrupt = store.funnel.upsertCandidate({
    owner, project: 'P', tier: 'L1', sourceKind: 'recognized_card', stream: dm, anchor: null, entityKey: 'ent_int',
    sender: peer, template: 'oncall', title: '修复 P0 告警', quote: '', reason: '紧急处理',
    confidence: 'high', urgency: 'immediate', dueAt: null, evidence: [], occurredAt: '2026-12-04T02:00:00.000Z', updatedAt: dayMs,
  })
  const cBrief = store.funnel.upsertCandidate({
    owner, project: 'P', tier: 'L3', sourceKind: 'broadcast', stream: dm, anchor: null, entityKey: null,
    sender: peer, template: null, title: '@所有人 填写问卷', quote: '', reason: '@所有人 行动项（默认归入 L3 待核）',
    confidence: 'medium', urgency: 'soon', dueAt: null, evidence: [], occurredAt: '2026-12-04T02:00:00.000Z', updatedAt: dayMs,
  })
  const obPending = {
    id: 'ob-pending-1',
    direction: 'owe_other' as const,
    category: 'request' as const,
    conclusion: '确认发布窗口',
    systemOfRecord: 'chat',
    entityKey: 'ent_pend',
    pendingSince: '2026-12-04T01:00:00.000Z',
    evidence: [{ kind: 'event' as const, ref: msg('1') }],
    streams: [dm],
    priority: 'P2' as const,
    priorityReason: '常规处理',
    state: 'pending_me' as const,
    history: [{ state: 'pending_me' as const, occurredAt: '2026-12-04T01:00:00.000Z', reason: '收到请求', evidence: [{ kind: 'event' as const, ref: msg('1') }] }],
    project: 'P',
  }
  const obWaiting = {
    id: 'ob-waiting-1',
    direction: 'owed_by_other' as const,
    category: 'waiting' as const,
    conclusion: '等对方补充测试报告',
    systemOfRecord: 'chat',
    entityKey: 'ent_wait',
    pendingSince: '2026-12-04T01:30:00.000Z',
    evidence: [{ kind: 'event' as const, ref: msg('2') }],
    streams: [dm],
    priority: 'P2' as const,
    priorityReason: '等待对方',
    state: 'waiting_other' as const,
    history: [{ state: 'waiting_other' as const, occurredAt: '2026-12-04T01:30:00.000Z', reason: '等待', evidence: [{ kind: 'event' as const, ref: msg('2') }] }],
    project: 'P',
  }
  const funnel = buildFunnelView([obPending, obWaiting], [cInterrupt, cBrief], dayMs, 3)
  const digest = buildGradedDigest(store, owner, new Date(dayMs), funnel, { timeZone: 'Asia/Shanghai' })
  assert.equal(digest.slot, 'morning')
  assert.equal(digest.counts.interrupt, 1)
  assert.equal(digest.counts.ledger, 2)
  assert.equal(digest.counts.brief, 1)
  assert.equal(digest.counts.suppress, 3)
  assert.equal(digest.counts.owe_other, 1)
  assert.equal(digest.counts.owed_by_other, 1)
  assert.equal(digest.counts.sensitivity_blocked, 3)
  assert.equal(digest.sections.interrupt.length, 1)
  assert.equal(digest.sections.interrupt[0]?.disposition, 'interrupt')
  assert.equal(digest.sections.ledger.pending_me.length, 1)
  assert.equal(digest.sections.ledger.pending_me[0]?.disposition, 'ledger')
  assert.equal(digest.sections.ledger.waiting_other.length, 1)
  assert.equal(digest.sections.ledger.waiting_other[0]?.disposition, 'ledger')
  assert.equal(digest.sections.brief.length, 1)
  assert.equal(digest.sections.brief[0]?.disposition, 'brief')
  assert.match(digest.text, /早报/)
  assert.match(digest.text, /待你处理 2/)
  assert.match(digest.text, /等对方 1/)
  assert.match(digest.text, /简报 1/)
  assert.match(digest.text, /已替你挡下 3 条/)

  const serializedDigest = JSON.stringify(digest)
  assert.equal(/\b[LT][0-3]\b/.test(serializedDigest), false, `Found legacy L0-L3/T0-T3 token in digest: ${serializedDigest}`)
  assert.equal(serializedDigest.includes('每周四发布'), false)
  for (const legacyKey of ['pending_learnings', 'immediate_L1', 'owe_other_L2', 'owed_by_other_L2', 'folded_L3_preview', 'L1', 'L2', 'L3']) {
    assert.equal(Object.hasOwn(digest.counts, legacyKey), false, `Unexpected legacy count key: ${legacyKey}`)
    assert.equal(Object.hasOwn(digest.sections, legacyKey), false, `Unexpected legacy section key: ${legacyKey}`)
  }
})

it('initializes 028-proactivity-and-desk idempotently, reuses proactive_cooldowns, and supports semantic disposition triggers', t => {
  const dir = mkdtempSync(join(tmpdir(), 'proactivity-028-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())

  const db = (store as unknown as { db: DatabaseSync }).db
  ensureProactivitySchema(db)
  ensureProactivitySchema(db)

  // Reuses `proactive_cooldowns` from 026-super-agent-core (no duplicate cooldown table).
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%cooldown%'").all()
    .map(r => String(r.name))
  assert.deepEqual(tables, ['proactive_cooldowns'])
  assert.equal(proactivityDeskMigration.id, '028-proactivity-and-desk')
  assert.deepEqual(proactivityDeskMigration.dependsOn, ['026-super-agent-core', '027-outbound-v2'])

  // Checkpoints round-trip cleanly.
  assert.equal(getTriageCheckpoint(db, owner, dm), null)
  const saved = upsertTriageCheckpoint(db, {
    owner,
    stream: dm,
    lastCursor: 'cursor_100',
    lastRunAt: 1_700_000_000_000,
    modelUsed: 'triage-v2',
  })
  assert.equal(saved.lastCursor, 'cursor_100')
  assert.equal(getTriageCheckpoint(db, owner, dm)?.modelUsed, 'triage-v2')

  const dayMs = Date.parse('2026-12-04T02:00:00.000Z')
  assert.equal(evaluateProactiveTrigger(store, { owner, trigger: 'event', disposition: 'suppress', groupKey: 's1', ref: 'r1', title: 'x', nowMs: dayMs }).action, 'silent')
  assert.equal(evaluateProactiveTrigger(store, { owner, trigger: 'event', disposition: 'brief', groupKey: 's2', ref: 'r2', title: 'x', nowMs: dayMs }).action, 'drawer_only')
  assert.equal(evaluateProactiveTrigger(store, { owner, trigger: 'event', disposition: 'ledger', groupKey: 's3', ref: 'r3', title: 'x', nowMs: dayMs }).action, 'defer_to_digest')
  assert.equal(evaluateProactiveTrigger(store, { owner, trigger: 'event', disposition: 'interrupt', groupKey: 's4', ref: 'r4', title: 'x', someoneBlocked: true, nowMs: dayMs }).action, 'notify_now')
  assert.equal(evaluateProactiveTrigger(store, { owner, trigger: 'event', disposition: 'interrupt', groupKey: 's5', ref: 'r5', title: 'x', nowMs: dayMs }).action, 'defer_to_digest', 'nothing says waiting is worse')
})

it('runs migration 036 and RoutineScheduler 5 triggers (cron overlap, watch_diff zero-wake, sla_due 3-step, daily_checkin 14d park, outbound followup sniff)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'routines-036-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())

  const db = (store as unknown as { db: DatabaseSync }).db
  assert.equal(routinesAndAttentionMigration.id, '036-routines-and-attention')
  assert.deepEqual(routinesAndAttentionMigration.dependsOn, ['028-proactivity-and-desk', '033-harness-v3-fixes'])
  ensureRoutinesAndAttentionSchema(db)
  ensureRoutinesAndAttentionSchema(db)

  const tableNames = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('routines', 'attention_ledger') ORDER BY name")
    .all()
    .map(r => String(r.name))
  assert.deepEqual(tableNames, ['attention_ledger', 'routines'])

  const baseMs = Date.parse('2026-12-07T02:00:00.000Z') // 10:00 UTC+8, Monday
  const scheduler = new RoutineScheduler(db, { nowMs: () => baseMs })

  // 1. cron: idempotent per (routine_id, occurrence_iso) + skips if previous round still active
  const cronRoutine = scheduler.createRoutine({
    owner,
    kind: 'cron',
    title: 'Hourly Sync',
    scheduleExpr: '0 * * * *',
    nowMs: baseMs,
  })
  let cronCalls = 0
  const firstCron = await scheduler.runCronTick(owner, baseMs, {
    onTrigger: () => { cronCalls += 1 },
  })
  assert.equal(firstCron[0]?.executed, true)
  assert.equal(cronCalls, 1)

  const dupCron = await scheduler.runCronTick(owner, baseMs, {
    onTrigger: () => { cronCalls += 1 },
  })
  assert.equal(dupCron[0]?.executed, false)
  assert.equal(dupCron[0]?.skippedReason, 'duplicate_occurrence')

  // Overlap skip on next hour while previous round active
  const nextHourMs = baseMs + 3_600_000
  scheduler.markRoundActive(cronRoutine.routineId)
  const overlapCron = await scheduler.runCronTick(owner, nextHourMs, {
    onTrigger: () => { cronCalls += 1 },
  })
  assert.equal(overlapCron[0]?.executed, false)
  assert.equal(overlapCron[0]?.skippedReason, 'previous_round_active')
  scheduler.markRoundFinished(cronRoutine.routineId)
  assert.equal(cronCalls, 1)

  // 2. event trigger
  scheduler.createRoutine({
    owner,
    kind: 'event',
    title: 'Deploy Failure Watcher',
    match: { eventKind: 'ci.failed', textPattern: 'prod' },
    nowMs: baseMs,
  })
  const evMiss = await scheduler.dispatchEvent(owner, { kind: 'ci.failed', text: 'staging' }, baseMs)
  assert.equal(evMiss[0]?.executed, false)
  const evHit = await scheduler.dispatchEvent(owner, { kind: 'ci.failed', text: 'prod canary failed' }, baseMs)
  assert.equal(evHit[0]?.executed, true)

  // 3. watch_diff: zero LLM/token wake when unchanged, wakes on diff
  const diffRoutine = scheduler.createRoutine({
    owner,
    kind: 'watch_diff',
    title: 'OnCall Roster Diff',
    match: { wakeOnFirst: true },
    nowMs: baseMs,
  })
  let llmWakeCount = 0
  const snap1 = await scheduler.evaluateWatchDiff(diffRoutine.routineId, () => ({ oncall: 'alice', rev: 1 }), {
    nowMs: baseMs,
    onDiff: () => { llmWakeCount += 1 },
  })
  assert.equal(snap1.changed, true)
  assert.equal(snap1.woken, true)
  assert.equal(snap1.llmInvoked, true)
  assert.equal(llmWakeCount, 1)

  const snapUnchanged = await scheduler.evaluateWatchDiff(diffRoutine.routineId, () => ({ rev: 1, oncall: 'alice' }), {
    nowMs: baseMs + 60_000,
    onDiff: () => { llmWakeCount += 1 },
  })
  assert.equal(snapUnchanged.changed, false)
  assert.equal(snapUnchanged.woken, false)
  assert.equal(snapUnchanged.llmInvoked, false)
  assert.equal(llmWakeCount, 1)

  const snapChanged = await scheduler.evaluateWatchDiff(diffRoutine.routineId, () => ({ oncall: 'bob', rev: 2 }), {
    nowMs: baseMs + 120_000,
    onDiff: () => { llmWakeCount += 1 },
  })
  assert.equal(snapChanged.changed, true)
  assert.equal(snapChanged.woken, true)
  assert.equal(llmWakeCount, 2)

  // 4. sla_due: scans Watch + funnel_candidates.due_at with 3-step ladder (T-2h -> T -> T+24h)
  const dueAtMs = baseMs + 4 * 3_600_000
  store.funnel.upsertCandidate({
    id: 'cand_sla_1',
    owner,
    project: 'Core',
    tier: 'L2',
    sourceKind: 'recognized_card',
    stream: dm,
    anchor: null,
    entityKey: 'ent_sla_1',
    sender: peer,
    template: 'approval',
    title: '发布审批单',
    quote: '',
    reason: '待审批',
    confidence: 'high',
    urgency: 'today',
    dueAt: new Date(dueAtMs).toISOString(),
    evidence: [],
    occurredAt: new Date(baseMs).toISOString(),
    updatedAt: baseMs,
  })
  store.openLoops.upsertRecord({
    loopId: 'watch:watch_sla_1',
    owner,
    stream: dm,
    dedupeKey: `watch:watch_sla_1`,
    state: 'waiting_other',
    unifiedState: 'waiting_other',
    kind: 'watch',
    direction: 'waiting_on',
    title: 'Core · release-signoff',
    dueAt: dueAtMs,
    slaDueAt: dueAtMs,
    entityKey: 'ent_w_sla',
    project: 'Core',
    originSource: 'watches',
    originId: 'watch_sla_1',
    nowMs: baseMs,
  })

  const step1 = await scheduler.runSlaDueScan(owner, dueAtMs - 90 * 60_000) // T-1.5h -> T-2h soft
  assert.equal(step1.length, 2)
  assert.ok(step1.every(s => s.step === 'T-2h' && s.tone === 'soft' && s.emitted))

  const step1Dup = await scheduler.runSlaDueScan(owner, dueAtMs - 60 * 60_000)
  assert.ok(step1Dup.every(s => s.emitted === false))

  const step2 = await scheduler.runSlaDueScan(owner, dueAtMs + 10 * 60_000) // T standard
  assert.ok(step2.every(s => s.step === 'T' && s.tone === 'standard' && s.emitted))

  const step3 = await scheduler.runSlaDueScan(owner, dueAtMs + 25 * 3_600_000) // T+24h draft reminder
  assert.ok(step3.every(s => s.step === 'T+24h' && s.tone === 'draft_reminder' && s.emitted && Boolean(s.draftReminderText)))

  // 5. daily_checkin: hourly scan >=12h idle, skips busy / <24h checked / <7d failed, auto-parks at 14d, toolset restricted
  const checkinRoutine = scheduler.createRoutine({
    owner,
    kind: 'daily_checkin',
    title: 'Wait PR Check-in',
    nowMs: baseMs,
  })
  const busySkip = await scheduler.runDailyCheckinScan(owner, baseMs + CHECKIN_IDLE_THRESHOLD_MS + 1000, {
    forceScan: true,
    isBusy: true,
    items: [{ itemId: 'i1', routineId: checkinRoutine.routineId, title: 'PR #1', idleSinceMs: baseMs }],
  })
  assert.equal(busySkip[0]?.action, 'skipped')
  assert.equal(busySkip[0]?.reason, 'owner_busy')

  const recentCheckSkip = await scheduler.runDailyCheckinScan(owner, baseMs + CHECKIN_IDLE_THRESHOLD_MS + 1000, {
    forceScan: true,
    items: [{
      itemId: 'i2',
      title: 'PR #2',
      idleSinceMs: baseMs,
      lastCheckedAtMs: baseMs + CHECKIN_IDLE_THRESHOLD_MS - 3_600_000,
    }],
  })
  assert.equal(recentCheckSkip[0]?.reason, 'checked_within_24h')

  const recentFailSkip = await scheduler.runDailyCheckinScan(owner, baseMs + 2 * 86_400_000, {
    forceScan: true,
    items: [{
      itemId: 'i3',
      title: 'PR #3',
      idleSinceMs: baseMs,
      lastFailureAtMs: baseMs + 86_400_000,
    }],
  })
  assert.equal(recentFailSkip[0]?.reason, 'failed_within_7d')

  let capturedTools: readonly string[] = []
  const askRes = await scheduler.runDailyCheckinScan(owner, baseMs + CHECKIN_IDLE_THRESHOLD_MS + 5_000, {
    forceScan: true,
    items: [{ itemId: 'i4', title: 'PR #4', idleSinceMs: baseMs }],
    evaluateCheckin: ({ allowedTools }) => {
      capturedTools = allowedTools
      return { tool: 'ask_user', message: 'PR #4 已经静置超过 12 小时，需要我继续跟进吗？' }
    },
  })
  assert.deepEqual(capturedTools, DAILY_CHECKIN_ALLOWED_TOOLS)
  assert.equal(askRes[0]?.action, 'ask_user')

  const parkRes = await scheduler.runDailyCheckinScan(owner, baseMs + CHECKIN_AUTO_PARK_MS + 1_000, {
    forceScan: true,
    items: [{ itemId: checkinRoutine.routineId, routineId: checkinRoutine.routineId, title: 'Old Item', idleSinceMs: baseMs }],
  })
  assert.equal(parkRes[0]?.action, 'parked')
  assert.equal(scheduler.getRoutine(checkinRoutine.routineId)?.state, 'parked')

  // 6. Outbound follow-up sniffing -> 1-click white-box watch confirmation capsule (D2 rubric verdict)
  const sniff = detectOutboundFollowupIntent({
    chiefSpecId: chiefSpecId(owner),
    text: '方案我发给你了，明早麻烦确认下是否可以上线',
    target: dm,
    nowMs: baseMs,
    rubricVerdict: {
      kind: 'waiting_reply',
      quote: '明早麻烦确认下是否可以上线',
      proposedDueIso: new Date(baseMs + 12 * 3_600_000).toISOString(),
    },
  })
  assert.equal(sniff.detected, true)
  assert.equal(sniff.kind, 'waiting_reply')
  assert.ok(sniff.dueAt)
  assert.equal(sniff.capsule?.kind, 'watch_confirmation')
  const action = sniff.capsule?.confirmAction
  assert.equal(action?.endpoint, '/api/routines')
  assert.equal(action.payload.agentSpecId, chiefSpecId(owner))
  assert.deepEqual(action.payload.match, { stream: dm })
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

  // AI avatar marker (including 〔AI分身 · h1〕) is blocked by anti-ping-pong
  const markerSkip = judge.observeMessage({
    owner,
    stream: room,
    eventId: 'ev_marker',
    senderId: peer,
    text: '已同步发布单 〔AI分身 · h1〕',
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
  assert.equal(coordinator.listActiveCardsForConversation(owner, dm).length, 1)
  assert.ok(card2?.evidence.includes('ci:green'))

  // anti-ping-pong matches both 〔AI分身〕 and 〔AI分身 · h1〕 / 〔AI分身 · h2〕
  assert.equal(hasAiAvatarMarker('收到，已确认 〔AI分身〕'), true)
  assert.equal(hasAiAvatarMarker('收到，已确认 〔AI分身 · h1〕'), true)
  assert.equal(hasAiAvatarMarker('收到，已确认 〔AI分身 · h12〕'), true)
  assert.equal(stripAiAvatarMarker('收到，已确认 〔AI分身 · h1〕'), '收到，已确认')
  const h1Blocked = evaluateAntiPingPong({
    owner,
    stream: dm,
    messageId: msg('h1_echo'),
    authorKind: 'human',
    isSelf: false,
    text: '自动同步结果 〔AI分身 · h1〕',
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
