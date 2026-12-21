import { ClaimsStore } from '../../knowledge/claims-store.ts'
import { mapKbClaimRowToSituationClaim, toKbSqlTrustTag } from '../storage/unified-core-codecs.ts'
import type { AudienceScope, BrainKind, ClaimPredicate, SensitivityLevel, SituationClaimRecord, TrustTag } from '../types.ts'

export interface ReconcileSituationClaimInput {
  owner: string
  brain?: BrainKind
  situationId: string | null
  subjectId: string
  predicate: ClaimPredicate
  topicKey?: string
  value: string
  cardinality?: 'single' | 'multi'
  effect?: 'changes' | 'repeats' | 'ends'
  trustTag?: TrustTag
  sensitivity?: SensitivityLevel
  audienceScope: AudienceScope
  occurredAtMs: number
  recordedAtMs?: number
  sourceRef: string
  sourceQuote?: string | null
  holderId?: string | null
  confidence?: number
}

export interface ReconcileSituationClaimResult {
  action: 'ADD' | 'SUPERSEDE' | 'REINFORCE' | 'END' | 'CONTEST' | 'NOOP'
  claim: SituationClaimRecord | null
  supersededClaims: SituationClaimRecord[]
  contestedClaims: SituationClaimRecord[]
  cascadedClosedIds: string[]
  reason: string
}

export class ClaimEvidence {
  private readonly store: ClaimsStore

  constructor(store: ClaimsStore) {
    this.store = store
  }

  reconcile(input: ReconcileSituationClaimInput): ReconcileSituationClaimResult {
    const topic = input.topicKey?.trim().toLowerCase()
    const trustTag = input.trustTag ?? 'agent_inferred'
    const result = this.store.reconcileClaim({
      owner: input.owner, brain: input.brain ?? 'work', subjectId: input.subjectId,
      predicate: input.predicate, qualifier: topic === 'default' ? '' : topic, value: input.value.trim(),
      effect: input.effect, cardinality: input.cardinality ?? 'single', trustTag: toKbSqlTrustTag(trustTag),
      sensitivity: input.sensitivity, occurredAt: new Date(input.occurredAtMs).toISOString(),
      recordedAt: new Date(input.recordedAtMs ?? input.occurredAtMs).toISOString(),
      sourceRef: input.sourceRef, sourceQuote: input.sourceQuote, holderId: input.holderId,
      confidence: input.confidence ?? 0.85, ambientInference: trustTag !== 'owner_verified' && !(trustTag === 'third_party_untrusted' && input.holderId && input.effect !== 'ends'),
      evidenceScope: { situationId: input.situationId, audienceScope: input.audienceScope, perceptionTrustTag: trustTag },
    })
    const read = (id: string) => mapKbClaimRowToSituationClaim(this.store.getEvidenceRow(input.owner, id)!)
    return {
      action: result.action, reason: result.reason, claim: result.claim ? read(result.claim.claimId) : null,
      supersededClaims: result.supersededIds.map(read), contestedClaims: result.contestedIds.map(read),
      cascadedClosedIds: result.cascadedClosedIds,
    }
  }

  retractClaim(owner: string, claimId: string, blockDays = 30, nowMs = Date.now()): SituationClaimRecord | null {
    const row = this.store.retractClaim(owner, claimId, { readdBlockedDays: blockDays, atIso: new Date(nowMs).toISOString() })
    return row ? mapKbClaimRowToSituationClaim(this.store.getEvidenceRow(owner, claimId)!) : null
  }

  queryClaims(opts: {
    owner: string
    situationIds?: readonly string[]
    subjectId?: string
    predicate?: string
    asOfMs?: number
    validAtMs?: number
    includeContested?: boolean
  }): SituationClaimRecord[] {
    const rows = this.store.listEvidenceRows(opts.owner, opts.subjectId, opts.predicate).map(mapKbClaimRowToSituationClaim)
    return rows.filter((c) => {
      if (c.status === 'retracted') return false
      if (opts.situationIds && opts.situationIds.length > 0 && (!c.situationId || !opts.situationIds.includes(c.situationId))) {
        return false
      }
      if (opts.subjectId && c.subjectId !== opts.subjectId) return false
      if (opts.predicate && c.predicate !== opts.predicate) return false

      // Transaction time (belief audit) filter
      if (opts.asOfMs !== undefined) {
        if (c.tRecordedAt > opts.asOfMs) return false
        if (c.tExpiredAt !== null && c.tExpiredAt <= opts.asOfMs) return false
      } else if (opts.validAtMs === undefined) {
        // Current active truth
        const allowed = opts.includeContested !== false ? ['active', 'contested'] : ['active']
        if (!allowed.includes(c.status)) return false
      }

      // Real-world valid time filter
      if (opts.validAtMs !== undefined) {
        if (c.tValidFrom > opts.validAtMs) return false
        if (c.tValidTo !== null && c.tValidTo <= opts.validAtMs) return false
      }

      return true
    })
  }

}
