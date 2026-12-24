import type { ClaimsStore } from '../knowledge/claims-store.ts'
import type { ReconcileClaimInput } from '../knowledge/claims-schema.ts'

type Fact = Pick<ReconcileClaimInput, 'subjectId' | 'predicate' | 'qualifier' | 'cardinality' | 'sourceRef'> & { value: string, occurredAtIso: string }

/** Stores facts at the level nightly learning gives them, for tests about what happens to facts afterwards. */
export function seedFacts(claims: ClaimsStore, owner: string, nowMs: number, facts: readonly Fact[]) {
  return facts.map(({ occurredAtIso, ...fact }) => claims.reconcileClaim({
    ...fact, owner, brain: 'work', trustTag: 'agent_consolidated', consolidationScope: 'agent_consolidated',
    sensitivity: 'normal', occurredAt: occurredAtIso, recordedAt: new Date(nowMs).toISOString(),
  }))
}
