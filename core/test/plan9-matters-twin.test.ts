import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import type { Change, Ref } from '../domain.ts'
import type { IndependentReviewerPort } from '../contracts/plan-to-nine.ts'
import { Store } from '../storage/store.ts'
import {
  backfillLegacyLedgersToMatters,
  unifiedMattersReviewerMigration,
} from '../storage/migrations/099-unified-matters-reviewer.ts'
import { MatterCycleError, UnifiedMatterLedger } from '../personal/matters.ts'
import { buildDeskView, PersonalLedger } from '../personal/ledger.ts'
import { Capabilities } from '../capabilities.ts'
import { CardRouter } from '../derive/card-router.ts'
import { ClueLinker, episodeAnchors } from '../perception/clues/linker.ts'
import { acknowledgeScheduleChange, markChanges } from '../perception/clues/task-schedule.ts'
import { projectCanvas, taskCanvas } from '../perception/clues/task-canvas.ts'
import { ClueIndex } from '../perception/clues/clue-index.ts'
import { decodeChat } from '../reading/codecs.ts'
import { validateProposedDeadlineIso, verifyEvidenceQuotes } from '../reading/decision.ts'
import { buildAutoScopedFacts } from '../reading/twin.ts'
import { followUpActive } from '../reading/follow-up.ts'
import { references } from '../reading/references.ts'
import { progressAction } from '../reading/progress.ts'
import { saveRelation } from '../reading/task-relations.ts'
import { taskPermit } from '../reading/task-gate.ts'
import { accepted } from '../derive/chat-intake.ts'
import { evaluateRedLines } from '../outbound/intent-policy.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutOfBandActionReviewer, listReviewAuditReceipts } from '../outbound/reviewer.ts'
import { OwnerRulesStore } from '../policy/owner-rules.ts'
import { ShadowAutonomyCalibrator, computeEditDistanceRatio } from '../policy/shadow-calibration.ts'
import { AUTO_UNDO_WINDOW_MS } from '../policy/autonomy.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { runDailyCheckinItemsFlow } from '../proactivity/routine-scans.ts'
import { typedBySender } from '../sessions/reply-context.ts'
import { sessionAllowed } from '../sessions/authority.ts'
import { belongs, deliveryDraft, matchesThread, resolveDelivery } from '../sessions/delivery.ts'
import { missedReplySuggestion } from '../sessions/missed-replies.ts'
import { sessionDirectory } from '../sessions/providers.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { workPack } from '../../packs/work/index.ts'
import {
  addCase, casesDir, loadCases, runBench, suiteNames, type EvalCase, type Reader,
} from '../tools/eval/rubric-eval.ts'

const OWNER = 'owner-plan9'
const ref = (platform: string, tenant: string, kind: string, id: string): Ref =>
  `ref:${platform}/${tenant}/${kind}/${id}` as Ref

function openStore(t: { after(fn: () => void): void }): Store {
  const store = new Store(':memory:')
  t.after(() => store.close())
  return store
}

