import { immutableSet } from '../../sdk/collections.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  claimAt,
  escapeSqlLike,
  getClaimDb,
  instant,
  isMemoryPausedInDb,
  KB_CLAIM_WITH_PROVENANCE_SELECT,
  listSlotClaimsDb,
  queryClaimsInDb,
} from './read.ts'
import {
  CLAIM_PREDICATE_SPECS,
  formatClaimProvenanceFootnote,
  formatClaimValueText,
  mapClaimRow,
  resolveClaimPredicateSpec,
  serializeValue,
  TRUST_RANK,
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
  type SensitivityLevel,
  type TrustTag,
} from '../trust.ts'

export {
  claimAt,
  escapeSqlLike,
  getClaimDb,
  isMemoryPausedInDb,
  KB_CLAIM_WITH_PROVENANCE_SELECT,
  listSlotClaimsDb,
  queryClaimsInDb,
}

export function canonicalClaimTombstoneToken(
  subjectId: string,
  predicate: string,
  qualifier: string,
  value: unknown,
): string {
  const { normalizedText } = serializeValue(value)
  return `claim:${subjectId.trim().toLowerCase()}\0${predicate.trim().toLowerCase()}\0${qualifier.trim().toLowerCase()}\0${normalizedText.trim().toLowerCase()}`
}

const TOPIC_SCOPED_SINGLE_PREDICATES = immutableSet(['decision', 'commitment', 'risk'])
const TOMBSTONE_TTL_MS = 14 * 86_400_000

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

function findMatchingForgetTombstone(
  db: DatabaseSync,
  owner: string,
  brain: string,
  nowIso: string,
  candidates: readonly string[],
  exactFactToken?: string,
): string | null {
  if (!hasTable(db, 'memory_forget_tombstones')) return null
  const hay = candidates.map(c => c.trim().toLowerCase()).filter(Boolean).join(' ')
  if (!hay && !exactFactToken) return null
  const rows = db.prepare(`
    SELECT normalized_token, brains_json, readd_blocked_until
    FROM memory_forget_tombstones
    WHERE owner = ? AND readd_blocked_until > ?
  `).all(owner, nowIso) as Array<{ normalized_token: string; brains_json?: string; readd_blocked_until: string }>
  for (const r of rows) {
    if (r.brains_json) {
      try {
        const parsed = JSON.parse(r.brains_json) as unknown
        if (Array.isArray(parsed) && parsed.length > 0 && !parsed.includes(brain)) continue
      } catch { /* ignore malformed brains_json */ }
    }
    const rawTok = String(r.normalized_token ?? '')
    const tok = rawTok.trim().toLowerCase()
    if (exactFactToken && rawTok === exactFactToken) {
      return String(r.readd_blocked_until)
    }
    if (
      !tok.startsWith('claim:')
      && !tok.startsWith('slug:')
      && !tok.startsWith('doc:')
      && !tok.startsWith('source:')
      && tok.length >= 2
      && hay.includes(tok)
    ) {
      return String(r.readd_blocked_until)
    }
  }
  return null
}

function hasConsolidationScopeColumn(db: DatabaseSync): boolean {
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM pragma_table_info('kb_claims') WHERE name = 'consolidation_scope'").get(),
    )
  } catch {
    return false
  }
}

