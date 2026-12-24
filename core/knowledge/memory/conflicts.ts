import { ownerProfile, removeOwnerProfileField, updateOwnerProfile } from '../owner-profile.ts'
import { ClaimsStore } from '../claims-store.ts'
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ChatModelPort } from '../../ports.ts'
import type { Store } from '../../storage/store.ts'
import { withStoreSavepoint } from '../../storage/savepoint.ts'
import type { MemorySection, OwnerMemoryRecord, OwnerMemoryWrite } from '../../storage/owner-memory.ts'
import type { AnchorIndex, KbAnchorV2Record, VerifyAnchorResult } from '../anchors.ts'
import { splitCodeIdentifier } from '../cjk-fts.ts'
import type { ClaimStatus, KbClaimRecord } from '../claims-store.ts'
import type { BrainCallerKind, DualBrainKB } from '../dual-brain.ts'
import type { MemFS } from '../memfs.ts'
import { allowedBrainsForCaller, canAccessBrainSensitivity, type BrainKind, type SensitivityLevel, type TrustTag } from '../trust.ts'
import { inferMemorySensitivity } from './signals.ts'
import type { MemoryConflictGroup, RetrievedClaimHit, SupersededProvenance } from './types.ts'

export type { MemoryConflictGroup, RetrievedClaimHit, SupersededProvenance }

function normalizeClaimValueForConflict(claim: KbClaimRecord): string {
  const raw = typeof claim.value === 'string' ? claim.value : claim.valueJson
  return raw.trim().replace(/\s+/gu, ' ').toLowerCase()
}

function isClaimUnexpiredAt(claim: KbClaimRecord, validAtIso?: string, asOfIso?: string): boolean {
  if (claim.status !== 'active' && claim.status !== 'contested') {
    if (!validAtIso && !asOfIso) return false
    if (claim.status === 'retracted') return false
    if (validAtIso && claim.tValidTo !== null && claim.tValidTo <= validAtIso) return false
    if (asOfIso && claim.tExpiredAt !== null && claim.tExpiredAt <= asOfIso) return false
  }
  if (validAtIso) {
    if (claim.tValidFrom > validAtIso) return false
    if (claim.tValidTo !== null && claim.tValidTo <= validAtIso) return false
  }
  if (asOfIso && claim.tRecordedAt > asOfIso) {
    return false
  }
  return true
}

export function loadContradictionLinksForClaims(
  db: DatabaseSync | null | undefined,
  claimIds: readonly string[],
): Set<string> {
  const linked = new Set<string>()
  if (!db || claimIds.length === 0) return linked
  try {
    const hasTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'kb_contradictions'").get(),
    )
    if (!hasTable) return linked
    const placeholders = claimIds.map(() => '?').join(', ')
    const rows = db.prepare(`
      SELECT claim_a_id, claim_b_id
      FROM kb_contradictions
      WHERE claim_a_id IN (${placeholders}) OR claim_b_id IN (${placeholders})
    `).all(...claimIds, ...claimIds) as Array<{ claim_a_id: string; claim_b_id: string }>
    for (const r of rows) {
      if (r.claim_a_id) linked.add(String(r.claim_a_id))
      if (r.claim_b_id) linked.add(String(r.claim_b_id))
    }
  } catch {
    // kb_contradictions optional
  }
  return linked
}

/**
 * Detects unexpired bitemporal conflicts across retrieved claims sharing the same
 * normalized `(brain, subjectId, predicate, qualifier)` slot.
 */
