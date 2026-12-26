import type { DatabaseSync } from 'node:sqlite'
import { immutableSet } from '../sdk/collections.ts'
import type { Ref } from '../domain.ts'
import { extractSpecificTokens } from '../perception/indexing/cjk-fts.ts'
import { extractAnchors } from '../perception/clues/anchors.ts'
import { closeLoops } from '../proactivity/loop-ledger/matters.ts'
import { TaskLines, type SavedLine } from '../storage/task-lines.ts'
import { ClueIndex } from '../perception/clues/clue-index.ts'
import { randomUUID } from 'node:crypto'
import { ensureUnifiedMattersReviewerSchema } from '../storage/migrations/099-unified-matters-reviewer.ts'
import { ClueFrames } from '../perception/clues/clue-frames.ts'
import type { NormalizedSourceItem } from '../connectors/declarative-source-schema.ts'

export type MatterStatus = 'pending_owner' | 'waiting_other' | 'in_progress' | 'snoozed' | 'resolved' | 'cancelled' | 'ignored'
export type MatterResolutionReason = 'completed' | 'answered' | 'source_resolved' | 'owner_dismissed' | 'merged' | 'superseded' | 'rule_ignored'
export type MatterRelationKind = 'wait' | 'order' | 'conflict'

export interface MatterEvidence {
  readonly sourceId: string; readonly sessionId?: string; readonly ref: Ref | string
  readonly inboxId?: string; readonly excerpt?: string; readonly observedAtMs: number
}

export interface MatterRescheduleMarker {
  readonly detectedAtMs: number; readonly previousDueAtMs: number | null; readonly updatedDueAtMs: number | null
  readonly evidenceRef: Ref | string; readonly confirmedByOwner: boolean
}

export interface MatterRelationEdge {
  readonly fromMatterId: string; readonly toMatterId: string; readonly kind: MatterRelationKind
  readonly origin: 'agent' | 'owner' | 'reply'; readonly reasonQuote?: string
  readonly enforcedOnOutbound: boolean; readonly updatedAtMs: number
}

export interface MatterRecord {
  readonly matterId: string; readonly owner: string; readonly title: string; readonly summary: string
  readonly status: MatterStatus; readonly urgency: 'low' | 'normal' | 'high'; readonly category: 'work' | 'life'
  readonly primarySessionId?: string; readonly sessionIds: readonly string[]; readonly sourceIds: readonly string[]
  readonly counterpartRefs: readonly (Ref | string)[]; readonly entityRefs: readonly (Ref | string)[]
  readonly clueFrameId: string | null
  /** Drag-out records "not in this clue frame" (preserved across frame merges), never "never group" (C4, C7). */
  readonly excludedClueFrameIds: readonly string[]
  /** Delegating a card turns it into a Dynamic Harness task inheriting `wait`/`order` lines (G1). */
  readonly linkedHarnessTaskId?: string
  readonly dueAtMs: number | null; readonly snoozedUntilMs: number | null; readonly reschedule?: MatterRescheduleMarker
  readonly activeTimerIds: readonly string[]; readonly evidence: readonly MatterEvidence[]; readonly touchedByUntrustedSource: boolean
  readonly createdAtMs: number; readonly updatedAtMs: number; readonly resolvedAtMs: number | null
  readonly resolutionReason?: MatterResolutionReason
}

export interface MatterReadinessView {
  readonly matterId: string; readonly canStart: boolean; readonly waitingOnMatterIds: readonly string[]
  readonly predecessorOrderMatterIds: readonly string[]; readonly conflictMatterIds: readonly string[]; readonly pausedBecause?: string
}

export interface MatterSourceTransitionInput {
  readonly owner: string; readonly sourceId: string; readonly trustedSource: boolean; readonly sessionId?: string
  readonly item: NormalizedSourceItem; readonly inboxId?: string; readonly matchedMatterId?: string
  readonly clueFrameId?: string | null; readonly urgency?: 'low' | 'normal' | 'high'; readonly category?: 'work' | 'life'
  readonly dueAtMs?: number | null; readonly nowMs: number
}

export interface MatterLedgerPort {
  getMatter(owner: string, matterId: string): MatterRecord | null
  listMatters(owner: string, filter?: { readonly statuses?: readonly MatterStatus[]; readonly sessionId?: string; readonly clueFrameId?: string; readonly includeResolvedSinceMs?: number }): readonly MatterRecord[]
  applySourceItem(input: MatterSourceTransitionInput): { readonly matter: MatterRecord; readonly effect: 'opened' | 'updated' | 'resolved' | 'noop'; readonly cancelledTimerIds: readonly string[] }
  /** Atomically closes a matter and cancels every bound timer, reminder, follow-up, and pending draft (C1, E7). */
  resolveMatter(input: { readonly owner: string; readonly matterId: string; readonly status?: 'resolved' | 'cancelled' | 'ignored'; readonly reason: MatterResolutionReason; readonly evidence?: MatterEvidence; readonly nowMs: number }): { readonly matter: MatterRecord; readonly cancelledTimerIds: readonly string[] }
  evaluateReadiness(owner: string, matterId: string): MatterReadinessView
  upsertRelation(owner: string, edge: MatterRelationEdge): void
  listRelations(owner: string, filter?: { readonly clueFrameId?: string; readonly matterId?: string }): readonly MatterRelationEdge[]
  assignClueFrame(input: { readonly owner: string; readonly matterId: string; readonly clueFrameId: string; readonly actor: 'owner' | 'agent'; readonly nowMs: number }): MatterRecord
  detachFromClueFrame(input: { readonly owner: string; readonly matterId: string; readonly clueFrameId: string; readonly nowMs: number }): MatterRecord
  mergeClueFrames(input: { readonly owner: string; readonly fromFrameId: string; readonly intoFrameId: string; readonly actor: 'owner' | 'agent'; readonly nowMs: number }): { readonly movedMatterIds: readonly string[]; readonly preservedExclusions: number }
  linkHarnessTask(input: { readonly owner: string; readonly matterId: string; readonly harnessTaskId: string; readonly nowMs: number }): MatterRecord
}

export class MatterCycleError extends Error {
  readonly code = 'matter_cycle'
  readonly fromMatterId: string
  readonly toMatterId: string
  readonly kind: MatterRelationKind

  constructor(fromMatterId: string, toMatterId: string, kind: MatterRelationKind = 'wait') {
    super(`Cannot add ${kind} relation ${fromMatterId} -> ${toMatterId}: would create a cycle`)
    this.name = 'MatterCycleError'
    this.fromMatterId = fromMatterId
    this.toMatterId = toMatterId
    this.kind = kind
  }
}

export interface UpsertMatterInput {
  readonly matterId?: string
  readonly owner: string
  readonly title: string
  readonly summary?: string
  readonly status?: MatterStatus
  readonly urgency?: 'low' | 'normal' | 'high'
  readonly category?: 'work' | 'life'
  readonly primarySessionId?: string
  readonly sessionIds?: readonly string[]
  readonly sourceIds?: readonly string[]
  readonly counterpartRefs?: readonly (Ref | string)[]
  readonly entityRefs?: readonly (Ref | string)[]
  readonly clueFrameId?: string | null
  readonly dueAtMs?: number | null
  readonly snoozedUntilMs?: number | null
  /** What the matter goes back to when its snooze ends. */
  readonly resumeStatus?: MatterStatus
  readonly evidence?: readonly MatterEvidence[]
  readonly touchedByUntrustedSource?: boolean
  readonly legacyOrigin?: string
  readonly legacyId?: string
  readonly nowMs?: number
}

