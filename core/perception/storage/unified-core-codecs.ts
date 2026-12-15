import type { DatabaseSync } from 'node:sqlite'
import type {
  AudienceScope,
  BrainKind,
  ClaimPredicate,
  ClaimStatus,
  EpisodeRecord,
  LoopState,
  SensitivityLevel,
  SituationClaimRecord,
  SituationLoopRecord,
  TrustTag,
} from '../types.ts'

export type KbSqlTrustTag = 'owner_verified' | 'repo_declared' | 'agent_dreamed' | 'third_party_untrusted'
export type OpenLoopSqlState = 'pending_me' | 'waiting_other' | 'snoozed' | 'done' | 'ignored'

export function parseJsonRecord(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim() || raw === '{}') return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

export function epochMsToIsoString(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return null
  return new Date(ms).toISOString()
}

export function sqlTimeToEpochMs(val: unknown, fallback = 0): number {
  if (typeof val === 'number') return Number.isFinite(val) ? val : fallback
  if (val === null || val === undefined) return fallback
  const str = String(val).trim()
  if (!str) return fallback
  if (/^\d+$/u.test(str)) {
    const n = Number(str)
    return Number.isFinite(n) ? n : fallback
  }
  const parsed = Date.parse(str)
  return Number.isFinite(parsed) ? parsed : fallback
}

export function nullableSqlTimeToEpochMs(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null
  return sqlTimeToEpochMs(val, 0)
}

export function toKbSqlTrustTag(tag: TrustTag): KbSqlTrustTag {
  switch (tag) {
    case 'owner_verified':
      return 'owner_verified'
    case 'sor_authoritative':
    case 'repo_declared':
      return 'repo_declared'
    case 'agent_inferred':
      return 'agent_dreamed'
    case 'third_party_untrusted':
      return 'third_party_untrusted'
  }
}

export function fromKbSqlTrustTag(kbTag: string, perceptionHint?: unknown): TrustTag {
  if (kbTag === 'owner_verified') return 'owner_verified'
  if (kbTag === 'third_party_untrusted') return 'third_party_untrusted'
  if (kbTag === 'repo_declared') {
    return perceptionHint === 'sor_authoritative' ? 'sor_authoritative' : 'repo_declared'
  }
  return 'agent_inferred'
}

export function inferKbDecayTier(predicate: string): 'event_1w' | 'commitment_3m' | 'durable_1y' | 'evergreen' {
  if (predicate === 'commitment' || predicate === 'deadline') return 'commitment_3m'
  if (predicate === 'deployed_at') return 'event_1w'
  if (predicate === 'invariant') return 'evergreen'
  return 'durable_1y'
}

export function extractValueJsonText(raw: unknown): string {
  const str = String(raw ?? '')
  try {
    const parsed = JSON.parse(str) as unknown
    if (typeof parsed === 'string') return parsed
    if (parsed === null || parsed === undefined) return ''
    return typeof parsed === 'object' ? JSON.stringify(parsed) : String(parsed)
  } catch {
    return str
  }
}

export function mapKbClaimRowToSituationClaim(r: Record<string, unknown>): SituationClaimRecord {
  const meta = parseJsonRecord(r.legacy_claim_json)
  const kbTrust = String(r.trust_tag ?? 'agent_dreamed')
  const rawQualifier = String(r.qualifier ?? '').trim()
  return {
    claimId: String(r.claim_id),
    owner: String(r.owner),
    brain: String(r.brain) as BrainKind,
    situationId: typeof meta.situationId === 'string' && meta.situationId ? meta.situationId : null,
    subjectId: String(r.subject_id),
    predicate: String(r.predicate) as ClaimPredicate,
    topicKey: rawQualifier || 'default',
    value: extractValueJsonText(r.value_json),
    cardinality: String(r.cardinality) as 'single' | 'multi',
    trustTag: fromKbSqlTrustTag(kbTrust, meta.perceptionTrustTag),
    sensitivity: String(r.sensitivity) as SensitivityLevel,
    audienceScope: (typeof meta.audienceScope === 'string' && meta.audienceScope
      ? meta.audienceScope
      : r.brain === 'private'
        ? 'local_private'
        : 'system:kb') as AudienceScope,
    status: String(r.status) as ClaimStatus,
    supersedesId: r.supersedes_id == null ? null : String(r.supersedes_id),
    tValidFrom: sqlTimeToEpochMs(r.t_valid_from),
    tValidTo: nullableSqlTimeToEpochMs(r.t_valid_to),
    tRecordedAt: sqlTimeToEpochMs(r.t_recorded_at),
    tExpiredAt: nullableSqlTimeToEpochMs(r.t_expired_at),
    sourceRef: String(r.source_ref),
    sourceQuote: r.source_quote == null ? null : String(r.source_quote),
    holderId: r.holder_id == null ? null : String(r.holder_id),
    confidence: Number(r.confidence ?? 0.85),
    reinforcementCount: Number(r.reinforcement_count ?? 0),
  }
}

export function encodeUnifiedOpenLoopDedupeKey(owner: string, dedupeKey: string): string {
  const prefix = `sitloop:${owner}:`
  return dedupeKey.startsWith(prefix) ? dedupeKey : `${prefix}${dedupeKey}`
}

export function stripUnifiedOpenLoopDedupeKey(owner: string, storedKey: string): string {
  const ownerPrefix = `sitloop:${owner}:`
  if (storedKey.startsWith(ownerPrefix)) return storedKey.slice(ownerPrefix.length)
  if (storedKey.startsWith('sitloop:')) return storedKey.slice('sitloop:'.length)
  return storedKey
}

