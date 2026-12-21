import { immutableSet } from '../../sdk/collections.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ProjectClaims } from './project.ts'
import type { Claim } from '../select.ts'
import {
  CLAIM_PREDICATE_SPECS,
  computeClaimDecayFactor,
  formatClaimProvenanceFootnote,
  formatClaimValueText,
  mapClaimRow,
  resolveClaimPredicateSpec,
  serializeValue,
  TRUST_RANK,
  type ClaimPredicate,
  type ClaimPredicateSpec,
  type ClaimReconcileEffect,
  type ClaimStatus,
  type KbClaimProvenance,
  type KbClaimRecord,
  type ReconcileClaimInput,
  type ReconcileClaimResult,
} from '../claims-schema.ts'
import {
  normalizeSensitivity,
  normalizeTrustTag,
  trustWeight,
  type BrainKind,
  type SensitivityLevel,
} from '../trust.ts'

const TOPIC_SCOPED_SINGLE_PREDICATES = immutableSet(['decision', 'commitment', 'risk'])
const TOMBSTONE_TTL_MS = 14 * 86_400_000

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

function instant(iso: string): string {
  return new Date(iso).toISOString()
}

function claimAsKnown(row: Record<string, unknown>, asOf: string): KbClaimRecord {
  if (row.t_expired_at != null && String(row.t_expired_at) > asOf) {
    return mapClaimRow({
      ...row, status: 'active', t_valid_to: null, t_expired_at: null,
      readd_blocked_until: null, next_value_json: null,
    })
  }
  // A later backfill can shorten the stored interval beyond what was known then.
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

function hasTable(db: DatabaseSync, tableName: string): boolean {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(tableName))
  } catch {
    return false
  }
}

function stripNodePrefix(raw: string): string {
  return raw.trim().replace(/^(?:subj|subject|topic|claim|sit|art|ep|kb|page):/iu, '').trim().toLowerCase()
}