export interface MatterCandidateMatch {
  readonly matter: MatterRecord
  readonly score: number
  readonly matchedFacets: readonly string[]
  readonly via: 'fts5' | 'facets' | 'similarity' | 'hybrid'
}

/** Optional OS-native / embedding similarity port (never required; FTS5 + facets is default). */
export interface MatterSimilarityPort {
  score(queryText: string, candidates: readonly { id: string; text: string }[]): Map<string, number>
}

export const TERMINAL_MATTER_STATUSES: ReadonlySet<MatterStatus> = immutableSet<MatterStatus>([
  'resolved',
  'cancelled',
  'ignored',
])

export function isTerminalMatterStatus(status: string): boolean {
  return TERMINAL_MATTER_STATUSES.has(status as MatterStatus)
}

export function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
}

export function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

function uniqueStrings(items: readonly (string | undefined | null)[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (!item) continue
    const clean = item.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

/**
 * Normalizes write-time matter facet tags (CJK/EN tokens + hard anchors + counterparts)
 * so cross-app ID-less queries (e.g. "蓝桥合同" across chat & email) nominate reliably.
 */
export function extractMatterFacets(input: {
  readonly title: string
  readonly summary?: string
  readonly entityRefs?: readonly (Ref | string)[]
  readonly counterpartRefs?: readonly (Ref | string)[]
}): string[] {
  const facets = new Set<string>()
  const combined = `${input.title} ${input.summary ?? ''}`
  for (const tok of extractSpecificTokens(combined)) {
    facets.add(tok)
  }
  for (const anchor of extractAnchors(combined)) {
    facets.add(anchor.toLowerCase())
  }
  for (const ref of input.entityRefs ?? []) {
    for (const anchor of extractAnchors(String(ref))) {
      facets.add(anchor.toLowerCase())
    }
    const clean = String(ref).trim().toLowerCase()
    if (clean) facets.add(clean)
  }
  for (const cp of input.counterpartRefs ?? []) {
    const clean = String(cp).trim().toLowerCase()
    if (clean) facets.add(clean)
  }
  return [...facets].slice(0, 64)
}

/** Syncs a single matter's CJK-bigram + alphanumeric tokens into the `matter_fts` index. */
function syncMatterFtsRow(
  db: DatabaseSync,
  input: {
    readonly matterId: string
    readonly owner: string
    readonly title: string
    readonly summary: string
    readonly facets: readonly string[]
  },
): void {
  if (!hasTable(db, 'matter_fts')) return
  const titleTokens = extractSpecificTokens(input.title).join(' ')
  const summaryTokens = extractSpecificTokens(input.summary).join(' ')
  const facetsText = input.facets.join(' ')
  db.prepare('DELETE FROM matter_fts WHERE owner = ? AND matter_id = ?').run(input.owner, input.matterId)
  db.prepare(
    'INSERT INTO matter_fts (matter_id, owner, title, summary, facets) VALUES (?, ?, ?, ?, ?)',
  ).run(
    input.matterId,
    input.owner,
    `${input.title} ${titleTokens}`.trim(),
    `${input.summary} ${summaryTokens}`.trim(),
    facetsText,
  )
}

/**
 * A closed matter takes everything attached to it along. Runs inside the transaction that closes it.
 */
function cancelAttachedToMatter(
  ledger: UnifiedMatterLedger,
  owner: string,
  matterId: string,
  now: number,
  aliases: readonly (string | null | undefined)[] = [],
): {
  readonly cancelledTimerIds: string[]
  readonly cancelledDraftKeys: string[]
  readonly unblockedMatterIds: string[]
} {
  const matchIds = uniqueStrings([matterId, ...aliases])
  const ph = matchIds.map(() => '?').join(',')
  // Timers, reading follow-ups included, are kept by the scheduler (`timers`).
  const cancelledTimerIds: string[] = []
  if (hasTable(ledger.db, 'timers')) {
    cancelledTimerIds.push(...ledger.db.prepare(`UPDATE timers SET status = 'cancelled_with_matter', updated_at_ms = ?
      WHERE owner = ? AND matter_id IN (${ph}) AND status = 'scheduled' RETURNING timer_id`)
      .all(now, owner, ...matchIds).map(row => String(row.timer_id)))
  }
  // One that has already gone off but was not acted on yet has nothing left to say.
  if (hasTable(ledger.db, 'inbox_entries')) {
    ledger.db.prepare(`UPDATE inbox_entries SET status = 'skipped_silent', updated_at_ms = ?
      WHERE owner = ? AND matter_id IN (${ph}) AND kind = 'timer_due' AND status IN ('queued', 'merged_next_window')`)
      .run(now, owner, ...matchIds)
  }
  // The snooze ends here. A reply wait checks its matter whenever it is read, see `ReplyWaits`.
  ledger.db.prepare('UPDATE matters SET snoozed_until_ms = NULL, resume_status = NULL WHERE owner = ? AND matter_id = ?').run(owner, matterId)
  if (hasTable(ledger.db, 'open_loops')) closeLoops(ledger.db, owner, matterId, now)

  const cancelledDraftKeys: string[] = []
  if (hasTable(ledger.db, 'personal_outbound_intents')) {
    const draftRows = ledger.db.prepare(`
      SELECT idempotency_key, data
      FROM personal_outbound_intents
      WHERE owner = ? AND state = 'draft'
        AND (
          json_extract(data, '$.matterId') IN (${ph})
          OR json_extract(data, '$.sourceReply.task.item') IN (${ph})
          OR json_extract(data, '$.sourceReply.followUp.item') IN (${ph})
          OR json_extract(data, '$.sourceReply.followUp.matterId') IN (${ph})
        )
    `).all(owner, ...matchIds, ...matchIds, ...matchIds, ...matchIds) as Array<{
      idempotency_key: string
      data: string
    }>

    for (const row of draftRows) {
      let parsed: Record<string, unknown>
      try {
        parsed = JSON.parse(String(row.data)) as Record<string, unknown>
      } catch {
        continue
      }
      const updatedIntent = {
        ...parsed,
        state: 'denied',
        revertedReason: 'matter_resolved',
        updatedAt: now,
        resolvedAt: now,
      }
      ledger.db.prepare(`
        UPDATE personal_outbound_intents
        SET state = 'denied', updated_at = ?, data = ?
        WHERE owner = ? AND idempotency_key = ? AND state = 'draft'
      `).run(now, JSON.stringify(updatedIntent), owner, String(row.idempotency_key))
      cancelledDraftKeys.push(String(row.idempotency_key))
    }
  }

  if (hasTable(ledger.db, 'reading_items') && cancelledDraftKeys.length > 0) {
    const clearDraft = ledger.db.prepare(
      'UPDATE reading_items SET draft = NULL WHERE owner = ? AND draft = ?',
    )
    for (const key of cancelledDraftKeys) clearDraft.run(owner, key)
  }

  const dependents = ledger.db.prepare(`
    SELECT successor AS to_matter_id FROM task_lines
    WHERE owner = ? AND predecessor = ? AND kind = 'wait' AND origin <> 'removed'
  `).all(owner, matterId) as Array<{ to_matter_id: string }>
  const unblockedMatterIds: string[] = []
  for (const dep of dependents) {
    const depId = String(dep.to_matter_id)
    const readiness = ledger.evaluateReadiness(owner, depId)
    if (readiness.canStart) unblockedMatterIds.push(depId)
  }

  return { cancelledTimerIds, cancelledDraftKeys, unblockedMatterIds }
}

type Live = SavedLine & { origin: MatterRelationEdge['origin'] }

/** Only a finished matter lets others go on. One the owner ignored says nothing about what waited on it. */
function finished(matter: MatterRecord | null) {
  return matter?.status === 'resolved' || matter?.status === 'cancelled'
}

/**
 * Centralized Blocker #6 check: identifies source-backed matter origins whose visibility MUST
 * be gated by live source verification (never leaked through raw unified-matter projections
 * in PersonalLedger, Desk, or cross-app candidate retrieval!).
 */
export function isSourceBackedMatterOrigin(origin: string | null | undefined): boolean {
  return origin === 'chat'
    || origin === 'chat_signals'
    || origin === 'responsibility_loops'
    || origin === 'responsibility'
}

/**
 * The matter ledger
 * - Single source of truth unifying `open_loops`, `chat_signals`, and `responsibility_loops`
 * - Every timer, deadline alert, check-in, and proactive follow-up hangs off `matter_id`
 * - Atomic closure cascade cancels ALL attached timers, pending outbound drafts, and follow-ups
 *   whenever a matter enters a terminal state (via `resolveMatter`, `applySourceItem`, OR `upsertMatter`)
 * - DAG cycle validation across `wait` & `order`
 * - Cross-app ID-less CJK FTS5 + write-time facet candidate nomination (`matters-recall.ts`)
 */
export class UnifiedMatterLedger implements MatterLedgerPort {
  readonly db: DatabaseSync
  private readonly nowMs: () => number
  readonly similarityPort?: MatterSimilarityPort

  constructor(
    db: DatabaseSync,
    opts: { readonly nowMs?: () => number; readonly similarityPort?: MatterSimilarityPort } = {},
  ) {
    this.db = db
    this.nowMs = opts.nowMs ?? (() => Date.now())
    this.similarityPort = opts.similarityPort
    // The ledger is built per call; a store that ran its migrations already has all of this.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('matters') WHERE name='resume_status'").get()) ensureUnifiedMattersReviewerSchema(db)
  }

  withTx<T>(work: () => T): T {
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT unified_matter_tx' : 'BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec(nested ? 'RELEASE unified_matter_tx' : 'COMMIT')
      return result
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO unified_matter_tx; RELEASE unified_matter_tx' : 'ROLLBACK')
      throw error
    }
  }

  private getActiveTimerIds(owner: string, matterId: string): string[] {
    if (!hasTable(this.db, 'timers')) return []
    const rows = this.db.prepare(`
      SELECT timer_id, due_at_ms FROM timers WHERE owner = ?1 AND matter_id = ?2 AND status = 'scheduled'
      ORDER BY due_at_ms ASC`).all(owner, matterId)
    return rows.map(r => String(r.timer_id))
  }

  /** A snooze whose time has passed needs no write to end: the matter is simply what it was before. */
  private currentStatus(row: Record<string, unknown>): MatterStatus {
    const ended = row.status === 'snoozed' && row.snoozed_until_ms != null && Number(row.snoozed_until_ms) <= this.nowMs()
    return String(ended ? row.resume_status ?? 'pending_owner' : row.status) as MatterStatus
  }

  mapMatter(row: Record<string, unknown>): MatterRecord {
    const matterId = String(row.matter_id)
    const owner = String(row.owner)
    let reschedule: MatterRescheduleMarker | undefined
    if (typeof row.reschedule_json === 'string' && row.reschedule_json) {
      try {
        reschedule = JSON.parse(row.reschedule_json) as MatterRescheduleMarker
      } catch {
        reschedule = undefined
      }
    }
    return {
      matterId,
      owner,
      title: String(row.title),
      summary: String(row.summary ?? ''),
      status: this.currentStatus(row),
      urgency: (String(row.urgency || 'normal') as 'low' | 'normal' | 'high'),
      category: (String(row.category || 'work') as 'work' | 'life'),
      ...(row.primary_session_id ? { primarySessionId: String(row.primary_session_id) } : {}),
      sessionIds: parseJsonArray<string>(row.session_ids_json),
      sourceIds: parseJsonArray<string>(row.source_ids_json),
      counterpartRefs: parseJsonArray<Ref | string>(row.counterpart_refs_json),
      entityRefs: parseJsonArray<Ref | string>(row.entity_refs_json),
      clueFrameId: row.clue_frame_id == null ? null : String(row.clue_frame_id),
      excludedClueFrameIds: this.db.prepare('SELECT frame_id FROM clue_frame_exclusions WHERE owner = ? AND item_id = ? ORDER BY frame_id')
        .all(owner, matterId).map(r => String(r.frame_id)),
      ...(row.linked_harness_task_id ? { linkedHarnessTaskId: String(row.linked_harness_task_id) } : {}),
      dueAtMs: row.due_at_ms == null ? null : Number(row.due_at_ms),
      snoozedUntilMs: row.snoozed_until_ms == null ? null : Number(row.snoozed_until_ms),
      ...(reschedule ? { reschedule } : {}),
      activeTimerIds: this.getActiveTimerIds(owner, matterId),
      evidence: parseJsonArray<MatterEvidence>(row.evidence_json),
      touchedByUntrustedSource: Number(row.touched_by_untrusted_source) === 1,
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
      resolvedAtMs: row.resolved_at_ms == null ? null : Number(row.resolved_at_ms),
      ...(row.resolution_reason ? { resolutionReason: String(row.resolution_reason) as MatterResolutionReason } : {}),
    }
  }

  resolveCanonicalMatterId(owner: string, idOrLegacy: string): string {
    const exact = this.db.prepare(
      'SELECT matter_id FROM matters WHERE owner = ? AND matter_id = ? LIMIT 1',
    ).get(owner, idOrLegacy) as { matter_id?: string } | undefined
    if (exact?.matter_id) return String(exact.matter_id)
    // Blocker #8 fix: Detect >1 active `legacy_id` matches and avoid arbitrary LIMIT 1 collapse!
    const byLegacy = this.db.prepare(
      'SELECT matter_id, status FROM matters WHERE owner = ? AND legacy_id = ? ORDER BY updated_at_ms DESC LIMIT 3',
    ).all(owner, idOrLegacy) as Array<{ matter_id: string; status: string }>
    const active = byLegacy.filter(r => !isTerminalMatterStatus(r.status))
    if (active.length > 1) return idOrLegacy
    if (active.length === 1) return String(active[0]!.matter_id)
    return byLegacy.length === 1 ? String(byLegacy[0]!.matter_id) : idOrLegacy
  }

  getMatter(owner: string, matterId: string): MatterRecord | null {
    const exact = this.db.prepare(
      'SELECT * FROM matters WHERE owner = ? AND matter_id = ? LIMIT 1',
    ).get(owner, matterId) as Record<string, unknown> | undefined
    if (exact) return this.mapMatter(exact)
    // Blocker #8 fix: If >1 active matters share a `legacy_id`, return `null` (ambiguous) instead of arbitrary LIMIT 1!
    const byLegacy = this.db.prepare(
      'SELECT * FROM matters WHERE owner = ? AND legacy_id = ? ORDER BY updated_at_ms DESC LIMIT 3',
    ).all(owner, matterId) as Array<Record<string, unknown>>
    const active = byLegacy.filter(r => !isTerminalMatterStatus(String(r.status ?? '')))
    if (active.length > 1) return null
    if (active.length === 1) return this.mapMatter(active[0]!)
    return byLegacy.length === 1 ? this.mapMatter(byLegacy[0]!) : null
  }

  /**
   * Blocker #6 fix: Returns the active matter matching `entityRef` ONLY when the match is UNIQUE
   * (`rows.length === 1`). Returns `null` when ambiguous (`>1` open matters share the entityRef).
   */
  findUniqueActiveByEntityRef(owner: string, entityRef: string): MatterRecord | null {
    const rows = this.db.prepare(`
      SELECT * FROM matters
      WHERE owner = ?
        AND status NOT IN ('resolved', 'cancelled', 'ignored')
        AND (
          matter_id = ?
          OR legacy_id = ?
          OR EXISTS(SELECT 1 FROM json_each(entity_refs_json) WHERE value = ?)
        )
      ORDER BY updated_at_ms DESC
      LIMIT 2
    `).all(owner, entityRef, entityRef, entityRef) as Array<Record<string, unknown>>
    return rows.length === 1 ? this.mapMatter(rows[0]!) : null
  }

  findByEntityRef(owner: string, entityRef: string): MatterRecord | null {
    const row = this.db.prepare(`
      SELECT * FROM matters
      WHERE owner = ?
        AND (
          legacy_id = ?
          OR EXISTS(SELECT 1 FROM json_each(entity_refs_json) WHERE value = ?)
        )
      ORDER BY updated_at_ms DESC
      LIMIT 1
    `).get(owner, entityRef, entityRef) as Record<string, unknown> | undefined
    return row ? this.mapMatter(row) : null
  }

  listMatters(
    owner: string,
    filter: {
      readonly statuses?: readonly MatterStatus[]
      readonly sessionId?: string
      readonly clueFrameId?: string
      readonly entityRef?: string
      readonly includeResolvedSinceMs?: number
    } = {},
  ): readonly MatterRecord[] {
    const clauses: string[] = ['owner = ?']
    const params: Array<string | number> = [owner]

    if (filter.statuses && filter.statuses.length > 0) {
      clauses.push(`CASE WHEN status='snoozed' AND snoozed_until_ms<=? THEN COALESCE(resume_status,'pending_owner') ELSE status END
        IN (${filter.statuses.map(() => '?').join(', ')})`)
      params.push(this.nowMs(), ...filter.statuses)
    } else if (filter.includeResolvedSinceMs !== undefined) {
      clauses.push("(status NOT IN ('resolved', 'cancelled', 'ignored') OR resolved_at_ms >= ?)")
      params.push(filter.includeResolvedSinceMs)
    }

    if (filter.sessionId) {
      clauses.push(
        "(primary_session_id = ? OR EXISTS(SELECT 1 FROM json_each(session_ids_json) WHERE value = ?))",
      )
      params.push(filter.sessionId, filter.sessionId)
    }
    if (filter.clueFrameId) {
      clauses.push('clue_frame_id = ?')
      params.push(filter.clueFrameId)
    }
    if (filter.entityRef) {
      clauses.push('EXISTS(SELECT 1 FROM json_each(entity_refs_json) WHERE value = ?)')
      params.push(filter.entityRef)
    }

    const rows = this.db.prepare(
      `SELECT * FROM matters WHERE ${clauses.join(' AND ')} ORDER BY updated_at_ms DESC, matter_id ASC`,
    ).all(...params) as Array<Record<string, unknown>>
    return rows.map(r => this.mapMatter(r))
  }

  upsertMatter(input: UpsertMatterInput): MatterRecord {
    const now = input.nowMs ?? this.nowMs()
    return this.withTx(() => {
      const existing = input.matterId
        ? this.getMatter(input.owner, input.matterId)
        : input.legacyId
          ? this.getMatter(input.owner, input.legacyId)
          : null

      const matterId = existing?.matterId ?? input.matterId ?? `mat_${randomUUID().replace(/-/g, '').slice(0, 16)}`
      // Blocker #7 fix: Reject cross-owner matter_id collisions atomically before mutation!
      const foreignOwner = this.db.prepare(
        'SELECT owner FROM matters WHERE matter_id = ? AND owner <> ? LIMIT 1',
      ).get(matterId, input.owner) as { owner?: string } | undefined
      if (foreignOwner) {
        throw new Error(`Cross-owner matter_id collision: ${matterId}`)
      }
      const title = (input.title || existing?.title || 'Untitled matter').trim().slice(0, 240)
      const summary = input.summary !== undefined ? input.summary : (existing?.summary ?? '')
      const status: MatterStatus = input.status ?? existing?.status ?? 'pending_owner'
      const urgency = input.urgency ?? existing?.urgency ?? 'normal'
      const category = input.category ?? existing?.category ?? 'work'
      const primarySessionId = input.primarySessionId ?? existing?.primarySessionId ?? null
      const sessionIds = uniqueStrings([
        ...(existing?.sessionIds ?? []),
        ...(input.sessionIds ?? []),
        primarySessionId,
      ])
      const sourceIds = uniqueStrings([...(existing?.sourceIds ?? []), ...(input.sourceIds ?? [])])
      const counterpartRefs = uniqueStrings([
        ...(existing?.counterpartRefs ?? []).map(String),
        ...(input.counterpartRefs ?? []).map(String),
      ])
      const entityRefs = uniqueStrings([
        ...(existing?.entityRefs ?? []).map(String),
        ...(input.entityRefs ?? []).map(String),
      ])

      const excludedClueFrameIds = existing?.excludedClueFrameIds ?? []
      let clueFrameId = input.clueFrameId !== undefined ? input.clueFrameId : (existing?.clueFrameId ?? null)
      if (clueFrameId && excludedClueFrameIds.includes(clueFrameId)) {
        clueFrameId = null
      }

      const prevDueAtMs = existing?.dueAtMs ?? null
      const dueAtMs = input.dueAtMs !== undefined ? input.dueAtMs : prevDueAtMs
      const snoozedUntilMs = input.snoozedUntilMs !== undefined ? input.snoozedUntilMs : (existing?.snoozedUntilMs ?? null)

      let reschedule: MatterRescheduleMarker | undefined = existing?.reschedule
      if (existing && dueAtMs !== null && prevDueAtMs !== dueAtMs) {
        reschedule = {
          detectedAtMs: now,
          previousDueAtMs: prevDueAtMs,
          updatedDueAtMs: dueAtMs,
          evidenceRef: input.evidence?.[0]?.ref ?? entityRefs[0] ?? matterId,
          confirmedByOwner: false,
        }
      }

      const evidence = [...(existing?.evidence ?? []), ...(input.evidence ?? [])].slice(-50)
      const touchedByUntrustedSource = Boolean(
        existing?.touchedByUntrustedSource || input.touchedByUntrustedSource,
      )
      const facets = extractMatterFacets({ title, summary, entityRefs, counterpartRefs })
      const resolvedAtMs = isTerminalMatterStatus(status)
        ? (existing?.resolvedAtMs ?? now)
        : null
      const resolutionReason = isTerminalMatterStatus(status)
        ? (existing?.resolutionReason ?? (status === 'ignored' ? 'owner_dismissed' : 'completed'))
        : null

      this.db.prepare(`
        INSERT INTO matters (
          matter_id, owner, title, summary, status, urgency, category,
          primary_session_id, session_ids_json, source_ids_json, counterpart_refs_json,
          entity_refs_json, facets_json, clue_frame_id,
          linked_harness_task_id, due_at_ms, snoozed_until_ms, reschedule_json,
          evidence_json, touched_by_untrusted_source, legacy_origin, legacy_id,
          created_at_ms, updated_at_ms, resolved_at_ms, resolution_reason, resume_status
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?
        )
        ON CONFLICT(owner, matter_id) DO UPDATE SET
          title = excluded.title,
          summary = excluded.summary,
          status = excluded.status,
          urgency = excluded.urgency,
          category = excluded.category,
          primary_session_id = excluded.primary_session_id,
          session_ids_json = excluded.session_ids_json,
          source_ids_json = excluded.source_ids_json,
          counterpart_refs_json = excluded.counterpart_refs_json,
          entity_refs_json = excluded.entity_refs_json,
          facets_json = excluded.facets_json,
          clue_frame_id = excluded.clue_frame_id,
          due_at_ms = excluded.due_at_ms,
          snoozed_until_ms = excluded.snoozed_until_ms,
          reschedule_json = excluded.reschedule_json,
          evidence_json = excluded.evidence_json,
          touched_by_untrusted_source = excluded.touched_by_untrusted_source,
          legacy_origin = COALESCE(excluded.legacy_origin, matters.legacy_origin),
          legacy_id = COALESCE(excluded.legacy_id, matters.legacy_id),
          updated_at_ms = excluded.updated_at_ms,
          resolved_at_ms = excluded.resolved_at_ms,
          resolution_reason = excluded.resolution_reason,
          resume_status = excluded.resume_status
      `).run(
        matterId, input.owner, title, summary, status, urgency, category,
        primarySessionId, JSON.stringify(sessionIds), JSON.stringify(sourceIds), JSON.stringify(counterpartRefs),
        JSON.stringify(entityRefs), JSON.stringify(facets), clueFrameId,
        existing?.linkedHarnessTaskId ?? null, dueAtMs, snoozedUntilMs, reschedule ? JSON.stringify(reschedule) : null,
        JSON.stringify(evidence), touchedByUntrustedSource ? 1 : 0, input.legacyOrigin ?? null, input.legacyId ?? null,
        existing?.createdAtMs ?? now, now, resolvedAtMs, resolutionReason,
        status === 'snoozed' ? input.resumeStatus ?? (existing?.status === 'snoozed' ? null : existing?.status ?? null) : null,
      )

      syncMatterFtsRow(this.db, { matterId, owner: input.owner, title, summary, facets })
      if (!clueFrameId) new ClueFrames(this.db).refresh(input.owner, [matterId])

      // Blocker #7 + Major #6 fix: transitioning to a terminal status via `upsertMatter()` atomically
      // cancels ALL bound timers & pending drafts matching `matterId`, stored `legacy_id`, `input.legacyId`, and `entityRefs`!
      if (isTerminalMatterStatus(status)) {
        const storedLegacy = this.db.prepare(
          'SELECT legacy_id FROM matters WHERE owner = ? AND matter_id = ?',
        ).get(input.owner, matterId) as { legacy_id?: string | null } | undefined
        cancelAttachedToMatter(this, input.owner, matterId, now, [
          storedLegacy?.legacy_id,
          input.legacyId,
          ...entityRefs,
        ])
      }

      return this.getMatter(input.owner, matterId)!
    })
  }

  applySourceItem(input: MatterSourceTransitionInput): {
    readonly matter: MatterRecord
    readonly effect: 'opened' | 'updated' | 'resolved' | 'noop'
    readonly cancelledTimerIds: readonly string[]
  } {
    return this.withTx(() => {
      // Blocker #4 fix: Resolve at most ONE canonical active target from pre-mutation state;
      // if multiple active matters share the item's entity ref, treat as ambiguous and no-op!
      let existing: MatterRecord | null = null
      let ambiguousTarget: MatterRecord | null = null
      if (input.matchedMatterId) {
        existing = this.getMatter(input.owner, input.matchedMatterId)
      } else {
        const keys = uniqueStrings([input.item.ref, `${input.sourceId}:${input.item.id}`])
        const ph = keys.map(() => '?').join(',')
        const activeRows = this.db.prepare(`
          SELECT * FROM matters
          WHERE owner = ?
            AND status NOT IN ('resolved', 'cancelled', 'ignored')
            AND (
              matter_id IN (${ph})
              OR legacy_id IN (${ph})
              OR EXISTS(SELECT 1 FROM json_each(entity_refs_json) WHERE value IN (${ph}))
            )
          ORDER BY updated_at_ms DESC
          LIMIT 2
        `).all(input.owner, ...keys, ...keys, ...keys) as Array<Record<string, unknown>>
        if (activeRows.length > 1) {
          ambiguousTarget = this.mapMatter(activeRows[0]!)
        } else if (activeRows.length === 1) {
          existing = this.mapMatter(activeRows[0]!)
        } else {
          existing = this.findByEntityRef(input.owner, input.item.ref)
            ?? this.findByEntityRef(input.owner, `${input.sourceId}:${input.item.id}`)
        }
      }
      if (ambiguousTarget) {
        return { matter: ambiguousTarget, effect: 'noop', cancelledTimerIds: [] }
      }

      const evidence: MatterEvidence = {
        sourceId: input.sourceId,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ref: input.item.ref,
        ...(input.inboxId ? { inboxId: input.inboxId } : {}),
        ...(input.item.body ? { excerpt: input.item.body.slice(0, 240) } : {}),
        observedAtMs: input.item.occurredAtMs,
      }

      const entityRefs = uniqueStrings([
        input.item.ref,
        `${input.sourceId}:${input.item.id}`,
        ...(input.item.crossRefs ?? []),
      ])

      if (input.item.status === 'resolved') {
        const target = existing ?? this.upsertMatter({
          owner: input.owner,
          title: input.item.title,
          summary: input.item.body,
          status: 'pending_owner',
          urgency: input.urgency,
          category: input.category,
          primarySessionId: input.sessionId ?? input.item.sessionKey,
          sourceIds: [input.sourceId],
          counterpartRefs: input.item.counterpartRef ? [input.item.counterpartRef] : [],
          entityRefs,
          clueFrameId: input.clueFrameId,
          dueAtMs: input.dueAtMs,
          evidence: [evidence],
          touchedByUntrustedSource: !input.trustedSource,
          nowMs: input.nowMs,
        })
        if (target.status === 'resolved') {
          return { matter: target, effect: 'noop', cancelledTimerIds: [] }
        }
        const closed = this.resolveMatter({
          owner: input.owner,
          matterId: target.matterId,
          status: 'resolved',
          reason: 'source_resolved',
          evidence,
          nowMs: input.nowMs,
        })
        return { matter: closed.matter, effect: 'resolved', cancelledTimerIds: closed.cancelledTimerIds }
      }

      if (existing && isTerminalMatterStatus(existing.status) && input.item.status === 'progressed') {
        return { matter: existing, effect: 'noop', cancelledTimerIds: [] }
      }

      const nextStatus: MatterStatus = input.item.status === 'progressed'
        ? (existing && !isTerminalMatterStatus(existing.status) ? existing.status : 'in_progress')
        : 'pending_owner'

      const updated = this.upsertMatter({
        ...(existing ? { matterId: existing.matterId } : {}),
        owner: input.owner,
        title: input.item.title || existing?.title || 'Untitled matter',
        summary: input.item.body ?? existing?.summary ?? '',
        status: nextStatus,
        urgency: input.urgency ?? existing?.urgency,
        category: input.category ?? existing?.category,
        primarySessionId: input.sessionId ?? input.item.sessionKey ?? existing?.primarySessionId,
        sourceIds: [input.sourceId],
        counterpartRefs: input.item.counterpartRef ? [input.item.counterpartRef] : [],
        entityRefs,
        clueFrameId: input.clueFrameId !== undefined ? input.clueFrameId : existing?.clueFrameId,
        dueAtMs: input.dueAtMs !== undefined ? input.dueAtMs : existing?.dueAtMs,
        evidence: [evidence],
        touchedByUntrustedSource: !input.trustedSource,
        nowMs: input.nowMs,
      })
      return {
        matter: updated,
        effect: existing ? 'updated' : 'opened',
        cancelledTimerIds: [],
      }
    })
  }

  resolveMatter(input: {
    readonly owner: string
    readonly matterId: string
    readonly status?: 'resolved' | 'cancelled' | 'ignored'
    readonly reason: MatterResolutionReason
    readonly evidence?: MatterEvidence
    /** When the source says it was finished, if that is not now. */
    readonly resolvedAtMs?: number
    readonly nowMs: number
  }): {
    readonly matter: MatterRecord
    readonly cancelledTimerIds: readonly string[]
    readonly cancelledDraftKeys: readonly string[]
    readonly unblockedMatterIds: readonly string[]
  } {
    const status = input.status ?? 'resolved'
    const now = input.nowMs
    return this.withTx(() => {
      const existing = this.getMatter(input.owner, input.matterId)
      if (!existing) throw new Error(`Unknown matter: ${input.matterId}`)

      const nextEvidence = [...existing.evidence]
      if (input.evidence) nextEvidence.push(input.evidence)

      this.db.prepare(`
        UPDATE matters
        SET status = ?,
            resolved_at_ms = COALESCE(resolved_at_ms, ?),
            resolution_reason = ?,
            evidence_json = ?,
            updated_at_ms = ?
        WHERE owner = ? AND matter_id = ?
      `).run(status, input.resolvedAtMs ?? now, input.reason, JSON.stringify(nextEvidence.slice(-50)), now, input.owner, existing.matterId)

      const legacyRow = this.db.prepare(
        'SELECT legacy_id FROM matters WHERE owner = ? AND matter_id = ?',
      ).get(input.owner, existing.matterId) as { legacy_id?: string | null } | undefined
      const cascaded = cancelAttachedToMatter(
        this,
        input.owner,
        existing.matterId,
        now,
        [legacyRow?.legacy_id, input.matterId, ...existing.entityRefs.map(String)],
      )

      return {
        matter: this.getMatter(input.owner, existing.matterId)!,
        ...cascaded,
      }
    })
  }

  upsertRelation(owner: string, edge: MatterRelationEdge): void {
    // An inferred line belongs to the message it was read from. `saveRelation` writes those, with the quote.
    if (edge.origin !== 'owner') throw new Error('Only the owner draws a line without a source message')
    const from = this.resolveCanonicalMatterId(owner, edge.fromMatterId)
    const to = this.resolveCanonicalMatterId(owner, edge.toMatterId)
    const due = this.getMatter(owner, from)?.dueAtMs
    const drawn = this.withTx(() => new TaskLines(this.db, owner)
      .draw({ from, to, kind: edge.kind }, edge.updatedAtMs, due == null ? undefined : new Date(due).toISOString()))
    if (!drawn) throw new MatterCycleError(from, to, edge.kind)
  }

  listRelations(
    owner: string,
    filter: { readonly clueFrameId?: string; readonly matterId?: string } = {},
  ): readonly MatterRelationEdge[] {
    const id = filter.matterId && this.resolveCanonicalMatterId(owner, filter.matterId)
    const framed = filter.clueFrameId && new Set(this.db.prepare('SELECT matter_id FROM matters WHERE owner=? AND clue_frame_id=?')
      .all(owner, filter.clueFrameId).map(row => String(row.matter_id)))
    return new TaskLines(this.db, owner).list()
      .filter((line): line is Live => line.origin !== 'removed')
      .filter(line => (!id || line.from === id || line.to === id) && (!framed || framed.has(line.from) || framed.has(line.to)))
      .map(line => ({
        fromMatterId: line.from, toMatterId: line.to, kind: line.kind, origin: line.origin,
        ...(line.quote ? { reasonQuote: line.quote } : {}),
        enforcedOnOutbound: line.kind !== 'order', updatedAtMs: line.changedAt,
      }))
  }

  evaluateReadiness(
    owner: string,
    matterId: string,
    opts: { readonly isMatterVisible?: (matter: MatterRecord) => boolean } = {},
  ): MatterReadinessView {
    const canonicalId = this.resolveCanonicalMatterId(owner, matterId)
    const waitingOnMatterIds: string[] = []
    const predecessorOrderMatterIds: string[] = []
    const conflictMatterIds: string[] = []
    const blockingReasons: string[] = []
    const canRevealTitle = (m: MatterRecord | null): m is MatterRecord =>
      Boolean(m && (!opts.isMatterVisible || opts.isMatterVisible(m)))

    for (const rel of this.listRelations(owner, { matterId: canonicalId })) {
      if (rel.kind === 'wait' && rel.toMatterId === canonicalId) {
        const pred = this.getMatter(owner, rel.fromMatterId)
        if (finished(pred)) continue
        waitingOnMatterIds.push(rel.fromMatterId)
        blockingReasons.push(canRevealTitle(pred) ? `因「${pred.title}」未完成而暂缓` : '因存在未核实的前置任务而暂缓')
      } else if (rel.kind === 'order' && rel.toMatterId === canonicalId) {
        predecessorOrderMatterIds.push(rel.fromMatterId)
      } else if (rel.kind === 'conflict') {
        const otherId = rel.fromMatterId === canonicalId ? rel.toMatterId : rel.fromMatterId
        const other = this.getMatter(owner, otherId)
        if (finished(other)) continue
        conflictMatterIds.push(otherId)
        blockingReasons.push(canRevealTitle(other) ? `因与「${other.title}」冲突而暂缓` : '因存在未核实的冲突任务而暂缓')
      }
    }

    const canStart = waitingOnMatterIds.length === 0 && conflictMatterIds.length === 0
    return {
      matterId: canonicalId,
      canStart,
      waitingOnMatterIds,
      predecessorOrderMatterIds,
      conflictMatterIds,
      ...(!canStart ? { pausedBecause: blockingReasons.join('；') } : {}),
    }
  }

  /**
   * Transactional drag-card-into-clue path (works with both `matter_id` and `legacy_id`).
   */
  assignClueFrame(
    input: {
      readonly owner: string
      readonly matterId: string
      readonly clueFrameId: string
      readonly actor: 'owner' | 'agent'
      readonly nowMs: number
    },
  ): MatterRecord {
    return this.withTx(() => {
      const existing = this.getMatter(input.owner, input.matterId)
      if (!existing) throw new Error(`Unknown matter: ${input.matterId}`)
      const canonicalFrame = new ClueIndex(this.db).find(input.owner, input.clueFrameId)
      if (input.actor === 'agent' && existing.excludedClueFrameIds.includes(canonicalFrame)) return existing

      this.db.prepare('UPDATE matters SET clue_frame_id = ?, updated_at_ms = ? WHERE owner = ? AND matter_id = ?')
        .run(canonicalFrame, input.nowMs, input.owner, existing.matterId)

      if (input.actor === 'owner') {
        this.db.prepare(
          'DELETE FROM clue_frame_exclusions WHERE owner = ? AND item_id IN (?, ?) AND frame_id IN (?, ?)',
        ).run(input.owner, existing.matterId, input.matterId, canonicalFrame, input.clueFrameId)
        this.db.prepare('DELETE FROM task_detachments WHERE owner = ? AND item IN (?, ?)')
          .run(input.owner, existing.matterId, input.matterId)
        for (const key of uniqueStrings([existing.matterId, input.matterId])) {
          this.db.prepare(`
            INSERT INTO task_frame_assignments (owner, item_id, frame_id, assigned_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(owner, item_id) DO UPDATE SET frame_id = excluded.frame_id, assigned_at = excluded.assigned_at
          `).run(input.owner, key, canonicalFrame, input.nowMs)
        }
      }
      return this.getMatter(input.owner, existing.matterId)!
    })
  }

  /**
   * C7: Frame-scoped drag-out records "not in THIS clue", kept only in `clue_frame_exclusions`.
   */
  detachFromClueFrame(
    input: {
      readonly owner: string
      readonly matterId: string
      readonly clueFrameId: string
      readonly nowMs: number
    },
  ): MatterRecord {
    return this.withTx(() => {
      const existing = this.getMatter(input.owner, input.matterId)
      if (!existing) throw new Error(`Unknown matter: ${input.matterId}`)
      const canonicalFrame = new ClueIndex(this.db).find(input.owner, input.clueFrameId)
      const nextFrame = existing.clueFrameId === canonicalFrame || existing.clueFrameId === input.clueFrameId
        ? null
        : existing.clueFrameId

      this.db.prepare('UPDATE matters SET clue_frame_id = ?, updated_at_ms = ? WHERE owner = ? AND matter_id = ?')
        .run(nextFrame, input.nowMs, input.owner, existing.matterId)

      for (const key of uniqueStrings([existing.matterId, input.matterId])) {
        this.db.prepare(`
          INSERT OR IGNORE INTO clue_frame_exclusions (owner, item_id, frame_id, reason, created_at_ms)
          VALUES (?, ?, ?, 'owner_detached', ?)
        `).run(input.owner, key, canonicalFrame, input.nowMs)
        this.db.prepare('DELETE FROM task_frame_assignments WHERE owner = ? AND item_id = ? AND frame_id IN (?, ?)')
          .run(input.owner, key, canonicalFrame, input.clueFrameId)
      }
      return this.getMatter(input.owner, existing.matterId)!
    })
  }

  /**
   * C4 + C7: Merges `fromFrameId` into `intoFrameId`, carrying matters AND negative `"unrelated"`
   * exclusions cleanly in one transaction.
   */
  mergeClueFrames(
    input: {
      readonly owner: string
      readonly fromFrameId: string
      readonly intoFrameId: string
      readonly actor: 'owner' | 'agent'
      readonly nowMs: number
    },
  ): { readonly movedMatterIds: readonly string[]; readonly preservedExclusions: number } {
    if (input.fromFrameId === input.intoFrameId) {
      return { movedMatterIds: [], preservedExclusions: 0 }
    }
    return this.withTx(() => {
      const movedRows = this.db.prepare(
        'SELECT matter_id FROM matters WHERE owner = ? AND clue_frame_id = ?',
      ).all(input.owner, input.fromFrameId) as Array<{ matter_id: string }>

      const movedMatterIds: string[] = []
      for (const row of movedRows) {
        if (this.getMatter(input.owner, String(row.matter_id))?.excludedClueFrameIds.includes(input.intoFrameId)) {
          this.db.prepare('UPDATE matters SET clue_frame_id = NULL, updated_at_ms = ? WHERE owner = ? AND matter_id = ?')
            .run(input.nowMs, input.owner, String(row.matter_id))
          continue
        }
        this.db.prepare('UPDATE matters SET clue_frame_id = ?, updated_at_ms = ? WHERE owner = ? AND matter_id = ?')
          .run(input.intoFrameId, input.nowMs, input.owner, String(row.matter_id))
        movedMatterIds.push(String(row.matter_id))
      }

      let preservedExclusions = 0
      const tableExcl = this.db.prepare(
        'SELECT item_id, reason, created_at_ms FROM clue_frame_exclusions WHERE owner = ? AND frame_id = ?',
      ).all(input.owner, input.fromFrameId) as Array<{ item_id: string; reason: string; created_at_ms: number }>
      for (const row of tableExcl) {
        this.db.prepare(`
          INSERT OR IGNORE INTO clue_frame_exclusions (owner, item_id, frame_id, reason, created_at_ms)
          VALUES (?, ?, ?, ?, ?)
        `).run(input.owner, String(row.item_id), input.intoFrameId, String(row.reason), Number(row.created_at_ms))
        preservedExclusions += 1
      }
      this.db.prepare('DELETE FROM clue_frame_exclusions WHERE owner = ? AND frame_id = ?')
        .run(input.owner, input.fromFrameId)

      this.db.prepare('UPDATE task_frame_assignments SET frame_id = ?, assigned_at = ? WHERE owner = ? AND frame_id = ?')
        .run(input.intoFrameId, input.nowMs, input.owner, input.fromFrameId)

      return { movedMatterIds, preservedExclusions }
    })
  }

  /**
   * Find similar matters across apps without a common identifier.
   * Combines:
   * 1. SQLite FTS5 (`matter_fts`) with CJK bigram + English tokens
   * 2. Normalized write-time matter facet overlap (`facets_json`)
   * 3. Optional similarity port (`MatterSimilarityPort`)
   */
  nominateCrossAppCandidates(
    owner: string,
    input: {
      readonly text: string
      readonly excludeMatterIds?: readonly string[]
      readonly excludeSessionId?: string
      readonly limit?: number
    },
  ): readonly MatterCandidateMatch[] {
    const limit = Math.max(1, Math.min(20, input.limit ?? 8))
    const excluded = new Set(input.excludeMatterIds ?? [])
    const queryTokens = extractSpecificTokens(input.text)
    if (!queryTokens.length) return []

    const scores = new Map<
      string,
      {
        matter: MatterRecord
        ftsScore: number
        facetScore: number
        simScore: number
        matchedFacets: Set<string>
      }
    >()

    // Stage 1: FTS5 lexical recall (CJK bigrams + alphanumeric tokens)
    if (hasTable(this.db, 'matter_fts')) {
      const ftsQuery = queryTokens
        .slice(0, 12)
        .map(tok => `"${tok.replace(/"/g, '""')}"`)
        .join(' OR ')
      if (ftsQuery) {
        try {
          const ftsRows = this.db.prepare(`
            SELECT m.*, bm25(matter_fts) AS rank
            FROM matter_fts
            JOIN matters m ON m.matter_id = matter_fts.matter_id AND m.owner = matter_fts.owner
            WHERE matter_fts.owner = ?
              AND matter_fts MATCH ?
              AND m.status NOT IN ('resolved', 'cancelled', 'ignored')
            ORDER BY rank ASC
            LIMIT ?
          `).all(owner, ftsQuery, limit * 3) as Array<Record<string, unknown>>

          for (const row of ftsRows) {
            const matter = this.mapMatter(row)
            if (excluded.has(matter.matterId)) continue
            if (input.excludeSessionId && matter.primarySessionId === input.excludeSessionId && matter.sessionIds.length <= 1) {
              continue
            }
            const bm25 = Math.abs(Number(row.rank ?? 1))
            const ftsScore = 1 / (1 + bm25)
            const facets = parseJsonArray<string>(row.facets_json)
            const matched = new Set(queryTokens.filter(t => facets.includes(t) || matter.title.toLowerCase().includes(t)))
            scores.set(matter.matterId, {
              matter,
              ftsScore,
              facetScore: 0,
              simScore: 0,
              matchedFacets: matched,
            })
          }
        } catch {
          // Malformed FTS5 query syntax falls through cleanly to Stage 2 facet matching.
        }
      }
    }

    // Stage 2: Write-time normalized facet overlap across all open matters
    const openRows = this.db.prepare(`
      SELECT * FROM matters
      WHERE owner = ? AND status NOT IN ('resolved', 'cancelled', 'ignored')
      ORDER BY updated_at_ms DESC
      LIMIT 200
    `).all(owner) as Array<Record<string, unknown>>

    const queryTokenSet = new Set(queryTokens)
    for (const row of openRows) {
      const matterId = String(row.matter_id)
      if (excluded.has(matterId)) continue
      const facets = parseJsonArray<string>(row.facets_json)
      const matched: string[] = []
      for (const f of facets) {
        if (queryTokenSet.has(f)) matched.push(f)
      }
      if (matched.length === 0) continue
      const matter = this.mapMatter(row)
      if (input.excludeSessionId && matter.primarySessionId === input.excludeSessionId && matter.sessionIds.length <= 1) {
        continue
      }
      const facetScore = matched.length / Math.max(1, Math.min(queryTokenSet.size, facets.length))
      const existing = scores.get(matterId)
      if (existing) {
        existing.facetScore = Math.max(existing.facetScore, facetScore)
        for (const m of matched) existing.matchedFacets.add(m)
      } else {
        scores.set(matterId, {
          matter,
          ftsScore: 0,
          facetScore,
          simScore: 0,
          matchedFacets: new Set(matched),
        })
      }
    }

    // Stage 3: Optional similarity port reranking/augmentation
    // Blocker #7 fix: Filter out excluded, current-session, source-backed unverified, and L4 `life`
    // matters BEFORE passing candidate titles/summaries to `similarityPort.score()`!
    if (this.similarityPort && openRows.length > 0) {
      const simEligibleRows = openRows.filter(r => {
        const mId = String(r.matter_id)
        if (excluded.has(mId)) return false
        if (String(r.category ?? 'work') === 'life') return false
        if (isSourceBackedMatterOrigin(typeof r.legacy_origin === 'string' ? r.legacy_origin : null)) return false
        if (input.excludeSessionId) {
          const sIds = parseJsonArray<string>(r.session_ids_json)
          if (String(r.primary_session_id ?? '') === input.excludeSessionId && sIds.length <= 1) return false
        }
        return true
      })
      const simCandidates = simEligibleRows
        .map(r => ({ id: String(r.matter_id), text: `${String(r.title ?? '')} ${String(r.summary ?? '')}` }))
      const simScores = simCandidates.length > 0 ? this.similarityPort.score(input.text, simCandidates) : new Map<string, number>()
      for (const [matterId, sim] of simScores) {
        if (sim <= 0.15) continue
        const existing = scores.get(matterId)
        if (existing) {
          existing.simScore = sim
        } else {
          const raw = openRows.find(r => String(r.matter_id) === matterId)
          if (!raw) continue
          const matter = this.mapMatter(raw)
          if (input.excludeSessionId && matter.primarySessionId === input.excludeSessionId && matter.sessionIds.length <= 1) {
            continue
          }
          scores.set(matterId, {
            matter,
            ftsScore: 0,
            facetScore: 0,
            simScore: sim,
            matchedFacets: new Set(),
          })
        }
      }
    }

    return [...scores.values()]
      .map(entry => {
        const combined = entry.ftsScore * 0.45 + entry.facetScore * 0.4 + entry.simScore * 0.35
        const activeChannels = Number(entry.ftsScore > 0) + Number(entry.facetScore > 0) + Number(entry.simScore > 0)
        const via: MatterCandidateMatch['via'] =
          activeChannels > 1 ? 'hybrid'
            : entry.ftsScore > 0 ? 'fts5'
              : entry.simScore > 0 ? 'similarity'
                : 'facets'
        return {
          matter: entry.matter,
          score: Number(combined.toFixed(4)),
          matchedFacets: [...entry.matchedFacets],
          via,
        }
      })
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score || b.matter.updatedAtMs - a.matter.updatedAtMs)
      .slice(0, limit)
  }

  linkHarnessTask(input: {
    readonly owner: string
    readonly matterId: string
    readonly harnessTaskId: string
    readonly nowMs: number
  }): MatterRecord {
    return this.withTx(() => {
      const existing = this.getMatter(input.owner, input.matterId)
      if (!existing) throw new Error(`Unknown matter: ${input.matterId}`)
      this.db.prepare(
        'UPDATE matters SET linked_harness_task_id = ?, updated_at_ms = ? WHERE owner = ? AND matter_id = ?',
      ).run(input.harnessTaskId, input.nowMs, input.owner, existing.matterId)
      return this.getMatter(input.owner, existing.matterId)!
    })
  }
}