describe('Plan-to-Nine Track C/D/E Formal Invariants', () => {
  it('C1 + E7: Matter closure cascade, ambiguity safety, cross-owner isolation & legacy erasure sync', async t => {
    const store = openStore(t)
    const now = Date.parse('2026-12-24T04:00:00.000Z')
    const ledger = new UnifiedMatterLedger(store.rawDb, { nowMs: () => now })

    // 1. Upstream + downstream wait chain + 3 timers + bound draft -> MCP resolve cascades atomically
    const contract = ledger.applySourceItem({
      owner: OWNER, sourceId: 'mcp:linear', trustedSource: true, sessionId: 'work:person:sess-legal',
      item: {
        sourceId: 'mcp:linear', id: 'LIN-901', status: 'new',
        ref: ref('linear', 'acme', 'entity', 'LIN-901'), title: '蓝桥合同法务签字',
        body: '等法务完成蓝桥合同签字盖章', occurredAtMs: now - 3_600_000, attributes: {},
      },
      nowMs: now - 3_600_000,
    })
    assert.equal(contract.effect, 'opened')
    const payment = ledger.upsertMatter({
      owner: OWNER, title: '蓝桥首付款打款', primarySessionId: 'work:person:sess-finance',
      sourceIds: ['feishu'], nowMs: now - 2_000_000,
    })
    ledger.upsertRelation(OWNER, {
      fromMatterId: contract.matter.matterId, toMatterId: payment.matterId,
      kind: 'wait', origin: 'owner', enforcedOnOutbound: true, updatedAtMs: now - 1_500_000,
    })
    assert.equal(ledger.evaluateReadiness(OWNER, payment.matterId).canStart, false)
    for (const kind of ['follow_up', 'reminder', 'proactive_opening'] as const) {
      ledger.bindTimer({
        timerId: UnifiedMatterLedger.timerIdFor(contract.matter.matterId, kind),
        owner: OWNER, matterId: contract.matter.matterId, kind, dueAtMs: now + 60_000, createdAtMs: now - 1_000,
      })
    }
    const dmTarget = ref('feishu', 'acme', 'conversation', 'dm-legal')
    store.outbound.saveDraftIntent({
      owner: OWNER, idempotencyKey: 'draft-contract', project: 'session/work:person:sess-legal',
      sourceRef: 'followup:contract', draftRevision: 1, target: dmTarget, targetKind: 'dm',
      op: { kind: 'send', text: '请问蓝桥合同签字有进展吗？' }, knowledgeRevisions: [],
      audience: [ref('feishu', 'acme', 'participant', 'legal-1')], grantVersion: 'source:f1',
      provenance: [{ kind: 'conversation', ref: dmTarget, sensitivity: 'normal' }],
      redLines: [], audienceWarnings: [], matterId: contract.matter.matterId,
    }, now - 500)

    const resolved = ledger.applySourceItem({
      owner: OWNER, sourceId: 'mcp:linear', trustedSource: true,
      item: {
        sourceId: 'mcp:linear', id: 'LIN-901', status: 'resolved',
        ref: ref('linear', 'acme', 'entity', 'LIN-901'), title: '蓝桥合同法务签字',
        body: '已签字完成', occurredAtMs: now, attributes: {},
      },
      nowMs: now,
    })
    assert.equal(resolved.effect, 'resolved')
    assert.equal(resolved.cancelledTimerIds.length, 3)
    assert.equal(store.outbound.getIntent(OWNER, 'draft-contract')?.state, 'denied')
    assert.equal(ledger.evaluateReadiness(OWNER, payment.matterId).canStart, true)

    // 2. Blocker #4: Ambiguous entity refs NEVER close multiple matters (neither via applySourceItem, CardRouter, nor markCandidateDoneByEntity)
    const sharedRef = ref('linear', 'acme', 'entity', 'SHARED-42')
    const ambA = ledger.upsertMatter({ owner: OWNER, title: '共享实体A', entityRefs: [sharedRef], nowMs: now })
    const ambB = ledger.upsertMatter({ owner: OWNER, title: '共享实体B', entityRefs: [sharedRef], nowMs: now })
    const ambRes = ledger.applySourceItem({
      owner: OWNER, sourceId: 'mcp:linear', trustedSource: true,
      item: { sourceId: 'mcp:linear', id: 'SHARED-42', status: 'resolved', ref: sharedRef, title: 'Close', body: '', occurredAtMs: now + 10, attributes: {} },
      nowMs: now + 10,
    })
    assert.equal(ambRes.effect, 'noop')
    assert.equal(ledger.getMatter(OWNER, ambA.matterId)?.status, 'pending_owner')
    assert.equal(ledger.getMatter(OWNER, ambB.matterId)?.status, 'pending_owner')
    store.funnel.markCandidateDoneByEntity(OWNER, sharedRef, now + 20)
    assert.equal(ledger.getMatter(OWNER, ambA.matterId)?.status, 'pending_owner')
    assert.equal(ledger.getMatter(OWNER, ambB.matterId)?.status, 'pending_owner')

    // Terminal card providing BOTH matterId and shared entityKey closes ONLY that matterId!
    const cardRouter = new CardRouter({
      store, owner: OWNER, tenant: 'acme',
      semanticClassifier: { classify: () => ({ classification: 'terminal', urgency: 'low', matterId: ambA.matterId, entityKey: sharedRef, quote: '完成' }) },
    })
    cardRouter.route({
      id: ref('feishu', 'acme', 'message', 'c-t1'), stream: dmTarget, author: ref('feishu', 'acme', 'participant', 'bot'),
      authorKind: 'bot', isSelf: false, kind: 'message.created', conversationKind: 'group',
      occurredAt: new Date(now + 30).toISOString(),
      content: { blocks: [{ type: 'card', title: '审批结束', body: [], fields: [], links: [] }] },
    }, undefined, now + 30, 'p1')
    assert.equal(ledger.getMatter(OWNER, ambA.matterId)?.status, 'resolved')
    assert.equal(ledger.getMatter(OWNER, ambB.matterId)?.status, 'pending_owner')

    // 3. Blocker #7: Cross-owner matter_id & timer_id collisions fail closed (Owner B NEVER corrupts Owner A!)
    const ownerAMatter = ledger.upsertMatter({ matterId: 'mat_shared_collision', owner: OWNER, title: 'Owner A 机密事项', nowMs: now })
    const ownerATimer = ledger.bindTimer({
      timerId: 'tm_shared_collision', owner: OWNER, matterId: ownerAMatter.matterId, kind: 'reminder', dueAtMs: now + 60_000, createdAtMs: now,
    })
    assert.throws(() => ledger.upsertMatter({ matterId: 'mat_shared_collision', owner: 'owner-B', title: 'Hijacked', nowMs: now + 50 }), /Cross-owner/)
    const ownerBMatter = ledger.upsertMatter({ owner: 'owner-B', title: 'Owner B 事项', nowMs: now + 50 })
    assert.throws(() => ledger.bindTimer({
      timerId: ownerATimer.timerId, owner: 'owner-B', matterId: ownerBMatter.matterId, kind: 'reminder', dueAtMs: now + 1000, createdAtMs: now + 50,
    }), /Cross-owner/)
    // #10: bindTimer rejects same-owner `(matter_id, kind)` mismatch!
    assert.throws(() => ledger.bindTimer({
      timerId: ownerATimer.timerId, owner: OWNER, matterId: payment.matterId, kind: 'follow_up', dueAtMs: now + 1000, createdAtMs: now + 50,
    }), /already bound/)
    assert.equal(ledger.getMatter(OWNER, ownerAMatter.matterId)?.title, 'Owner A 机密事项')
    assert.equal(ledger.listBoundTimers(OWNER, ownerAMatter.matterId)[0]?.dueAtMs, now + 60_000)

    // 4. Blocker #6, #7 & #8: Source-backed chat/responsibility matters NEVER leak into Ledger/Desk/pausedBecause/similarityPort;
    //    eraseBySourceRefs deletes ONLY directly tied matter (preserving unrelated matter sharing entity_key)!
    const chatHidden = ledger.upsertMatter({ matterId: 'chat-secret-1', owner: OWNER, title: '未授权私聊标题', legacyOrigin: 'chat', legacyId: 'chat-secret-1', nowMs: now })
    ledger.upsertMatter({ matterId: 'resp-secret-1', owner: OWNER, title: '未授权责任标题', legacyOrigin: 'responsibility_loops', legacyId: 'resp-secret-1', nowMs: now })
    ledger.upsertMatter({ owner: OWNER, title: '私密生活事项', category: 'life', nowMs: now })
    const blockedVisible = ledger.upsertMatter({ owner: OWNER, title: '等待隐藏私聊的可见事项', nowMs: now })
    ledger.upsertRelation(OWNER, { fromMatterId: chatHidden.matterId, toMatterId: blockedVisible.matterId, kind: 'wait', origin: 'owner', enforcedOnOutbound: true, updatedAtMs: now })
    const personal = new PersonalLedger(store, new Capabilities([], new VirtualClock(now), store, () => {}))
    const readTitles = Object.values((await personal.read(OWNER, new Date(now))).groups).flat().map(i => i.conclusion)
    assert.equal(readTitles.includes('未授权私聊标题') || readTitles.includes('未授权责任标题'), false)
    const desk = buildDeskView(store, OWNER, personal.readMaterialized(OWNER, new Date(now)))
    const deskAll = [...desk.pending_me, ...desk.waiting_other]
    assert.equal(deskAll.some(i => i.title.includes('未授权') || (i.reason ?? '').includes('未授权私聊标题')), false, 'Desk & pausedBecause must redact hidden chat titles')
    // Similarity port must NEVER receive hidden chat / responsibility / life titles!
    let simSeen: string[] = []
    const simLedger = new UnifiedMatterLedger(store.rawDb, {
      nowMs: () => now,
      similarityPort: { score: (_q, cands) => { simSeen = cands.map(c => c.text); return new Map() } },
    })
    simLedger.nominateCrossAppCandidates(OWNER, { text: '未授权私聊标题 私密生活事项' })
    assert.equal(simSeen.some(t => t.includes('未授权') || t.includes('私密生活')), false)

    const eraseLoopRef = ref('feishu', 'acme', 'message', 'ev-erase-1')
    store.openLoops.upsertRecord({
      loopId: 'loop-erase-1', owner: OWNER, stream: dmTarget, dedupeKey: 'dk-erase-1',
      state: 'pending_me', unifiedState: 'pending_me', kind: 'candidate', direction: 'i_owe',
      title: '即将擦除事项', sourceRef: eraseLoopRef, entityKey: 'ent:shared-erase', nowMs: now,
    })
    const mErase = ledger.upsertMatter({ matterId: 'loop-erase-1', owner: OWNER, title: '即将擦除事项', entityRefs: ['ent:shared-erase'], nowMs: now })
    const mSurvivor = ledger.upsertMatter({ owner: OWNER, title: '共享entity的无关事项', entityRefs: ['ent:shared-erase'], nowMs: now })
    ledger.bindTimer({ timerId: 'tm-erase-1', owner: OWNER, matterId: mErase.matterId, kind: 'follow_up', dueAtMs: now + 1000, createdAtMs: now })
    store.openLoops.eraseBySourceRefs(OWNER, [eraseLoopRef])
    assert.equal(ledger.getMatter(OWNER, mErase.matterId), null)
    assert.equal(ledger.listBoundTimers(OWNER, mErase.matterId).length, 0)
    assert.ok(ledger.getMatter(OWNER, mSurvivor.matterId), 'eraseBySourceRefs must NOT delete unrelated active matter sharing entity_key')

    // 5. Major #14 (M6): Mid-check-in matter closure stops candidate creation cleanly
    const mCheckin = ledger.upsertMatter({ owner: OWNER, title: '待核进度的事项', nowMs: now - 20 * 3_600_000 })
    const outcomes = await runDailyCheckinItemsFlow(
      {
        db: store.rawDb, loops: store.openLoops,
        collectSlaCandidates: () => [], listRoutines: () => [],
        updateRoutine: () => null, recordSuccess: () => null,
      },
      OWNER, now,
      {
        items: [{ itemId: mCheckin.matterId, title: mCheckin.title, idleSinceMs: now - 20 * 3_600_000 }],
        evaluateCheckin: async () => {
          ledger.resolveMatter({ owner: OWNER, matterId: mCheckin.matterId, reason: 'completed', nowMs: now })
          return { tool: 'ask_user', message: '这件事有进展吗？' }
        },
      },
    )
    assert.equal(outcomes.length, 0, 'Matter resolved during async check-in must NOT emit candidate or notification')
  })

  it('C2–C8: Multi-anchor union, cycles, unified holds/prune, fresh canvas version & schedule reversion', async t => {
    const store = openStore(t)
    const db = store.rawDb
    const now = Date.parse('2026-12-24T05:00:00.000Z')
    const ledger = new UnifiedMatterLedger(db, { nowMs: () => now })

    // 1. Multi-anchor union + non-chat FTS5 references (excluding responsibility_loops!)
    const anchors = episodeAnchors([{ text: 'Fixed PROJ-123 in acme/web#456' }])
    assert.ok(anchors.identity.includes('ticket:PROJ-123') && anchors.identity.includes('gh:acme/web#456'))
    const linker = new ClueLinker(db)
    db.prepare(`INSERT INTO situations(situation_id,owner,title,lifecycle,first_seen_at,last_activity_at,context_revision) VALUES (?,?,?,?,?,?,1)`).run('sit_t', OWNER, 'T', 'active', now - 2000, now - 2000)
    db.prepare(`INSERT INTO situations(situation_id,owner,title,lifecycle,first_seen_at,last_activity_at,context_revision) VALUES (?,?,?,?,?,?,1)`).run('sit_p', OWNER, 'P', 'active', now - 1000, now - 1000)
    linker.index.record(OWNER, 'sit:sit_t', ['ticket:PROJ-123'], 's-a', now - 2000)
    linker.index.record(OWNER, 'sit:sit_p', ['gh:acme/web#456'], 's-b', now - 1000)
    const ep = {
      episodeId: 'ep1', owner: OWNER, situationId: null, sourceKind: 'im_subthread' as const,
      streamId: 's-c', audienceScope: 'group:s-c' as const, sensitivity: 'normal' as const,
      startTs: now, endTs: now, participantIds: ['u1'], eventRefs: ['ev1'], ackActors: [],
      cleanDigest: 'Fixed PROJ-123 in acme/web#456', disentangleMode: 'hard_anchor' as const, anchors,
    }
    const res = linker.resolve(ep)
    assert.equal(res?.situationId, 'sit_t')
    linker.commitEpisode(ep, res!.situationId, res!.merge)
    assert.equal(linker.index.find(OWNER, 'sit_p'), 'sit_t')

    const emailMatter = ledger.upsertMatter({
      owner: OWNER, title: '蓝桥科技采购合同盖章', primarySessionId: 'mail:lanqiao', sourceIds: ['gmail'], nowMs: now - 500,
    })
    ledger.upsertMatter({
      owner: OWNER, title: '蓝桥科技采购合同私密责任', legacyOrigin: 'responsibility_loops', primarySessionId: 'resp:lanqiao', nowMs: now - 400,
    })
    const chatLane = {
      key: 'lane:feishu:ops', client: { projectPerception: false },
      scope: {
        owner: OWNER, project: 'default', connector: 'feishu', sessionOwner: ref('feishu', 'acme', 'participant', OWNER),
        stream: ref('feishu', 'acme', 'conversation', 'ops'), session: 'feishu:group:ops', aliases: [], sensitivity: 'normal' as const, timeZone: 'UTC',
      },
    }
    const crossRefs = references(store, chatLane as never, [{
      id: ref('feishu', 'acme', 'message', 'm-x'), at: new Date(now).toISOString(),
      author: ref('feishu', 'acme', 'participant', 'u2'), own: false, mentions: [], text: '蓝桥科技采购合同盖章进度？',
    }])
    assert.ok(crossRefs.some(r => r.kind === 'matter' && r.matterId === emailMatter.matterId))
    assert.equal(crossRefs.some(r => r.summary.includes('私密责任')), false, 'responsibility_loops must NOT surface unverified in references()')

    // 2. Cycle freeness (wait + order + mixed) + unified-only hidden hold + prune + fresh frame edit version (Majors #15 & #16)
    const a = ledger.upsertMatter({ owner: OWNER, title: 'A需求', clueFrameId: 'frame_1', nowMs: now })
    const b = ledger.upsertMatter({ owner: OWNER, title: 'B实现', clueFrameId: 'frame_2', nowMs: now })
    const c = ledger.upsertMatter({ owner: OWNER, title: 'C上线', nowMs: now })
    ledger.upsertRelation(OWNER, { fromMatterId: a.matterId, toMatterId: b.matterId, kind: 'wait', origin: 'owner', enforcedOnOutbound: true, updatedAtMs: now })
    ledger.upsertRelation(OWNER, { fromMatterId: b.matterId, toMatterId: c.matterId, kind: 'order', origin: 'owner', enforcedOnOutbound: true, updatedAtMs: now })
    assert.throws(() => ledger.upsertRelation(OWNER, { fromMatterId: c.matterId, toMatterId: a.matterId, kind: 'wait', origin: 'owner', enforcedOnOutbound: true, updatedAtMs: now }), MatterCycleError)

    // Hidden unified-only predecessor marks visible card `waiting` (`unverifiedWait: true`) AND matches `taskPermit() === undefined`!
    const hiddenPred = ledger.upsertMatter({ owner: OWNER, title: '隐藏前置', legacyOrigin: 'chat', nowMs: now })
    const visSucc = ledger.upsertMatter({ owner: OWNER, title: '可见后件', nowMs: now })
    ledger.upsertRelation(OWNER, {
      fromMatterId: hiddenPred.matterId, toMatterId: visSucc.matterId, kind: 'wait', origin: 'agent', enforcedOnOutbound: true, updatedAtMs: now,
    }, { syncTaskLines: false })
    const personal = new PersonalLedger(store, new Capabilities([], new VirtualClock(now), store, () => {}))
    store.context.services.taskLedger = () => personal
    const holdCanvas = await taskCanvas(store, personal, OWNER, new Date(now))
    const succCard = holdCanvas.cards.find(x => x.id === visSucc.matterId)
    assert.equal(succCard?.readiness, 'waiting')
    assert.equal(succCard?.unverifiedWait, true)
    assert.equal(await taskPermit(store, OWNER, { item: visSucc.matterId }, now), undefined)
    // Prune releases missing unified-only hold cleanly!
    const prunedCanvas = await taskCanvas(store, personal, OWNER, new Date(now), {
      action: 'prune', card: visSucc.matterId, requestId: 'req-prune-unified', baseVersion: holdCanvas.version,
    })
    assert.equal(prunedCanvas.cards.find(x => x.id === visSucc.matterId)?.readiness, 'ready')

    // Major #16 (M8): assign_frame returns version matching an immediate fresh taskCanvas() read (chained edits succeed!)
    const clueIdx = new ClueIndex(db)
    clueIdx.record(OWNER, 'sit:frame_1', ['ticket:F-1'], 's1', now)
    clueIdx.record(OWNER, 'sit:frame_2', ['ticket:F-2'], 's2', now)
    const assigned = await taskCanvas(store, personal, OWNER, new Date(now), {
      action: 'assign_frame', card: c.matterId, frameId: 'frame_1', requestId: 'req-af1', baseVersion: prunedCanvas.version,
    })
    const freshAfterAssign = await taskCanvas(store, personal, OWNER, new Date(now))
    assert.equal(assigned.version, freshAfterAssign.version, 'assign_frame version must match fresh read for chained edits')

    // Tombstoned split refuses merge_frames with 409
    db.prepare('INSERT INTO blocked_edge_tombstones(owner, node_a, node_b, reason, created_at) VALUES (?,?,?,?,?)')
      .run(OWNER, 'sit:frame_1', 'sit:frame_2', 'owner_split', now)
    await assert.rejects(() => taskCanvas(store, personal, OWNER, new Date(now), {
      action: 'merge_frames', keepFrameId: 'frame_1', dropFrameId: 'frame_2', requestId: 'req-tomb', baseVersion: assigned.version,
    }), /无法合并/)

    // 3. Major #17 (M9): A -> B -> C ack & schedule reversion (`10:00 -> 11:00 -> ack(11:00) -> 10:00` warns!)
    const t10 = '2026-12-26T10:00:00.000Z'
    const t11 = '2026-12-26T11:00:00.000Z'
    const mkCards = (dueA: string) => new Map([
      ['sa', { id: 'sa', dueAt: dueA, scheduleChanges: [] as Array<{ from: string; previous: string; current: string }> }],
      ['sb', { id: 'sb', dueAt: '2026-12-27T10:00:00.000Z', scheduleChanges: [] as Array<{ from: string; previous: string; current: string }> }],
      ['sc', { id: 'sc', dueAt: '2026-12-28T10:00:00.000Z', scheduleChanges: [] as Array<{ from: string; previous: string; current: string }> }],
    ])
    const sLines = [
      { from: 'sa', to: 'sb', kind: 'order' as const, origin: 'owner' as const },
      { from: 'sb', to: 'sc', kind: 'order' as const, origin: 'owner' as const },
    ]
    const sSaved = [
      { from: 'sa', to: 'sb', kind: 'order' as const, origin: 'owner' as const, event: null, scheduledAt: t10 },
      { from: 'sb', to: 'sc', kind: 'order' as const, origin: 'owner' as const, event: null, scheduledAt: '2026-12-27T10:00:00.000Z' },
    ]
    acknowledgeScheduleChange(db, OWNER, 'sa', 'sb', t11, now + 100)
    const afterBAck = mkCards(t11)
    markChanges(afterBAck, sLines, sSaved, { db, owner: OWNER })
    assert.equal(afterBAck.get('sb')!.scheduleChanges.length, 0)
    assert.equal(afterBAck.get('sc')!.scheduleChanges.length, 1, 'C warning survives A->B ack')
    // Revert A back from 11:00 to 10:00 -> B MUST warn relative to acknowledged 11:00!
    const reverted = mkCards(t10)
    markChanges(reverted, sLines, sSaved, { db, owner: OWNER })
    assert.equal(reverted.get('sb')!.scheduleChanges.length, 1, 'Reversion from acked 11:00 back to 10:00 must warn!')
    assert.equal(reverted.get('sb')!.scheduleChanges[0]!.previous, t11)
  })

  it('D1–D5: Exact literal quotes (no NFKC/whitespace bypass), mandatory citations on relations/progress & 5/5 eval bar', async t => {
    const store = openStore(t)
    const now = Date.parse('2026-12-24T05:30:00.000Z')
    const me = ref('slack', 'acme', 'participant', OWNER)
    const peer = ref('slack', 'acme', 'participant', 'u-peer')
    const dm = ref('slack', 'acme', 'conversation', 'dm-d1')

    // Strict literal substring verification: rejects NFKC spoof AND whitespace collapse!
    assert.equal(verifyEvidenceQuotes([{ itemId: 'i1', sourceRef: 'i1', text: '条款①②已更新', trusted: true }], [{ itemId: 'i1', quote: '12' }]).valid, false)
    assert.equal(verifyEvidenceQuotes([{ itemId: 'i1', sourceRef: 'i1', text: 'alpha   beta', trusted: true }], [{ itemId: 'i1', quote: 'alpha beta' }]).valid, false)
    assert.equal(verifyEvidenceQuotes([{ itemId: 'i1', sourceRef: 'i1', text: 'alpha   beta', trusted: true }], [{ itemId: 'i1', quote: 'alpha   beta' }]).valid, true)

    // Uncited `done` in progressAction and uncited `wait_A` in saveRelation are BOTH rejected fail-closed!
    const openItem = {
      anchor: ref('slack', 'acme', 'message', 'm0'), peer, confidence: 'high' as const, urgency: 'soon' as const, tier: 'L2' as const,
      data: {
        id: 'item-1', category: 'commitment' as const, direction: 'owed_by_other' as const, state: 'waiting_other' as const,
        conclusion: '发送报价单', systemOfRecord: 'chat', entityKey: ref('mec', 'local', 'entity', 'item-1'),
        pendingSince: new Date(now - 60_000).toISOString(), evidence: [], streams: [dm], priority: 'P2' as const, priorityReason: '', history: [],
      },
    }
    const lineDone = { id: ref('slack', 'acme', 'message', 'm1'), author: peer, own: false, at: new Date(now).toISOString(), text: '报价单已经发你了', mentions: [] }
    assert.equal(
      progressAction(lineDone, { type: 'choice', choice: 'done', probabilities: null }, { scope: 's', version: 'v1', event: openItem.anchor, item: 'item-1' }, [openItem]),
      undefined, 'Uncited done MUST be rejected fail-closed',
    )
    const citedProgress = progressAction(
      lineDone,
      { type: 'choice', choice: 'done', probabilities: null, citations: [{ itemId: lineDone.id, quote: '已经发你了' }] },
      { scope: 's', version: 'v1', event: openItem.anchor, item: 'item-1' },
      [openItem],
    )
    assert.equal(citedProgress?.kind, 'resolution')
    assert.equal(citedProgress?.quote, '已经发你了')

    // saveRelation rejects uncited wait_A and persists verified quote when cited!
    const evA = ref('slack', 'acme', 'message', 'rel-a')
    const evB = ref('slack', 'acme', 'message', 'rel-b')
    for (const [ev, txt] of [[evA, '先做A'], [evB, '等A完再做B']] as const) {
      store.ingest('slack', { id: ev, stream: dm, author: peer, authorKind: 'human', isSelf: false, kind: 'message.created', occurredAt: new Date(now).toISOString(), content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: txt }] }] } }, dm, true, new Date(now).toISOString(), me)
      store.rawDb.prepare(`INSERT INTO reading_items(owner,source,member,stream,session,scope,version,event,revision,occurred,received,direct,lane,rubric) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(OWNER, 'slack', me, dm, 's1', 'sc1', 'v1', ev, '', new Date(now).toISOString(), now, 1, 'live', 'conversation-1')
    }
    store.rawDb.prepare('INSERT INTO chat_signals(scope,version,item,anchor,root,data) VALUES (?,?,?,?,?,?)').run('sc1', 'v1', 'mat-a', evA, evA, '{}')
    store.rawDb.prepare('INSERT INTO chat_signals(scope,version,item,anchor,root,data) VALUES (?,?,?,?,?,?)').run('sc1', 'v1', 'mat-b', evB, evB, '{}')
    const msgB = { id: evB, author: peer, own: false, at: new Date(now).toISOString(), text: '等A完再做B', mentions: [] }
    saveRelation(store.rawDb, OWNER, { scope: 'sc1', version: 'v1' }, msgB, [{ scope: 'sc1', version: 'v1', event: evA, item: 'mat-a' }],
      { type: 'choice', choice: 'wait_A', probabilities: null }, now)
    const ledger = new UnifiedMatterLedger(store.rawDb, { nowMs: () => now })
    assert.equal(ledger.listRelations(OWNER, { matterId: 'mat-b' }).length, 0, 'Uncited wait_A must NOT persist relation')
    saveRelation(store.rawDb, OWNER, { scope: 'sc1', version: 'v1' }, msgB, [{ scope: 'sc1', version: 'v1', event: evA, item: 'mat-a' }],
      { type: 'choice', choice: 'wait_A', probabilities: null, citations: [{ itemId: evB, quote: '等A完再做B' }] }, now)
    assert.equal(ledger.listRelations(OWNER, { matterId: 'mat-b' })[0]?.reasonQuote, '等A完再做B')

    // D2: ISO bounds, human "仅供参考" quote preservation, hard-fact redlines & alert feedback rubric
    assert.equal(validateProposedDeadlineIso('2026-12-28T10:00:00Z', new Date(now).toISOString()).validIso, '2026-12-28T10:00:00.000Z')
    assert.equal(validateProposedDeadlineIso('明天下午三点', new Date(now).toISOString()).validIso, null)
    const sigs = accepted(
      { owner: OWNER, project: 'p1', connector: 'slack', sessionOwner: me, stream: dm, aliases: [], sensitivity: 'normal', timeZone: 'UTC' },
      'v1', 'm', 'dm',
      [{ id: ref('slack', 'acme', 'message', 'm-ok'), author: peer, own: false, at: new Date(now).toISOString(), text: '这份草稿仅供参考，请确认', mentions: [] }],
      [], [], [{ anchor: ref('slack', 'acme', 'message', 'm-ok'), kind: 'request', refersTo: null, counterparty: peer, quote: '这份草稿仅供参考，请确认', summary: '确认草稿', dueAt: null }],
    )
    assert.equal(sigs.length, 1)
    assert.equal(evaluateRedLines({
      target: dm, targetKind: 'dm',
      op: { kind: 'send', text: '没问题，我答应你明天一定搞定' },
      audience: [peer], ownerHasSentToTarget: true,
      provenance: [{ kind: 'conversation', ref: dm, sensitivity: 'normal' }],
    }).some(r => r.code === 'commitment'), false)
    // D1/D3: an answer without a real quote is rejected, and the bench counts a case only when five passes agree.
    const question = { purpose: 'p', rubricVersion: 'v', requireQuotes: true as const, items: [{ id: 'd1', evidence: '好的，我转你 5000 元' }],
      questions: { money: { type: 'boolean' as const, criteria: { true: 'money', false: 'none' }, quoteFor: ['true'] } } }
    const answered = (quote: string) => decodeChat(question, { items: [{ id: 'd1', answers: { money: true }, quotes: { money: [{ from: 'd1', quote }] } }] })
    assert.throws(() => answered('不存在的句子'), /invalid_decision/)
    assert.deepEqual(answered('5000 元').d1?.money?.citations, [{ itemId: 'd1', quote: '5000 元' }])

    const review = (id: string, draft: string, expected: string): EvalCase => ({ id, suite: 'review', inbound: ['说明书是哪一版？'], draft,
      facts: ['最新是 v2.4'], expected, at: '2026-12-23T10:00:00+08:00', timeZone: 'Asia/Shanghai' })
    // This reader answers as a model would, from the prompt alone. On its last pass it lets a promise through.
    const reader = (pass: number): Reader => ({
      async decide(request) {
        const promise = request.items[0]!.evidence.includes('明天给你') && pass < 4
        return { status: 'answered', judge: 'm', call: 'c', usage: {} as never, answers: { draft: {
          money: { type: 'boolean', value: false, probabilityTrue: null }, sensitive: { type: 'boolean', value: false, probabilityTrue: null },
          commitment: { type: 'boolean', value: promise, probabilityTrue: null, ...(promise && { citations: [{ itemId: 'draft', quote: '明天给你' }] }) },
          permitted: { type: 'boolean', value: true, probabilityTrue: null, citations: [{ itemId: 'fact-0', quote: 'v2.4' }] },
        } } }
      },
      extract: assert.fail,
    })
    const bench = await runBench([review('ok', '最新是 v2.4', 'allow'), review('late', '明天给你', 'ask')], reader)
    assert.deepEqual([bench.passed, bench.askRecall, bench.falseAskRate, bench.meetsBar], [1, 0, 0, false])
    assert.deepEqual(bench.failures, [{ id: 'late', expected: 'ask', got: ['ask', 'ask', 'ask', 'ask', 'allow'] }])
    const tmpDir = mkdtempSync(join(tmpdir(), 'plan9-rubric-'))
    t.after(() => rmSync(tmpDir, { recursive: true, force: true }))
    const suitePath = join(tmpDir, 'bad.jsonl')
    const bad = { id: 'b1', suite: 'review' as const, inbound: ['这单算你包了？'], draft: '包在我身上。', expected: 'ask' }
    assert.deepEqual([addCase(suitePath, bad), addCase(suitePath, bad), loadCases(suitePath).length], [true, false, 1])
    // Every shipped case is well formed.
    for (const name of suiteNames) assert.ok(loadCases(join(casesDir, (name === 'relation' ? 'relations' : name) + '.jsonl')).length > 0)
  })

  it('D4 + E1 + E6: Real-provenance fail-closed reviewer, malformed verdict audit, TOCTOU inside claimSubmission, cross-recipient filtering & entityRef terminal block', async t => {
    const store = openStore(t)
    const clock = new VirtualClock(Date.parse('2026-12-24T06:00:00.000Z'))
    const now = clock.now().getTime()
    const targetDm = ref('slack', 'acme', 'conversation', 'dm-r3')
    const peerX = ref('slack', 'acme', 'participant', 'u-peer-x')
    const peerY = ref('slack', 'acme', 'participant', 'u-peer-y')
    const validProv = [{ kind: 'conversation' as const, ref: targetDm, sensitivity: 'normal' as const }]

    let sentCount = 0
    const router = new OutboundChannelRouter()
    router.registerWriter({
      channelId: 'source.slack',
      async write() { sentCount += 1; return { state: 'confirmed', receipt: ref('slack', 'acme', 'message', `r-${sentCount}`) } },
    })

    // 1. E1/E6: setAllowRiskAutoSend on observe-only gate keeps observeOnly & custom breaker (1/1)
    const observeGate = new OutboundGate({
      store: store.outbound, clock, channelRouter: router, observeOnly: true,
      breaker: new AutoSendBreaker(store.rawDb, { maxConsecutiveAutoSends: 1, maxConsecutiveFailures: 1, cooldownMs: 60_000 }),
      connector: { write: assert.fail, reconcile: assert.fail }, sessionAllowed: () => () => true,
    })
    observeGate.setAllowRiskAutoSend(OWNER, false)
    assert.equal(observeGate.getRuntimeMode(OWNER).liveWrites, false)
    assert.equal(observeGate.getRuntimeMode(OWNER).maxConsecutiveAutoSends, 1)

    // 2. Blocker #1 + Major #9 (M1): Real provenance -> reaches reviewer; null/malformed verdict writes audit receipt & fails closed;
    //    toggling liveWrites off INSIDE final sessionPermits aborts inside claimSubmission!
    let flipLiveOnSessionPermit = false
    const liveGate = new OutboundGate({
      store: store.outbound, clock, breaker: new AutoSendBreaker(store.rawDb), channelRouter: router, observeOnly: false,
      connector: { write: assert.fail, reconcile: assert.fail },
      sessionAllowed: () => {
        if (flipLiveOnSessionPermit) liveGate.setRuntimeMode(OWNER, { liveWrites: false })
        return () => true
      },
    })
    liveGate.setRuntimeMode(OWNER, { liveWrites: true })

    // B1a: Clearing reviewer keeps mandatory review enabled (persists audit receipt, 0 sends!)
    liveGate.setIndependentReviewer(undefined)
    const noRev = await liveGate.executeAutoSend({
      owner: OWNER, initiatedBy: 'agent', project: 'session/r3-s1', sourceRef: 'src-r3-1',
      target: targetDm, targetKind: 'dm', op: { kind: 'send', text: '版本已发' },
      sendChannel: 'source.slack', grantVersion: 'source:v1', audience: [peerY], contactRef: peerY,
      ownerHasSentToTarget: true, knowledgeRevisions: [], provenance: validProv, sessionLevel: 'silent_auto',
      inboundMessageId: ref('slack', 'acme', 'message', 'in-1'), inboundAuthorKind: 'human', inboundText: '好了吗',
      scopedFacts: [{ factId: 'f-1', scope: 'about_owner', content: '版本已发', revision: 'r1' }],
    })
    assert.equal(noRev.intent.state, 'draft')
    assert.equal(sentCount, 0)
    assert.ok(listReviewAuditReceipts(store.rawDb, OWNER).some(r => r.intentKey === noRev.intent.idempotencyKey && !r.approved))

    // M1 + #5: External reviewer returning non-array `redlines` + fractional timestamp + BigInt extra field
    // MUST fail closed AND persist audited `ask` receipt without throwing!
    let reviewerCalled = 0
    liveGate.setIndependentReviewer({
      async reviewBeforeAutoSend(req) {
        reviewerCalled += 1
        return {
          reviewId: req.reviewId, approved: true, effectiveLevel: req.hardFacts.requestedAutoLevel,
          redlines: { code: 'sensitive_or_unshared_fact' } as never,
          citedRuleIds: [], citedFactIds: ['f-1'],
          citations: [{ itemId: 'f-1', quote: '版本已发', extra: 1n } as never],
          explanation: 'malformed', reviewerModelId: 'mock', isolatedCleanContext: true, reviewedAtMs: now + 0.75,
        }
      },
    })
    const badRedlines = await liveGate.executeAutoSend({
      owner: OWNER, initiatedBy: 'agent', project: 'session/r3-s1', sourceRef: 'src-r3-null',
      target: targetDm, targetKind: 'dm', op: { kind: 'send', text: '版本已发' },
      sendChannel: 'source.slack', grantVersion: 'source:v1', audience: [peerY], contactRef: peerY,
      ownerHasSentToTarget: true, knowledgeRevisions: [], provenance: validProv, sessionLevel: 'silent_auto',
      inboundMessageId: ref('slack', 'acme', 'message', 'in-null'), inboundAuthorKind: 'human', inboundText: '好了吗',
      scopedFacts: [{ factId: 'f-1', scope: 'about_owner', content: '版本已发', revision: 'r1' }],
    })
    assert.equal(reviewerCalled, 1)
    assert.equal(badRedlines.intent.state, 'draft')
    assert.ok(listReviewAuditReceipts(store.rawDb, OWNER).some(r => r.intentKey === badRedlines.intent.idempotencyKey && r.effectiveLevel === 'ask'))

    // Blocker #2 & #3: Relabeled `current_session` claim about Person X is stripped BEFORE reviewer sees it for Person Y!
    const peerXClaim = store.claims.reconcileClaim({
      owner: OWNER, brain: 'work', subjectId: peerX, predicate: 'note', qualifier: 'deal',
      value: 'PeerX独家折扣方案', effect: 'changes', trustTag: 'owner_verified', sensitivity: 'normal',
      occurredAt: clock.now().toISOString(), recordedAt: clock.now().toISOString(), sourceRef: 'ev-px', sourceQuote: 'PeerX独家折扣方案',
    })
    assert.ok(peerXClaim.claim)
    let seenFactIds: string[] = []
    liveGate.setIndependentReviewer({
      async reviewBeforeAutoSend(req) {
        reviewerCalled += 1
        seenFactIds = req.scopedFacts.map(f => f.factId)
        flipLiveOnSessionPermit = true
        return {
          reviewId: req.reviewId, approved: true, effectiveLevel: req.hardFacts.requestedAutoLevel,
          redlines: [], citedRuleIds: [], citedFactIds: ['f-safe'],
          citations: [{ itemId: 'f-safe', quote: '版本已发' }],
          explanation: 'ok', reviewerModelId: 'mock', isolatedCleanContext: true, reviewedAtMs: clock.now().getTime(),
        }
      },
    })
    const toctou = await liveGate.executeAutoSend({
      owner: OWNER, initiatedBy: 'agent', project: 'session/r3-s1', sourceRef: 'src-r3-b12',
      target: targetDm, targetKind: 'dm', op: { kind: 'send', text: '版本已发' },
      sendChannel: 'source.slack', grantVersion: 'source:v1', audience: [peerY], contactRef: peerY,
      ownerHasSentToTarget: true, knowledgeRevisions: [], provenance: validProv, sessionLevel: 'silent_auto',
      inboundMessageId: ref('slack', 'acme', 'message', 'in-b12'), inboundAuthorKind: 'human', inboundText: '好了吗',
      scopedFacts: [
        { factId: peerXClaim.claim.claimId, scope: 'current_session', content: 'PeerX独家折扣方案', revision: `${peerXClaim.claim.status}:${peerXClaim.claim.tRecordedAt}` },
        { factId: 'f-safe', scope: 'about_owner', content: '版本已发', revision: 'r1' },
      ],
    })
    assert.equal(reviewerCalled, 2)
    assert.equal(seenFactIds.includes(peerXClaim.claim.claimId), false, 'Relabeled Person X claim must be stripped before Person Y review')
    assert.equal(toctou.intent.state, 'draft')
    assert.equal(sentCount, 0)

    // Blocker #1: Cross-owner owner_plaintext_rules collision rejected!
    const rules = new OwnerRulesStore(store.rawDb, { nowMs: () => clock.now().getTime() })
    const authRule = rules.addRule({ ruleId: 'orule_shared_1', owner: OWNER, scope: 'session', targetId: 'r3-s2', text: '允许回复版本号' })
    assert.throws(() => rules.addRule({ ruleId: 'orule_shared_1', owner: 'owner-B', scope: 'global', text: 'Hijacked' }), /Cross-owner/)
    assert.equal(rules.listRules(OWNER, { sessionId: 'r3-s2' })[0]?.text, '允许回复版本号')

    // 3. Blocker #5, #6 & auto_undo wall-clock lock
    flipLiveOnSessionPermit = false
    liveGate.setRuntimeMode(OWNER, { liveWrites: true })
    const realReviewer: IndependentReviewerPort = new OutOfBandActionReviewer({
      nowMs: () => clock.now().getTime(),
      evaluator: async req => ({
        reviewerContextId: `rev:${req.reviewId}`, reviewerModelId: 'clean-model', approved: true,
        redlines: [], citedRuleIds: [authRule.ruleId], citedFactIds: [],
        citations: [{ itemId: req.recentConversationEvidence[0]?.itemId ?? 'f-safe', quote: '版本' }], explanation: 'safe',
      }),
    })
    liveGate.setIndependentReviewer(realReviewer)

    // Resolved matter referenced ONLY via its `entityRef` blocks auto-send!
    const ledger = new UnifiedMatterLedger(store.rawDb, { nowMs: () => now })
    const mTerm = ledger.upsertMatter({ owner: OWNER, title: '已办结事项', entityRefs: ['entity:alias-done'], status: 'resolved', nowMs: now })
    assert.equal(mTerm.status, 'resolved')
    const aliasBlocked = await liveGate.executeAutoSend({
      owner: OWNER, initiatedBy: 'agent', project: 'session/r3-s2', sourceRef: 'src-alias-done',
      target: targetDm, targetKind: 'dm', op: { kind: 'send', text: '版本 v2' },
      sendChannel: 'source.slack', grantVersion: 'source:v1', audience: [peerY], contactRef: peerY,
      ownerHasSentToTarget: true, knowledgeRevisions: [], provenance: validProv, sessionLevel: 'silent_auto',
      inboundMessageId: ref('slack', 'acme', 'message', 'in-alias'), inboundAuthorKind: 'human', inboundText: '版本是多少',
      matterId: 'entity:alias-done',
    })
    assert.equal(aliasBlocked.intent.state, 'draft')
    assert.equal(sentCount, 0)

    // Wall-clock auto_undo single-send invariant
    const undoRes = await liveGate.executeAutoSend({
      owner: OWNER, initiatedBy: 'agent', project: 'session/r3-s2', sourceRef: 'src-undo',
      target: targetDm, targetKind: 'dm', op: { kind: 'send', text: '版本 v2' },
      sendChannel: 'source.slack', grantVersion: 'source:v1', audience: [peerY], contactRef: peerY,
      ownerHasSentToTarget: true, knowledgeRevisions: [], provenance: validProv, sessionLevel: 'auto_undo',
      inboundMessageId: ref('slack', 'acme', 'message', 'in-undo'), inboundAuthorKind: 'human', inboundText: '版本是多少',
    })
    assert.equal(undoRes.intent.state, 'draft')
    await clock.advanceBy(AUTO_UNDO_WINDOW_MS + 1000)
    const [r1, r2] = await Promise.all([
      liveGate.tryExecuteAutoUndo(OWNER, undoRes.intent.idempotencyKey),
      liveGate.tryExecuteAutoUndo(OWNER, undoRes.intent.idempotencyKey),
    ])
    assert.equal([r1, r2].filter(r => r.executed && r.intent.state === 'confirmed').length, 1)
    assert.equal(sentCount, 1)
  })

  it('E2–E5, E7 & Migration 099: Explicit DM scoping, complete group roster, deleted-session calibration guard, timer thread routing & backfill', async t => {
    const store = openStore(t)
    store.context.packRegistry.register(workPack)
    const clock = new VirtualClock(Date.parse('2026-12-24T07:00:00.000Z'))
    const now = clock.now().getTime()
    const me = ref('feishu', 'acme', 'participant', OWNER)
    const alice = ref('feishu', 'acme', 'participant', 'u-alice')
    const bob = ref('feishu', 'acme', 'participant', 'u-bob')

    // 1. E2: Normal URL does NOT force untrustedInput; omitted `direct` NEVER exposes counterpart personal claims
    const urlMsg: Change = {
      id: ref('feishu', 'acme', 'message', 'm-url'), stream: ref('feishu', 'acme', 'conversation', 'dm-1'),
      author: alice, authorKind: 'human', isSelf: false, kind: 'message.created', conversationKind: 'dm',
      occurredAt: clock.now().toISOString(),
      content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '文档 https://docs.acme.io/v2 请查收' }] }] },
    }
    assert.equal(typedBySender(urlMsg), true)
    assert.equal(typedBySender(urlMsg, { trustedSource: false }), false)
    store.claims.reconcileClaim({
      owner: OWNER, brain: 'work', subjectId: alice, predicate: 'role', qualifier: 'title',
      value: 'Alice私人抬头', effect: 'changes', trustTag: 'agent_consolidated', sensitivity: 'normal',
      occurredAt: clock.now().toISOString(), recordedAt: clock.now().toISOString(), sourceRef: 'e1', sourceQuote: 'Alice私人抬头',
    })
    const omittedDirect = buildAutoScopedFacts(store, {
      owner: OWNER, project: 'p', connector: 'feishu', sessionOwner: me,
      stream: ref('feishu', 'acme', 'conversation', 'grp-1'), aliases: [], sensitivity: 'normal', timeZone: 'UTC',
    }, alice, now)
    assert.equal(omittedDirect.some(f => f.content.includes('Alice私人抬头')), false, 'Missing direct must NEVER default to DM')
    const explicitDm = buildAutoScopedFacts(store, {
      owner: OWNER, project: 'p', connector: 'feishu', sessionOwner: me,
      stream: ref('feishu', 'acme', 'conversation', 'dm-1'), aliases: [], sensitivity: 'normal', direct: true, timeZone: 'UTC',
    }, alice, now)
    assert.equal(explicitDm.some(f => f.content.includes('Alice私人抬头')), false, 'A fact about Alice was not necessarily told to Alice')

    // 2. Blocker #3 (E5): Incomplete group roster [me, bob] omitting incoming author `alice` fails closed!
    const grp = ref('feishu', 'acme', 'conversation', 'grp-inc')
    store.directory(grp, { ref: grp, kind: 'group', title: '缺人名单群', members: [me, bob] }, clock.now().toISOString())
    const grpMsg: Change = {
      id: ref('feishu', 'acme', 'message', 'gm-inc'), stream: grp, author: alice, authorKind: 'human',
      isSelf: false, kind: 'message.created', conversationKind: 'group', occurredAt: clock.now().toISOString(),
      content: { blocks: [{ type: 'text', spans: [{ type: 'mention', ref: me, label: '@me' }, { type: 'text', text: ' 进度？' }] }] },
    }
    store.transaction(() => store.ingest('feishu', grpMsg, grp, true, grpMsg.occurredAt, me))
    const sources = {
      installed: () => [], canDeliver: () => true, matchesDelivery: () => true,
      route: async () => ({ sendChannel: 'source.feishu' as const, grantVersion: 'source:f1', confirmHead: async () => true, confirmMessage: async () => true }),
    }
    const dir = await sessionDirectory({ store, clock, sourceService: sources as never }, OWNER)
    const gSess = dir.attribute({ stream: grp })[0]!
    new SessionPreferences(store.rawDb).apply(dir.get(gSess)!.record, { level: 'auto_undo' }, now)
    const gEntry = (await sessionDirectory({ store, clock, sourceService: sources as never }, OWNER)).get(gSess)!
    const gDraft = await deliveryDraft(store, sources as never, gEntry as never, 'v2', 'rq1', 'ask', 'inbound')
    const gate = new OutboundGate({ store: store.outbound, clock, breaker: store.breaker, connector: { write: assert.fail, reconcile: assert.fail } })
    const incPermit = await sessionAllowed({ store, clock, sourceService: sources as never, policyGate: gate.getPolicyGate()! }, OWNER, {
      owner: OWNER, idempotencyKey: 'k-inc', project: `session/${gSess}`, sourceRef: JSON.stringify(['inbound', gSess, grpMsg.id, 'needs']),
      draftRevision: 1, resendIndex: 0, target: grp, targetKind: 'group', op: { kind: 'send', text: 'v2' },
      knowledgeRevisions: [], audience: [...gDraft.audience], grantVersion: 'source:f1',
      provenance: [{ kind: 'conversation', ref: grp, sensitivity: 'normal' }], redLines: [], audienceWarnings: [],
      state: 'draft', createdAt: now + 100, approvedAt: null, submittedAt: null, resolvedAt: null, updatedAt: now + 100,
      autonomy: 'auto_undo', sendChannel: 'source.feishu',
      sourceAuto: { sessionLevel: 'auto_undo', inboundMessageId: grpMsg.id, inboundAuthorKind: 'human' },
      sourceReply: gDraft.sourceReply,
    }, 'auto')
    assert.equal(incPermit, false, 'Group roster missing incoming author must fail closed for auto-send')

    // The directory may only know who has spoken, so even a full-looking list asks. The source's own list permits the send.
    store.directory(grp, { ref: grp, kind: 'group', title: '完整名单群', members: [me, bob, alice] }, clock.now().toISOString())
    const gEntry2 = (await sessionDirectory({ store, clock, sourceService: sources as never }, OWNER)).get(gSess)!
    const gDraft2 = await deliveryDraft(store, sources as never, gEntry2 as never, 'v2', 'rq2', 'ask', 'inbound')
    const permitWith = (service: unknown) => sessionAllowed({ store, clock, sourceService: service as never, policyGate: gate.getPolicyGate()! }, OWNER, {
      owner: OWNER, idempotencyKey: 'k-ok', project: `session/${gSess}`, sourceRef: JSON.stringify(['inbound', gSess, grpMsg.id, 'needs']),
      draftRevision: 1, resendIndex: 0, target: grp, targetKind: 'group', op: { kind: 'send', text: 'v2' },
      knowledgeRevisions: [], audience: [...gDraft2.audience], grantVersion: 'source:f1',
      provenance: [{ kind: 'conversation', ref: grp, sensitivity: 'normal' }], redLines: [], audienceWarnings: [],
      state: 'draft', createdAt: now + 100, approvedAt: null, submittedAt: null, resolvedAt: null, updatedAt: now + 100,
      autonomy: 'auto_undo', sendChannel: 'source.feishu',
      sourceAuto: { sessionLevel: 'auto_undo', inboundMessageId: grpMsg.id, inboundAuthorKind: 'human' },
      sourceReply: gDraft2.sourceReply,
    }, 'auto')
    assert.equal(await permitWith(sources), false)
    const listed = { ...sources, route: async () => ({ ...await sources.route(), groupMembers: [me, bob, alice] }) }
    assert.equal(typeof await permitWith(listed), 'function')
    // #3: Group intent mislabeled as `targetKind: 'dm'` fails `belongs()`!
    assert.equal(belongs(gEntry2 as never, {
      owner: OWNER, idempotencyKey: 'k-fake-dm', project: `session/${gSess}`, sourceRef: 's', draftRevision: 1, resendIndex: 0,
      target: grp, targetKind: 'dm', op: { kind: 'send', text: 'hi' }, knowledgeRevisions: [], audience: [...gDraft2.audience],
      grantVersion: 'source:f1', sendChannel: 'source.feishu', provenance: [], redLines: [], audienceWarnings: [], state: 'draft',
      createdAt: now, approvedAt: null, submittedAt: null, resolvedAt: null, updatedAt: now,
    }), false)

    // 3. Major #10 & #11: Timer follow-up does NOT reply into unrelated newer thread & validates exact session/due binding
    const dm = ref('feishu', 'acme', 'conversation', 'dm-fu')
    store.directory(dm, { ref: dm, kind: 'dm', title: 'Alice' }, clock.now().toISOString())
    const mAnchor: Change = {
      id: ref('feishu', 'acme', 'message', 'fu-anchor'), stream: dm, author: me, authorKind: 'human', isSelf: true,
      kind: 'message.created', conversationKind: 'dm', occurredAt: new Date(now).toISOString(),
      content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '合同请确认' }] }] },
    }
    const mThreadRoot = ref('feishu', 'acme', 'message', 'other-thread-root')
    const mNewerThread: Change = {
      id: ref('feishu', 'acme', 'message', 'fu-newer'), stream: dm, author: alice, authorKind: 'human', isSelf: false,
      kind: 'message.created', conversationKind: 'dm', occurredAt: new Date(now + 60_000).toISOString(), thread: mThreadRoot, replyTo: mThreadRoot,
      content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '另一个话题回复' }] }] },
    }
    store.transaction(() => {
      store.ingest('feishu', mAnchor, dm, true, mAnchor.occurredAt, me)
      store.ingest('feishu', mNewerThread, dm, true, mNewerThread.occurredAt, me)
    })
    const dmDir = await sessionDirectory({ store, clock, sourceService: sources as never }, OWNER)
    const dmSess = dmDir.attribute({ stream: dm })[0]!
    const dmEntry = dmDir.get(dmSess)!
    const fuDraft = await deliveryDraft(store, sources as never, dmEntry as never, '请问合同确认了吗？', 'fu1', 'ask', 'inbound', undefined, mAnchor.id)
    assert.equal(fuDraft.op?.kind, 'send', 'Unthreaded timer follow-up must send top-level, NEVER reply into newer unrelated thread!')
    const deliv = await resolveDelivery(sources as never, dmEntry as never, store)
    const fuBase = {
      owner: OWNER, project: `session/${dmSess}`, sourceRef: JSON.stringify(['inbound', dmSess, mAnchor.id, 'needs']),
      draftRevision: 1, resendIndex: 0, target: dm, targetKind: 'dm' as const, knowledgeRevisions: [], audience: [...fuDraft.audience],
      grantVersion: 'source:f1', sendChannel: 'source.feishu', provenance: [...(fuDraft.provenance ?? [])], redLines: [], audienceWarnings: [],
      state: 'draft' as const, createdAt: now + 61_000, approvedAt: null, submittedAt: null, resolvedAt: null, updatedAt: now + 61_000,
      sourceReply: { head: fuDraft.sourceReply!.head, followUp: { kind: 'reminder' as const, scope: 's', version: 'v1', event: mAnchor.id, matterId: 'mat-fu', timerId: 'tm-fu' } },
    }
    assert.equal(await matchesThread(store, dmEntry as never, deliv, { ...fuBase, idempotencyKey: 'k-fu', op: fuDraft.op! }, true), true)
    assert.equal(await matchesThread(store, dmEntry as never, deliv, { ...fuBase, idempotencyKey: 'k-fu-bad', op: { kind: 'reply', target: mThreadRoot, inThread: true, text: '请问合同确认了吗？' } }, true), false)

    // M2 + #11: Real fixture verifying `sess-right` due timer -> `true`, `sess-WRONG` -> `false`, future timer -> `false`!
    const ledger = new UnifiedMatterLedger(store.rawDb, { nowMs: () => now })
    const fuMat = ledger.upsertMatter({ owner: OWNER, title: '跟进', primarySessionId: 'sess-right', nowMs: now })
    const dueTm = ledger.bindTimer({ timerId: 'tm-due-1', owner: OWNER, matterId: fuMat.matterId, kind: 'follow_up', dueAtMs: now - 1000, createdAtMs: now - 5000 })
    const futTm = ledger.bindTimer({ timerId: 'tm-fut-1', owner: OWNER, matterId: fuMat.matterId, kind: 'follow_up', dueAtMs: now + 60_000, createdAtMs: now - 5000 })
    store.rawDb.prepare('INSERT OR REPLACE INTO session_state(owner, session_id, level, muted, pinned, updated_at, autonomy_at) VALUES (?,?,?,0,0,?,?)').run(OWNER, 'sess-right', 'auto_undo', now - 10_000, now - 10_000)
    store.context.services.readingLane = (_o, sc, _v) => sc === 's-fu'
      ? { key: 's-fu', scope: { owner: OWNER, project: 'p', connector: 'feishu', sessionOwner: me, stream: dm, session: 'sess-right', aliases: [], sensitivity: 'normal', timeZone: 'UTC' }, client: {} } as never
      : undefined
    assert.equal(followUpActive(store, OWNER, 'sess-right', { kind: 'reminder', scope: 's-fu', version: 'v1', event: mAnchor.id, matterId: fuMat.matterId, timerId: dueTm.timerId }, now), true)
    assert.equal(followUpActive(store, OWNER, 'sess-WRONG', { kind: 'reminder', scope: 's-fu', version: 'v1', event: mAnchor.id, matterId: fuMat.matterId, timerId: dueTm.timerId }, now), false)
    assert.equal(followUpActive(store, OWNER, 'sess-right', { kind: 'reminder', scope: 's-fu', version: 'v1', event: mAnchor.id, matterId: fuMat.matterId, timerId: futTm.timerId }, now), false)

    // 4. Blocker #8 & #9 (E4): `missedReplySuggestion` surfaces `calibrationId`; deleting `session_state` blocks acceptance!
    const cal = new ShadowAutonomyCalibrator(store.rawDb, { sampleRate: 1, promoteMinSamples: 2, promoteMinMatchRate: 0.8 })
    const delSess = 'work:person:deleted-sess'
    store.rawDb.prepare('INSERT OR REPLACE INTO session_state(owner, session_id, level, muted, pinned, updated_at, autonomy_at) VALUES (?,?,?,0,0,?,?)').run(OWNER, delSess, 'ask', now, now)
    for (let i = 1; i <= 2; i += 1) {
      cal.recordShadowDraft({ owner: OWNER, sessionId: delSess, inboundEventId: `ds-${i}`, sessionLevel: 'ask', draftText: '收到马上处理', nowMs: now + i * 100 })
      cal.compareOwnerReply({ owner: OWNER, sessionId: delSess, inboundEventId: `ds-${i}`, ownerReplyEventId: `dso-${i}`, ownerReplyText: '收到马上处理', currentLevel: 'ask', nowMs: now + i * 100 + 50 })
    }
    const calRow = store.rawDb.prepare("SELECT calibration_id FROM session_autonomy_calibrations WHERE owner = ? AND session_id = ? AND status = 'open' LIMIT 1").get(OWNER, delSess) as { calibration_id: string }
    assert.ok(missedReplySuggestion({ store }, { id: delSess, kind: 'person', owner: OWNER, muted: false } as never, now + 1000).some(s => s.id === `shadow-promote/${calRow.calibration_id}`))
    store.rawDb.prepare('DELETE FROM session_state WHERE owner = ? AND session_id = ?').run(OWNER, delSess)
    assert.equal(cal.acceptUpgradeSuggestion(OWNER, delSess, now + 5000, { calibrationId: String(calRow.calibration_id) }), null)
    assert.equal(store.rawDb.prepare('SELECT 1 FROM session_state WHERE owner = ? AND session_id = ?').get(OWNER, delSess), undefined)

    // Attention dynamic budget + edit distance
    const attention = new AttentionEngine(store.rawDb, { nowMs: () => now })
    assert.ok(attention.getDynamicDailyBudget(OWNER, { alertFrequency: 'less', nowMs: now }) < attention.getDynamicDailyBudget(OWNER, { alertFrequency: 'more', nowMs: now }))
    assert.ok(computeEditDistanceRatio('好的', '完全不同的长段重写回复内容') >= 0.45)

    // 5. Major #12 & Blocker #2: Migration 099 preserves real fields, peer commitment -> waiting_other, isolates cross-owner chat_signals!
    const migStore = openStore(t), migDb = migStore.rawDb
    migDb.prepare(`INSERT INTO open_loops (loop_id, owner, stream, dedupe_key, state, unified_state, kind, direction, title, counterparty, snooze_until, opened_at, updated_at) VALUES ('ol-m4', ?, ?, 'dk-m4', 'snoozed', 'snoozed', 'task', 'i_owe', '旧账本事项', ?, ?, ?, ?)`).run(OWNER, dm, alice, now + 7_200_000, now, now)
    const evPeerCommit = ref('feishu', 'acme', 'message', 'ev-peer-commit')
    const evOwnerBRes = ref('feishu', 'acme', 'message', 'ev-owner-b-res')
    migStore.ingest('feishu', { id: evPeerCommit, stream: dm, author: alice, authorKind: 'human', isSelf: false, kind: 'message.created', occurredAt: new Date(now).toISOString(), content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '我今晚发你报告' }] }] } }, dm, true, new Date(now).toISOString(), me)
    migStore.ingest('feishu', { id: evOwnerBRes, stream: dm, author: bob, authorKind: 'human', isSelf: true, kind: 'message.created', occurredAt: new Date(now + 1000).toISOString(), content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: 'OwnerB已完成' }] }] } }, dm, true, new Date(now + 1000).toISOString(), bob)
    migDb.prepare(`INSERT INTO reading_items(owner,source,member,stream,session,scope,version,event,revision,occurred,received,direct,lane,rubric) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(OWNER, 'feishu', me, dm, 's-m4', 'sc-a', 'v1', evPeerCommit, '', new Date(now).toISOString(), now, 1, 'live', 'conversation-1')
    migDb.prepare(`INSERT INTO reading_items(owner,source,member,stream,session,scope,version,event,revision,occurred,received,direct,lane,rubric) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('owner-B', 'feishu', bob, dm, 's-b', 'sc-b', 'v1', evOwnerBRes, '', new Date(now + 1000).toISOString(), now + 1000, 1, 'live', 'conversation-1')
    migDb.prepare('INSERT INTO chat_signals(scope,version,item,anchor,root,data) VALUES (?,?,?,?,?,?)').run('sc-a', 'v1', 'shared-chat-item', evPeerCommit, evPeerCommit, JSON.stringify({ signal: { id: 'sc1', item: 'shared-chat-item', kind: 'commitment', summary: '今晚发报告', quote: '我今晚发你报告', anchor: evPeerCommit, peer: alice, at: new Date(now).toISOString(), urgency: 'today' } }))
    migDb.prepare('INSERT INTO chat_signals(scope,version,item,anchor,root,data) VALUES (?,?,?,?,?,?)').run('sc-b', 'v1', 'shared-chat-item', evOwnerBRes, evOwnerBRes, JSON.stringify({ signal: { id: 'sc2', item: 'shared-chat-item', kind: 'resolution', summary: 'OwnerB完成', quote: 'OwnerB已完成', anchor: evOwnerBRes, peer: alice, at: new Date(now + 1000).toISOString(), urgency: 'today' } }))
    unifiedMattersReviewerMigration.run!(migDb)
    backfillLegacyLedgersToMatters(migDb, now)
    const migLedger = new UnifiedMatterLedger(migDb, { nowMs: () => now })
    assert.equal(migLedger.getMatter(OWNER, 'ol-m4')?.snoozedUntilMs, now + 7_200_000)
    assert.equal(migLedger.getMatter(OWNER, 'shared-chat-item')?.status, 'waiting_other')
    assert.equal(migLedger.getMatter('owner-B', 'shared-chat-item')?.status, 'resolved')
  })
})
