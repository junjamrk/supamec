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

function head(known: Claim[], query: Query): Claim | undefined {
  const chain = new Map<number, Claim>()
  for (const row of known) {
    const clone = chain.get(row.revision)
    if (clone && !isDeepStrictEqual(row, clone)) return
    chain.set(row.revision, row)
  }
  let previous: number | null = null
  let applicable: Claim | undefined
  for (const claim of [...chain.values()].sort((a, b) => a.revision - b.revision)) {
    if (!Number.isSafeInteger(claim.revision) || claim.revision <= 0 || claim.supersedes !== previous) return
    previous = claim.revision
    if (claim.status === 'candidate' || claim.authority === 'inferred' || claim.authority === 'assistant_delegated') continue
    if (claim.validFrom <= query.validAt) applicable = claim
  }
  if (!applicable || applicable.status !== 'accepted' || !applicable.readers.includes(query.reader) ||
      (applicable.validTo !== null && query.validAt >= applicable.validTo)) return
  const { ref, version, anchor } = applicable.source
  if (!ref.trim() || !version.trim() || !anchor.trim() || !applicable.value.trim()) return
  return applicable
}

/** Look up which accepted versions were known at asOf and effective at validAt. */
export function selectClaims(claims: readonly Claim[], query: Query): readonly Claim[] {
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
    const applicable = head(groups.get(claimId)!, query)
    if (applicable) visible.push(applicable)
  }
  if (new Set(visible.map(claim => claim.value)).size > 1) return []
  return visible
}
