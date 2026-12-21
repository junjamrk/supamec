import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { feishuCardHandlers } from '../../packs/feishu/recognizers/card-handlers.ts'
import { LarkApproval } from '../../packs/feishu/adapters/lark-approval.ts'
import { larkApprovalKey } from '../../packs/feishu/adapters/keys.ts'
import { Capabilities, cloneCapabilityDescriptor } from '../capabilities.ts'
import { VirtualClock } from '../clock.ts'
import { FeishuReadConnector } from '../../packs/feishu/connectors/feishu/connector.ts'
import { registerFeishuDedupeHook } from '../../packs/feishu/connectors/feishu-cli/dedupe.ts'
import { extractBatchDigestEntries } from '../derive/card-router.ts'
import type { Change, Observation, Ref } from '../domain.ts'
import { HookBus } from '../hooks/bus.ts'
import { ensureMemoryV3Schema } from '../knowledge/claims-store.ts'
import { buildUnifiedBriefingAsync, UnifiedBriefingService } from '../notifications/briefings.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { handleOutboundRoute } from '../outbound/http.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import type { ChannelWriter } from '../../packs/types.ts'
import { PersonalAgent } from '../personal/agent.ts'
import { AmbientEngagement } from '../proactivity/ambient-engagement.ts'
import {
  AttentionEngine,
  isStrictP0Whitelisted,
} from '../proactivity/attention.ts'
import { DeferredAgencyCoordinator } from '../proactivity/deferred-agency.ts'
import { evaluateProactiveTrigger } from '../proactivity/engine.ts'
import { UnifiedLoopLedger as OpenLoopsEngine, STALE_SOURCE_REFUSAL_MS } from '../proactivity/unified-loops.ts'
import {
  DAILY_CHECKIN_ALLOWED_TOOLS,
  TriggerEngine,
} from '../proactivity/routines.ts'
import { SensorBus } from '../connectors/sensor-bus.ts'
import { SourceRunner } from '../connectors/source-runner.ts'
import { RetentionManager, upsertPresenceCurrent } from '../storage/retention.ts'
import { Store } from '../storage/store.ts'

const OWNER = 'owner-w2'
const PROJECT = 'proj-w2'
const STREAM_A: Ref = 'ref:feishu/t1/conversation/1001'
const STREAM_B: Ref = 'ref:feishu/t1/conversation/oc_1001'
const PEER: Ref = 'ref:feishu/t1/participant/peer1'
const SELF: Ref = 'ref:feishu/t1/participant/self1'

function withTempDir(run: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'aiu-w2-'))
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

        // No answer from the reading queue means waiting, even if the prose sounds conclusive.
        const primaryLoop = first.openLoops[0]!
        for (const text of ['收到', 'Thanks!', '好的我来处理', 'ping 一下进展', 'Completed']) {
          const pending = engine.applyThreadMessage({
            owner: OWNER, stream: STREAM_A, direction: 'out', text, msgTs: baseNow + 1_000, dedupeKey: primaryLoop.dedupeKey,
          })
          assert.equal(pending.classification, 'waiting')
          assert.deepEqual(pending.affectedLoops, [])
        }

        const ackRes = engine.applyThreadMessage({
          owner: OWNER,
          stream: STREAM_A,
          direction: 'out',
          text: '收到',
          msgTs: baseNow + 5_000,
          messageId: 'm2', answered: false, dedupeKey: primaryLoop.dedupeKey,
        })
        assert.equal(ackRes.classification, 'not_answered')
        assert.equal(engine.getLoop(primaryLoop.loopId)?.state, 'pending_me')

        const nudgeRes = engine.applyThreadMessage({
          owner: OWNER,
          stream: STREAM_A,
          direction: 'in',
          text: 'ping',
          msgTs: baseNow + 10_000,
          messageId: 'm3', answered: false, dedupeKey: primaryLoop.dedupeKey,
        })
        assert.equal(nudgeRes.classification, 'not_answered')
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

        // 4. Sending a promise only cancels preparatory work, even with a confirmed message receipt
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

        store.funnel.upsertCandidate({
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
        assert.equal(engine.getLoop(primaryLoop.loopId)?.state, 'pending_me')
        assert.equal(engine.getLoop(mrLoop.loopId)?.state, 'pending_me')
        assert.equal(engine.getLoop(bpmLoop.loopId)?.state, 'pending_me')
        assert.equal(engine.listActiveCards(OWNER, { stream: STREAM_A }).length, 1)
        assert.equal(store.funnel.listCandidates(OWNER, { state: 'open' }).length, 0)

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
        store.knowledgeJournal.insertDreamRun({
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
})