export function reconcileClaimInDb(
  db: DatabaseSync,
  nowMs: () => number,
  withSavepoint: <T>(work: () => T) => T,
  input: ReconcileClaimInput,
): ReconcileClaimResult {
  if (isMemoryPausedInDb(db, input.owner)) {
    return {
      action: 'NOOP',
      claim: null,
      supersededIds: [],
      contestedIds: [],
      cascadedClosedIds: [],
      reason: 'Memory is paused by owner',
    }
  }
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

  const isConsolidatedInput = input.trustTag === 'agent_consolidated' || input.consolidationScope === 'agent_consolidated'
  const trustTag: TrustTag = isConsolidatedInput ? 'agent_consolidated' : normalizeTrustTag(input.trustTag ?? 'owner_verified')
  const toSqlTrust = (t: TrustTag): Exclude<TrustTag, 'agent_consolidated'> => (t === 'agent_consolidated' ? 'agent_dreamed' : t)
  const sqlTrustTag = toSqlTrust(trustTag)
  const consolidationScope = isConsolidatedInput ? 'agent_consolidated' : null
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
  const confidence = Math.max(0, Math.min(1, input.confidence ?? (trustTag === 'owner_verified' ? 0.92 : (isConsolidatedInput ? 0.86 : 0.78))))

  return withSavepoint(() => {
    if (effect !== 'ends') {
      const exactFactToken = canonicalClaimTombstoneToken(subjectId, spec.predicate, qualifier, input.value)
      const forgetBlockedUntil = findMatchingForgetTombstone(
        db,
        input.owner,
        input.brain,
        nowIso,
        [subjectId, spec.predicate, qualifier, normalizedText],
        exactFactToken,
      )
      if (forgetBlockedUntil) {
        return {
          action: 'NOOP',
          claim: null,
          supersededIds: [],
          contestedIds: [],
          cascadedClosedIds: [],
          reason: `Blocked by memory_forget_tombstones (${forgetBlockedUntil})`,
        }
      }
    }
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
      `).get(exactMatch.claimId, input.sourceRef, nowIso, sqlTrustTag, input.sourceQuote ?? null)
      if (duplicate) {
        return {
          action: 'NOOP', claim: exactMatch, supersededIds: [], contestedIds: [], cascadedClosedIds: [],
          reason: 'Observation already recorded',
        }
      }
      const weakerEvidence = TRUST_RANK[trustTag] < TRUST_RANK[exactMatch.trustTag]
      const nextTrust = TRUST_RANK[trustTag] > TRUST_RANK[exactMatch.trustTag] ? trustTag : exactMatch.trustTag
      const nextSqlTrust = toSqlTrust(nextTrust)
      const nextScope = nextTrust === 'agent_consolidated' ? 'agent_consolidated' : null
      const nextConf = weakerEvidence ? exactMatch.confidence
        : trustTag !== exactMatch.trustTag ? confidence : Math.min(1, Math.max(exactMatch.confidence, confidence) + 0.03)
      if (hasConsolidationScopeColumn(db)) {
        db.prepare(`
          UPDATE kb_claims
          SET trust_tag = ?, confidence = ?, reinforcement_count = reinforcement_count + 1, consolidation_scope = ?
          WHERE claim_id = ?
        `).run(nextSqlTrust, nextConf, nextScope, exactMatch.claimId)
      } else {
        db.prepare(`
          UPDATE kb_claims
          SET trust_tag = ?, confidence = ?, reinforcement_count = reinforcement_count + 1
          WHERE claim_id = ?
        `).run(nextSqlTrust, nextConf, exactMatch.claimId)
      }
      db.prepare(`
        INSERT INTO kb_claim_sources(id, claim_id, source_ref, quote, trust_tag, observed_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        `csrc_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        exactMatch.claimId,
        input.sourceRef,
        input.sourceQuote ?? null,
        sqlTrustTag,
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
      const withScopeCol = consolidationScope !== null && hasConsolidationScopeColumn(db)
      if (withScopeCol) {
        db.prepare(`
          INSERT INTO kb_claims(
            claim_id, owner, brain, subject_id, predicate, qualifier, value_json,
            cardinality, decay_tier, trust_tag, sensitivity, status, supersedes_id,
            t_valid_from, t_valid_to, t_recorded_at, t_expired_at,
            source_ref, source_quote, confidence, upvote_count, reinforcement_count, holder_id, last_upvoted_at, readd_blocked_until, legacy_claim_json, consolidation_scope
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, NULL, NULL, ?, ?)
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
          sqlTrustTag,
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
          consolidationScope,
        )
      } else {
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
          sqlTrustTag,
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
      }
      db.prepare(`
        INSERT INTO kb_claim_sources(id, claim_id, source_ref, quote, trust_tag, observed_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        `csrc_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        claimId,
        input.sourceRef,
        input.sourceQuote ?? null,
        sqlTrustTag,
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
      !isConsolidatedInput
      && TRUST_RANK[trustTag] === TRUST_RANK[newestActive.trustTag]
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
