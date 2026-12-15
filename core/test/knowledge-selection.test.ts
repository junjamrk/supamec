import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { it } from 'node:test'
import { ClaimsStore, computeClaimDecayFactor } from '../knowledge/claims-store.ts'
import { selectClaims } from '../knowledge/select.ts'
import type { Claim, Query } from '../knowledge/select.ts'

const hour = 3_600_000
const query: Query = { owner: 'owner', reader: 'owner', project: 'spring', subject: 'soak-window', asOf: 50 * hour, validAt: 50 * hour }
const approved: Claim = { id: 'release-agreement', revision: 1, supersedes: null, owner: 'owner', project: 'spring', subject: 'soak-window',
  readers: ['owner'], validFrom: 0, validTo: null, recordedAt: 0, status: 'accepted', authority: 'project_decider', value: '48h',
  source: { kind: 'document', ref: 'doc/fixture', version: 'v1', anchor: 'approval-window' } }
function revision(changes: Partial<Claim>): Claim {
  return { ...approved, revision: 2, supersedes: 1, recordedAt: 46 * hour, value: '72h',
    source: { ...approved.source, version: 'v2' }, ...changes }
}
const values = (rows: readonly Claim[], q: Query = query) => selectClaims(rows, q).map(row => row.value)

it('applies an authoritative correction known at decision time and preserves the earlier decision on replay', () => {
  const second = revision({})
  assert.deepEqual(values([second, approved]), ['72h'])
  assert.deepEqual(values([second, approved], { ...query, asOf: 45 * hour }), ['48h'])
  assert.deepEqual(values([{ ...approved, recordedAt: 51 * hour }]), [])
  assert.deepEqual(values([approved, revision({ validFrom: 51 * hour })]), ['48h'])
})
it('filters candidate preferences, delegated echo, unsupported claims and other scopes before projection', () => {
  for (const patch of [{ status: 'candidate' }, { authority: 'inferred' }, { authority: 'assistant_delegated' },
    { source: { ...approved.source, version: '' } }, { source: { ...approved.source, anchor: '' } },
    { owner: 'other' }, { project: 'autumn' }, { readers: ['other'] }, { validTo: query.validAt },
  ] satisfies Partial<Claim>[]) assert.deepEqual(values([{ ...approved, ...patch }]), [])
  assert.deepEqual(values([approved, revision({ status: 'candidate', authority: 'inferred' })]), ['48h'])
})
it('a replacement made private or withdrawn cannot leave a stale decision in public view', () => {
  assert.deepEqual(values([approved, revision({ readers: ['other'] })]), [])
  assert.deepEqual(values([approved, revision({ status: 'withdrawn', value: '' })]), [])
  assert.deepEqual(values([approved, revision({ status: 'withdrawn', value: '', recordedAt: 51 * hour })]), ['48h'])
})
it('duplicate delivery is idempotent and equally authoritative contradictory claims stay unresolved', () => {
  assert.deepEqual(values([approved, structuredClone(approved)]), ['48h'])
  const conflict = { ...approved, id: 'independent-agreement', value: '72h' }
  assert.deepEqual(values([approved, conflict]), [])
  assert.deepEqual(values([conflict, approved]), [])
  const fork = revision({ revision: 3, supersedes: 1, value: '96h' })
  assert.deepEqual(values([approved, revision({}), fork]), [])
})

it('treats audience as a set across duplicate deliveries and applies the current source access before resolving conflicts', () => {
  const readers = ['owner','reviewer']
  const visible = {...approved,readers}
  const restated = {...visible,readers:['reviewer','owner','reviewer']}
  const restricted = {...approved,id:'revoked-doc',value:'72h'}
  assert.deepEqual(selectClaims([restricted,restated,visible],query,c=>c.id!==restricted.id).map(c => c.value),['48h'])
  assert.deepEqual(values([approved,revision({ validTo: query.validAt })]),[])
})

it('selects bi-temporal ClaimsStore slots at asOf/validAt without refreshing TTL on reads', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const claims = new ClaimsStore(db, () => Date.parse('2026-12-06T12:00:00.000Z'))
    const r1 = claims.reconcileClaim({
      owner: 'owner',
      brain: 'work',
      subjectId: 'proj:spring',
      predicate: 'policy_sla',
      qualifier: 'soak-window',
      value: '48h',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      occurredAt: '2026-12-01T00:00:00.000Z',
      recordedAt: '2026-12-01T01:00:00.000Z',
      sourceRef: 'doc/fixture#v1',
    })
    assert.equal(r1.action, 'ADD')

    const r2 = claims.reconcileClaim({
      owner: 'owner',
      brain: 'work',
      subjectId: 'proj:spring',
      predicate: 'policy_sla',
      qualifier: 'soak-window',
      value: '72h',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      occurredAt: '2026-12-04T00:00:00.000Z',
      recordedAt: '2026-12-04T01:00:00.000Z',
      sourceRef: 'doc/fixture#v2',
    })
    assert.equal(r2.action, 'SUPERSEDE')
    assert.equal(r2.claim?.supersedesId, r1.claim?.claimId)

    // Query current state -> 72h
    const current = claims.queryActiveClaims({
      owner: 'owner',
      brain: 'work',
      subjectId: 'proj:spring',
      validAtIso: '2026-12-05T00:00:00.000Z',
    })
    assert.equal(current.length, 1)
    assert.equal(current[0]?.value, '72h')

    // Read NEVER refreshes TTL (`lastUpvotedAt` remains null, `upvoteCount` remains 0)
    assert.equal(current[0]?.lastUpvotedAt, null)
    assert.equal(current[0]?.upvoteCount, 0)

    // Replay at validAt=2026-12-02 across full history -> sees 48h!
    const hist = claims.listSlotClaims('owner', 'work', 'proj:spring', 'policy_sla', 'soak-window', true)
      .filter(c => c.tRecordedAt <= '2026-12-03T00:00:00.000Z' && c.tValidFrom <= '2026-12-02T00:00:00.000Z')
    assert.equal(hist.length, 1)
    assert.equal(hist[0]?.value, '48h')

    // Gentle decay factor is floored at >= 0.5 for ranking-only (never hidden)
    const decayed = computeClaimDecayFactor({
      decayTier: 'event_1w',
      lastUpvotedAt: null,
      tValidFrom: '2025-01-01T00:00:00.000Z',
      tRecordedAt: '2025-01-01T00:00:00.000Z',
    }, Date.parse('2026-12-06T12:00:00.000Z'))
    assert.ok(decayed >= 0.5)
  } finally {
    db.close()
  }
})
