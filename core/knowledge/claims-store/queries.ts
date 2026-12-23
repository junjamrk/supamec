import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { BrainKind } from '../trust.ts'
import { referencesScopedPage } from './scope.ts'
import { DECAY_TIER_TTL_MS, mapClaimRow } from '../claims-schema.ts'

export class ClaimQueries {
  protected readonly db: DatabaseSync

  constructor(db: DatabaseSync) { this.db = db }

  compatibilityRecord(owner: string, id: string, activeOnly = false) {
    const claimId = id.startsWith('claim_') ? id : `claim_${id}`
    return this.db.prepare(`SELECT * FROM kb_claims WHERE owner=? AND
      (claim_id IN (?, ?) OR (substr(claim_id, 1, length(?) + 1) = ? || '_' AND substr(claim_id, length(?) + 2) GLOB '[0-9]*'))
      AND (?=0 OR status IN ('active', 'contested')) ORDER BY t_recorded_at DESC, rowid DESC LIMIT 1`)
      .get(owner, id, claimId, claimId, claimId, claimId, Number(activeOnly))
  }

  compatibilityRecords(owner: string, includeReverted: boolean) {
    return this.db.prepare(`SELECT * FROM kb_claims WHERE owner=? AND (?=1 OR status IN ('active','contested'))
      ORDER BY t_recorded_at DESC, rowid DESC`).all(owner, Number(includeReverted))
  }

  writeCompatibilityRecord(input: {
    owner: string; id: string; subject: string; brain: BrainKind; predicate: string; key: string;
    value: string; at: number; sourceRef: string; quote: string
  }) {
    const { owner, brain, predicate, key, subject, value } = input
    const at = new Date(input.at).toISOString()
    const previous = this.db.prepare(`SELECT claim_id, value_json, t_recorded_at FROM kb_claims WHERE owner=? AND brain=? AND
      subject_id=? AND predicate=? AND qualifier=? AND status='active' ORDER BY t_recorded_at DESC,rowid DESC LIMIT 1`)
      .get(owner, brain, subject, predicate, key)
    if (previous?.t_recorded_at === at && previous.value_json === JSON.stringify(value)) return
    if (previous) {
      this.db.prepare("UPDATE kb_claims SET status='superseded', t_valid_to=?, t_expired_at=? WHERE owner=? AND claim_id=?")
        .run(at, at, owner, previous.claim_id!)
    }
    const base = `claim_${input.id}`
    let id = this.compatibilityRecord(owner, input.id) ? `${base}_${input.at}` : base
    if (this.db.prepare('SELECT 1 FROM kb_claims WHERE claim_id=?').get(id)) id += '_' + randomUUID()
    this.db.prepare(`INSERT INTO kb_claims (claim_id, owner, brain, subject_id, predicate, qualifier, value_json,
      cardinality, decay_tier, trust_tag, sensitivity, status, supersedes_id, t_valid_from, t_recorded_at, source_ref, source_quote, confidence)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'single','durable_1y','owner_verified',?,'active',?,?,?,?,?,0.92)`)
      .run(id, owner, brain, subject, predicate, key, JSON.stringify(value), brain === 'private' ? 'l4' : 'normal',
        previous?.claim_id ?? null, at, at, input.sourceRef, input.quote)
  }

  sourceSensitivity(owner: string, sourceRef: string) {
    return this.db.prepare(`SELECT sensitivity FROM kb_claims WHERE owner=? AND source_ref=?
      AND status IN ('active','contested') ORDER BY t_recorded_at DESC, rowid DESC LIMIT 1`).get(owner, sourceRef)?.sensitivity
  }

  activeFacts(owner: string, brain: BrainKind, trust: 'owner' | 'trusted' | 'any' = 'any', limit = -1) {
    return this.db.prepare(`SELECT claim_id, subject_id, predicate, qualifier, value_json, cardinality, source_ref
      FROM kb_claims WHERE owner=? AND brain=? AND status='active' AND
      (?='any' OR trust_tag='owner_verified' OR (?='trusted' AND trust_tag='repo_declared'))
      ORDER BY t_recorded_at DESC`).all(owner, brain, trust, trust)
      .filter(row => !referencesScopedPage(JSON.stringify(row)))
      .slice(0, limit < 0 ? undefined : limit)
  }

