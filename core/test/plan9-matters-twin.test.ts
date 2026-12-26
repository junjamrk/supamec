import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import type { Change, Ref } from '../domain.ts'
import type { IndependentReviewerPort } from '../contracts/plan-to-nine.ts'
import { Store } from '../storage/store.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutOfBandActionReviewer, listReviewAuditReceipts } from '../outbound/reviewer.ts'
import { OwnerRulesStore } from '../policy/owner-rules.ts'
import { AUTO_UNDO_WINDOW_MS } from '../policy/autonomy.ts'
import { sessionAllowed } from '../sessions/authority.ts'
import { belongs, deliveryDraft } from '../sessions/delivery.ts'
import { sessionDirectory } from '../sessions/providers.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { workPack } from '../../packs/work/index.ts'

const OWNER = 'owner-plan9'
const ref = (platform: string, tenant: string, kind: string, id: string): Ref =>
  `ref:${platform}/${tenant}/${kind}/${id}` as Ref

function openStore(t: { after(fn: () => void): void }): Store {
  const store = new Store(':memory:')
  t.after(() => store.close())
  return store
}

describe('Plan-to-Nine Track C/D/E Formal Invariants', () => {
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

  it('an automatic reply to a group asks when the source has not given the whole member list', async t => {
    const store = openStore(t)
    store.context.packRegistry.register(workPack)
    const clock = new VirtualClock(Date.parse('2026-12-24T07:00:00.000Z'))
    const now = clock.now().getTime()
    const me = ref('feishu', 'acme', 'participant', OWNER)
    const alice = ref('feishu', 'acme', 'participant', 'u-alice')
    const bob = ref('feishu', 'acme', 'participant', 'u-bob')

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
  })
})
