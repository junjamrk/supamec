import type { DatabaseSync } from 'node:sqlite'
import type { ProjectClaims } from './project.ts'
import type { Claim } from '../select.ts'
import {
  computeClaimDecayFactor,
  mapClaimRow,
  type ClaimPredicate,
  type ClaimStatus,
  type KbClaimRecord,
} from '../claims-schema.ts'
import {
  trustWeight,
  type BrainKind,
  type SensitivityLevel,
} from '../trust.ts'

export const KB_CLAIM_WITH_PROVENANCE_SELECT = `
  SELECT c.*,
    prev.value_json AS prev_value_json,
    prev.legacy_claim_json AS prev_metadata,
    c.t_valid_from AS prev_t_valid_to,
    prev.claim_id AS prev_claim_id,
    successor.value_json AS next_value_json,
    successor.legacy_claim_json AS next_metadata,
    successor.t_valid_from AS next_t_valid_from,
    successor.claim_id AS next_claim_id
  FROM kb_claims c
  LEFT JOIN kb_claims prev ON prev.claim_id = c.supersedes_id AND prev.owner = c.owner AND prev.brain=c.brain AND prev.sensitivity=c.sensitivity
    AND (prev.status != 'retracted' OR json_type(prev.legacy_claim_json,'$.revision') IS NULL)
    AND (:asOf IS NULL OR prev.t_recorded_at <= :asOf)
  LEFT JOIN kb_claims successor ON successor.claim_id = (
    SELECT n.claim_id FROM kb_claims n
    WHERE n.owner = c.owner AND n.brain = c.brain
      AND n.subject_id = c.subject_id AND n.predicate = c.predicate AND n.qualifier = c.qualifier
      AND n.sensitivity = c.sensitivity AND (:asOf IS NULL OR n.t_recorded_at <= :asOf)
      AND json_extract(n.legacy_claim_json, '$.status') IS NOT 'candidate'
      AND (n.supersedes_id = c.claim_id OR (
        -- A backfill was already closed on receipt. Its successor predates the link.
        c.status = 'superseded' AND c.cardinality = 'single' AND c.t_recorded_at = c.t_expired_at
        AND n.t_valid_from > c.t_valid_from AND n.trust_tag != 'third_party_untrusted'
        AND n.status != 'contested'
      ))
    ORDER BY n.t_valid_from, n.t_recorded_at, n.claim_id LIMIT 1
  )
`

export function instant(iso: string): string {
  return new Date(iso).toISOString()
}

export function escapeSqlLike(raw: string): string {
  return raw.replace(/[\\%_]/gu, '\\$&')
}

export function isMemoryPausedInDb(db: DatabaseSync, owner: string): boolean {
  try {
    const has = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'kb_settings'").get()
    if (!has) return false
    const row = db.prepare('SELECT paused FROM kb_settings WHERE owner = ?').get(owner) as { paused?: number } | undefined
    return Number(row?.paused ?? 0) === 1
  } catch {
    return true
  }
}

export function claimAsKnown(row: Record<string, unknown>, asOf: string): KbClaimRecord {
  if (row.t_expired_at != null && String(row.t_expired_at) > asOf) {
    return mapClaimRow({
      ...row, status: 'active', t_valid_to: null, t_expired_at: null,
      readd_blocked_until: null, next_value_json: null,
    })
  }
  if (row.status === 'superseded' && row.next_t_valid_from != null) {
    return mapClaimRow({ ...row, t_valid_to: row.next_t_valid_from })
  }
  return mapClaimRow(row)
}

export function claimAt(row: Record<string, unknown>, asOf: string, validAt: string): KbClaimRecord | null {
  if (String(row.t_recorded_at) > asOf || String(row.t_valid_from) > validAt) return null
  const claim = claimAsKnown(row, asOf)
  if (claim.status === 'retracted') return null
  if (claim.tValidTo !== null && claim.tValidTo <= validAt) return null
  if (claim.tValidTo === null && (claim.tExpiredAt || claim.status === 'expired' || claim.status === 'superseded')) return null
  return claim.status === 'contested' || claim.status === 'active' ? claim : { ...claim, status: 'active' }
}

