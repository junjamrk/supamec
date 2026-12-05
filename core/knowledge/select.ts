import { isDeepStrictEqual } from 'node:util'

export interface Claim {
  id: string
  revision: number
  supersedes: number | null
  owner: string
  project: string
  subject: string
  readers: readonly string[]
  validFrom: number
  validTo: number | null
  recordedAt: number
  status: 'accepted' | 'candidate' | 'withdrawn'
  source: { kind: 'document' | 'message' | 'observation', ref: string, version: string, anchor: string }
  authority: 'project_decider' | 'owner' | 'inferred' | 'assistant_delegated'
  value: string
}
export interface Query { owner: string, reader: string, project: string, subject: string, asOf: number, validAt: number }

function resolveClaimChain(records: readonly Claim[], query: Query): Claim | null {
  const byRevision = new Map<number, Claim>()
  for (const record of records) {
    const normalized = { ...record, readers: [...new Set(record.readers)].sort() }
    const existing = byRevision.get(record.revision)
    if (existing && !isDeepStrictEqual(existing, normalized)) return null
    byRevision.set(record.revision, normalized)
  }
  let root: Claim | null = null
  const childByParent = new Map<number, Claim>()

  for (const rev of byRevision.values()) {
    if (!Number.isSafeInteger(rev.revision) || rev.revision <= 0) return null
    if (rev.supersedes === null) {
      if (root !== null) {
        return null
      }
      root = rev
    } else {
      if (rev.supersedes >= rev.revision || !byRevision.has(rev.supersedes)) {
        return null
      }
      if (childByParent.has(rev.supersedes)) {
        return null
      }
      childByParent.set(rev.supersedes, rev)
    }
  }

  if (root === null) {
    return null
  }

  const orderedChain: Claim[] = []
  let cursor: Claim | undefined = root
  while (cursor !== undefined) {
    orderedChain.push(cursor)
    if (orderedChain.length > byRevision.size) {
      return null
    }
    cursor = childByParent.get(cursor.revision)
  }

  if (orderedChain.length !== byRevision.size) {
    return null
  }

  let effectiveRevision: Claim | null = null
  for (const rev of orderedChain) {
    if (
      (rev.authority === 'owner' || rev.authority === 'project_decider') &&
      (rev.status === 'accepted' || rev.status === 'withdrawn') &&
      rev.source.ref.trim() && rev.source.version.trim() && rev.source.anchor.trim() &&
      (rev.status === 'withdrawn' || rev.value.trim()) &&
      rev.validFrom <= query.validAt
    ) {
      effectiveRevision = rev
    }
  }

  if (effectiveRevision === null) {
    return null
  }

  if (effectiveRevision.status !== 'accepted') {
    return null
  }

  if (
    effectiveRevision.validTo !== null &&
    query.validAt >= effectiveRevision.validTo
  ) {
    return null
  }

  if (!effectiveRevision.readers.includes(query.reader)) {
    return null
  }

  return effectiveRevision
}

function collectVisibleClaims(claims: readonly Claim[], query: Query, canRead: (claim: Claim) => boolean): Claim[] {
  const groups = new Map<string, Claim[]>()
  for (const claim of claims) {
    if (claim.owner !== query.owner || claim.project !== query.project || claim.subject !== query.subject ||
        claim.recordedAt > query.asOf) continue
    const group = groups.get(claim.id)
    if (group) group.push(claim)
    else groups.set(claim.id, [claim])
  }
  const visible: Claim[] = []
  for (const claimId of [...groups.keys()].sort()) {
    const applicable = resolveClaimChain(groups.get(claimId)!, query)
    if (applicable && canRead(applicable)) visible.push(applicable)
  }
  return visible
}

/** Look up which accepted versions were known at asOf and effective at validAt. */
export function selectClaims(claims: readonly Claim[], query: Query, canRead: (claim: Claim) => boolean = () => true): readonly Claim[] {
  const visible = collectVisibleClaims(claims, query, canRead)
  if (new Set(visible.map(claim => claim.value)).size > 1) return []
  return visible
}

/** Returns conflicting accepted claims when multiple distinct values apply to the same (owner, project, subject). */
export function detectClaimConflict(claims: readonly Claim[], query: Query, canRead: (claim: Claim) => boolean = () => true): readonly Claim[] | null {
  const visible = collectVisibleClaims(claims, query, canRead)
  return new Set(visible.map(claim => claim.value)).size > 1 ? visible : null
}
