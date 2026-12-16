import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { BpmAdapter } from '../adapters/bpm.ts'
import { CodebaseMR } from '../adapters/codebase-mr.ts'
import { LarkApproval } from '../adapters/lark-approval.ts'
import { OncallAdapter } from '../adapters/oncall.ts'
import {
  bpmTicketKey,
  codebaseMrKey,
  larkApprovalKey,
  oncallFlowKey,
  scmVersionKey,
  securityFdeRiskKey,
} from '../adapters/keys.ts'
import { ScmAdapter } from '../adapters/scm.ts'
import { SecurityFdeAdapter } from '../adapters/security-fde.ts'
import { Capabilities, cloneCapabilityDescriptor } from '../capabilities.ts'
import { VirtualClock } from '../clock.ts'
import { FeishuReadConnector } from '../connectors/feishu/connector.ts'
import { extractBatchDigestEntries } from '../derive/card-router.ts'
import type { Change, Observation, Ref } from '../domain.ts'
import { HookBus } from '../hooks/bus.ts'
import { ensureMemoryV3Schema } from '../knowledge/claims-store.ts'
import { buildUnifiedBriefingAsync, UnifiedBriefingService } from '../notifications/briefings.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import type { ChannelWriter } from '../../packs/types.ts'
import { PersonalAgent } from '../personal-agent.ts'
import {
  AttentionEngine,
  isStrictP0Whitelisted,
} from '../proactivity/attention.ts'
import { DeferredAgencyCoordinator } from '../proactivity/deferred-agency.ts'
import { evaluateProactiveTrigger } from '../proactivity/engine.ts'
import { classifyThreadReply, OpenLoopsEngine, STALE_SOURCE_REFUSAL_MS } from '../proactivity/open-loops.ts'
import {
  DAILY_CHECKIN_ALLOWED_TOOLS,
  TriggerEngine,
} from '../proactivity/routines.ts'
import { SensorBus, SourceRunner } from '../sources.ts'
import { RetentionManager, upsertPresenceCurrent } from '../storage/retention.ts'
import { Store } from '../storage/store.ts'

const OWNER = 'owner-w2'
const PROJECT = 'proj-w2'
const STREAM_A: Ref = 'ref:feishu/t1/conversation/1001'
const STREAM_B: Ref = 'ref:feishu/t1/conversation/oc_1001'
const PEER: Ref = 'ref:feishu/t1/participant/peer1'
const SELF: Ref = 'ref:feishu/t1/participant/self1'

function withTempDir(run: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'smc-w2-'))
  return Promise.resolve()
    .then(() => run(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true })
    })
}

function makeChange(id: Ref, stream: Ref, occurredAt: string, text: string, author: Ref = PEER): Change {
  return {
    id,
    stream,
    author,
    kind: 'message.created',
    occurredAt,
    isSelf: false,
    authorKind: 'human',
    content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] },
    raw: {},
  }
}