export function detectBitemporalConflicts(
  claims: readonly RetrievedClaimHit[],
  opts: {
    asOfIso?: string
    validAtIso?: string
    contradictedClaimIds?: ReadonlySet<string>
  } = {},
): MemoryConflictGroup[] {
  const groups = new Map<string, {
    brain: BrainKind
    subjectId: string
    predicate: string
    qualifier: string
    hits: RetrievedClaimHit[]
  }>()

  const seenIds = new Set<string>()
  for (const hit of claims) {
    const c = hit.claim
    if (seenIds.has(c.claimId)) continue
    seenIds.add(c.claimId)
    if (!isClaimUnexpiredAt(c, opts.validAtIso, opts.asOfIso)) continue

    const normSubject = c.subjectId.trim().toLowerCase()
    const normPred = c.predicate.trim().toLowerCase()
    const normQual = (c.qualifier ?? '').trim().toLowerCase()
    const key = `${c.brain}\0${normSubject}\0${normPred}\0${normQual}`

    let bucket = groups.get(key)
    if (!bucket) {
      bucket = {
        brain: c.brain,
        subjectId: c.subjectId,
        predicate: c.predicate,
        qualifier: c.qualifier ?? '',
        hits: [],
      }
      groups.set(key, bucket)
    }
    bucket.hits.push(hit)
  }

  const conflicts: MemoryConflictGroup[] = []
  for (const group of groups.values()) {
    if (group.hits.length < 2) continue
    const distinctValues = new Set(group.hits.map(h => normalizeClaimValueForConflict(h.claim)))
    const hasContested = group.hits.some(
      h => h.claim.status === 'contested' || opts.contradictedClaimIds?.has(h.claim.claimId),
    )
    if (distinctValues.size >= 2 || hasContested) {
      const sorted = [...group.hits].sort(
        (a, b) => b.score - a.score || b.claim.tRecordedAt.localeCompare(a.claim.tRecordedAt),
      )
      conflicts.push({
        brain: group.brain,
        subjectId: group.subjectId,
        predicate: group.predicate,
        ...(group.qualifier ? { qualifier: group.qualifier } : {}),
        claims: sorted,
      })
    }
  }

  conflicts.sort((a, b) =>
    a.brain.localeCompare(b.brain)
    || a.subjectId.localeCompare(b.subjectId)
    || a.predicate.localeCompare(b.predicate),
  )
  return conflicts
}

