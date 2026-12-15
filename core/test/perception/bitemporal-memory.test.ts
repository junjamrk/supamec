import assert from 'node:assert/strict'
import test from 'node:test'
import { PerceptionEngine } from '../../perception/engine.ts'

test('Bi-Temporal Memory Regression (s01-s12 pattern): SLA correction 48h->72h, late doc AS-OF isolation, validAt point-in-time', () => {
  const engine = new PerceptionEngine({ defaultOwner: 'u_owner' })
  const tStart = Date.parse('2031-03-03T08:00:00Z') // +0h
  const t24h = tStart + 24 * 3_600_000             // +24h
  const t50h = tStart + 50 * 3_600_000             // +50h (decision checkpoint!)
  const t51h = tStart + 51 * 3_600_000             // +51h (late-arriving doc ingestion!)

  // 1. At +0h, initial policy_sla observation_window = 48h
  engine.graph.claims.reconcile({
    owner: 'u_owner',
    situationId: null,
    subjectId: 'proj_alpha',
    predicate: 'policy_sla',
    topicKey: 'observation_window',
    value: '48h',
    trustTag: 'owner_verified',
    audienceScope: 'group:proj_alpha',
    occurredAtMs: tStart,
    recordedAtMs: tStart,
    sourceRef: 'doc:sla_v1',
  })

  // 2. At +24h, owner corrects SLA 48h -> 72h (must SUPERSEDE 48h, fixing legacy multi-cardinality bug!)
  const supRes = engine.graph.claims.reconcile({
    owner: 'u_owner',
    situationId: null,
    subjectId: 'proj_alpha',
    predicate: 'policy_sla',
    topicKey: 'observation_window',
    value: '72h',
    trustTag: 'owner_verified',
    audienceScope: 'group:proj_alpha',
    occurredAtMs: t24h,
    recordedAtMs: t24h,
    sourceRef: 'chat:correction_1',
  })
  assert.equal(supRes.action, 'SUPERSEDE')
  assert.equal(supRes.supersededClaims.length, 1)

  // Current truth MUST be strictly '72h' (single active!)
  const activeNow = engine.graph.claims.queryClaims({ owner: 'u_owner', subjectId: 'proj_alpha' })
  assert.equal(activeNow.length, 1)
  assert.equal(activeNow[0]!.value, '72h')

  // Historical Valid-Time query at +12h MUST still return '48h'
  const validAt12h = engine.graph.claims.queryClaims({
    owner: 'u_owner',
    subjectId: 'proj_alpha',
    validAtMs: tStart + 12 * 3_600_000,
  })
  assert.equal(validAt12h.length, 1)
  assert.equal(validAt12h[0]!.value, '48h')

  // 3. Late-arriving doc ingested at +51h (`recordedAtMs = t51h`) claiming a historical state at +10h:
  //    Belief-Time query `asOfMs = t50h` MUST NOT leak knowledge recorded at +51h!
  engine.graph.claims.reconcile({
    owner: 'u_owner',
    situationId: null,
    subjectId: 'proj_beta',
    predicate: 'policy_sla',
    topicKey: 'observation_window',
    value: '48h',
    trustTag: 'repo_declared',
    audienceScope: 'group:proj_beta',
    occurredAtMs: tStart + 10 * 3_600_000,
    recordedAtMs: t51h,
    sourceRef: 'doc:late_arrival',
  })

  const beliefAt50h = engine.graph.claims.queryClaims({
    owner: 'u_owner',
    subjectId: 'proj_beta',
    asOfMs: t50h,
  })
  assert.equal(beliefAt50h.length, 0, 'Late document recorded at +51h must stay invisible to +50h AS-OF belief query')

  const beliefAt52h = engine.graph.claims.queryClaims({
    owner: 'u_owner',
    subjectId: 'proj_beta',
    asOfMs: t51h + 3_600_000,
  })
  assert.equal(beliefAt52h.length, 1)
  engine.close()
})

test('Bi-Temporal Role Cascade & Untrusted Take Isolation (t34-t35 handoff pattern)', () => {
  const engine = new PerceptionEngine({ defaultOwner: 'u_owner' })
  const t0 = 1_750_000_000_000

  engine.graph.claims.reconcile({
    owner: 'u_owner',
    situationId: null,
    subjectId: 'u_owner',
    predicate: 'current_role',
    topicKey: 'intake_filing',
    value: 'intake_dri',
    trustTag: 'owner_verified',
    audienceScope: 'group:qa_handoff',
    occurredAtMs: t0,
    sourceRef: 'doc:handoff_may',
  })
  engine.graph.claims.reconcile({
    owner: 'u_owner',
    situationId: null,
    subjectId: 'u_owner',
    predicate: 'owner_of',
    topicKey: 'intake_filing',
    value: 'qa_filing_pipeline',
    trustTag: 'owner_verified',
    audienceScope: 'group:qa_handoff',
    occurredAtMs: t0,
    sourceRef: 'doc:handoff_may',
  })

  // Untrusted 3rd-party rumor attempts to overwrite owner_of -> MUST become isolated Take (`holderId`), keeping owner_verified active!
  const takeRes = engine.graph.claims.reconcile({
    owner: 'u_owner',
    situationId: null,
    subjectId: 'u_owner',
    predicate: 'owner_of',
    topicKey: 'intake_filing',
    value: 'deprecated_pipeline',
    trustTag: 'third_party_untrusted',
    audienceScope: 'group:random',
    occurredAtMs: t0 + 10_000,
    sourceRef: 'chat:rumor_1',
    holderId: 'stranger_01',
  })
  assert.equal(takeRes.action, 'ADD')
  assert.equal(takeRes.claim?.holderId, 'stranger_01')

  // Role ends at t0 + 50_000 -> MUST cascade-expire `owner_of`!
  const endRes = engine.graph.claims.reconcile({
    owner: 'u_owner',
    situationId: null,
    subjectId: 'u_owner',
    predicate: 'current_role',
    topicKey: 'intake_filing',
    value: 'intake_dri',
    effect: 'ends',
    trustTag: 'owner_verified',
    audienceScope: 'group:qa_handoff',
    occurredAtMs: t0 + 50_000,
    sourceRef: 'doc:handoff_complete',
  })
  assert.equal(endRes.action, 'END')
  assert.ok(endRes.cascadedClosedIds.length >= 1, 'Ending current_role must cascade-close owner_of')
  engine.close()
})
