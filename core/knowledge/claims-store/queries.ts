import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { BrainKind } from '../trust.ts'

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
      ORDER BY t_recorded_at DESC LIMIT ?`).all(owner, brain, trust, trust, limit)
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
    return this.db.prepare(`SELECT claim_id, value_json, t_valid_to, t_recorded_at, source_ref
      FROM kb_claims WHERE owner=? AND claim_id IN (${placeholders}) AND status='superseded'`).all(owner, ...ids)
  }

  previousInSlot(owner: string, brain: BrainKind, subject: string, predicate: string, qualifier: string, exceptId: string) {
    return this.db.prepare(`SELECT claim_id,value_json,t_valid_to,t_recorded_at,source_ref FROM kb_claims
      WHERE owner=? AND brain=? AND subject_id=? AND predicate=? AND qualifier=? AND status='superseded' AND claim_id!=?
      ORDER BY COALESCE(t_valid_to,t_recorded_at) DESC, t_recorded_at DESC LIMIT 1`).get(owner, brain, subject, predicate, qualifier, exceptId)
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
