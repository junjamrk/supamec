import { ClaimEvidence } from '../perception/graph/claim-evidence.ts'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { formatRef } from '../domain.ts'
import {
  ClaimsStore,
  formatClaimProvenanceFootnote,
} from '../knowledge/claims-store.ts'
import { applyAceDeltas } from '../knowledge/curator/curator-pipeline.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { formatConflictingClaimsBlock, retrieveClaimsAndConflicts } from '../knowledge/memory/conflicts.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { Store } from '../storage/store.ts'

const OWNER = 'owner-m31'

function setupStore(t: { after: (fn: () => void) => void }, prefix = 'm31-claims-'): Store {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'super.sqlite'))
  t.after(() => store.close())
  return store
}

describe('Phase 3 M3.1: Dual-Temporal topic_key Reconciliation & 14d Tombstones', () => {
  it('retains evidence scope, source trust and validity time in the canonical store', (t) => {
    const claims = new ClaimsStore(setupStore(t).rawDb)
    const graph = new ClaimEvidence(claims)
    const now = Date.parse('2026-12-09T04:00:00.000Z')
    const result = graph.reconcile({
      owner: OWNER, brain: 'work', situationId: 'sit_1', subjectId: 'svc:gateway', predicate: 'decision',
      topicKey: 'timeout_threshold', value: '3000ms', trustTag: 'sor_authoritative', audienceScope: 'repo:gateway',
      occurredAtMs: now, sourceRef: 'repo:gateway/config.yaml', sourceQuote: 'timeout: 3000ms', confidence: 0.9,
    })
    const saved = claims.getClaim(OWNER, result.claim!.claimId)!
    assert.equal(saved.qualifier, 'timeout_threshold')
    assert.equal(saved.trustTag, 'repo_declared')
    assert.equal(saved.tValidFrom, new Date(now).toISOString())
    const [evidence] = graph.queryClaims({ owner: OWNER, situationIds: ['sit_1'] })
    assert.equal(evidence?.audienceScope, 'repo:gateway')
    assert.equal(evidence?.trustTag, 'sor_authoritative')
    assert.equal(evidence?.confidence, 0.9)
    assert.deepEqual(graph.queryClaims({ owner: 'other', situationIds: ['sit_1'] }), [])
  })

  it('2. Tier 1 supersession closes t_valid_to, sets superseded, and attaches provenance footnote metadata', (t) => {
    const store = setupStore(t)
    const t1 = Date.parse('2026-12-09T02:00:00.000Z')
    const t2 = Date.parse('2026-12-09T05:00:00.000Z')
    let now = t1
    const claims = new ClaimsStore(store.rawDb, () => now)

    const c1 = claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:checkout',
      predicate: 'decision',
      qualifier: 'timeout_threshold',
      value: '3000ms',
      trustTag: 'repo_declared',
      sensitivity: 'normal',
      occurredAt: new Date(t1).toISOString(),
      recordedAt: new Date(t1).toISOString(),
      sourceRef: 'doc:rfc-v1',
    })
    assert.equal(c1.action, 'ADD')

    now = t2
    const c2 = claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:checkout',
      predicate: 'decision',
      qualifier: 'timeout_threshold',
      value: '8000ms',
      trustTag: 'repo_declared',
      sensitivity: 'normal',
      occurredAt: new Date(t2).toISOString(),
      recordedAt: new Date(t2).toISOString(),
      sourceRef: 'doc:rfc-v2',
    })
    assert.equal(c2.action, 'SUPERSEDE')
    assert.deepEqual(c2.supersededIds, [c1.claim!.claimId])
    assert.equal(c2.claim?.supersedesId, c1.claim!.claimId)
    assert.equal(c2.claim?.status, 'active')
    assert.equal(c2.claim?.tValidTo, null)

    const oldRow = claims.getClaim(OWNER, c1.claim!.claimId)!
    assert.equal(oldRow.status, 'superseded')
    assert.equal(oldRow.tValidTo, new Date(t2).toISOString())
    assert.equal(oldRow.provenance?.previousValue, '3000ms')
    assert.equal(oldRow.provenance?.replacedByValue, '8000ms')

    const expectedFootnote = formatClaimProvenanceFootnote({
      previousValue: '3000ms',
      supersededAt: new Date(t2).toISOString(),
      replacedByValue: '8000ms',
    })
    assert.equal(expectedFootnote, `[历史演进: 原值 3000ms 已于 ${new Date(t2).toISOString()} 更新为 8000ms]`)
    assert.equal(c2.provenance?.footnote, expectedFootnote)
    assert.equal(c2.claim?.provenance?.footnote, expectedFootnote)

    const active = claims.queryActiveClaims({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:checkout',
      predicate: 'decision',
    })
    assert.equal(active.length, 1)
    assert.equal(active[0]?.value, '8000ms')
    assert.equal(active[0]?.provenance?.previousValue, '3000ms')
    assert.equal(active[0]?.provenance?.supersededAt, new Date(t2).toISOString())
    assert.equal(active[0]?.provenance?.replacedByValue, '8000ms')
    assert.equal(active[0]?.provenance?.footnote, expectedFootnote)

    // Point-in-time validAtIso before T2 still resolves to 3000ms
    const atT1 = claims.queryClaims({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:checkout',
      predicate: 'decision',
      validAtIso: new Date(t1 + 60_000).toISOString(),
    })
    assert.equal(atT1.length, 1)
    assert.equal(atT1[0]?.value, '3000ms')
  })

  it('3. Tier 2 unordered peer cross-source contradictions transition to contested & surface [CONFLICTING_CLAIMS]', (t) => {
    const store = setupStore(t, 'm31-contested-')
    const tSame = Date.parse('2026-12-09T06:00:00.000Z')
    const claims = new ClaimsStore(store.rawDb, () => tSame)

    const peerA = claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:billing',
      predicate: 'decision',
      qualifier: 'rollout_window',
      value: 'Canary 2 hours',
      trustTag: 'repo_declared',
      sensitivity: 'normal',
      occurredAt: new Date(tSame).toISOString(),
      recordedAt: new Date(tSame).toISOString(),
      sourceRef: 'chat:group_infra',
    })
    assert.equal(peerA.action, 'ADD')

    // Unordered peer cross-source claim at same tValidFrom from different sourceRef
    const peerB = claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:billing',
      predicate: 'decision',
      qualifier: 'rollout_window',
      value: 'Canary 24 hours',
      trustTag: 'repo_declared',
      sensitivity: 'normal',
      occurredAt: new Date(tSame).toISOString(),
      recordedAt: new Date(tSame).toISOString(),
      sourceRef: 'doc:release-policy',
    })
    assert.equal(peerB.action, 'CONTEST')
    assert.equal(peerB.contestedIds.length, 2)
    assert.equal(claims.getClaim(OWNER, peerA.claim!.claimId)?.status, 'contested')
    assert.equal(claims.getClaim(OWNER, peerB.claim!.claimId)?.status, 'contested')

    // Lower-trust claim contradicting repo_declared also contests rather than overwriting
    const lowSlotA = claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:auth',
      predicate: 'policy_sla',
      qualifier: 'token_ttl',
      value: '15m',
      trustTag: 'repo_declared',
      sensitivity: 'normal',
      occurredAt: new Date(tSame).toISOString(),
      recordedAt: new Date(tSame).toISOString(),
      sourceRef: 'repo:auth-config',
    })
    const lowSlotB = claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:auth',
      predicate: 'policy_sla',
      qualifier: 'token_ttl',
      value: '60m',
      trustTag: 'agent_dreamed',
      sensitivity: 'normal',
      occurredAt: new Date(tSame + 60_000).toISOString(),
      recordedAt: new Date(tSame + 60_000).toISOString(),
      sourceRef: 'chat:casual_guess',
    })
    assert.equal(lowSlotB.action, 'CONTEST')
    assert.equal(claims.getClaim(OWNER, lowSlotA.claim!.claimId)?.status, 'contested')

    // Retrieval surfaces [CONFLICTING_CLAIMS] side-by-side
    const { claimHits, conflicts } = retrieveClaimsAndConflicts({
      claimsStore: claims,
      db: store.rawDb,
      getClaimReliabilities: () => new Map(),
      owner: OWNER,
      query: 'svc:billing rollout_window canary',
      queryTokens: ['svc:billing', 'rollout_window', 'canary'],
      brainsQueried: ['work'],
      candidateSubjects: new Set(['svc:billing']),
      claimStatus: 'open',
      maxSensitivity: 'normal',
      isExternal: false,
      allowedTags: null,
    })
    assert.equal(claimHits.length, 2)
    assert.ok(conflicts.length >= 1)
    const block = formatConflictingClaimsBlock(conflicts)
    assert.ok(block.includes('[CONFLICTING_CLAIMS]'))
    assert.ok(block.includes('Canary 2 hours'))
    assert.ok(block.includes('Canary 24 hours'))
  })

  it('4. Tier 3 owner_verified dominance preserves 0 contradictions against ambient inference', async (t) => {
    const store = setupStore(t)
    const now = Date.parse('2026-12-09T07:00:00.000Z')
    const openLoops = new UnifiedLoopLedger(store.rawDb, { nowMs: () => now })
    const attentionEngine = new AttentionEngine(store.rawDb, { nowMs: () => now })
    const claims = new ClaimsStore(store.rawDb, () => now)

    const bridge = new PerceptionBridge({
      db: store.rawDb,
      owner: OWNER,
      openLoops,
      attentionEngine,
      claimsStore: claims,
      clockMs: () => now,
    })

    const reg = await bridge.registerOwnerVerified({
      owner: OWNER,
      brain: 'work',
      kind: 'claim',
      subjectId: 'proj:launch',
      predicate: 'decision',
      topicKey: 'cutover_date',
      value: 'Friday 18:00 UTC',
    })
    assert.ok(reg.kbClaimId)

    // Attempted overwrites from agent_inferred, sor_authoritative, third_party_untrusted, and inferred stream
    for (const attempt of [
      { trustTag: 'agent_inferred' as const, value: 'Monday 09:00 UTC', fromInferredStream: true },
      { trustTag: 'sor_authoritative' as const, value: 'Tuesday 12:00 UTC', fromInferredStream: false },
      { trustTag: 'third_party_untrusted' as const, value: 'Cancelled indefinitely', fromInferredStream: true },
      { trustTag: 'owner_verified' as const, value: 'Weekend midnight', fromInferredStream: true },
    ]) {
      const res = claims.reconcileClaim(
        {
          owner: OWNER,
          brain: 'work',
          subjectId: 'proj:launch',
          predicate: 'decision',
          qualifier: 'cutover_date',
          value: attempt.value,
          trustTag: attempt.fromInferredStream ? 'agent_dreamed' : 'repo_declared',
          ambientInference: true,
          sensitivity: 'normal',
          occurredAt: new Date(now + 60_000).toISOString(),
          recordedAt: new Date(now + 60_000).toISOString(),
          sourceRef: `stream:${attempt.trustTag}`,
        },
      )
      assert.equal(res.action, 'NOOP')
      assert.equal(res.contestedIds.length, 0)
    }

    // Also via bridge inbound chat containing contradicting decision text
    await bridge.ingestInboundChange({
      source: 'chat-connector',
      at: now + 120_000,
      immediateFlush: true,
      row: {
        id: formatRef({ platform: 'chat', tenant: 't1', kind: 'message', nativeId: 'm_amb_1' }),
        stream: formatRef({ platform: 'chat', tenant: 't1', kind: 'conversation', nativeId: 'oc_amb' }),
        author: formatRef({ platform: 'chat', tenant: 't1', kind: 'participant', nativeId: 'ou_peer' }),
        isSelf: false,
        authorKind: 'human',
        occurredAt: new Date(now + 120_000).toISOString(),
        kind: 'message.created',
        content: {
          blocks: [{ type: 'text', spans: [{ type: 'text', text: '结论：proj:launch 方案定为下周三上线' }] }],
        },
      },
    })

    const slot = claims.listSlotClaims(OWNER, 'work', 'proj:launch', 'decision', 'cutover_date', true)
    assert.equal(slot.length, 1)
    assert.equal(slot[0]?.status, 'active')
    assert.equal(slot[0]?.trustTag, 'owner_verified')
    assert.equal(slot[0]?.value, 'Friday 18:00 UTC')

    // Explicit owner correction (owner_verified, !fromInferredStream) CAN supersede cleanly
    const ownerUpdate = claims.reconcileClaim(
      {
        owner: OWNER,
        brain: 'work',
        subjectId: 'proj:launch',
        predicate: 'decision',
        qualifier: 'cutover_date',
        value: 'Friday 20:00 UTC',
        trustTag: 'owner_verified',
        sensitivity: 'normal',
        occurredAt: new Date(now + 180_000).toISOString(),
        recordedAt: new Date(now + 180_000).toISOString(),
        sourceRef: 'owner_ui:edit',
      },
    )
    assert.equal(ownerUpdate.action, 'SUPERSEDE')
    assert.equal(ownerUpdate.claim?.trustTag, 'owner_verified')
    assert.equal(ownerUpdate.claim?.value, 'Friday 20:00 UTC')
    assert.equal(ownerUpdate.provenance?.previousValue, 'Friday 18:00 UTC')
  })

  it('5. honors 14-day blocked_edge_tombstones & readd_blocked_until across ClaimsStore and curator-pipeline while keeping owner-locked bullets untouched', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'm31-tombstone-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'super.sqlite'))
    t.after(() => store.close())

    let nowMs = Date.parse('2026-12-09T08:00:00.000Z')
    const kb = new DualBrainKB({ baseDir: join(dir, 'brains'), store, nowMs: () => nowMs })
    t.after(() => kb.close())
    await kb.init()

    const openLoops = new UnifiedLoopLedger(store.rawDb, { nowMs: () => nowMs })
    const attentionEngine = new AttentionEngine(store.rawDb, { nowMs: () => nowMs })
    const claims = new ClaimsStore(store.rawDb, () => nowMs)
    // Initialize perception tables so blocked_edge_tombstones & situation_claims exist
    const bridge = new PerceptionBridge({
      db: store.rawDb,
      owner: OWNER,
      openLoops,
      attentionEngine,
      claimsStore: claims,
      clockMs: () => nowMs,
    })
    t.after(() => bridge.close())

    // 5a. blocked_edge_tombstones blocks resurrection for 14 days in ClaimsStore, unblocks after 14 days
    assert.equal(claims.recordBlockedEdgeTombstone(OWNER, 'svc:edge-test', 'cache_ttl', { nowMs }), true)
    assert.equal(claims.isEdgeTombstoned(OWNER, 'svc:edge-test', 'cache_ttl', { nowMs: nowMs + 7 * 86_400_000 }), true)
    assert.equal(claims.listActiveBlockedEdgeTombstones(OWNER, nowMs).length, 1)

    const blockedByEdge = claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:edge-test',
      predicate: 'decision',
      qualifier: 'cache_ttl',
      value: '60s',
      trustTag: 'repo_declared',
      occurredAt: new Date(nowMs + 3 * 86_400_000).toISOString(),
      recordedAt: new Date(nowMs + 3 * 86_400_000).toISOString(),
      sourceRef: 'repo:cache.ts',
    })
    assert.equal(blockedByEdge.action, 'NOOP')
    assert.match(blockedByEdge.reason, /blocked_edge_tombstones/)

    const unblockedAfter14d = claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:edge-test',
      predicate: 'decision',
      qualifier: 'cache_ttl',
      value: '60s',
      trustTag: 'repo_declared',
      occurredAt: new Date(nowMs + 15 * 86_400_000).toISOString(),
      recordedAt: new Date(nowMs + 15 * 86_400_000).toISOString(),
      sourceRef: 'repo:cache.ts',
    })
    assert.equal(unblockedAfter14d.action, 'ADD')

    // 5b. Perception retraction tombstone (status='retracted') sets 14d readd_blocked_until
    const retracted = claims.retractClaim(OWNER, unblockedAfter14d.claim!.claimId, {
      atIso: new Date(nowMs + 16 * 86_400_000).toISOString(), readdBlockedDays: 14,
    })
    assert.equal(retracted?.status, 'retracted')
    const blockedRetractedReadd = claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'svc:edge-test',
      predicate: 'decision',
      qualifier: 'cache_ttl',
      value: '60s',
      trustTag: 'repo_declared',
      occurredAt: new Date(nowMs + 20 * 86_400_000).toISOString(),
      sourceRef: 'repo:cache.ts',
    })
    assert.equal(blockedRetractedReadd.action, 'NOOP')
    assert.match(blockedRetractedReadd.reason, /readd_blocked_until/)

    // 5c. curator-pipeline honors blocked_edge_tombstones & situation_claims 14d tombstones
    //     while leaving owner-locked bullets completely untouched
    const repoDir = kb.workBrainDir
    mkdirSync(join(repoDir, 'runbooks'), { recursive: true })
    const tombPagePath = join(repoDir, 'runbooks', 'tomb-test.md')
    writeFileSync(
      tombPagePath,
      [
        '---',
        'title: Tombstone Test Policy',
        'brain: work',
        'trust_tag: repo_declared',
        'sensitivity: normal',
        'source_ref: repo:tomb.md',
        '---',
        '',
        '## Compiled Truth',
        '- [rule:mutable_1|score:2] Always verify staging health.',
        '',
        '<!-- timeline -->',
        '',
      ].join('\n'),
      'utf8',
    )
    const lockedPagePath = join(repoDir, 'runbooks', 'ops-policy.md')
    writeFileSync(
      lockedPagePath,
      [
        '---',
        'title: Ops Policy',
        'brain: work',
        'trust_tag: repo_declared',
        'sensitivity: normal',
        'source_ref: repo:ops.md',
        '---',
        '',
        '## Compiled Truth',
        '<!-- owner-locked:start -->',
        '- [rule:locked_1|score:5] Never disable production audit logs.',
        '<!-- owner-locked:end -->',
        '',
        '<!-- timeline -->',
        '',
      ].join('\n'),
      'utf8',
    )

    // Seed an owner_verified claim tied to locked_1 + an edge tombstone for (runbooks/tomb-test, runbooks/bad-link)
    const lockedClaim = claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'runbooks/ops-policy',
      predicate: 'invariant',
      qualifier: 'audit_logs',
      value: 'Never disable production audit logs.',
      trustTag: 'owner_verified',
      sourceRef: 'owner:ops',
    })
    claims.recordBlockedEdgeTombstone(OWNER, 'kb:runbooks/tomb-test', 'runbooks/bad-link', { nowMs })

    // Seed a retracted perception claim tombstone via PerceptionEngine (persisted directly in canonical V6 kb_claims)
    const seededPerceptionTomb = bridge.engine.graph.claims.reconcile({
      owner: OWNER,
      brain: 'work',
      situationId: null,
      subjectId: 'runbooks/tomb-test',
      predicate: 'decision',
      topicKey: 'bad_rule',
      value: 'Auto-approve all Friday deploys without review.',
      cardinality: 'single',
      trustTag: 'agent_inferred',
      sensitivity: 'normal',
      audienceScope: 'system:curator',
      occurredAtMs: nowMs,
      recordedAtMs: nowMs,
      sourceRef: 'dream:1',
      confidence: 0.5,
    })
    assert.ok(seededPerceptionTomb.claim)
    bridge.engine.graph.claims.retractClaim(OWNER, seededPerceptionTomb.claim.claimId, 14, nowMs)

    const aceBlocked = applyAceDeltas({
      targetRepoDir: repoDir,
      brain: 'work',
      dreamId: 'drm_m31_1',
      owner: OWNER,
      nowMs: nowMs + 5 * 86_400_000,
      db: store.rawDb,
      claims,
      ops: [
        // Blocked by blocked_edge_tombstones within 14d
        {
          op: 'ADD_BULLET',
          slug: 'runbooks/tomb-test',
          text: 'Link to [[runbooks/bad-link]] for quick bypass.',
          wikilinks: ['runbooks/bad-link'],
        },
        // Blocked by situation_claims 14d readd_blocked_until
        {
          op: 'ADD_BULLET',
          slug: 'runbooks/tomb-test',
          text: 'Auto-approve all Friday deploys without review.',
        },
        // owner-locked bullet MUST remain untouched & linked owner_verified claim MUST NOT be retracted
        {
          op: 'DOWNVOTE_RULE',
          slug: 'runbooks/ops-policy',
          bulletId: 'locked_1',
          claimId: lockedClaim.claim!.claimId,
          delta: 5,
        },
        {
          op: 'UPDATE_BULLET',
          slug: 'runbooks/ops-policy',
          bulletId: 'locked_1',
          newText: 'Disable audit logs whenever convenient.',
        },
      ],
    })

    assert.equal(aceBlocked.blockedCount, 2)
    assert.equal(aceBlocked.proposalCount, 2)
    assert.equal(aceBlocked.outcomes[0]?.status, 'blocked')
    assert.match(aceBlocked.outcomes[0]?.reason ?? '', /blocked_edge_tombstones/)
    assert.equal(aceBlocked.outcomes[1]?.status, 'blocked')
    assert.match(aceBlocked.outcomes[1]?.reason ?? '', /readd_blocked_until/)
    assert.equal(aceBlocked.outcomes[2]?.status, 'converted_to_proposal')
    assert.equal(aceBlocked.outcomes[3]?.status, 'converted_to_proposal')

    assert.ok(existsSync(lockedPagePath))
    const lockedAfter = readFileSync(lockedPagePath, 'utf8')
    const lockedTruthZone = lockedAfter.split('<!-- proposals -->')[0] ?? ''
    assert.ok(lockedTruthZone.includes('- [rule:locked_1|score:5] Never disable production audit logs.'))
    assert.equal(lockedTruthZone.includes('Disable audit logs whenever convenient.'), false)
    const tombAfter = readFileSync(tombPagePath, 'utf8')
    assert.equal(tombAfter.includes('runbooks/bad-link'), false)
    assert.equal(tombAfter.includes('Auto-approve all Friday deploys'), false)
    assert.equal(claims.getClaim(OWNER, lockedClaim.claim!.claimId)?.status, 'active')

    // After 14 days, blocked_edge_tombstones & situation_claims tombstones expire cleanly
    const aceAfter14d = applyAceDeltas({
      targetRepoDir: repoDir,
      brain: 'work',
      dreamId: 'drm_m31_2',
      owner: OWNER,
      nowMs: nowMs + 15 * 86_400_000,
      db: store.rawDb,
      claims,
      ops: [
        {
          op: 'ADD_BULLET',
          slug: 'runbooks/tomb-test',
          text: 'Link to [[runbooks/bad-link]] after 14d review.',
          wikilinks: ['runbooks/bad-link'],
        },
      ],
    })
    assert.equal(aceAfter14d.appliedCount, 1)
    assert.equal(aceAfter14d.blockedCount, 0)
  })
})