  verifiedFactCandidates(opts: {
    owner: string, brain: BrainKind, nowMs: number, minConfidence: number,
    minSources: number, maxAgeDays: number, limit: number,
  }) {
    const now = new Date(opts.nowMs).toISOString()
    const since = new Date(opts.nowMs - opts.maxAgeDays * 86_400_000).toISOString()
    const rows = this.db.prepare(`
      SELECT c.*, COUNT(DISTINCT trim(s.source_ref)) AS confirmations, MAX(s.observed_at) AS last_confirmation,
        json_group_array(DISTINCT s.source_ref) AS sources
      FROM kb_claims c JOIN kb_claim_sources s ON s.claim_id = c.claim_id
      WHERE c.owner = ? AND c.brain = ? AND c.status = 'active' AND c.trust_tag = 'owner_verified'
        AND c.confidence >= ? AND c.holder_id IS NULL AND c.decay_tier IN ('event_1w', 'commitment_3m')
        AND c.sensitivity = ? AND c.t_valid_from <= :now AND c.t_recorded_at <= :now
        AND (c.t_valid_to IS NULL OR c.t_valid_to > :now) AND c.t_expired_at IS NULL
        AND c.legacy_claim_json IS NULL AND c.value_json NOT IN ('null', '""')
        AND s.trust_tag = 'owner_verified' AND trim(s.source_ref) != '' AND s.observed_at BETWEEN ? AND :now
        AND trim(s.source_ref) NOT LIKE 'dream:%'
        AND NOT EXISTS (SELECT 1 FROM kb_claim_sources prior WHERE prior.id = 'promotion:' || c.claim_id)
      GROUP BY c.claim_id HAVING confirmations >= ?
      ORDER BY confirmations DESC, c.confidence DESC, last_confirmation DESC,
               c.subject_id, c.predicate, c.qualifier, c.value_json, c.claim_id
    `).iterate({ now }, opts.owner, opts.brain, opts.minConfidence, opts.brain === 'private' ? 'l4' : 'normal', since, opts.minSources)
    const candidates: string[] = []
    for (const row of rows) {
      const claim = mapClaimRow(row)
      if (referencesScopedPage(JSON.stringify(row)) || (typeof claim.value === 'string' && !claim.value.trim())) continue
      const anchor = Date.parse(claim.lastUpvotedAt ?? claim.tValidFrom)
      if (anchor + DECAY_TIER_TTL_MS[claim.decayTier] <= opts.nowMs) continue
      candidates.push(claim.claimId)
      if (candidates.length >= opts.limit) break
    }
    return candidates
  }

  dreamPromotionState(owner: string, brain: BrainKind, dreamId: string) {
    const promotions = this.db.prepare(`
      SELECT c.decay_tier, c.status, c.last_upvoted_at, s.observed_at,
        EXISTS (SELECT 1 FROM kb_claim_sources later
          WHERE later.claim_id=c.claim_id AND later.observed_at>s.observed_at) AS changed
      FROM kb_claims c JOIN kb_claim_sources s ON s.id='promotion:' || c.claim_id
      WHERE c.owner=? AND c.brain=? AND s.source_ref IN (?, ?)
    `).all(owner, brain, `dream:${dreamId}:event_1w`, `dream:${dreamId}:commitment_3m`)
    if (promotions.some(p => p.status !== 'active' || p.decay_tier !== 'durable_1y' ||
        p.changed || String(p.last_upvoted_at ?? '') > String(p.observed_at))) return 'changed'
    return promotions.length ? 'unchanged' : 'none'
  }