function escapeXmlChars(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * Formats an active claim for primary context, appending a 1-line provenance footnote
 * `[历史演进: 原值 X 已于 T 更新为 Y]` when recently superseded.
 */
export function formatActiveClaimWithProvenance(hit: RetrievedClaimHit): string {
  const c = hit.claim
  const valText = typeof c.value === 'string' ? c.value : c.valueJson
  const holderSuffix = c.holderId ? ` (Take by ${c.holderId})` : ''
  const primary = `[${c.status}] (${c.subjectId}) ${c.predicate}${c.qualifier ? `:${c.qualifier}` : ''} = ${valText}${holderSuffix}`
  if (hit.supersededProvenance) {
    const p = hit.supersededProvenance
    return `${primary}\n[历史演进: 原值 ${p.oldValue} 已于 ${p.changedAt} 更新为 ${p.newValue}]`
  }
  return primary
}

/**
 * Serializes conflicting claims explicitly into `<conflicting_claims>` / `[CONFLICTING_CLAIMS]`
 * side-by-side with source attributions so the model never silently picks a single winner.
 */
export function formatConflictingClaimsBlock(conflicts: readonly MemoryConflictGroup[]): string {
  if (conflicts.length === 0) return ''
  const lines: string[] = [
    '<conflicting_claims>',
    '[CONFLICTING_CLAIMS] Multiple unexpired claims exist for the same slot. Do NOT silently pick a single winner; cite the conflicting claims or verify with the owner/SoR before asserting a conclusion:',
  ]

  for (const group of conflicts) {
    const qualSuffix = group.qualifier ? `:${escapeXmlChars(group.qualifier)}` : ''
    lines.push(`- Slot (${escapeXmlChars(group.brain)}) ${escapeXmlChars(group.subjectId)} / ${escapeXmlChars(group.predicate)}${qualSuffix}:`)
    for (const hit of group.claims) {
      const c = hit.claim
      const valText = typeof c.value === 'string' ? c.value : c.valueJson
      const holderPart = c.holderId ? ` | holderId=${escapeXmlChars(c.holderId)}` : ''
      lines.push(
        `  * claimId=${escapeXmlChars(c.claimId)} | value=${escapeXmlChars(valText)} | status=${escapeXmlChars(c.status)} | trustTag=${escapeXmlChars(c.trustTag)} | tRecordedAt=${escapeXmlChars(c.tRecordedAt)} | sourceRef=${escapeXmlChars(c.sourceRef)}${holderPart}`,
      )
    }
  }

  lines.push('</conflicting_claims>')
  return lines.join('\n')
}

export interface CompatDeps {
  store: Store
  db: DatabaseSync
  dualBrain: DualBrainKB
  memfs: MemFS
  profileOwner?: string
  claims: ClaimsStore
  nowMs: () => number
}

export function migrateOwnerMemoryOnStartupImpl(
  deps: CompatDeps,
  owner?: string,
): { migratedCore: number, migratedClaims: number, alreadyMigrated: boolean } {
  if (owner && deps.store.knowledgeJournal.isMemoryPaused(owner).paused) {
    return { migratedCore: 0, migratedClaims: 0, alreadyMigrated: false }
  }
  const workDb = (deps.dualBrain.workAdapter as unknown as { getDatabase?: () => DatabaseSync }).getDatabase?.()
  const markerRow = workDb?.prepare("SELECT value FROM kb_meta WHERE key = 'owner_memory_migrated_v3'").get() as { value?: string } | undefined
  if (markerRow?.value === '1') return { migratedCore: 0, migratedClaims: 0, alreadyMigrated: true }
  if (!deps.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='owner_memory'").get()) {
    workDb?.prepare("INSERT OR REPLACE INTO kb_meta(key, value) VALUES ('owner_memory_migrated_v3', '1')").run()
    return { migratedCore: 0, migratedClaims: 0, alreadyMigrated: false }
  }
  const rows = (owner
    ? deps.db.prepare("SELECT * FROM owner_memory WHERE owner = ? AND status = 'active' ORDER BY updated_at ASC").all(owner)
    : deps.db.prepare("SELECT * FROM owner_memory WHERE status = 'active' ORDER BY updated_at ASC").all()) as Array<Record<string, unknown>>

  let migratedCore = 0
  let migratedClaims = 0
  let skippedPausedOwner = false
  const humanAdditions: string[] = []
  const soulAdditions: string[] = []

  for (const r of rows) {
    const rowOwner = String(r.owner)
    if (deps.store.knowledgeJournal.isMemoryPaused(rowOwner).paused) {
      skippedPausedOwner = true
      continue
    }
    const section = String(r.section) as MemorySection
    const project = String(r.project ?? 'global')
    const key = String(r.key)
    const value = String(r.value)
    const sourceRef = String(r.source_ref ?? 'owner_memory:migrated')
    const updatedAtIso = new Date(Number(r.updated_at || deps.nowMs())).toISOString()
    const sensitivity = inferMemorySensitivity({ section, project, key, value, source_ref: sourceRef, sensitivity: r.sensitivity })
    if (section === 'user') {
      humanAdditions.push(`- [${project}] **${key}**: ${value} _(migrated ${updatedAtIso})_`)
      migratedCore += 1
    } else if (section === 'soul') {
      soulAdditions.push(`- [${project}] **${key}**: ${value} _(migrated ${updatedAtIso})_`)
      migratedCore += 1
    } else {
      const targetBrain: BrainKind = sensitivity === 'l4' ? 'private' : 'work'
      deps.claims.reconcileClaim({
        owner: rowOwner, brain: targetBrain, subjectId: project || 'global',
        predicate: section === 'fact' ? 'invariant' : 'decision', qualifier: key, value,
        effect: 'changes', trustTag: 'owner_verified', sensitivity,
        occurredAt: updatedAtIso, recordedAt: updatedAtIso, sourceRef,
      })
      migratedClaims += 1
    }
  }
  if (humanAdditions.length > 0) {
    const existing = deps.memfs.readFile('private', 'system/human.md') ?? '# Human Profile (Owner)\n'
    if (!existing.includes('## Migrated Owner Memory')) {
      deps.memfs.writeAndCommit({
        brain: 'private', relPath: 'system/human.md',
        content: `${existing.trimEnd()}\n\n## Migrated Owner Memory\n${humanAdditions.join('\n')}\n`,
        writer: 'owner', commitMessage: 'chore(memfs): migrate owner_memory user entries',
      })
    }
  }
  if (soulAdditions.length > 0) {
    const existing = deps.memfs.readFile('private', 'system/soul.md') ?? '# Soul (Private Brain)\n'
    if (!existing.includes('## Migrated Owner Memory')) {
      deps.memfs.writeAndCommit({
        brain: 'private', relPath: 'system/soul.md',
        content: `${existing.trimEnd()}\n\n## Migrated Owner Memory\n${soulAdditions.join('\n')}\n`,
        writer: 'owner', commitMessage: 'chore(memfs): migrate owner_memory soul entries',
      })
    }
  }
  if (!skippedPausedOwner) {
    workDb?.prepare("INSERT OR REPLACE INTO kb_meta(key, value) VALUES ('owner_memory_migrated_v3', '1')").run()
  }
  return { migratedCore, migratedClaims, alreadyMigrated: false }
}

export function listCompatMemoryImpl(
  deps: CompatDeps,
  owner: string,
  opts: { section?: MemorySection; project?: string; includeReverted?: boolean; maxSensitivity?: SensitivityLevel; caller?: BrainCallerKind } = {},
): Array<OwnerMemoryRecord & { brain?: BrainKind, sensitivity?: SensitivityLevel }> {
  if (deps.store.knowledgeJournal.isMemoryPaused(owner).paused) return []
  const out: Array<OwnerMemoryRecord & { brain?: BrainKind, sensitivity?: SensitivityLevel }> = []
  const isExternal = opts.caller === 'external'
  const maxSensitivity: SensitivityLevel = isExternal ? (opts.maxSensitivity === 'unknown' ? 'unknown' : 'normal') : (opts.maxSensitivity ?? 'l4')
  if (!isExternal && maxSensitivity === 'l4' && deps.profileOwner === owner) {
    out.push(...ownerProfile(deps.memfs, owner).filter(row =>
      (!opts.section || row.section === opts.section) && (!opts.project || row.project === opts.project || row.project === 'global')))
  }
  const claimRows = deps.claims.queryClaims({
    owner, brains: allowedBrainsForCaller(maxSensitivity, isExternal),
    status: opts.includeReverted ? 'all' : 'open', maxSensitivity, isExternalCaller: isExternal, limit: 500,
  })
  for (const c of claimRows) {
    const sec: MemorySection = c.predicate === 'invariant' || c.predicate === 'policy_sla' ? 'fact' : 'memory'
    if (opts.section && opts.section !== sec) continue
    if (opts.project && c.subjectId !== opts.project && c.subjectId !== 'global') continue
    out.push({
      id: c.claimId, owner: c.owner, section: sec, project: c.subjectId, key: c.qualifier || c.predicate,
      value: typeof c.value === 'string' ? c.value : c.valueJson, revision: 1,
      status: c.status === 'active' ? 'active' : 'reverted', sourceRef: c.sourceRef,
      updatedAt: Date.parse(c.tRecordedAt) || 0, brain: c.brain, sensitivity: c.sensitivity,
    })
  }
  const workDb = (deps.dualBrain.workAdapter as unknown as { getDatabase?: () => DatabaseSync }).getDatabase?.()
  const migrated = (workDb?.prepare("SELECT value FROM kb_meta WHERE key = 'owner_memory_migrated_v3'").get() as { value?: string } | undefined)?.value === '1'
  if (!migrated && deps.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='owner_memory'").get()) {
    for (const rec of deps.store.ownerMemory.listMemory(owner, opts)) {
      const sens = inferMemorySensitivity(rec)
      if (!canAccessBrainSensitivity(sens, maxSensitivity, isExternal)) continue
      out.push({ ...rec, brain: sens === 'l4' ? 'private' : 'work', sensitivity: sens })
    }
  }
  return out
}

export function writeCompatMemoryImpl(
  deps: CompatDeps,
  input: OwnerMemoryWrite,
): { applied: true, record: OwnerMemoryRecord & { brain?: BrainKind, sensitivity?: SensitivityLevel } } {
  const project = (input.project ?? 'global').trim() || 'global'
  const key = input.key.trim()
  const value = input.value.trim()
  const sourceRef = input.sourceRef ?? 'owner:local'
  const atIso = new Date(input.at).toISOString()
  const inferredSens = inferMemorySensitivity({ section: input.section, project, key, value, sourceRef })
  const targetBrain: BrainKind = (input.section === 'user' || input.section === 'soul' || inferredSens === 'l4') ? 'private' : 'work'
  const sensitivity: SensitivityLevel = targetBrain === 'private' ? 'l4' : 'normal'
  let writtenClaimId: string | undefined
  if (input.section === 'user' || input.section === 'soul') {
    if (input.owner !== deps.profileOwner) throw new Error('Private profile unavailable')
    const record = updateOwnerProfile(deps.memfs, { owner: input.owner, section: input.section, project, key }, value, input.at)
    return { applied: true, record }
  } else {
    writtenClaimId = deps.claims.reconcileClaim({
      owner: input.owner, brain: targetBrain, subjectId: project,
      predicate: input.section === 'fact' ? 'invariant' : 'decision', qualifier: key, value,
      effect: 'changes', trustTag: 'owner_verified', sensitivity, occurredAt: atIso, recordedAt: atIso, sourceRef,
    }).claim?.claimId
  }
  if (deps.store.ownerMemory.isOwnerMemoryWritesRetired()) {
    return {
      applied: true,
      record: {
        id: writtenClaimId ?? `mem_${createHash('sha256').update(JSON.stringify([input.owner, input.section, project, key])).digest('hex').slice(0, 24)}`,
        owner: input.owner, section: input.section, project, key, value, revision: 1,
        status: 'active', sourceRef, updatedAt: input.at, brain: targetBrain, sensitivity,
      },
    }
  }
  return deps.store.ownerMemory.writeMemory(input)
}

export function undoCompatMemoryImpl(deps: CompatDeps, owner: string, id: string, at: number): OwnerMemoryRecord | null {
  const row = deps.claims.getEvidenceRow(owner, id)
  if (!row) {
    return id.startsWith('profile_') && owner === deps.profileOwner ? removeOwnerProfileField(deps.memfs, owner, id) : null
  }
  const projects = deps.claims.projectClaims
  const claim = projects.parseRevision(row.legacy_claim_json)
  if (!claim && !id.startsWith('clm_')) return null
  const retracted = withStoreSavepoint(deps.db, () => {
    if (claim) {
      if (row.status !== 'active') return null
      const prior = row.supersedes_id && deps.claims.getEvidenceRow(owner, String(row.supersedes_id))
      const previous = prior && prior.status === 'superseded' ? projects.parseRevision(prior.legacy_claim_json) : null
      const undo = projects.ownerUndo({ owner, claim, previous, at })
      if (!undo) return null
      deps.store.personal.remember(undo, at)
    }
    return deps.claims.retractClaim(owner, id, { atIso: new Date(at).toISOString() })
  })
  if (!retracted) return null
  return {
    id, owner, section: claim ? 'memory' : 'fact', project: retracted.subjectId,
    key: retracted.qualifier || retracted.predicate,
    value: typeof retracted.value === 'string' ? retracted.value : retracted.valueJson,
    revision: claim?.revision ?? 1, status: 'reverted', sourceRef: retracted.sourceRef, updatedAt: at,
  }
}

export function retrieveClaimsAndConflicts(params: {
  claimsStore: ClaimsStore
  db: DatabaseSync
  getClaimReliabilities: (owner: string, ids: string[]) => ReadonlyMap<string, { multiplier: number }>
  owner: string
  query: string
  queryTokens: readonly string[]
  brainsQueried: readonly BrainKind[]
  candidateSubjects: Set<string>
  claimStatus: ClaimStatus | 'open' | 'all'
  maxSensitivity: SensitivityLevel
  isExternal: boolean
  allowedTags: Set<TrustTag> | null
  asOfIso?: string
  validAtIso?: string
}): { claimHits: RetrievedClaimHit[], conflicts: MemoryConflictGroup[] } {
  const {
    claimsStore, db, getClaimReliabilities, owner, query, queryTokens,
    brainsQueried, candidateSubjects, claimStatus, maxSensitivity, isExternal,
    allowedTags, asOfIso, validAtIso,
  } = params
  if (!claimsStore.hasClaims(owner)) {
    return { claimHits: [], conflicts: [] }
  }
  const aliasClaims = claimsStore.hasClaims(owner, 'alias_of')
    ? claimsStore.queryClaims({
        owner, brains: [...brainsQueried], predicate: 'alias_of',
        status: claimStatus, maxSensitivity, isExternalCaller: isExternal,
        asOfIso, validAtIso, limit: 500,
      })
    : []
  const qLower = query.toLowerCase()
  for (const c of aliasClaims) {
    const aliasVal = typeof c.value === 'string' ? c.value.toLowerCase() : c.valueJson.toLowerCase()
    if (qLower.includes(aliasVal) || queryTokens.some(t => aliasVal.includes(t))) {
      candidateSubjects.add(c.subjectId)
    }
  }
  const prefiltered = claimsStore.queryClaims({
    owner, brains: [...brainsQueried], subjectIds: [...candidateSubjects],
    keywords: [...queryTokens], status: claimStatus, maxSensitivity,
    isExternalCaller: isExternal, asOfIso, validAtIso, limit: 500,
  })
  const claimHits: RetrievedClaimHit[] = []
  const claimHitIds = new Set<string>()
  for (const c of prefiltered) {
    if (allowedTags && !allowedTags.has(c.trustTag)) continue
    const hay = `${c.subjectId} ${c.predicate} ${c.qualifier} ${typeof c.value === 'string' ? c.value : c.valueJson}`.toLowerCase()
    let matchScore = candidateSubjects.has(c.subjectId) ? 2.0 : 0
    if (hay.includes(qLower)) matchScore += 2.0
    for (const tok of queryTokens) {
      if (hay.includes(tok.toLowerCase())) matchScore += 0.65
    }
    if (matchScore > 0) {
      claimHits.push({ claim: c, score: matchScore * c.effectiveRankWeight })
      claimHitIds.add(c.claimId)
    }
  }
  const matchedSubjectIds = [...new Set(claimHits.map(h => h.claim.subjectId))]
  if (matchedSubjectIds.length > 0) {
    const slotPeers = claimsStore.queryClaims({
      owner, brains: [...brainsQueried], subjectIds: matchedSubjectIds,
      status: claimStatus, maxSensitivity, isExternalCaller: isExternal,
      asOfIso, validAtIso, limit: 200,
    })
    const matchedSlots = new Set(claimHits.map(h =>
      `${h.claim.brain}\0${h.claim.subjectId.toLowerCase()}\0${h.claim.predicate.toLowerCase()}\0${(h.claim.qualifier ?? '').toLowerCase()}`,
    ))
    for (const peer of slotPeers) {
      if (claimHitIds.has(peer.claimId) || (allowedTags && !allowedTags.has(peer.trustTag))) continue
      const slotKey = `${peer.brain}\0${peer.subjectId.toLowerCase()}\0${peer.predicate.toLowerCase()}\0${(peer.qualifier ?? '').toLowerCase()}`
      if (!matchedSlots.has(slotKey)) continue
      claimHits.push({ claim: peer, score: 0.5 * peer.effectiveRankWeight })
      claimHitIds.add(peer.claimId)
    }
  }
  const reliabilities = getClaimReliabilities(owner, [...claimHitIds])
  for (const hit of claimHits) {
    hit.score = Number((hit.score * (reliabilities.get(hit.claim.claimId)?.multiplier ?? 1)).toFixed(6))
  }
  claimHits.sort((a, b) => b.score - a.score)
  loadSupersededProvenanceForClaims(db, owner, claimHits)
  const contradictedIds = loadContradictionLinksForClaims(db, claimHits.map(h => h.claim.claimId))
  const conflicts = detectBitemporalConflicts(claimHits, { asOfIso, validAtIso, contradictedClaimIds: contradictedIds })
  return { claimHits, conflicts }
}

function parseClaimValueText(valueJson: unknown): string {
  const raw = String(valueJson ?? '')
  try {
    const parsed = JSON.parse(raw) as unknown
    return typeof parsed === 'string' ? parsed : raw
  } catch {
    return raw
  }
}

export function loadSupersededProvenanceForClaims(
  db: DatabaseSync | null | undefined,
  owner: string,
  hits: readonly RetrievedClaimHit[],
): void {
  if (!db || hits.length === 0) return
  const activeHits = hits.filter(h => h.claim.status === 'active')
  if (activeHits.length === 0) return

  const claims = ClaimsStore.openExisting(db)
  const byId = new Map<string, { claimId: string; valueJson: string; tValidTo: string | null; tRecordedAt: string; sourceRef: string }>()
  const supersedesIds = [...new Set(activeHits.map(h => h.claim.supersedesId).filter((id): id is string => Boolean(id)))]
  if (supersedesIds.length > 0) {
    try {
      const rows = claims?.supersededByIds(owner, supersedesIds) ?? []
      for (const r of rows) {
        const cid = String(r.claim_id)
        byId.set(cid, {
          claimId: cid,
          valueJson: String(r.value_json ?? ''),
          tValidTo: r.t_valid_to == null ? null : String(r.t_valid_to),
          tRecordedAt: String(r.t_recorded_at ?? ''),
          sourceRef: String(r.source_ref ?? ''),
        })
      }
    } catch {
      // The source may already have been removed.
    }
  }

  for (const hit of activeHits) {
    const c = hit.claim
    let prev = c.supersedesId ? byId.get(c.supersedesId) : undefined
    if (!prev) {
      try {
        const row = claims?.previousInSlot(owner, c.brain, c.subjectId, c.predicate, c.qualifier ?? '', c.claimId)
        if (row) {
          prev = {
            claimId: String(row.claim_id),
            valueJson: String(row.value_json ?? ''),
            tValidTo: row.t_valid_to == null ? null : String(row.t_valid_to),
            tRecordedAt: String(row.t_recorded_at ?? ''),
            sourceRef: String(row.source_ref ?? ''),
          }
        }
      } catch {
        // non-fatal
      }
    }
    if (!prev) continue
    const oldVal = parseClaimValueText(prev.valueJson)
    const newVal = typeof c.value === 'string' ? c.value : c.valueJson
    if (oldVal.trim().toLowerCase() === newVal.trim().toLowerCase()) continue
    hit.supersededProvenance = {
      previousClaimId: prev.claimId,
      oldValue: oldVal,
      newValue: newVal,
      changedAt: prev.tValidTo ?? c.tValidFrom,
      ...(prev.sourceRef ? { previousSourceRef: prev.sourceRef } : {}),
    }
  }
}

export interface RetrievedAnchorHitLike {
  anchor: KbAnchorV2Record
  verification?: VerifyAnchorResult
  score: number
}

export function collectAnchorHits(params: {
  anchors: AnchorIndex
  owner: string
  query: string
  queryTokens: readonly string[]
  brainsQueried: readonly BrainKind[]
  isExternal: boolean
  workspaceRoot?: string
}): RetrievedAnchorHitLike[] {
  const { anchors, owner, query, queryTokens, brainsQueried, isExternal, workspaceRoot } = params
  const anchorHits: RetrievedAnchorHitLike[] = []
  const qLower = query.toLowerCase()
  for (const brain of brainsQueried) {
    for (const anc of anchors.listV2Anchors(owner, { brain })) {
      if (isExternal && anc.brain === 'private') continue
      const hay = `${anc.repo} ${anc.filePath} ${anc.symbolId ?? ''} ${anc.discourseRef} ${anc.quote}`.toLowerCase()
      let score = hay.includes(qLower) ? 2.5 : 0
      for (const tok of queryTokens) if (hay.includes(tok.toLowerCase())) score += 0.8
      for (const sub of splitCodeIdentifier(anc.filePath)) if (qLower.includes(sub)) score += 0.7
      if (anc.symbolId) {
        for (const sub of splitCodeIdentifier(anc.symbolId)) if (qLower.includes(sub)) score += 1.0
      }
      if (score > 0) {
        const verification = workspaceRoot
          ? (anchors.verifyFastCached(owner, anc.anchorId, { workspaceRoot }) ?? undefined)
          : undefined
        anchorHits.push({ anchor: verification?.v2Anchor ?? anc, ...(verification ? { verification } : {}), score: Number(score.toFixed(6)) })
      }
    }
  }
  anchorHits.sort((a, b) => b.score - a.score)
  return anchorHits
}

const QUERY_EXPANSION_CACHE_TTL_MS = 10 * 60_000
const QUERY_EXPANSION_CACHE_MAX = 256

export async function expandQueryWithTriageModelImpl(params: {
  cache: Map<string, { terms: string[]; expiresAt: number }>
  query: string
  modelPort: ChatModelPort
  maxSensitivity: SensitivityLevel
  nowMs: () => number
}): Promise<string[]> {
  const { cache, query, modelPort, maxSensitivity, nowMs } = params
  const cacheKey = `${maxSensitivity}:${query.trim().toLowerCase()}`
  const now = nowMs()
  const cached = cache.get(cacheKey)
  if (cached && cached.expiresAt > now) {
    cache.delete(cacheKey)
    cache.set(cacheKey, cached)
    return cached.terms
  }
  try {
    const resp = await modelPort.turn({
      usageContext: { origin: 'reading', stage: 'digest', purpose: 'memory_conflict' },
      instructions: 'Expand the search query into up to 6 concise bilingual/synonym search keywords or phrases. Return strict JSON: {"terms":["..."]}.',
      messages: [{ role: 'user', content: query }],
      tools: [],
      sensitivity: maxSensitivity === 'l4' ? 'l4' : 'normal',
    })
    const trimmed = resp.text.trim()
    const first = trimmed.indexOf('{')
    const last = trimmed.lastIndexOf('}')
    let terms: string[] = []
    if (first >= 0 && last > first) {
      const parsed = JSON.parse(trimmed.slice(first, last + 1)) as { terms?: unknown }
      if (Array.isArray(parsed.terms)) terms = parsed.terms.map(t => String(t ?? '').trim()).filter(Boolean).slice(0, 6)
    }
    if (cache.size >= QUERY_EXPANSION_CACHE_MAX) {
      const oldestKey = cache.keys().next().value
      if (oldestKey !== undefined) cache.delete(oldestKey)
    }
    cache.set(cacheKey, { terms, expiresAt: now + QUERY_EXPANSION_CACHE_TTL_MS })
    return terms
  } catch {
    return []
  }
}