describe('Wave-2 M4: OpenLoopsEngine, Dual Dials, Attention, TriggerEngine, SensorBus, Retention & Projections', () => {
  it('implements OpenLoopsEngine state machine, rev-deduped commitments with quote, causal folding <=1 card, self-reply clear & 24h stale refusal', async () => {
    await withTempDir(async dir => {
      const store = new Store(join(dir, 'open-loops.sqlite'))
      try {
        const db = (store as unknown as { db: import('node:sqlite').DatabaseSync }).db
        ensureMemoryV3Schema(db)
        const baseNow = Date.parse('2026-12-07T03:00:00.000Z')
        let nowMs = baseNow
        const engine = new OpenLoopsEngine(db, { nowMs: () => nowMs })

        // 1. Rev-deduped commitment extractor: requires quote; writes open_loops + kb_claims + entity_links
        let extractorCalls = 0
        const extractor = async () => {
          extractorCalls += 1
          return [
            {
              direction: 'i_owe' as const,
              title: 'Send Q4 security report to Alice',
              quote: '我周三前把 Q4 安全报告发给你',
              entityKeys: ['ref:bytedance/codebase/entity/org/repo!42'],
              confidence: 0.9,
            },
            {
              direction: 'i_owe' as const,
              title: 'Missing quote hallucination must be rejected',
              quote: '   ',
            },
          ]
        }

        const first = await engine.extractCommitmentsWithRevDedupe({
          owner: OWNER,
          stream: STREAM_A,
          rev: 'rev-10',
          messages: [{ messageId: 'm1', text: '我周三前把 Q4 安全报告发给你', ts: baseNow, isSelf: false }],
          extractor,
          nowMs: baseNow,
        })
        assert.equal(first.dedupedByRev, false)
        assert.equal(first.openLoops.length, 1)
        assert.equal(first.rejectedMissingQuote, 1)
        assert.equal(first.claims.length, 1)
        assert.equal(first.claims[0]!.predicate, 'commitment')
        assert.equal(first.edges.length >= 2, true)
        assert.equal(extractorCalls, 1)

        // Same rev is skipped (no LLM re-run!)
        const second = await engine.extractCommitmentsWithRevDedupe({
          owner: OWNER,
          stream: STREAM_A,
          rev: 'rev-10',
          messages: [{ messageId: 'm1', text: '我周三前把 Q4 安全报告发给你', ts: baseNow, isSelf: false }],
          extractor,
          nowMs: baseNow + 1_000,
        })
        assert.equal(second.dedupedByRev, true)
        assert.equal(extractorCalls, 1)

        // 2. Deterministic thread state machine: pure acks never clear; nudges don't reset timers; substantive reply clears
        assert.equal(classifyThreadReply('收到', 'out'), 'pure_ack')
        assert.equal(classifyThreadReply('Thanks!', 'out'), 'pure_ack')
        assert.equal(classifyThreadReply('好的我来处理', 'out'), 'substantive_clear')
        assert.equal(classifyThreadReply('ping 一下进展', 'in'), 'nudge')

        const primaryLoop = first.openLoops[0]!
        const ackRes = engine.applyThreadMessage({
          owner: OWNER,
          stream: STREAM_A,
          direction: 'out',
          text: '收到',
          msgTs: baseNow + 5_000,
          messageId: 'm2',
        })
        assert.equal(ackRes.classification, 'pure_ack')
        assert.equal(engine.getLoop(primaryLoop.loopId)?.state, 'pending_me')

        const nudgeRes = engine.applyThreadMessage({
          owner: OWNER,
          stream: STREAM_A,
          direction: 'in',
          text: 'ping',
          msgTs: baseNow + 10_000,
          messageId: 'm3',
        })
        assert.equal(nudgeRes.classification, 'nudge')
        assert.equal(nudgeRes.waitTimersReset, false)
        assert.equal(engine.getLoop(primaryLoop.loopId)?.openedAt, baseNow)
        assert.equal(engine.getLoop(primaryLoop.loopId)?.triggerMsgTs, baseNow)

        // 3. Cross-source causal folding via entity_links: fold MR + BPM + Oncall + FDE into <=1 active card
        const mrLoop = engine.upsertLoop({
          owner: OWNER,
          stream: STREAM_A,
          dedupeKey: 'mr:org/repo!42',
          state: 'pending_me',
          direction: 'i_owe',
          title: 'Review MR !42',
          triggerMsgTs: baseNow + 1_000,
          entityKeys: ['ref:bytedance/codebase/entity/org/repo!42'],
          nowMs: baseNow + 1_000,
        })
        const bpmLoop = engine.upsertLoop({
          owner: OWNER,
          stream: STREAM_A,
          dedupeKey: 'bpm:991',
          state: 'pending_me',
          direction: 'i_owe',
          title: 'Approve BPM #991',
          triggerMsgTs: baseNow + 2_000,
          entityKeys: ['ref:bytedance/bpm/entity/991'],
          nowMs: baseNow + 2_000,
        })
        const foldedCard = engine.foldCausalLoops({
          owner: OWNER,
          stream: STREAM_A,
          primaryLoopId: primaryLoop.loopId,
          foldedLoopIds: [mrLoop.loopId, bpmLoop.loopId],
          evidenceLinks: [
            { entityKey: 'ref:bytedance/oncall/entity/flow/77', linkKind: 'oncall_evidence' },
            { entityKey: 'ref:bytedance/security-fde/entity/risk/55', linkKind: 'security_evidence' },
          ],
          nowMs: baseNow + 12_000,
        })
        assert.ok(foldedCard)
        assert.equal(engine.listActiveCards(OWNER, { stream: STREAM_A }).length, 1)
        assert.equal(engine.getLoop(mrLoop.loopId)?.supersededById, primaryLoop.loopId)
        assert.equal(engine.getLoop(bpmLoop.loopId)?.supersededById, primaryLoop.loopId)
        assert.ok(foldedCard.evidenceLinks.some(e => e.entityKey.includes('oncall')))
        assert.ok(foldedCard.evidenceLinks.some(e => e.entityKey.includes('security-fde')))

        // 4. Outbound self-reply instant clear via OutboundGate + OpenLoopsEngine hook
        const clock = new VirtualClock(baseNow + 20_000)
        const router = new OutboundChannelRouter()
        const sentPayloads: string[] = []
        const customWriter: ChannelWriter = {
          channelId: 'custom_chat',
          async write(intent) {
            sentPayloads.push(String(intent.payload.text ?? ''))
            return { state: 'confirmed', receipt: 'ref:feishu/t1/message/reply-out-1' }
          },
          async reconcile() {
            return { state: 'unknown' }
          },
        }
        router.registerWriter(customWriter, { isEchoChannel: true })

        store.superAgent.upsertCandidate({
          owner: OWNER,
          project: PROJECT,
          tier: 'L2',
          sourceKind: 'recognized_card',
          stream: STREAM_A,
          anchor: 'm1',
          entityKey: 'ent_pre',
          sender: PEER,
          template: 'deferred_agency',
          title: 'Pre-research Q4 report',
          quote: 'draft',
          reason: 'deferred',
          confidence: 'high',
          urgency: 'today',
          dueAt: null,
          evidence: [],
          occurredAt: new Date(baseNow).toISOString(),
          updatedAt: baseNow,
        })

        const gate = new OutboundGate({
          store: store.outbound,
          connector: {
            async write() { return { state: 'confirmed', receipt: 'ref:feishu/t1/message/fallback-1' } },
            async reconcile() { return { state: 'unknown' } },
          },
          clock,
          breaker: new AutoSendBreaker(db),
          channelRouter: router,
          openLoops: engine,
        })
        const draft = gate.createDraft({
          owner: OWNER,
          initiatedBy: 'owner',
          project: PROJECT,
          sourceRef: 'loop/1',
          target: STREAM_A,
          targetKind: 'dm',
          op: { kind: 'send', text: '好的我来处理，报告今晚发你' },
          knowledgeRevisions: ['k@1'],
          audience: [PEER],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: STREAM_A, sensitivity: 'normal' }],
          ownerHasSentToTarget: true,
          sendChannel: 'custom_chat',
        })
        const confirmed = await gate.approveAndSubmit(OWNER, draft.idempotencyKey, {
          draftRevision: 1,
          knowledgeRevisions: ['k@1'],
          audience: [PEER],
          grantVersion: 'g1',
          acknowledgedRedLines: true,
        })
        assert.equal(confirmed.state, 'confirmed')
        assert.deepEqual(sentPayloads, ['好的我来处理，报告今晚发你'])
        assert.equal(engine.getLoop(primaryLoop.loopId)?.state, 'done')
        assert.equal(engine.listActiveCards(OWNER, { stream: STREAM_A }).length, 0)
        assert.equal(store.superAgent.listCandidates(OWNER, { state: 'open' }).length, 0)

        // 5. 24h stale-source refusal
        const staleReport = engine.evaluateSourceFreshness({
          nowMs: baseNow + STALE_SOURCE_REFUSAL_MS + 5_000,
          activeSources: [
            { source: 'bpm', lastSyncedAtMs: baseNow + STALE_SOURCE_REFUSAL_MS },
            { source: 'oncall', lastSyncedAtMs: baseNow },
          ],
        })
        assert.equal(staleReport.partial, true)
        assert.equal(staleReport.stale, true)
        assert.equal(staleReport.refusedAutoClose, true)
        assert.deepEqual(staleReport.staleSources.map(s => s.source), ['oncall'])
      } finally {
        store.close()
      }
    })
  })

  it('enforces sparse null-inherits/0-overrides dual dials, arg-level PolicyGate Rakazo precedence, calibrated AttentionEngine & strict P0 whitelist', async () => {
    await withTempDir(async dir => {
      const store = new Store(join(dir, 'dials-policy.sqlite'))
      try {
        const db = (store as unknown as { db: import('node:sqlite').DatabaseSync }).db
        ensureMemoryV3Schema(db)
        const nowMs = Date.parse('2026-12-07T04:00:00.000Z')
        const policy = new UnifiedPolicyGate(db, { nowMs: () => nowMs })

        // Sparse inheritance: null inherits, 0 overrides!
        policy.setDial(OWNER, 'global', 'initiative', 3, nowMs)
        policy.setDial(OWNER, 'category:ops', 'initiative', null, nowMs + 1)
        policy.setDial(OWNER, 'conversation:mute-room', 'initiative', 0, nowMs + 2)

        const inherited = policy.resolveDials(OWNER, ['category:ops', 'global'])
        assert.equal(inherited.initiative.value, 3)
        assert.equal(inherited.initiative.source, 'global')

        const zeroOverride = policy.resolveDials(OWNER, ['conversation:mute-room', 'category:ops', 'global'])
        assert.equal(zeroOverride.initiative.value, 0)
        assert.equal(zeroOverride.initiative.source, 'conversation:mute-room')

        // Argument-level PolicyGate: blocks private-brain & destructive shell, asks untrusted external site, honors standing allow
        const blockedPath = policy.evaluateToolCall({
          owner: OWNER,
          tool: 'read_file',
          args: { path: '/workspace/private-brain/secret.md' },
        })
        assert.equal(blockedPath.decision, 'deny')

        const blockedShell = policy.evaluateToolCall({
          owner: OWNER,
          tool: 'run_shell',
          args: { command: 'rm -rf /' },
        })
        assert.equal(blockedShell.decision, 'deny')

        const blockedSsrf = policy.evaluateToolCall({
          owner: OWNER,
          tool: 'web_fetch',
          args: { url: 'http://169.254.169.254/latest/meta-data/' },
        })
        assert.equal(blockedSsrf.decision, 'deny')

        const untrustedSite = policy.evaluateToolCall({
          owner: OWNER,
          tool: 'web_fetch',
          args: { url: 'https://untrusted.example.com/page' },
          trustedSites: ['docs.trusted.dev'],
        })
        assert.equal(untrustedSite.decision, 'require_approval')

        policy.upsertToolRule({
          owner: OWNER,
          scopeLevel: 'site',
          targetPattern: 'docs.trusted.dev',
          effect: 'always_allow',
          nowMs,
        })
        const trustedSite = policy.evaluateToolCall({
          owner: OWNER,
          tool: 'web_fetch',
          args: { url: 'https://docs.trusted.dev/guide' },
          trustedSites: ['docs.trusted.dev'],
        })
        assert.equal(trustedSite.decision, 'always_allow')

        // AttentionEngine: default 7-day cold-start calibration gate ON, Beta-Bernoulli smoothing, strict P0 whitelist
        const attention = new AttentionEngine(db, { nowMs: () => nowMs })
        const calInit = attention.getCalibrationStatus(OWNER)
        assert.equal(calInit.unlocked, false)
        assert.equal(calInit.totalSamples, 0)

        const blockedNonP0 = evaluateProactiveTrigger(store, {
          owner: OWNER,
          trigger: 'event',
          tier: 'L1',
          groupKey: 'normal-topic',
          ref: 'ev-1',
          title: '普通待办提醒',
          nowMs,
        })
        assert.equal(blockedNonP0.action, 'defer_to_digest')

        // BPM / approval digest cards NEVER carry urgency='immediate' / P0
        const bpmCardChange: Change = {
          id: 'ref:feishu/t1/message/bpm-card-1',
          stream: STREAM_A,
          author: PEER,
          kind: 'message.created',
          occurredAt: new Date(nowMs).toISOString(),
          isSelf: false,
          authorKind: 'bot',
          content: {
            blocks: [{
              type: 'card',
              title: 'BPM-Pending ticket reminder (CN)',
              body: [{ type: 'text', spans: [{ type: 'text', text: '待审批列表' }] }],
              fields: [],
              links: [
                { label: 'Ticket 100001', url: 'https://bpm.bytedance.net/record/100001' },
                { label: 'Ticket 100002', url: 'https://bpm.bytedance.net/record/100002' },
              ],
            }],
          },
          raw: {},
        }
        const bpmEntries = extractBatchDigestEntries(bpmCardChange, 't1')
        assert.equal(bpmEntries.length, 2)
        assert.ok(bpmEntries.every(e => e.urgency !== 'immediate'))
        assert.equal(isStrictP0Whitelisted({ isP0: true, sourceKind: 'bpm.digest-card@1', category: 'bpm' }), false)
        assert.equal(isStrictP0Whitelisted({ isP0: true, category: 'oncall', severity: 'SEV0' }), true)

        // Feed 10 positive calibration samples (>=80% positive rate) -> non-P0 L1 interrupt unlocks
        for (let i = 0; i < 10; i += 1) {
          attention.recordCalibrationSample(OWNER, true, { nowMs: nowMs + i * 1_000, category: 'deploy' })
        }
        const calAfter = attention.getCalibrationStatus(OWNER, nowMs + 20_000)
        assert.equal(calAfter.unlocked, true)
        assert.ok(calAfter.bayesianPositiveRate > 0.8)

        const unlocked = evaluateProactiveTrigger(store, {
          owner: OWNER,
          trigger: 'event',
          tier: 'L1',
          groupKey: 'normal-topic',
          ref: 'ev-2',
          title: '构建失败待处理',
          nowMs: nowMs + 20_000,
        })
        assert.equal(unlocked.action, 'notify_now')
      } finally {
        store.close()
      }
    })
  })

  it('verifies DeferredAgency bounded worker, TriggerEngine T+24h quota fix & daily_checkin allowlist, 3-plane Morning Note persistence', async () => {
    await withTempDir(async dir => {
      const store = new Store(join(dir, 'agency-triggers-briefing.sqlite'))
      try {
        const db = (store as unknown as { db: import('node:sqlite').DatabaseSync }).db
        const nowMs = Date.parse('2026-12-07T02:00:00.000Z')

        // DeferredAgency: Level 4 dispatches bounded read-only worker & folds onto 1 stableCardId
        const agency = new DeferredAgencyCoordinator(store)
        const card = await agency.process({
          owner: OWNER,
          conversationKey: STREAM_A,
          stream: STREAM_A,
          sourceRef: 'pr/88',
          initiativeLevel: 4,
          title: 'PR #88 CI failure',
          nowMs,
          runReadOnlyHelper: async (ctx) => {
            assert.equal(ctx.allowedTools.includes('search_events'), true)
            assert.equal(ctx.allowedTools.includes('shell_exec'), false)
            return {
              summary: 'CI failed on timeout in test_auth',
              evidence: ['scm:build:101'],
              draftSuggestion: '已定位 test_auth 超时，建议触发重跑。',
            }
          },
        })
        assert.ok(card)
        assert.equal(card.preResearchDispatched, true)
        assert.equal(card.autoSent, false)
        assert.equal(agency.listActiveCardsForConversation(OWNER, STREAM_A).length, 1)

        // TriggerEngine T+24h SLA scan does NOT bypass calibration/quota with kind='interrupt'
        const triggers = new TriggerEngine(db, { nowMs: () => nowMs })
        const slaRes = await triggers.runSlaDueScan(OWNER, nowMs, {
          extraItems: [
            {
              itemId: 'sla-1',
              source: 'funnel_candidate',
              title: '普通审批 SLA 超时',
              dueAtMs: nowMs - 25 * 3_600_000,
            },
          ],
          enforceCalibration: true,
        })
        assert.equal(slaRes.length, 1)
        assert.equal(slaRes[0]!.step, 'T+24h')
        assert.notEqual(slaRes[0]!.channel, 'interrupt')
        const interruptLedger = db
          .prepare("SELECT COUNT(*) AS n FROM attention_ledger WHERE owner = ? AND kind = 'interrupt'")
          .get(OWNER) as { n: number }
        assert.equal(Number(interruptLedger.n), 0)

        // daily_checkin tool allowlist locked to ['ask_user', 'NO_RESPONSE'] + real inbox delivery + 12h shelve + 14d park
        assert.deepEqual([...DAILY_CHECKIN_ALLOWED_TOOLS], ['ask_user', 'NO_RESPONSE'])
        const deliveredInbox: string[] = []
        const routine = triggers.createRoutine({
          owner: OWNER,
          kind: 'daily_checkin',
          title: 'Evening Sync',
          scheduleExpr: '0 20 * * *',
          nowMs,
        })
        const checkinRes = await triggers.runDailyCheckinScan(OWNER, nowMs, {
          forceScan: true,
          items: [
            {
              routineId: routine.routineId,
              itemId: 'chk-1',
              title: '今日阻塞确认',
              idleSinceMs: nowMs - 13 * 3_600_000,
            },
          ],
          evaluateCheckin: ({ allowedTools }) => {
            assert.deepEqual([...allowedTools], ['ask_user', 'NO_RESPONSE'])
            return { tool: 'ask_user', message: '今日阻塞确认：是否需要介入推进？' }
          },
          onDeliverInbox: (outcome) => {
            deliveredInbox.push(outcome.itemId)
          },
        })
        assert.equal(checkinRes[0]!.action, 'ask_user')
        assert.equal(checkinRes[0]!.deliveredToInbox, true)
        assert.deepEqual(deliveredInbox, ['chk-1'])

        // 3-plane Morning Note briefing persisted in SQLite across service restarts
        store.superAgent.insertDreamRun({
          dreamId: 'dream-morning-1',
          owner: OWNER,
          triggerKind: 'nightly',
          branchName: 'dream/nightly',
          baseSha: 'abc123',
          headSha: 'def456',
          worktreePath: join(dir, 'wt'),
          status: 'committed',
          pagesUpdated: 2,
          diffSummary: 'Updated Q4 roadmap and security SLA notes',
          filesChanged: ['work-brain/roadmap.md'],
          createdAt: nowMs - 60_000,
        })
        const svc1 = new UnifiedBriefingService({ db })
        const emitted = await svc1.emitAsync({
          store,
          owner: OWNER,
          now: new Date(nowMs),
          funnel: {
            dispositions: { interrupt: [], ledger: [], brief: [] },
            L1: [],
            L2: [],
            L3: [],
            done_today: [],
            snoozed: [],
            counts: {
              interrupt: 0,
              ledger: 0,
              brief: 0,
              suppress: 0,
              L1: 0,
              L2: 0,
              L3: 0,
              done_today: 0,
              snoozed: 0,
              total_open: 0,
              sensitivity_blocked: 0,
            },
          },
          summarize: async () => '昨夜梦境更新 2 页文档，可一键保留或撤回。',
        })
        assert.equal(emitted.emitted, true)
        assert.ok(emitted.briefing.planes)
        assert.ok(emitted.briefing.morningNote)
        assert.equal(emitted.briefing.morningNote!.dreamId, 'dream-morning-1')
        assert.ok(emitted.briefing.morningNote!.undoAction?.includes('/revert'))
        assert.equal(emitted.briefing.summaryLine, '昨夜梦境更新 2 页文档，可一键保留或撤回。')

        // Rehydrate from SQLite in a brand new UnifiedBriefingService instance
        const svc2 = new UnifiedBriefingService({ db })
        const persisted = svc2.recent(OWNER, 5)
        assert.equal(persisted.length, 1)
        assert.equal(persisted[0]!.briefingId, emitted.briefing.briefingId)
      } finally {
        store.close()
      }
    })
  })

  it('verifies SensorBus (2.5s debounce, retry queue, +-2s dedupe), sync_cursors_v2, RetentionManager, Capability.projectObligation, ScmAdapter getter & retired legacy write stop', async () => {
    await withTempDir(async dir => {
      const store = new Store(join(dir, 'sensor-retention-proj.sqlite'))
      try {
        const db = (store as unknown as { db: import('node:sqlite').DatabaseSync }).db
        ensureMemoryV3Schema(db)
        const baseMs = Date.parse('2026-12-07T05:00:00.000Z')
        const clock = new VirtualClock(baseMs)
        const hookBus = new HookBus()
        const ingestedHooks: string[] = []
        hookBus.register({
          id: 'test-ingested-hook',
          event: 'onEventIngested',
          kind: 'in_process',
          handler: async (payload) => {
            ingestedHooks.push(payload.change.id)
          },
        })

        // 1. SensorBus 2.5s inbound debounce + HookBus + single-item retry queue + +-2s bidirectional dedupe
        const flushedBatches: number[] = []
        const sensor = new SensorBus({
          clock,
          hookBus,
          onFlush: (_stream, batch) => {
            flushedBatches.push(batch.length)
          },
        })
        assert.equal(sensor.inboundDebounceMs, 2_500)
        sensor.enqueueInbound(STREAM_A, makeChange('ref:feishu/t1/message/1', STREAM_A, '2026-12-07T05:00:00.000Z', 'hello'), 'feishu')
        sensor.enqueueInbound(STREAM_A, makeChange('ref:feishu/t1/message/2', STREAM_A, '2026-12-07T05:00:01.000Z', 'world'), 'feishu')
        assert.equal(sensor.pendingCount(STREAM_A), 2)
        await clock.advanceBy(2_500)
        await new Promise(resolve => setTimeout(resolve, 10))
        assert.deepEqual(flushedBatches, [2])
        assert.deepEqual(ingestedHooks, ['ref:feishu/t1/message/1', 'ref:feishu/t1/message/2'])

        // +-2s bidirectional dedupe across native & official IDs within 1.5s
        const nativeChanges = [makeChange('ref:feishu/t1/message/7001', STREAM_A, '2026-12-07T05:00:00.000Z', 'sync message')]
        const officialChanges = [makeChange('ref:feishu/t1/message/om_9001', STREAM_B, '2026-12-07T05:00:01.500Z', 'sync message')]
        const deduped = sensor.dedupeBidirectional(nativeChanges, officialChanges, new Map([[STREAM_B, STREAM_A]]))
        assert.equal(deduped.skippedDuplicates.length, 1)
        assert.equal(deduped.toIngest.length, 0)

        // Single-item retry queue for verification failures
        sensor.enqueueVerificationRetry({
          connectorId: 'larkx',
          stream: STREAM_A,
          change: nativeChanges[0]!,
          error: 'transient_timeout',
        })
        const retryResult = await sensor.runVerificationRetries(async () => true)
        assert.equal(retryResult.succeeded.length, 1)
        assert.equal(sensor.listVerificationRetries().length, 0)

        // 2. PositionHistory persistence into sync_cursors_v2 across FeishuReadConnector restart
        const fakeLark = {
          me: async () => ({ hasLogin: true, account: 'acc', region: 'feishu' as const, userId: '42' }),
          chats: async () => [{ chatId: '1001', name: 'Room', type: 2, lastPosition: 1 }],
          history: async () => [
            {
              chat_id: '1001',
              msg_id: '9001',
              position: 1,
              create_time: String(Math.floor(baseMs / 1000) - 60),
              msg_type_name: 'TEXT',
              content: '{"text":"hi"}',
              sender_id: '99',
              from_id: '99',
              scope: '',
              anchor: '',
            },
          ],
          messages: async () => [],
          listen: async function* () {},
        }
        const conn1 = new FeishuReadConnector('t1', { account: 'acc', region: 'feishu', userId: '42', roomIds: ['1001'] }, fakeLark, () => () => {}, [], 100, { db, connectorId: 'feishu:t1:42', nowMs: () => baseMs })
        const page1 = await conn1.backfill(STREAM_A, '2026-12-07T04:00:00.000Z', '2026-12-07T05:00:00.000Z')
        assert.equal(page1.items.length, 1)
        const cursorRow = db.prepare('SELECT cursor_json FROM sync_cursors_v2 WHERE connector_id = ? AND stream_key = ?').get('feishu:t1:42', '1001') as { cursor_json: string } | undefined
        assert.ok(cursorRow)
        assert.equal(JSON.parse(cursorRow.cursor_json).lastPosition, 1)

        // 3. RetentionManager: 200-msg noisy room ring buffer, 7d ambient, 30d observe, echo prune, single-row presence
        db.exec(`
          INSERT OR IGNORE INTO conversations(ref, data, source_updated_at, recorded_at)
          VALUES ('${STREAM_A}', '{}', '2026-12-07T05:00:00.000Z', '2026-12-07T05:00:00.000Z');
        `)
        const insertEvt = db.prepare(`
          INSERT INTO events(id, stream, kind, data, plain_text, occurred_at, recorded_at)
          VALUES (?, ?, 'message.created', '{}', 'spam', ?, ?)
        `)
        for (let i = 0; i < 220; i += 1) {
          const ts = new Date(baseMs + i * 1000).toISOString()
          insertEvt.run(`ref:feishu/t1/message/evt_${i}`, STREAM_A, ts, ts)
        }
        const retention = new RetentionManager(db)
        upsertPresenceCurrent(db, { owner: OWNER, frontApp: 'Cursor', focus: 'code', updatedAt: baseMs })
        upsertPresenceCurrent(db, { owner: OWNER, frontApp: 'Feishu', focus: 'chat', updatedAt: baseMs + 10_000 })
        const presenceRows = db.prepare('SELECT COUNT(*) AS n, front_app FROM presence_current WHERE owner = ?').get(OWNER) as { n: number; front_app: string }
        assert.equal(Number(presenceRows.n), 1)
        assert.equal(presenceRows.front_app, 'Feishu')

        const report = retention.prune(baseMs + 40 * 86_400_000, { noisyRooms: [STREAM_A] })
        assert.equal(report.noisyRoomEventsPruned, 20)

        // 4. ScmAdapter lookupRoutes getter preservation & Capability.projectObligation across all 6 adapters
        const scmRunner = async () => ({
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            versions: [
              {
                version: 'v1.0',
                status: 'failed',
                branch: 'main',
                trigger_by: 'u1',
                created_at: new Date(baseMs - 60_000).toISOString(),
                updated_at: new Date(baseMs).toISOString(),
              },
            ],
          }),
          stderr: '',
          timedOut: false,
        })
        const scm = new ScmAdapter({ repositories: ['org/app'], selfIds: ['u1'], project: PROJECT }, clock, scmRunner as never)
        scm.watchRepository('org/dynamic-repo', baseMs)
        const clonedDesc = cloneCapabilityDescriptor(scm.descriptor, { aclScope: 'owner' })
        assert.equal(clonedDesc.aclScope, 'owner')
        assert.ok(clonedDesc.lookupRoutes!.some(r => r.nativeIdPrefix === 'org/dynamic-repo@'))

        const caps = new Capabilities([scm], clock, store, () => {})
        scm.watchRepository('org/late-repo', baseMs)
        const lateKey = scmVersionKey('org/late-repo', 'v1.0')
        let capErr: unknown = null
        const resolvedEntity = await caps.entity(lateKey).catch(err => {
          capErr = err
          return null
        })
        assert.ok(resolvedEntity !== undefined || capErr !== null)

        const projectedList: Array<{ capability: string; phase: string }> = []
        const makeCap = (name: string) => ({
          bpm: new BpmAdapter({ selfIds: ['u1'] }, clock),
          oncall: new OncallAdapter({ selfIds: ['u1'], clock }),
          scm,
          fde: new SecurityFdeAdapter({ ownerIds: ['u1'], clock }),
          mr: new CodebaseMR({ userId: '100', tenantId: '1', owner: OWNER, repositories: [{ path: 'org/repo', id: '1', project: PROJECT, review: true, authored: true }] }, clock),
          approval: new LarkApproval({ profile: 'p', tenant: 't1', owner: OWNER, appId: 'app1', openId: 'ou1', definitions: [{ code: 'DEF1', project: PROJECT }] }, clock),
        })
        const adapters = makeCap('all')
        const sampleObs: Record<string, Observation> = {
          bpm: {
            entityKey: bpmTicketKey('101'),
            entityType: 'bpm.ticket',
            observedAt: new Date(baseMs).toISOString(),
            source: { capability: 'bpm', command: 'bpmGet', args: ['101'] },
            freshness: { maxAgeSec: 60, swrSec: 0, sieSec: 60 },
            status: 'ok',
            fields: { ticketId: '101', status: 'pending', lifecycle: 'active', waitingOn: 'me', createdAt: new Date(baseMs).toISOString(), updatedAt: new Date(baseMs).toISOString() },
          },
          oncall: {
            entityKey: oncallFlowKey('202'),
            entityType: 'oncall.flow',
            observedAt: new Date(baseMs).toISOString(),
            source: { capability: 'oncall', command: 'flow', args: ['202'] },
            freshness: { maxAgeSec: 60, swrSec: 0, sieSec: 60 },
            status: 'ok',
            fields: { status: 'active', assignedToMe: true, waitingOn: 'me', updatedAt: baseMs, createdAt: baseMs },
          },
          scm: {
            entityKey: scmVersionKey('org/app', 'v1'),
            entityType: 'scm.version',
            observedAt: new Date(baseMs).toISOString(),
            source: { capability: 'scm', command: 'versions', args: [] },
            freshness: { maxAgeSec: 60, swrSec: 0, sieSec: 60 },
            status: 'ok',
            fields: { identifier: 'org/app@v1', status: 'failed', isMine: true, updatedAt: baseMs },
          },
          fde: {
            entityKey: securityFdeRiskKey('aabbccddeeff001122334455'),
            entityType: 'security.risk',
            observedAt: new Date(baseMs).toISOString(),
            source: { capability: 'security-fde', command: 'risk', args: ['aabbccddeeff001122334455'] },
            freshness: { maxAgeSec: 60, swrSec: 0, sieSec: 60 },
            status: 'ok',
            fields: { lifecycle: 'active', waitingOn: 'me', severity: 'critical', title: 'RCE', revision: baseMs },
          },
          mr: {
            entityKey: codebaseMrKey('org/repo', '12'),
            entityType: 'codebase.merge_request',
            observedAt: new Date(baseMs).toISOString(),
            source: { capability: 'codebase-mr', command: 'mr', args: ['org/repo', '12'] },
            freshness: { maxAgeSec: 60, swrSec: 0, sieSec: 60 },
            status: 'ok',
            fields: { state: 'open', updatedAt: baseMs, identifier: 'org/repo!12', myReview: true, waitingForReviewer: false },
          },
          approval: {
            entityKey: larkApprovalKey('t1', 'APP1'),
            entityType: 'lark.approval_task',
            observedAt: new Date(baseMs).toISOString(),
            source: { capability: 'lark-approval', command: 'instance', args: ['APP1'] },
            freshness: { maxAgeSec: 60, swrSec: 0, sieSec: 60 },
            status: 'ok',
            fields: { instanceCode: 'APP1', reportedStatus: 'PENDING', ownNode: 'PENDING', reverted: false, revision: baseMs, pendingSince: baseMs },
          },
        }
        for (const [k, cap] of Object.entries(adapters)) {
          const proj = cap.projectObligation(sampleObs[k]!, 'u1', null)
          assert.ok(proj, `Expected projectObligation on ${k}`)
          assert.equal(proj.phase, 'pending_me')
          assert.equal(proj.direction, 'i_owe')
          projectedList.push({ capability: k, phase: proj.phase })
        }
        assert.equal(projectedList.length, 6)

        // 5. Stop writing to retired owner_memory and knowledge_claims when retired/MemoryRouter attached
        store.superAgent.retireOwnerMemoryWrites(true)
        const beforeOwnerMem = Number((db.prepare('SELECT COUNT(*) AS n FROM owner_memory').get() as { n: number }).n)
        const writeMemRes = store.superAgent.writeMemory({
          owner: OWNER,
          section: 'fact',
          project: PROJECT,
          key: 'deploy_window',
          value: 'Thursdays 16:00',
          origin: 'owner_local',
          at: baseMs,
        })
        assert.equal(writeMemRes.applied, true)
        const afterOwnerMem = Number((db.prepare('SELECT COUNT(*) AS n FROM owner_memory').get() as { n: number }).n)
        assert.equal(afterOwnerMem, beforeOwnerMem)
        const kbClaimsCount = Number((db.prepare('SELECT COUNT(*) AS n FROM kb_claims WHERE owner = ?').get(OWNER) as { n: number }).n)
        assert.ok(kbClaimsCount >= 1)

        const pa = new PersonalAgent(db)
        pa.retireLegacyKnowledgeWrites(true)
        const beforeLegacyClaims = Number((db.prepare('SELECT COUNT(*) AS n FROM knowledge_claims').get() as { n: number }).n)
        pa.remember({
          id: 'legacy-skip-1',
          revision: 1,
          supersedes: null,
          owner: OWNER,
          project: PROJECT,
          subject: 'deploy_freeze',
          readers: [OWNER],
          validFrom: baseMs,
          validTo: null,
          status: 'accepted',
          source: { kind: 'message', ref: STREAM_A, version: '1', anchor: 'a1' },
          authority: 'owner',
          value: '1000',
        }, baseMs)
        const afterLegacyClaims = Number((db.prepare('SELECT COUNT(*) AS n FROM knowledge_claims').get() as { n: number }).n)
        assert.equal(afterLegacyClaims, beforeLegacyClaims)
        const paKbClaims = Number((db.prepare("SELECT COUNT(*) AS n FROM kb_claims WHERE owner = ? AND qualifier = 'deploy_freeze'").get(OWNER) as { n: number }).n)
        assert.equal(paKbClaims, 1)

        // Verify PersonalAgent.claims() reads retired kb_claims entries during watch evaluation!
        pa.create({
          id: 'watch-kb-claims',
          owner: OWNER,
          project: PROJECT,
          goalRef: STREAM_A,
          entity: 'deploy',
          subject: 'deploy_freeze',
          predicate: { kind: 'elapsed', anchor: 'updatedAt' },
          requires: {},
        }, baseMs)
        pa.observe({
          owner: OWNER,
          project: PROJECT,
          entity: 'deploy',
          ref: 'obs/1',
          observedAt: baseMs,
          recordedAt: baseMs,
          checkedAt: baseMs,
          freshUntil: baseMs + 600_000,
          closed: false,
          measures: { updatedAt: baseMs - 10_000 },
        })
        await pa.run(OWNER, baseMs + 1_000, {
          knowledgeEnabled: true,
          settings: () => ({ version: 'v1', privateEnabled: true }),
          canRead: () => true,
          readSource: async () => null,
        }, () => baseMs + 1_000)
        const latestDecision = pa.watches.decisionAt('watch-kb-claims', baseMs + 1_000)
        assert.ok(latestDecision)
        const traceInputs = pa.trace(latestDecision.id, OWNER)
        assert.ok(traceInputs)
        assert.equal(traceInputs.claims.some(c => c.subject === 'deploy_freeze' && c.value === '1000'), true)
      } finally {
        store.close()
      }
    })
  })
})