  hasDreamPromotions(owner: string, brain: BrainKind, dreamId: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM kb_claims c JOIN kb_claim_sources s ON s.id = 'promotion:' || c.claim_id
      WHERE c.owner = ? AND c.brain = ? AND s.source_ref IN (?, ?) LIMIT 1
    `).get(owner, brain, `dream:${dreamId}:event_1w`, `dream:${dreamId}:commitment_3m`))
  }

  graphSignature(owner: string, brain: BrainKind) {
    return String(this.db.prepare(`SELECT COUNT(*) || ':' || COALESCE(MAX(t_recorded_at),'') AS signature
      FROM kb_claims WHERE owner=? AND brain=? AND status IN ('active','contested')`).get(owner, brain)?.signature ?? '')
  }

  graphEdges(owner: string, brain: BrainKind) {
    return this.db.prepare(`SELECT subject_id, source_ref FROM kb_claims WHERE owner=? AND brain=?
      AND status IN ('active','contested') LIMIT 500`).all(owner, brain) as Array<{ subject_id: string; source_ref: string }>
  }

  supersededByIds(owner: string, ids: readonly string[]) {
    if (!ids.length) return []
    const placeholders = ids.map(() => '?').join(',')
    // A later backfill can shorten this row. The successor's valid-from dates the change.
    return this.db.prepare(`SELECT claim_id, value_json, t_recorded_at, source_ref
      FROM kb_claims WHERE owner=? AND claim_id IN (${placeholders}) AND status='superseded'`).all(owner, ...ids)
  }

  previousInSlot(owner: string, brain: BrainKind, subject: string, predicate: string, qualifier: string, exceptId: string) {
    return this.db.prepare(`SELECT p.claim_id,p.value_json,p.t_valid_to,p.t_recorded_at,p.source_ref
      FROM kb_claims p JOIN kb_claims c ON c.claim_id = ? AND c.owner = p.owner AND c.sensitivity = p.sensitivity
      WHERE p.owner=? AND p.brain=? AND p.subject_id=? AND p.predicate=? AND p.qualifier=?
        AND p.status='superseded' AND p.claim_id != c.claim_id
        AND p.t_valid_to <= c.t_valid_from AND p.t_recorded_at <= c.t_recorded_at
        AND json_type(p.legacy_claim_json, '$.revision') IS NULL
      ORDER BY p.t_valid_to DESC, p.t_recorded_at DESC LIMIT 1`).get(exceptId, owner, brain, subject, predicate, qualifier)
  }

  driftRows(owner: string) {
    const columns = 'claim_id, brain, legacy_claim_json, subject_id, predicate, qualifier AS topic_key, value_json AS val, sensitivity'
    const superseded = this.db.prepare(`SELECT ${columns}, t_valid_to FROM kb_claims WHERE owner=? AND status='superseded'
      AND t_valid_to IS NOT NULL ORDER BY t_valid_to DESC,t_recorded_at DESC LIMIT 200`).all(owner)
    const active = this.db.prepare(`SELECT ${columns}, supersedes_id, t_valid_from, t_recorded_at, source_ref FROM kb_claims
      WHERE owner=? AND status='active' ORDER BY t_valid_from DESC,t_recorded_at DESC LIMIT 250`).all(owner)
    return { superseded, active }
  }

  activeTombstones(owner: string, brain: BrainKind, nowIso: string) {
    return this.db.prepare(`SELECT claim_id, subject_id, value_json, source_ref, t_recorded_at, readd_blocked_until FROM kb_claims
      WHERE owner=? AND brain=? AND status='retracted' AND readd_blocked_until>?`).all(owner, brain, nowIso)
  }

  recordDreamTombstone(owner: string, brain: BrainKind, slug: string | undefined, text: string, reason: string,
    hash: string, createdAtIso: string, readdBlockedUntil: string) {
    const claimId = 'tomb_' + hash
    this.db.prepare(`
      INSERT INTO kb_claims(
        claim_id, owner, brain, subject_id, predicate, qualifier, value_json,
        cardinality, decay_tier, trust_tag, sensitivity, status, supersedes_id,
        t_valid_from, t_valid_to, t_recorded_at, t_expired_at,
        source_ref, source_quote, confidence, upvote_count, last_upvoted_at, readd_blocked_until
      ) VALUES (?, ?, ?, ?, 'status_note', ?, ?, 'multi', 'event_1w', 'agent_dreamed', ?, 'retracted', NULL, ?, ?, ?, ?, ?, NULL, 0.5, 0, NULL, ?)
      ON CONFLICT(claim_id) DO UPDATE SET
        t_expired_at = excluded.t_expired_at,
        readd_blocked_until = excluded.readd_blocked_until
    `).run(
      claimId,
      owner,
      brain,
      slug ?? 'dream:tombstone',
      `tomb:${hash}`,
      JSON.stringify(text),
      brain === 'private' ? 'l4' : 'normal',
      createdAtIso,
      createdAtIso,
      createdAtIso,
      createdAtIso,
      reason,
      readdBlockedUntil,
    )
  }
}