export function listSlotClaimsDb(
  db: DatabaseSync,
  owner: string,
  brain: BrainKind,
  subjectId: string,
  predicate: ClaimPredicate | string,
  qualifier = '',
  includeInactive = false,
): KbClaimRecord[] {
  const rows = db.prepare(`
    ${KB_CLAIM_WITH_PROVENANCE_SELECT}
    WHERE c.owner = ? AND c.brain = ? AND c.subject_id = ? AND c.predicate = ? AND c.qualifier = ?
      AND (? = 1 OR c.status IN ('active','contested'))
    ORDER BY c.t_valid_from DESC, c.t_recorded_at DESC, c.claim_id DESC
  `).all({ asOf: null }, owner, brain, subjectId, predicate, qualifier, includeInactive ? 1 : 0)
  return rows.map(r => mapClaimRow(r))
}

export function getClaimDb(db: DatabaseSync, owner: string, claimId: string): KbClaimRecord | null {
  const row = db.prepare(`
    ${KB_CLAIM_WITH_PROVENANCE_SELECT}
    WHERE c.owner = ? AND c.claim_id = ?
  `).get({ asOf: null }, owner, claimId)
  return row ? mapClaimRow(row) : null
}

export function queryClaimsInDb(
  db: DatabaseSync,
  nowMsFn: () => number,
  opts: {
    owner: string
    brain?: BrainKind
    brains?: readonly BrainKind[]
    subjectId?: string
    subjectIds?: readonly string[]
    keywords?: readonly string[]
    predicate?: ClaimPredicate | string
    status?: ClaimStatus | 'open' | 'all'
    asOfIso?: string
    validAtIso?: string
    maxSensitivity?: SensitivityLevel
    isExternalCaller?: boolean
    limit?: number
    ignorePause?: boolean
  },
  projects: ProjectClaims,
): Array<KbClaimRecord & { effectiveRankWeight: number }> {
  if (!opts.ignorePause && isMemoryPausedInDb(db, opts.owner)) {
    return []
  }
  const allowedBrains = opts.isExternalCaller
    ? ['work' as const]
    : (opts.brains && opts.brains.length > 0
        ? opts.brains
        : (opts.brain ? [opts.brain] : (opts.maxSensitivity === 'l4' ? ['work' as const, 'private' as const] : ['work' as const])))

  const nowMs = nowMsFn()
  const asOf = opts.asOfIso ? instant(opts.asOfIso) : new Date(nowMs).toISOString()
  const validAt = opts.validAtIso ? instant(opts.validAtIso) : asOf
  const snapshot = !opts.status || opts.status === 'open' || opts.status === 'active'
  const maxSens = opts.isExternalCaller ? 'normal' : (opts.maxSensitivity ?? 'l4')

  const baseParams: Array<string | number | null> = [opts.owner]
  let statusFilter = opts.asOfIso ? 'c.t_recorded_at <= :asOf' : '1=1'
  if (snapshot) {
    statusFilter = [
      'c.t_recorded_at <= :asOf',
      'AND c.t_valid_from <= ?',
      "AND (c.status != 'retracted' OR (c.t_expired_at IS NOT NULL AND c.t_expired_at > :asOf))",
      'AND (c.t_valid_to IS NULL OR c.t_valid_to > ? OR (c.t_expired_at IS NOT NULL AND c.t_expired_at > :asOf))',
      "AND NOT (c.status = 'expired' AND (c.t_expired_at IS NULL OR c.t_expired_at <= :asOf) AND (c.t_valid_to IS NULL OR c.t_valid_to <= ?))",
    ].join(' ')
    baseParams.push(validAt, validAt, validAt)
  } else {
    if (opts.status && opts.status !== 'all') {
      statusFilter += ' AND c.status = ?'
      baseParams.push(opts.status)
    }
    if (opts.validAtIso) {
      statusFilter += ' AND c.t_valid_from <= ? AND (c.t_valid_to IS NULL OR c.t_valid_to > ?)'
      baseParams.push(validAt, validAt)
    }
  }

  let sensitivityFilter = ''
  if (opts.isExternalCaller) {
    sensitivityFilter = "AND c.brain != 'private' AND c.sensitivity = 'normal'"
  } else if (maxSens === 'normal') {
    sensitivityFilter = "AND c.sensitivity = 'normal'"
  } else if (maxSens === 'unknown') {
    sensitivityFilter = "AND c.sensitivity != 'l4'"
  }

  const placeholders = allowedBrains.map(() => '?').join(', ')
  baseParams.push(...allowedBrains)

  let subjectClause = ''
  if (opts.subjectId) {
    subjectClause = 'AND c.subject_id = ?'
    baseParams.push(opts.subjectId)
  } else if (opts.subjectIds && opts.subjectIds.length > 0 && (!opts.keywords || opts.keywords.length === 0)) {
    const subPlaceholders = opts.subjectIds.map(() => '?').join(', ')
    subjectClause = `AND c.subject_id IN (${subPlaceholders})`
    baseParams.push(...opts.subjectIds)
  }

  const predClause = opts.predicate ? 'AND c.predicate = ?' : ''
  if (opts.predicate) baseParams.push(opts.predicate)

  let keywordClause = ''
  const cleanKeywords = (opts.keywords ?? [])
    .map(k => k.trim().toLowerCase())
    .filter(k => k.length >= 2 || (k.length === 1 && /[^a-z0-9]/iu.test(k)))
    .slice(0, 16)
  const cleanSubjects = (opts.subjectIds ?? []).map(s => s.trim()).filter(Boolean)
  if (cleanKeywords.length > 0 || (cleanSubjects.length > 0 && !opts.subjectId)) {
    const orClauses: string[] = []
    if (cleanSubjects.length > 0 && !opts.subjectId) {
      const subPh = cleanSubjects.map(() => '?').join(', ')
      orClauses.push(`c.subject_id IN (${subPh})`)
      baseParams.push(...cleanSubjects)
    }
    for (const kw of cleanKeywords) {
      const pat = `%${escapeSqlLike(kw)}%`
      orClauses.push("(lower(c.subject_id) LIKE ? ESCAPE '\\' OR lower(c.predicate) LIKE ? ESCAPE '\\' OR lower(c.qualifier) LIKE ? ESCAPE '\\' OR lower(CASE WHEN json_valid(c.value_json) AND json_type(c.value_json) = 'text' THEN json_extract(c.value_json, '$') ELSE c.value_json END) LIKE ? ESCAPE '\\')")
      baseParams.push(pat, pat, pat, pat)
    }
    if (orClauses.length > 0) {
      keywordClause = `AND (${orClauses.join(' OR ')})`
    }
  }

  const maxLimit = Math.max(1, Math.min(1000, opts.limit ?? 50))
  const batchSize = Math.min(1000, Math.max(maxLimit * 4, 200))

  const buildPageQuery = (withCursor: boolean) => db.prepare(`
    WITH candidate_claims AS (
      SELECT c.*
      FROM kb_claims c
      WHERE c.owner = ?
        AND ${statusFilter}
        AND c.brain IN (${placeholders})
        ${sensitivityFilter}
        AND json_type(c.legacy_claim_json,'$.projectRevisionAlias') IS NULL
        ${opts.isExternalCaller ? "AND json_type(c.legacy_claim_json,'$.revision') IS NULL" : ''}
        ${subjectClause}
        ${predClause}
        ${keywordClause}
        ${withCursor ? 'AND (c.t_valid_from < ? OR (c.t_valid_from = ? AND (c.t_recorded_at < ? OR (c.t_recorded_at = ? AND c.claim_id < ?))))' : ''}
      ORDER BY c.t_valid_from DESC, c.t_recorded_at DESC, c.claim_id DESC
      LIMIT ?
    )
    SELECT c.*,
      prev.value_json AS prev_value_json,
      prev.legacy_claim_json AS prev_metadata,
      c.t_valid_from AS prev_t_valid_to,
      prev.claim_id AS prev_claim_id,
      successor.value_json AS next_value_json,
      successor.legacy_claim_json AS next_metadata,
      successor.t_valid_from AS next_t_valid_from,
      successor.claim_id AS next_claim_id
    FROM candidate_claims c
    LEFT JOIN kb_claims prev ON prev.claim_id = c.supersedes_id AND prev.owner = c.owner AND prev.brain=c.brain AND prev.sensitivity=c.sensitivity
      AND (prev.status != 'retracted' OR json_type(prev.legacy_claim_json,'$.revision') IS NULL)
      AND (:asOf IS NULL OR prev.t_recorded_at <= :asOf)
    LEFT JOIN kb_claims successor ON successor.claim_id = (
      SELECT n.claim_id FROM kb_claims n
      WHERE n.owner = c.owner AND n.brain = c.brain
        AND n.subject_id = c.subject_id AND n.predicate = c.predicate AND n.qualifier = c.qualifier
        AND n.sensitivity = c.sensitivity AND (:asOf IS NULL OR n.t_recorded_at <= :asOf)
        AND json_extract(n.legacy_claim_json, '$.status') IS NOT 'candidate'
        AND (n.supersedes_id = c.claim_id OR (
          c.status = 'superseded' AND c.cardinality = 'single' AND c.t_recorded_at = c.t_expired_at
          AND n.t_valid_from > c.t_valid_from AND n.trust_tag != 'third_party_untrusted'
          AND n.status != 'contested'
        ))
      ORDER BY n.t_valid_from, n.t_recorded_at, n.claim_id LIMIT 1
    )
    ORDER BY c.t_valid_from DESC, c.t_recorded_at DESC, c.claim_id DESC
  `)

  const firstStmt = buildPageQuery(false)
  let nextStmt: ReturnType<typeof buildPageQuery> | null = null
  const asOfParam = { asOf: snapshot || opts.asOfIso ? asOf : null }

  const matched: Array<KbClaimRecord & { effectiveRankWeight: number }> = []
  const visible = (revision: Claim | null) =>
    !revision || (!opts.isExternalCaller && projects.readableHead(opts.owner, revision) !== null)

  let cursor: { validFrom: string; recordedAt: string; claimId: string } | null = null
  for (let page = 0; page < 40; page += 1) {
    const rows = (cursor === null
      ? firstStmt.all(asOfParam, ...baseParams, batchSize)
      : (nextStmt ??= buildPageQuery(true)).all(
          asOfParam,
          ...baseParams,
          cursor.validFrom,
          cursor.validFrom,
          cursor.recordedAt,
          cursor.recordedAt,
          cursor.claimId,
          batchSize,
        )) as Array<Record<string, unknown>>

    for (const r of rows) {
      const revision = projects.parseRevision(r.legacy_claim_json)
      if (!visible(revision)) continue
      if ((revision && !r.prev_claim_id) || !visible(projects.parseRevision(r.prev_metadata))) {
        r.prev_value_json = null
        r.supersedes_id = null
      }
      if (!visible(projects.parseRevision(r.next_metadata))) r.next_value_json = null
      const claim = snapshot ? claimAt(r, asOf, validAt) : opts.asOfIso ? claimAsKnown(r, asOf) : mapClaimRow(r)
      if (!claim || (opts.status && opts.status !== 'open' && opts.status !== 'all' && claim.status !== opts.status)) continue
      if (opts.isExternalCaller && (claim.brain === 'private' || claim.sensitivity !== 'normal')) continue
      if (maxSens === 'normal' && claim.sensitivity !== 'normal') continue
      if (maxSens === 'unknown' && claim.sensitivity === 'l4') continue
      if (!snapshot && opts.validAtIso) {
        if (claim.tValidFrom > validAt) continue
        if (claim.tValidTo !== null && claim.tValidTo <= validAt) continue
      }
      const decay = computeClaimDecayFactor(claim, nowMs)
      const reinforceBoost = Math.min(0.25, claim.reinforcementCount * 0.02)
      const consolidatedBoost = claim.consolidationScope === 'agent_consolidated' ? 0.08 : 0
      const weight = Number(((trustWeight(claim.trustTag) + reinforceBoost + consolidatedBoost) * decay * Math.max(0.1, claim.confidence)).toFixed(6))
      matched.push({ ...claim, effectiveRankWeight: weight })
    }

    if (rows.length < batchSize || matched.length >= Math.max(maxLimit * 3, 150)) {
      break
    }
    const last = rows[rows.length - 1]!
    cursor = {
      validFrom: String(last.t_valid_from),
      recordedAt: String(last.t_recorded_at),
      claimId: String(last.claim_id),
    }
  }

  matched.sort((a, b) =>
    b.effectiveRankWeight - a.effectiveRankWeight
    || b.tValidFrom.localeCompare(a.tValidFrom)
    || a.claimId.localeCompare(b.claimId),
  )
  return matched.slice(0, maxLimit)
}
