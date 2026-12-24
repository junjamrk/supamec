import type { ClaimsStore } from '../claims-store.ts'
import type { BrainKind, SensitivityLevel } from '../trust.ts'
import type { MemoryAbstentionTelemetry } from './router.ts'
import type {
  MemoryConflictGroup,
  RetrievedAnchorHit,
  RetrievedClaimHit,
  RetrievedSectionHit,
} from './types.ts'

export function computeMemoryAbstentionTelemetry(params: {
  claimsStore: ClaimsStore
  owner: string
  query: string
  queryTokens: readonly string[]
  candidateSubjects: ReadonlySet<string>
  brainsQueried: readonly BrainKind[]
  maxSensitivity: SensitivityLevel
  isExternal: boolean
  validAtIso?: string
  sections: readonly RetrievedSectionHit[]
  claims: readonly RetrievedClaimHit[]
  anchors: readonly RetrievedAnchorHit[]
  conflicts: readonly MemoryConflictGroup[]
}): MemoryAbstentionTelemetry {
  const conflictedIds = new Set<string>()
  for (const group of params.conflicts) {
    for (const hit of group.claims) conflictedIds.add(hit.claim.claimId)
  }
  const verifiedClaims = params.claims.filter(
    h => h.claim.status === 'active' && !conflictedIds.has(h.claim.claimId),
  )
  const verifiedAnchors = params.anchors.filter((a) => {
    const st = a.verification?.status ?? a.anchor.verifyStatus
    return st === 'verified' || st === 'healed'
  })
  const hasVerifiedEvidence =
    params.sections.length > 0 || verifiedClaims.length > 0 || verifiedAnchors.length > 0

  if (params.conflicts.length > 0 && verifiedClaims.length === 0) {
    return {
      abstain: true,
      reason: 'unresolved_conflict',
      hint: 'Unresolved conflicting claims exist for this query; surface competing claims rather than asserting a single value.',
    }
  }
  if (hasVerifiedEvidence) {
    return { abstain: false, reason: 'none' }
  }

  const inactiveInHits = params.claims.some(
    h => h.claim.status === 'retracted' || h.claim.status === 'superseded' || h.claim.status === 'expired',
  )
  if (inactiveInHits) {
    return {
      abstain: true,
      reason: 'revoked_or_superseded',
      hint: 'Matching claims were retracted, superseded, or expired; abstain from asserting outdated facts.',
    }
  }

  const qClean = params.query.trim().toLowerCase()
  if (qClean.length > 0) {
    const historical = params.claimsStore.queryClaims({
      owner: params.owner,
      brains: [...params.brainsQueried],
      subjectIds: [...params.candidateSubjects],
      keywords: [...params.queryTokens],
      status: 'all',
      maxSensitivity: params.maxSensitivity,
      isExternalCaller: params.isExternal,
      limit: 24,
    })
    const matchedRevokedOrExpired = historical.some((c) => {
      const isRevoked =
        c.status === 'retracted'
        || c.status === 'superseded'
        || c.status === 'expired'
        || Boolean(params.validAtIso && c.tValidTo !== null && c.tValidTo <= params.validAtIso)
      if (!isRevoked) return false
      if (params.candidateSubjects.has(c.subjectId)) return true
      const hay = `${c.subjectId} ${c.predicate} ${c.qualifier} ${typeof c.value === 'string' ? c.value : c.valueJson}`.toLowerCase()
      return hay.includes(qClean) || params.queryTokens.some(t => hay.includes(t.toLowerCase()))
    })
    if (matchedRevokedOrExpired) {
      return {
        abstain: true,
        reason: 'revoked_or_superseded',
        hint: 'Matching claims were retracted, superseded, or expired; abstain from asserting outdated facts.',
      }
    }
  }

  return {
    abstain: true,
    reason: 'no_verified_evidence',
    hint: 'No verified knowledge pages, active claims, or code anchors matched this query.',
  }
}