export function toOpenLoopSqlState(state: LoopState): { sqlState: OpenLoopSqlState; unifiedState: OpenLoopSqlState | 'answered_unverified' } {
  switch (state) {
    case 'peer_claimed':
      return { sqlState: 'done', unifiedState: 'done' }
    case 'answered_unverified':
      return { sqlState: 'pending_me', unifiedState: 'answered_unverified' }
    case 'pending_me':
    case 'waiting_other':
    case 'done':
    case 'snoozed':
    case 'ignored':
      return { sqlState: state, unifiedState: state }
  }
}

export function priorityToUrgency(priority: 'P0' | 'P1' | 'P2' | 'P3'): string {
  if (priority === 'P0') return 'immediate'
  if (priority === 'P1') return 'today'
  if (priority === 'P2') return 'soon'
  return 'low'
}

export function mapOpenLoopRowToSituationLoop(r: Record<string, unknown>): SituationLoopRecord {
  const meta = parseJsonRecord(r.metadata_json)
  const owner = String(r.owner)
  const sqlState = String(r.state) as OpenLoopSqlState
  const unifiedState = String(r.unified_state ?? sqlState)
  const resolution = r.resolution == null ? null : String(r.resolution)
  let state: LoopState = sqlState
  if (sqlState === 'done') {
    const isPeerClaimed =
      (resolution !== null && resolution.startsWith('peer_claimed'))
      || (meta.situationLoopState === 'peer_claimed' && resolution !== 'outbound_self_reply')
    state = isPeerClaimed ? 'peer_claimed' : 'done'
  } else if (unifiedState === 'answered_unverified' && sqlState === 'pending_me') {
    state = 'answered_unverified'
  }
  const rawPriority = meta.priority
  const priority: 'P0' | 'P1' | 'P2' | 'P3' =
    rawPriority === 'P0' || rawPriority === 'P1' || rawPriority === 'P2' || rawPriority === 'P3'
      ? rawPriority
      : r.urgency === 'immediate'
        ? 'P0'
        : r.urgency === 'today'
          ? 'P1'
          : r.urgency === 'low'
            ? 'P3'
            : 'P2'
  const streamId = String(meta.situationStreamId ?? r.stream ?? r.entity_key ?? '')
  return {
    loopId: String(r.loop_id),
    entityKey: r.entity_key == null ? null : String(r.entity_key),
    ...(typeof meta.accountId === 'string' ? { accountId: meta.accountId } : {}),
    ...(typeof meta.grantVersion === 'string' ? { grantVersion: meta.grantVersion } : {}),
    sensitivity: meta.sensitivity === 'normal' || meta.sensitivity === 'l4' ? meta.sensitivity : 'unknown',
    owner,
    situationId: typeof meta.situationId === 'string' && meta.situationId ? meta.situationId : null,
    streamId,
    audienceScope: (typeof meta.audienceScope === 'string' && meta.audienceScope
      ? meta.audienceScope
      : `group:${streamId}`) as AudienceScope,
    dedupeKey: typeof meta.rawDedupeKey === 'string' && meta.rawDedupeKey
      ? meta.rawDedupeKey
      : stripUnifiedOpenLoopDedupeKey(owner, String(r.dedupe_key)),
    state,
    direction: r.direction === 'waiting_on' || r.direction === 'owed_to_me' ? 'waiting_on' : 'i_owe',
    priority,
    category: typeof meta.category === 'string' && meta.category ? meta.category : String(r.kind ?? 'general'),
    title: String(r.title),
    sourceQuote: String(r.source_quote ?? r.summary ?? ''),
    sourceRef: String(r.source_ref ?? ''),
    counterpartyId: r.counterparty == null ? null : String(r.counterparty),
    claimedByPeerId: typeof meta.claimedByPeerId === 'string' && meta.claimedByPeerId
      ? meta.claimedByPeerId
      : r.assignee == null
        ? null
        : String(r.assignee),
    resolution,
    dueAt: r.due_at == null ? null : Number(r.due_at),
    openedAt: Number(r.opened_at),
    updatedAt: Number(r.updated_at),
    closedAt: r.closed_at == null ? null : Number(r.closed_at),
  }
}

/** A new channel episode can only resume the exact request being answered. */
export function scopedReplySituation(db: DatabaseSync, episode: EpisodeRecord, replyTo?: string | null): string | null {
  if (!replyTo) return null
  const rows = db.prepare(`SELECT json_extract(metadata_json, '$.situationId') AS id
    FROM open_loops WHERE owner=? AND stream=? AND source_ref=? AND state IN ('pending_me','waiting_other')
    AND json_extract(metadata_json, '$.accountId') IS ? AND json_extract(metadata_json, '$.audienceScope')=? LIMIT 2`)
    .all(episode.owner, episode.streamId, replyTo, episode.accountId ?? null, episode.audienceScope)
  return rows.length === 1 && typeof rows[0]?.id === 'string' ? rows[0].id : null
}

export function querySameStreamOpenSituations(
  db: DatabaseSync,
  owner: string,
  streamId: string,
  minUpdatedAtMs: number,
): Array<{ situation_id: string }> {
  return db
    .prepare(
      `SELECT DISTINCT json_extract(metadata_json, '$.situationId') AS situation_id
       FROM open_loops
       WHERE owner = ? AND stream = ? AND state IN ('pending_me', 'waiting_other')
         AND json_extract(metadata_json, '$.situationId') IS NOT NULL
         AND json_extract(metadata_json, '$.accountId') IS NULL
         AND updated_at >= ?`,
    )
    .all(owner, streamId, minUpdatedAtMs) as Array<{ situation_id: string }>
}