function findMatchingBlockedEdgeTombstone(
  db: DatabaseSync,
  owner: string,
  occurredMs: number,
  candidates: readonly string[],
): string | null {
  if (!hasTable(db, 'blocked_edge_tombstones')) return null
  const cleanTokens = new Set(candidates.map(stripNodePrefix).filter(Boolean))
  if (cleanTokens.size < 2) return null
  const rows = db.prepare(`
    SELECT node_a, node_b, created_at
    FROM blocked_edge_tombstones
    WHERE owner = ?
  `).all(owner) as Array<{ node_a: string; node_b: string; created_at: number }>
  for (const row of rows) {
    const blockedUntilMs = Number(row.created_at) + TOMBSTONE_TTL_MS
    if (!Number.isFinite(blockedUntilMs) || blockedUntilMs <= occurredMs) continue
    const a = stripNodePrefix(String(row.node_a))
    const b = stripNodePrefix(String(row.node_b))
    if (a && b && cleanTokens.has(a) && cleanTokens.has(b)) {
      return new Date(blockedUntilMs).toISOString()
    }
  }
  return null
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

export function reconcileClaimInDb(
  db: DatabaseSync,
  nowMs: () => number,
  withSavepoint: <T>(work: () => T) => T,
  input: ReconcileClaimInput,
): ReconcileClaimResult {
  const spec = resolveClaimPredicateSpec(input.predicate, {
    cardinality: input.cardinality,
    decayTier: input.decayTier,
  })
  const qualifier = (input.qualifier ?? '').trim()
  const subjectId = input.subjectId.trim()
  if (!subjectId) throw new Error('subjectId must be non-empty')

  const defaultSens: SensitivityLevel = input.brain === 'private' ? 'l4' : 'normal'
  const sensitivity = normalizeSensitivity(input.sensitivity ?? defaultSens, defaultSens)
  if (input.brain === 'work' && sensitivity === 'l4') {
    throw new Error('Loophole 6 blocked: L4 claim cannot be stored in work brain')
  }

  const trustTag = normalizeTrustTag(input.trustTag ?? 'owner_verified')
  const cardinality = input.cardinality
    ?? (qualifier && TOPIC_SCOPED_SINGLE_PREDICATES.has(spec.predicate) ? 'single' : spec.cardinality)
  const decayTier = input.decayTier ?? spec.decayTier
  const nowIso = input.recordedAt ? instant(input.recordedAt) : new Date(nowMs()).toISOString()
  const occurredAt = input.occurredAt ? instant(input.occurredAt) : nowIso
  const validTo = input.tValidTo ? instant(input.tValidTo) : null
  const expiredAt = input.tExpiredAt ? instant(input.tExpiredAt) : null
  if (validTo && validTo <= occurredAt) throw new RangeError('Empty claim validity interval')
  const effect: ClaimReconcileEffect = input.effect ?? 'changes'
  const { valueJson, normalizedText } = serializeValue(input.value)
  const confidence = Math.max(0, Math.min(1, input.confidence ?? (trustTag === 'owner_verified' ? 0.92 : 0.78)))

  return withSavepoint(() => {
    const history = listSlotClaimsDb(db, input.owner, input.brain, subjectId, spec.predicate, qualifier, true)
    for (const tomb of history) {
      if (effect !== 'ends' && tomb.status === 'retracted' && tomb.readdBlockedUntil && tomb.readdBlockedUntil > nowIso) {
        const tombText = serializeValue(tomb.value).normalizedText
        if (tombText === normalizedText) {
          return {
            action: 'NOOP',
            claim: null,
            supersededIds: [],
            contestedIds: [],
            cascadedClosedIds: [],
            reason: `Blocked by readd_blocked_until (${tomb.readdBlockedUntil})`,
          }
        }
      }
    }

    if (effect !== 'ends') {
      const edgeBlockedUntil = findMatchingBlockedEdgeTombstone(db, input.owner, Date.parse(nowIso), [
        subjectId,
        qualifier,
        normalizedText,
        input.sourceRef,
      ])
      if (edgeBlockedUntil) {
        return {
          action: 'NOOP',
          claim: null,
          supersededIds: [],
          contestedIds: [],
          cascadedClosedIds: [],
          reason: `Blocked by blocked_edge_tombstones readd_blocked_until (${edgeBlockedUntil})`,
        }
      }
    }

    const activeSlot = history.filter(c => (c.status === 'active' || c.status === 'contested')
      && (!c.tValidTo || c.tValidTo > occurredAt) && (!c.tExpiredAt || c.tExpiredAt > nowIso))

    const protectedClaim = activeSlot.find(claim => claim.trustTag === 'owner_verified')
    if (protectedClaim && input.ambientInference && trustTag !== 'owner_verified' &&
        (effect === 'ends' || normalizedText !== serializeValue(protectedClaim.value).normalizedText)) {
      return {
        action: 'NOOP', claim: protectedClaim, supersededIds: [], contestedIds: [], cascadedClosedIds: [],
        reason: 'owner_verified claim is immune to ambient inference overwrite',
      }
    }

    if (effect === 'ends') {
      const endedIds: string[] = []
      const cascadedClosedIds: string[] = []

      for (const cur of activeSlot) {
        const matchesValue = input.value === null || input.value === undefined || input.value === ''
          || serializeValue(cur.value).normalizedText === normalizedText
        if (!matchesValue) continue
        if (occurredAt >= cur.tValidFrom) {
          db.prepare(`
            UPDATE kb_claims
            SET status = 'expired', t_valid_to = ?, t_expired_at = ?
            WHERE claim_id = ?
          `).run(occurredAt, nowIso, cur.claimId)
          endedIds.push(cur.claimId)
        }
      }

      if (spec.predicate === 'current_role' && endedIds.length > 0) {
        const cascadePreds = (Object.values(CLAIM_PREDICATE_SPECS) as ClaimPredicateSpec[])
          .filter(p => p.cascadesOnRoleEnd)
          .map(p => p.predicate)
        for (const pred of cascadePreds) {
          const openRows = db.prepare(`
            SELECT * FROM kb_claims
            WHERE owner = ? AND brain = ? AND subject_id = ? AND predicate = ? AND status IN ('active','contested')
          `).all(input.owner, input.brain, subjectId, pred).map(r => mapClaimRow(r))
          for (const row of openRows) {
            if (input.ambientInference && trustTag !== 'owner_verified' && row.trustTag === 'owner_verified') continue
            if (occurredAt >= row.tValidFrom && (!row.tValidTo || row.tValidTo > occurredAt)) {
              db.prepare(`
                UPDATE kb_claims
                SET status = 'expired', t_valid_to = ?, t_expired_at = ?
                WHERE claim_id = ?
              `).run(occurredAt, nowIso, row.claimId)
              cascadedClosedIds.push(row.claimId)
            }
          }
        }
      }

      return {
        action: 'END',
        claim: null,
        supersededIds: endedIds,
        contestedIds: [],
        cascadedClosedIds,
        reason: `Ended ${endedIds.length} claim(s) (cascaded ${cascadedClosedIds.length})`,
      }
    }

    const exactMatch = activeSlot.find(c =>
      c.tValidFrom <= occurredAt && serializeValue(c.value).normalizedText === normalizedText)
    if (exactMatch) {
      const duplicate = db.prepare(`
        SELECT 1 FROM kb_claim_sources
        WHERE claim_id = ? AND source_ref = ? AND observed_at = ? AND trust_tag = ? AND quote IS ?
      `).get(exactMatch.claimId, input.sourceRef, nowIso, trustTag, input.sourceQuote ?? null)
      if (duplicate) {
        return {
          action: 'NOOP', claim: exactMatch, supersededIds: [], contestedIds: [], cascadedClosedIds: [],
          reason: 'Observation already recorded',
        }
      }
      const weakerEvidence = TRUST_RANK[trustTag] < TRUST_RANK[exactMatch.trustTag]
      const nextTrust = TRUST_RANK[trustTag] > TRUST_RANK[exactMatch.trustTag] ? trustTag : exactMatch.trustTag
      const nextConf = weakerEvidence ? exactMatch.confidence
        : trustTag !== exactMatch.trustTag ? confidence : Math.min(1, Math.max(exactMatch.confidence, confidence) + 0.03)
      db.prepare(`
        UPDATE kb_claims
        SET trust_tag = ?, confidence = ?, reinforcement_count = reinforcement_count + 1
        WHERE claim_id = ?
      `).run(nextTrust, nextConf, exactMatch.claimId)
      db.prepare(`
        INSERT INTO kb_claim_sources(id, claim_id, source_ref, quote, trust_tag, observed_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        `csrc_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        exactMatch.claimId,
        input.sourceRef,
        input.sourceQuote ?? null,
        trustTag,
        nowIso,
      )
      return {
        action: 'REINFORCE',
        claim: getClaimDb(db, input.owner, exactMatch.claimId),
        supersededIds: [],
        contestedIds: [],
        cascadedClosedIds: [],
        reason: 'Reinforced matching active claim via kb_claim_sources without mutating t_recorded_at',
      }
    }

    if (effect === 'repeats') {
      return {
        action: 'NOOP', claim: null, supersededIds: [], contestedIds: [], cascadedClosedIds: [],
        reason: 'No matching claim to reinforce',
      }
    }

    const insertNewClaim = (opts: {
      status: ClaimStatus
      supersedesId: string | null
      tValidTo: string | null
      tExpiredAt?: string | null
      holderId?: string | null
    }): KbClaimRecord => {
      const claimId = `clm_${randomUUID().replace(/-/g, '').slice(0, 16)}`
      const alreadyEnded = opts.status === 'active' && (
        (opts.tValidTo && opts.tValidTo <= nowIso) || (opts.tExpiredAt && opts.tExpiredAt <= nowIso)
      )
      const effectiveHolderId = opts.holderId !== undefined
        ? opts.holderId
        : (trustTag === 'third_party_untrusted' ? (input.holderId ?? input.sourceRef) : (input.holderId ?? null))
      db.prepare(`
        INSERT INTO kb_claims(
          claim_id, owner, brain, subject_id, predicate, qualifier, value_json,
          cardinality, decay_tier, trust_tag, sensitivity, status, supersedes_id,
          t_valid_from, t_valid_to, t_recorded_at, t_expired_at,
          source_ref, source_quote, confidence, upvote_count, reinforcement_count, holder_id, last_upvoted_at, readd_blocked_until, legacy_claim_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, NULL, NULL, ?)
      `).run(
        claimId,
        input.owner,
        input.brain,
        subjectId,
        spec.predicate,
        qualifier,
        valueJson,
        cardinality,
        decayTier,
        trustTag,
        sensitivity,
        alreadyEnded ? 'expired' : opts.status,
        opts.supersedesId,
        occurredAt,
        opts.tValidTo,
        nowIso,
        opts.tExpiredAt ?? (alreadyEnded ? nowIso : null),
        input.sourceRef,
        input.sourceQuote ?? null,
        confidence,
        effectiveHolderId,
        input.evidenceScope ? JSON.stringify(input.evidenceScope) : null,
      )
      db.prepare(`
        INSERT INTO kb_claim_sources(id, claim_id, source_ref, quote, trust_tag, observed_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        `csrc_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        claimId,
        input.sourceRef,
        input.sourceQuote ?? null,
        trustTag,
        nowIso,
      )
      return getClaimDb(db, input.owner, claimId)!
    }

    const authoritativeSlot = activeSlot.filter(
      c => !(c.trustTag === 'third_party_untrusted' && c.holderId !== null),
    )

    if (cardinality === 'single' && effect !== 'contradicts' && effect !== 'unrelated' && !input.unordered) {
      const ordered = history.filter(c => c.trustTag !== 'third_party_untrusted')
      const next = ordered.findLast(c => c.tValidFrom > occurredAt)
      const previous = ordered.find(c => c.tValidFrom <= occurredAt && (!c.tValidTo || c.tValidTo > occurredAt))
      if (next || (previous?.tValidTo && previous.tExpiredAt)) {
        if (trustTag === 'third_party_untrusted' || (previous && TRUST_RANK[trustTag] < TRUST_RANK[previous.trustTag])) {
          return {
            action: 'NOOP', claim: null, supersededIds: [], contestedIds: [], cascadedClosedIds: [],
            reason: 'Ignored lower-trust historical backfill',
          }
        }
        if (previous && serializeValue(previous.value).normalizedText === normalizedText) {
          return {
            action: 'NOOP', claim: previous, supersededIds: [], contestedIds: [], cascadedClosedIds: [],
            reason: 'Claim already recorded for this interval',
          }
        }
        const end = [next?.tValidFrom, previous?.tValidTo, validTo].filter((s): s is string => !!s).sort()[0]
        const historical = insertNewClaim({
          status: next && next.tValidFrom === end ? 'superseded' : 'expired',
          supersedesId: previous?.claimId ?? null,
          tValidTo: end ?? null,
          tExpiredAt: nowIso,
        })
        if (previous) {
          db.prepare('UPDATE kb_claims SET t_valid_to = ? WHERE claim_id = ?').run(occurredAt, previous.claimId)
        }
        return {
          action: 'ADD', claim: historical, supersededIds: [], contestedIds: [], cascadedClosedIds: [],
          reason: 'Recorded historical backfill without replacing the current claim',
        }
      }
    }

    if (authoritativeSlot.length === 0 || (cardinality === 'multi' && effect !== 'contradicts') || effect === 'unrelated') {
      const added = insertNewClaim({
        status: 'active',
        supersedesId: null,
        tValidTo: validTo,
        tExpiredAt: expiredAt,
      })
      return {
        action: 'ADD',
        claim: added,
        supersededIds: [],
        contestedIds: [],
        cascadedClosedIds: [],
        reason: 'Added new claim to slot',
      }
    }

    const newestActive = authoritativeSlot[0]!

    const verifiedActive = authoritativeSlot.find(c => c.trustTag === 'owner_verified')
    if (trustTag === 'third_party_untrusted') {
      const takeClaim = insertNewClaim({
        status: 'active',
        supersedesId: null,
        tValidTo: null,
        holderId: input.holderId ?? input.sourceRef,
      })
      return {
        action: 'ADD',
        claim: takeClaim,
        supersededIds: [],
        contestedIds: [],
        cascadedClosedIds: [],
        reason: `Recorded third_party_untrusted claim as Take (holder_id=${takeClaim.holderId}) without altering owner_verified status`,
      }
    }

    if (verifiedActive && TRUST_RANK[trustTag] < TRUST_RANK.owner_verified) {
      const contested = insertNewClaim({
        status: 'contested',
        supersedesId: null,
        tValidTo: null,
      })
      db.prepare("UPDATE kb_claims SET status = 'contested' WHERE claim_id = ?").run(verifiedActive.claimId)
      return {
        action: 'CONTEST',
        claim: contested,
        supersededIds: [],
        contestedIds: [verifiedActive.claimId, contested.claimId],
        cascadedClosedIds: [],
        reason: `Conflict on ${spec.predicate}: kept existing owner_verified claim and incoming claim as contested`,
      }
    }

    const isLowerTrustPeer = TRUST_RANK[trustTag] < TRUST_RANK[newestActive.trustTag]
    const isUnorderedPeerCrossSource =
      TRUST_RANK[trustTag] === TRUST_RANK[newestActive.trustTag]
      && input.sourceRef !== newestActive.sourceRef
      && newestActive.trustTag !== 'owner_verified'
      && (occurredAt === newestActive.tValidFrom || nowIso < newestActive.tRecordedAt || Boolean(input.unordered))
    if (effect === 'contradicts' || Boolean(input.unordered) || isLowerTrustPeer || isUnorderedPeerCrossSource) {
      const contestedIds: string[] = []
      for (const peer of authoritativeSlot) {
        if (peer.status !== 'contested') {
          db.prepare("UPDATE kb_claims SET status = 'contested' WHERE claim_id = ?").run(peer.claimId)
        }
        contestedIds.push(peer.claimId)
      }
      const contested = insertNewClaim({
        status: 'contested',
        supersedesId: null,
        tValidTo: null,
      })
      contestedIds.push(contested.claimId)
      return {
        action: 'CONTEST',
        claim: contested,
        supersededIds: [],
        contestedIds,
        cascadedClosedIds: [],
        reason: `Unordered or lower-trust cross-source conflict on ${spec.predicate}${qualifier ? `:${qualifier}` : ''}`,
      }
    }

    const supersededIds: string[] = []
    for (const old of authoritativeSlot) {
      db.prepare(`
        UPDATE kb_claims
        SET status = 'superseded', t_valid_to = ?, t_expired_at = ?
        WHERE claim_id = ?
      `).run(occurredAt, nowIso, old.claimId)
      supersededIds.push(old.claimId)
    }
    const replacement = insertNewClaim({
      status: 'active',
      supersedesId: newestActive.claimId,
      tValidTo: validTo,
      tExpiredAt: expiredAt,
    })
    const previousValue = formatClaimValueText(newestActive.value, newestActive.valueJson)
    const replacedByValue = formatClaimValueText(replacement.value, replacement.valueJson)
    const provenance: KbClaimProvenance = replacement.provenance ?? {
      previousValue,
      supersededAt: occurredAt,
      replacedByValue,
      supersededClaimId: newestActive.claimId,
      replacingClaimId: replacement.claimId,
      footnote: formatClaimProvenanceFootnote({ previousValue, supersededAt: occurredAt, replacedByValue }),
    }
    return {
      action: 'SUPERSEDE',
      claim: replacement,
      supersededIds,
      contestedIds: [],
      cascadedClosedIds: [],
      reason: `Superseded ${supersededIds.join(', ')}`,
      provenance,
    }
  })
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
  },
  projects: ProjectClaims,
): Array<KbClaimRecord & { effectiveRankWeight: number }> {
  const allowedBrains = opts.isExternalCaller
    ? ['work' as const]
    : (opts.brains && opts.brains.length > 0
        ? opts.brains
        : (opts.brain ? [opts.brain] : (opts.maxSensitivity === 'l4' ? ['work' as const, 'private' as const] : ['work' as const])))

  const nowMs = nowMsFn()
  const asOf = opts.asOfIso ? instant(opts.asOfIso) : new Date(nowMs).toISOString()
  const validAt = opts.validAtIso ? instant(opts.validAtIso) : asOf
  const snapshot = !opts.status || opts.status === 'open' || opts.status === 'active'
  const params: Array<string | number | null> = [opts.owner]
  let statusFilter = opts.asOfIso ? 'c.t_recorded_at <= :asOf' : '1=1'
  if (snapshot) {
    statusFilter = 'c.t_recorded_at <= :asOf AND c.t_valid_from <= ?'
    params.push(validAt)
  } else if (opts.status && opts.status !== 'all') {
    statusFilter += ' AND c.status = ?'
    params.push(opts.status)
  }

  const placeholders = allowedBrains.map(() => '?').join(', ')
  params.push(...allowedBrains)

  let subjectClause = ''
  if (opts.subjectId) {
    subjectClause = 'AND c.subject_id = ?'
    params.push(opts.subjectId)
  } else if (opts.subjectIds && opts.subjectIds.length > 0 && (!opts.keywords || opts.keywords.length === 0)) {
    const subPlaceholders = opts.subjectIds.map(() => '?').join(', ')
    subjectClause = `AND c.subject_id IN (${subPlaceholders})`
    params.push(...opts.subjectIds)
  }

  const predClause = opts.predicate ? 'AND c.predicate = ?' : ''
  if (opts.predicate) params.push(opts.predicate)

  let keywordClause = ''
  const cleanKeywords = (opts.keywords ?? []).map(k => k.trim().toLowerCase()).filter(k => k.length >= 2).slice(0, 16)
  const cleanSubjects = (opts.subjectIds ?? []).map(s => s.trim()).filter(Boolean)
  if (cleanKeywords.length > 0 || (cleanSubjects.length > 0 && !opts.subjectId)) {
    const orClauses: string[] = []
    if (cleanSubjects.length > 0 && !opts.subjectId) {
      const subPh = cleanSubjects.map(() => '?').join(', ')
      orClauses.push(`c.subject_id IN (${subPh})`)
      params.push(...cleanSubjects)
    }
    for (const kw of cleanKeywords) {
      const pat = `%${kw}%`
      orClauses.push('(lower(c.subject_id) LIKE ? OR lower(c.predicate) LIKE ? OR lower(c.qualifier) LIKE ? OR lower(c.value_json) LIKE ?)')
      params.push(pat, pat, pat, pat)
    }
    if (orClauses.length > 0) {
      keywordClause = `AND (${orClauses.join(' OR ')})`
    }
  }

  const rows = db.prepare(`
    ${KB_CLAIM_WITH_PROVENANCE_SELECT}
    WHERE c.owner = ?
      AND ${statusFilter}
      AND c.brain IN (${placeholders})
      AND json_type(c.legacy_claim_json,'$.projectRevisionAlias') IS NULL
      ${opts.isExternalCaller ? "AND json_type(c.legacy_claim_json,'$.revision') IS NULL" : ''}
      ${subjectClause}
      ${predClause}
      ${keywordClause}
    ORDER BY c.t_valid_from DESC, c.t_recorded_at DESC
  `).all({ asOf: snapshot || opts.asOfIso ? asOf : null }, ...params)

  const maxSens = opts.isExternalCaller ? 'normal' : (opts.maxSensitivity ?? 'l4')

  const matched: Array<KbClaimRecord & { effectiveRankWeight: number }> = []
  const visible = (revision: Claim | null) =>
    !revision || (!opts.isExternalCaller && projects.readableHead(opts.owner, revision) !== null)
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
    const weight = Number(((trustWeight(claim.trustTag) + reinforceBoost) * decay * Math.max(0.1, claim.confidence)).toFixed(6))
    matched.push({ ...claim, effectiveRankWeight: weight })
  }

  matched.sort((a, b) =>
    b.effectiveRankWeight - a.effectiveRankWeight
    || b.tValidFrom.localeCompare(a.tValidFrom)
    || a.claimId.localeCompare(b.claimId),
  )
  const maxLimit = opts.limit ?? 50
  return matched.slice(0, Math.max(1, Math.min(1000, maxLimit)))
}
