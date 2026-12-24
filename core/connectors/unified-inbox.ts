import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  InboxBatchCommitInput,
  InboxBatchLease,
  InboxEnqueueInput,
  InboxEnqueueResult,
  InboxEntry,
  InboxEntryKind,
  InboxEntryStatus,
  InboxPayload,
  InboxPort,
  InboxWorkerPoolPolicy,
  NormalizedSourceItem,
  SourceReceipt,
  TrustDomain,
} from '../contracts/plan-to-nine.ts'
import type { Change, Ref } from '../domain.ts'
import { plainText } from '../domain.ts'
import { ensureUnifiedInboxTimersSourcesSchema } from '../storage/migrations/098-unified-inbox-timers-sources.ts'
import { withStoreSavepoint } from '../storage/savepoint.ts'

export interface InboxCursorRecord {
  readonly owner: string
  readonly sourceId: string
  readonly streamKey: string
  readonly cursor: string | null
  readonly watermarkMs: number
  readonly generation: number
  readonly updatedAtMs: number
}

export interface UnifiedInboxOptions {
  /** Something new is in the inbox. The write may still be inside a transaction. */
  readonly onEnqueued?: () => void
  readonly nowMs?: () => number
  readonly policy?: Partial<Omit<InboxWorkerPoolPolicy, 'singleSqliteWriter'>>
}

const DEFAULT_POLICY: InboxWorkerPoolPolicy = {
  singleSqliteWriter: true,
  maxConcurrentTrustDomains: 3,
  coalesceWindowMs: 1_500,
  leaseTtlMs: 30_000,
}

export interface ExtendedInboxEnqueueInput extends InboxEnqueueInput {
  readonly priority?: number
  readonly eligibleAtMs?: number
}

export interface ExtendedInboxBatchLease extends InboxBatchLease {
  readonly bestPriority: number
}

function derivePriority(input: ExtendedInboxEnqueueInput): number {
  if (typeof input.priority === 'number' && Number.isFinite(input.priority)) {
    return Math.max(0, Math.min(100, Math.floor(input.priority)))
  }
  const { payload, trustDomain } = input
  if (payload.kind === 'chat_change') {
    if (payload.conversationKind === 'dm' && !payload.isSelf) return trustDomain.trusted ? 0 : 2
    if (payload.mentionsOrRepliesToOwner && !payload.isSelf) return 1
    return 10
  }
  if (payload.kind === 'timer_due') {
    return payload.timerKind === 'reminder' || payload.timerKind === 'follow_up' ? 3 : 8
  }
  if (payload.kind === 'webhook') return 5
  if (payload.kind === 'app_event') return 6
  return 12
}

function contentRevisionHash(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\0'), 'utf8').digest('hex').slice(0, 16)
}

function defaultWindowKey(input: InboxEnqueueInput): string {
  if (input.batchWindowKey?.trim()) return input.batchWindowKey.trim()
  const stream = input.streamRef ?? input.sessionId ?? input.sourceId
  return `${input.trustDomain.domainId}:${stream}`
}

function rowToEntry(row: Record<string, unknown>): InboxEntry {
  const trustDomain = JSON.parse(String(row.trust_domain_json)) as TrustDomain
  const payload = JSON.parse(String(row.payload_json)) as InboxPayload
  return {
    inboxId: String(row.inbox_id),
    owner: String(row.owner),
    sourceId: String(row.source_id),
    externalId: String(row.external_id),
    revision: String(row.revision ?? ''),
    kind: String(row.kind) as InboxEntryKind,
    ...(row.session_id != null ? { sessionId: String(row.session_id) } : {}),
    ...(row.stream_ref != null ? { streamRef: String(row.stream_ref) } : {}),
    ...(row.matter_id != null ? { matterId: String(row.matter_id) } : {}),
    trustDomain,
    batchWindowKey: String(row.batch_window_key),
    occurredAtMs: Number(row.occurred_at_ms),
    receivedAtMs: Number(row.received_at_ms),
    status: String(row.status) as InboxEntryStatus,
    attemptCount: Number(row.attempt_count ?? 0),
    payload,
    ...(row.last_error != null ? { lastError: String(row.last_error) } : {}),
  }
}

/**
 * Single-writer SQLite durable unified inbox (B1).
 * Unifies chat changes, observation.v1, polled items, webhooks, fired timers, and app events
 * with strict `(owner, source_id, external_id, revision)` deduplication, monotonic cursors,
 * lease renewal + affected-row fencing, and `eligible_at_ms` next-window coalescing.
 */
export class UnifiedInbox implements InboxPort {
  readonly policy: InboxWorkerPoolPolicy
  private readonly db: DatabaseSync
  private readonly nowMs: () => number
  private readonly onEnqueued?: () => void

  constructor(db: DatabaseSync, options: UnifiedInboxOptions = {}) {
    this.db = db
    this.onEnqueued = options.onEnqueued
    this.nowMs = options.nowMs ?? (() => Date.now())
    const maxDomains = Math.max(1, Math.min(4, Math.floor(options.policy?.maxConcurrentTrustDomains ?? DEFAULT_POLICY.maxConcurrentTrustDomains)))
    this.policy = {
      singleSqliteWriter: true,
      maxConcurrentTrustDomains: maxDomains,
      coalesceWindowMs: Math.max(0, Math.floor(options.policy?.coalesceWindowMs ?? DEFAULT_POLICY.coalesceWindowMs)),
      leaseTtlMs: Math.max(1_000, Math.floor(options.policy?.leaseTtlMs ?? DEFAULT_POLICY.leaseTtlMs)),
    }
    ensureUnifiedInboxTimersSourcesSchema(this.db)
  }

  enqueue(input: ExtendedInboxEnqueueInput): InboxEnqueueResult {
    return this.enqueueBatch([input])[0]!
  }

  enqueueBatch(inputs: readonly ExtendedInboxEnqueueInput[]): readonly InboxEnqueueResult[] {
    if (inputs.length === 0) return []
    return withStoreSavepoint(this.db, () => {
      const results: InboxEnqueueResult[] = []
      const findExisting = this.db.prepare(`
        SELECT * FROM inbox_entries
        WHERE owner = ? AND source_id = ? AND external_id = ? AND revision = ?
        LIMIT 1
      `)
      const insert = this.db.prepare(`
        INSERT INTO inbox_entries (
          inbox_id, owner, source_id, external_id, revision,
          kind, session_id, stream_ref, matter_id, trust_domain_id, trust_domain_json,
          batch_window_key, priority, occurred_at_ms, received_at_ms, eligible_at_ms, status,
          lease_id, lease_expires_at_ms, attempt_count, payload_json, last_error, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, 0, ?, NULL, ?)
      `)
      for (const input of inputs) {
        const externalId = input.externalId.trim()
        const revision = (input.revision ?? '').trim()
        const existing = findExisting.get(input.owner, input.sourceId, externalId, revision) as Record<string, unknown> | undefined
        if (existing) {
          results.push({ entry: rowToEntry(existing), deduplicated: true })
          continue
        }
        const now = input.receivedAtMs ?? this.nowMs()
        const eligibleAtMs = input.eligibleAtMs ?? 0
        const inboxId = `inb_${randomUUID()}`
        const windowKey = defaultWindowKey(input)
        const priority = derivePriority(input)
        insert.run(
          inboxId,
          input.owner,
          input.sourceId,
          externalId,
          revision,
          input.payload.kind,
          input.sessionId ?? null,
          input.streamRef ?? null,
          input.matterId ?? null,
          input.trustDomain.domainId,
          JSON.stringify(input.trustDomain),
          windowKey,
          priority,
          input.occurredAtMs,
          now,
          eligibleAtMs,
          JSON.stringify(input.payload),
          now,
        )
        const inserted = this.db.prepare('SELECT * FROM inbox_entries WHERE inbox_id = ?').get(inboxId) as Record<string, unknown>
        results.push({ entry: rowToEntry(inserted), deduplicated: false })
      }
      if (results.some(result => !result.deduplicated)) this.onEnqueued?.()
      return results
    })
  }

  /** Put back what a worker that no longer exists had taken. */
  releaseLeases(owner: string, nowMs = this.nowMs()): void {
    this.db.prepare(`
      UPDATE inbox_entries SET status = 'queued', lease_id = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
      WHERE owner = ? AND status = 'leased'
    `).run(nowMs, owner)
  }

  /** Renew an active batch lease to prevent duplicate execution on long-running LLM turns (B2). */
  renewLease(leaseId: string, nowMs = this.nowMs(), ttlMs = this.policy.leaseTtlMs): number {
    return withStoreSavepoint(this.db, () => {
      const expiresAtMs = nowMs + Math.max(1_000, Math.floor(ttlMs))
      const res = this.db.prepare(`
        UPDATE inbox_entries
        SET lease_expires_at_ms = ?, updated_at_ms = ?
        WHERE lease_id = ? AND status = 'leased'
      `).run(expiresAtMs, nowMs, leaseId)
      return Number(res.changes ?? 0)
    })
  }

  leaseNextDomainBatch(options: {
    readonly owner: string
    readonly nowMs: number
    readonly excludeDomainIds?: readonly string[]
    readonly maxEntries?: number
    readonly maxPriority?: number
    readonly bypassCoalesce?: boolean
  }): ExtendedInboxBatchLease | null {
    const { owner, nowMs, excludeDomainIds = [], maxPriority, bypassCoalesce = false } = options
    const maxEntries = Math.max(1, Math.min(200, Math.floor(options.maxEntries ?? 32)))
    return withStoreSavepoint(this.db, () => {
      // Reclaim expired leases first inside the same single-writer transaction.
      this.db.prepare(`
        UPDATE inbox_entries
        SET status = 'queued', lease_id = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
        WHERE owner = ? AND status = 'leased' AND lease_expires_at_ms IS NOT NULL AND lease_expires_at_ms <= ?
      `).run(nowMs, owner, nowMs)

      // Combine explicit excludeDomainIds AND currently leased domains in SQL BEFORE LIMIT so idle domains never starve.
      const activeDomains = this.db.prepare(`
        SELECT DISTINCT trust_domain_id FROM inbox_entries
        WHERE owner = ? AND status = 'leased'
      `).all(owner) as Array<{ trust_domain_id: string }>
      const blockedList = [...new Set([...excludeDomainIds, ...activeDomains.map(r => String(r.trust_domain_id))])]
      const blockedJson = JSON.stringify(blockedList)

      // F6/F7/B2 (#3): Partition candidates AND leased rows by complete (domainId, trusted, localOnly, sensitivity) posture!
      const candidates = this.db.prepare(`
        SELECT trust_domain_id, batch_window_key,
               COALESCE(json_extract(trust_domain_json, '$.trusted'), 0) AS td_trusted,
               COALESCE(json_extract(trust_domain_json, '$.localOnly'), 0) AS td_local_only,
               COALESCE(json_extract(trust_domain_json, '$.sensitivity'), 'unknown') AS td_sensitivity,
               MIN(priority) AS best_priority,
               MIN(received_at_ms) AS oldest_received, MAX(received_at_ms) AS newest_received
        FROM inbox_entries
        WHERE owner = ? AND status = 'queued'
          AND eligible_at_ms <= ?
          AND (? IS NULL OR priority <= ?)
          AND trust_domain_id NOT IN (SELECT value FROM json_each(?))
        GROUP BY trust_domain_id, batch_window_key, td_trusted, td_local_only, td_sensitivity
        ORDER BY best_priority ASC, oldest_received ASC
        LIMIT 32
      `).all(owner, nowMs, maxPriority ?? null, maxPriority ?? null, blockedJson) as Array<{
        trust_domain_id: string
        batch_window_key: string
        td_trusted: number
        td_local_only: number
        td_sensitivity: string
        best_priority: number
        oldest_received: number
        newest_received: number
      }>

      let chosen: typeof candidates[number] | undefined
      for (const candidate of candidates) {
        const isUrgent = candidate.best_priority <= 3
        if (!bypassCoalesce && !isUrgent && this.policy.coalesceWindowMs > 0) {
          const quietElapsed = nowMs - candidate.newest_received
          const maxWaitElapsed = nowMs - candidate.oldest_received
          if (quietElapsed < this.policy.coalesceWindowMs && maxWaitElapsed < this.policy.coalesceWindowMs * 4) {
            continue
          }
        }
        chosen = candidate
        break
      }
      if (!chosen) return null

      const rows = this.db.prepare(`
        SELECT * FROM inbox_entries
        WHERE owner = ? AND status = 'queued'
          AND eligible_at_ms <= ?
          AND trust_domain_id = ? AND batch_window_key = ?
          AND COALESCE(json_extract(trust_domain_json, '$.trusted'), 0) = ?
          AND COALESCE(json_extract(trust_domain_json, '$.localOnly'), 0) = ?
          AND COALESCE(json_extract(trust_domain_json, '$.sensitivity'), 'unknown') = ?
        ORDER BY priority ASC, occurred_at_ms ASC, received_at_ms ASC, inbox_id ASC
        LIMIT ?
      `).all(
        owner, nowMs, chosen.trust_domain_id, chosen.batch_window_key,
        chosen.td_trusted, chosen.td_local_only, chosen.td_sensitivity, maxEntries,
      ) as Array<Record<string, unknown>>

      if (rows.length === 0) return null

      const leaseId = `lse_${randomUUID()}`
      const expiresAtMs = nowMs + this.policy.leaseTtlMs
      const update = this.db.prepare(`
        UPDATE inbox_entries
        SET status = 'leased', lease_id = ?, lease_expires_at_ms = ?,
            attempt_count = attempt_count + 1, updated_at_ms = ?
        WHERE inbox_id = ? AND status = 'queued'
      `)
      const leasedEntries: InboxEntry[] = []
      let bestPriority = 100
      for (const row of rows) {
        const id = String(row.inbox_id)
        const res = update.run(leaseId, expiresAtMs, nowMs, id)
        if (Number(res.changes ?? 0) === 1) {
          bestPriority = Math.min(bestPriority, Number(row.priority ?? 10))
          const entry = rowToEntry(row)
          leasedEntries.push({ ...entry, status: 'leased', attemptCount: entry.attemptCount + 1 })
        }
      }
      if (leasedEntries.length === 0) return null
      return {
        leaseId,
        owner,
        trustDomain: leasedEntries[0]!.trustDomain,
        batchWindowKey: chosen.batch_window_key,
        entries: leasedEntries,
        leasedAtMs: nowMs,
        expiresAtMs,
        bestPriority,
      }
    })
  }

  /**
   * Commit a batch lease with affected-row fencing (`WHERE lease_id = ?`).
   * Requeues `mergeToNextWindowIds` with `eligible_at_ms > completedAtMs` so they wait for the next window cleanly.
   */
  commitBatch(input: InboxBatchCommitInput): void {
    this.commitBatchFenced(input)
  }

  commitBatchFenced(input: InboxBatchCommitInput & { readonly nextWindowDelayMs?: number }): {
    readonly affectedRows: number
    readonly leaseStillOwned: boolean
  } {
    return withStoreSavepoint(this.db, () => {
      let affectedRows = 0
      const markProcessed = this.db.prepare(`
        UPDATE inbox_entries
        SET status = 'processed', lease_id = NULL, lease_expires_at_ms = NULL,
            eligible_at_ms = 0, last_error = NULL, updated_at_ms = ?
        WHERE inbox_id = ? AND lease_id = ? AND status = 'leased'
      `)
      for (const id of input.processedEntryIds) {
        affectedRows += Number(markProcessed.run(input.completedAtMs, id, input.leaseId).changes ?? 0)
      }
      if (input.silentEntryIds?.length) {
        const markSilent = this.db.prepare(`
          UPDATE inbox_entries
          SET status = 'skipped_silent', lease_id = NULL, lease_expires_at_ms = NULL,
              eligible_at_ms = 0, last_error = NULL, updated_at_ms = ?
          WHERE inbox_id = ? AND lease_id = ? AND status = 'leased'
        `)
        for (const id of input.silentEntryIds) {
          affectedRows += Number(markSilent.run(input.completedAtMs, id, input.leaseId).changes ?? 0)
        }
      }
      if (input.mergeToNextWindowIds?.length) {
        // Persist eligible_at_ms in the future so coalesced retries never hot-spin at the same clock tick.
        const delayMs = Math.max(1, Math.floor(input.nextWindowDelayMs ?? Math.max(1_000, this.policy.coalesceWindowMs)))
        const nextEligibleAt = input.completedAtMs + delayMs
        const requeue = this.db.prepare(`
          UPDATE inbox_entries
          SET status = 'queued', lease_id = NULL, lease_expires_at_ms = NULL,
              received_at_ms = ?, eligible_at_ms = ?, updated_at_ms = ?
          WHERE inbox_id = ? AND lease_id = ? AND status = 'leased'
        `)
        for (const id of input.mergeToNextWindowIds) {
          affectedRows += Number(requeue.run(input.completedAtMs, nextEligibleAt, input.completedAtMs, id, input.leaseId).changes ?? 0)
        }
      }
      if (input.failedEntries?.length) {
        const markFailed = this.db.prepare(`
          UPDATE inbox_entries
          SET status = 'failed', lease_id = NULL, lease_expires_at_ms = NULL,
              eligible_at_ms = 0, last_error = ?, updated_at_ms = ?
          WHERE inbox_id = ? AND lease_id = ? AND status = 'leased'
        `)
        for (const failed of input.failedEntries) {
          affectedRows += Number(markFailed.run(failed.error.slice(0, 1024), input.completedAtMs, failed.inboxId, input.leaseId).changes ?? 0)
        }
      }
      // Any leftover entries still carrying this leaseId return to queued safely.
      const released = this.db.prepare(`
        UPDATE inbox_entries
        SET status = 'queued', lease_id = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
        WHERE lease_id = ? AND status = 'leased'
      `).run(input.completedAtMs, input.leaseId)
      affectedRows += Number(released.changes ?? 0)
      return { affectedRows, leaseStillOwned: affectedRows > 0 }
    })
  }

  inspectBacklog(owner: string): {
    readonly queuedCount: number
    readonly leasedCount: number
    readonly activeDomainIds: readonly string[]
    readonly oldestQueuedAtMs: number | null
  } {
    const counts = this.db.prepare(`
      SELECT
        SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued_count,
        SUM(CASE WHEN status = 'leased' THEN 1 ELSE 0 END) AS leased_count,
        MIN(CASE WHEN status = 'queued' THEN received_at_ms ELSE NULL END) AS oldest_queued
      FROM inbox_entries
      WHERE owner = ?
    `).get(owner) as { queued_count: number | null; leased_count: number | null; oldest_queued: number | null } | undefined
    const domains = this.db.prepare(`
      SELECT DISTINCT trust_domain_id FROM inbox_entries
      WHERE owner = ? AND status = 'leased'
      ORDER BY trust_domain_id ASC
    `).all(owner) as Array<{ trust_domain_id: string }>
    return {
      queuedCount: Number(counts?.queued_count ?? 0),
      leasedCount: Number(counts?.leased_count ?? 0),
      activeDomainIds: domains.map(d => String(d.trust_domain_id)),
      oldestQueuedAtMs: counts?.oldest_queued == null ? null : Number(counts.oldest_queued),
    }
  }

  getEntry(inboxId: string): InboxEntry | null {
    const row = this.db.prepare('SELECT * FROM inbox_entries WHERE inbox_id = ?').get(inboxId) as Record<string, unknown> | undefined
    return row ? rowToEntry(row) : null
  }

  listEntries(owner: string, opts: { status?: InboxEntryStatus; sourceId?: string; limit?: number } = {}): readonly InboxEntry[] {
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)))
    const rows = this.db.prepare(`
      SELECT * FROM inbox_entries
      WHERE owner = ?
        AND (? IS NULL OR status = ?)
        AND (? IS NULL OR source_id = ?)
      ORDER BY received_at_ms DESC, inbox_id DESC
      LIMIT ?
    `).all(owner, opts.status ?? null, opts.status ?? null, opts.sourceId ?? null, opts.sourceId ?? null, limit) as Array<Record<string, unknown>>
    return rows.map(rowToEntry)
  }

  /** Return the earliest timestamp (ms) when any queued batch becomes eligible past coalesce/retry windows (#9). */
  nextWakeAtMs(
    owner: string,
    nowMs = this.nowMs(),
    excludeDomainIds: readonly string[] = [],
    maxPriority?: number,
  ): number | null {
    const activeDomains = this.db.prepare(`
      SELECT DISTINCT trust_domain_id FROM inbox_entries WHERE owner = ? AND status = 'leased'
    `).all(owner) as Array<{ trust_domain_id: string }>
    const blockedJson = JSON.stringify([...new Set([...excludeDomainIds, ...activeDomains.map(r => String(r.trust_domain_id))])])
    const rows = this.db.prepare(`
      SELECT MIN(priority) AS best_priority,
             MIN(received_at_ms) AS oldest_received,
             MAX(received_at_ms) AS newest_received,
             MIN(eligible_at_ms) AS min_eligible
      FROM inbox_entries
      WHERE owner = ? AND status = 'queued'
        AND (? IS NULL OR priority <= ?)
        AND trust_domain_id NOT IN (SELECT value FROM json_each(?))
      GROUP BY trust_domain_id, batch_window_key,
               COALESCE(json_extract(trust_domain_json, '$.trusted'), 0),
               COALESCE(json_extract(trust_domain_json, '$.localOnly'), 0),
               COALESCE(json_extract(trust_domain_json, '$.sensitivity'), 'normal')
    `).all(owner, maxPriority ?? null, maxPriority ?? null, blockedJson) as Array<{
      best_priority: number
      oldest_received: number
      newest_received: number
      min_eligible: number
    }>
    let earliest: number | null = null
    for (const r of rows) {
      const isUrgent = Number(r.best_priority) <= 3
      const coalesceReady = isUrgent || this.policy.coalesceWindowMs <= 0
        ? nowMs
        : Math.min(Number(r.newest_received) + this.policy.coalesceWindowMs, Number(r.oldest_received) + this.policy.coalesceWindowMs * 4)
      const readyAt = Math.max(Number(r.min_eligible), coalesceReady)
      if (earliest === null || readyAt < earliest) earliest = readyAt
    }
    return earliest
  }

  /** Execute a single-writer SQLite savepoint transaction sharing this inbox's DB handle (#14). */
  runInTransaction<T>(fn: () => T): T {
    return withStoreSavepoint(this.db, fn)
  }

  /** Verify whether a cursor CAS precondition currently holds BEFORE mutating items/matters (#4). */
  checkCursorCas(input: {
    readonly owner: string
    readonly sourceId: string
    readonly streamKey?: string
    readonly watermarkMs: number
    readonly expectedCursor?: string | null
    readonly expectedGeneration?: number
  }): boolean {
    const prior = this.getCursor(input.owner, input.sourceId, input.streamKey ?? '')
    if (prior && input.watermarkMs < prior.watermarkMs) return false
    if (input.expectedGeneration !== undefined && (prior?.generation ?? 0) !== input.expectedGeneration) return false
    if (input.expectedCursor !== undefined && (prior?.cursor ?? null) !== input.expectedCursor) return false
    return true
  }

  getCursor(owner: string, sourceId: string, streamKey = ''): InboxCursorRecord | null {
    const row = this.db.prepare(`
      SELECT * FROM inbox_cursors WHERE owner = ? AND source_id = ? AND stream_key = ?
    `).get(owner, sourceId, streamKey) as Record<string, unknown> | undefined
    if (!row) return null
    return {
      owner: String(row.owner),
      sourceId: String(row.source_id),
      streamKey: String(row.stream_key),
      cursor: row.cursor == null ? null : String(row.cursor),
      watermarkMs: Number(row.watermark_ms),
      generation: Number(row.cursor_generation ?? 0),
      updatedAtMs: Number(row.updated_at_ms),
    }
  }

  advanceCursor(input: {
    readonly owner: string
    readonly sourceId: string
    readonly streamKey?: string
    readonly cursor?: string | null
    readonly watermarkMs: number
    readonly expectedCursor?: string | null
    readonly expectedGeneration?: number
    readonly throwOnConflict?: boolean
    readonly nowMs?: number
  }): InboxCursorRecord {
    const streamKey = input.streamKey ?? ''
    const now = input.nowMs ?? this.nowMs()
    return withStoreSavepoint(this.db, () => {
      const prior = this.getCursor(input.owner, input.sourceId, streamKey)
      // Never allow an older watermark or stale CAS generation/cursor to overwrite a newer cursor (#4/#13).
      const casOk = this.checkCursorCas(input)
      if (!casOk) {
        if (input.throwOnConflict) throw new Error(`Cursor CAS conflict for source '${input.sourceId}'`)
        return prior ?? {
          owner: input.owner, sourceId: input.sourceId, streamKey, cursor: null,
          watermarkMs: input.watermarkMs, generation: 0, updatedAtMs: now,
        }
      }
      const nextWatermark = prior ? Math.max(prior.watermarkMs, input.watermarkMs) : input.watermarkMs
      const nextCursor = input.cursor !== undefined ? input.cursor : (prior?.cursor ?? null)
      const nextGen = (prior?.generation ?? 0) + 1
      this.db.prepare(`
        INSERT INTO inbox_cursors (owner, source_id, stream_key, cursor, watermark_ms, cursor_generation, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner, source_id, stream_key) DO UPDATE SET
          cursor = CASE WHEN excluded.watermark_ms >= inbox_cursors.watermark_ms THEN excluded.cursor ELSE inbox_cursors.cursor END,
          watermark_ms = CASE WHEN excluded.watermark_ms > inbox_cursors.watermark_ms THEN excluded.watermark_ms ELSE inbox_cursors.watermark_ms END,
          cursor_generation = CASE WHEN excluded.watermark_ms >= inbox_cursors.watermark_ms THEN inbox_cursors.cursor_generation + 1 ELSE inbox_cursors.cursor_generation END,
          updated_at_ms = CASE WHEN excluded.watermark_ms >= inbox_cursors.watermark_ms THEN excluded.updated_at_ms ELSE inbox_cursors.updated_at_ms END
      `).run(input.owner, input.sourceId, streamKey, nextCursor, nextWatermark, nextGen, now)
      return this.getCursor(input.owner, input.sourceId, streamKey)!
    })
  }

  pruneCompleted(owner: string, olderThanMs: number): number {
    return withStoreSavepoint(this.db, () => {
      const res = this.db.prepare(`
        DELETE FROM inbox_entries
        WHERE owner = ? AND status IN ('processed','skipped_silent','failed') AND updated_at_ms < ?
      `).run(owner, olderThanMs)
      return Number(res.changes ?? 0)
    })
  }

  private resolveReplyAuthor(replyTo: Ref): string | null {
    const hasEvents = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='events'").get(),
    )
    if (!hasEvents) return null
    const row = this.db.prepare("SELECT json_extract(data, '$.author') AS author FROM events WHERE id = ? LIMIT 1").get(replyTo) as { author?: string } | undefined
    return row?.author != null ? String(row.author) : null
  }

  enqueueChatChange(input: {
    readonly owner: string
    readonly sourceId: string
    readonly change: Change
    readonly ownerRef: Ref
    readonly replyToAuthorRef?: Ref
    readonly sessionId?: string
    readonly trusted?: boolean
    readonly localOnly?: boolean
    readonly live?: boolean
    readonly receivedAtMs?: number
    readonly receipt?: SourceReceipt
  }): InboxEnqueueResult {
    const { change, owner, sourceId, ownerRef } = input
    const convKind = change.conversationKind ?? 'group'
    const isDm = convKind === 'dm'
    const text = change.content ? plainText(change.content) : ''
    const mentionsOwner = Boolean(change.content?.blocks.some(
      b => b.type === 'text' && b.spans.some(s => s.type === 'mention' && s.ref === ownerRef),
    ))
    // Security/Priority fix (#4): only treat a reply as replying-to-owner when the replied message's author IS ownerRef!
    const replyAuthor = change.replyTo
      ? (input.replyToAuthorRef ?? this.resolveReplyAuthor(change.replyTo))
      : null
    const repliesToOwner = Boolean(replyAuthor && replyAuthor === ownerRef)

    const trusted = input.trusted ?? isDm
    const localOnly = input.localOnly ?? false
    const lanePrefix = input.live === false ? 'history' : 'live'
    const domainId = trusted
      ? `${lanePrefix}:trusted:${localOnly ? 'local:' : ''}${sourceId}`
      : `${lanePrefix}:untrusted:${localOnly ? 'local:' : ''}${sourceId}`
    const parsedOccurred = Date.parse(change.occurredAt)
    const occurredAtMs = Number.isFinite(parsedOccurred) ? parsedOccurred : (input.receivedAtMs ?? this.nowMs())
    const revision = change.rev != null
      ? String(change.rev)
      : (change.kind === 'message.edited'
        ? (change.occurredAt || contentRevisionHash([change.id, change.kind, text]))
        : '')
    const externalId = change.target && change.kind === 'message.edited' ? change.target : change.id
    return this.enqueue({
      owner,
      sourceId,
      externalId,
      revision,
      sessionId: input.sessionId,
      streamRef: change.stream,
      trustDomain: {
        domainId,
        trusted,
        localOnly,
        sensitivity: localOnly ? 'l4' : (trusted ? 'normal' : 'unknown'),
        sourceId,
      },
      batchWindowKey: `${domainId}:${change.stream}`,
      occurredAtMs,
      receivedAtMs: input.receivedAtMs,
      priority: input.live === false ? 25 : undefined,
      payload: {
        kind: 'chat_change',
        streamRef: change.stream,
        messageRef: change.id,
        authorRef: change.author,
        conversationKind: convKind,
        changeKind: change.kind === 'source.observed' ? 'message.created' : change.kind,
        isSelf: change.isSelf,
        mentionsOrRepliesToOwner: mentionsOwner || repliesToOwner,
        plainExcerpt: text.slice(0, 512),
        ...(input.receipt ? { receipt: input.receipt } : {}),
      },
    })
  }

  enqueueNormalizedItem(input: {
    readonly owner: string
    readonly item: NormalizedSourceItem
    readonly trusted: boolean
    readonly localOnly: boolean
    readonly revision?: string
    readonly sessionId?: string
    readonly matterId?: string
    readonly receivedAtMs?: number
    readonly receipt?: SourceReceipt
  }): InboxEnqueueResult {
    const { owner, item, trusted, localOnly } = input
    // B1/F5 (#12): Derive undated item revisions strictly from canonical content (NEVER poll nowMs) so re-polls deduplicate!
    const isUndated = item.attributes.__undated === true
    const contentHash = contentRevisionHash([item.title, item.body ?? '', item.ref, item.status])
    const revision = input.revision
      ?? (isUndated
        ? `${item.status}:undated:${contentHash}`
        : `${item.status}:${item.occurredAtMs}:${contentHash}`)
    const domainId = trusted
      ? `source:trusted:${localOnly ? 'local:' : ''}${item.sourceId}`
      : `source:untrusted:${localOnly ? 'local:' : ''}${item.sourceId}`
    return this.enqueue({
      owner,
      sourceId: item.sourceId,
      // One archived change is one arrival, however many changes the same item goes through.
      externalId: input.receipt?.event ?? item.id,
      revision,
      sessionId: input.sessionId ?? item.sessionKey,
      streamRef: item.ref,
      matterId: input.matterId,
      trustDomain: {
        domainId,
        trusted,
        localOnly,
        sensitivity: localOnly ? 'l4' : (trusted ? 'normal' : 'unknown'),
        sourceId: item.sourceId,
      },
      batchWindowKey: `${domainId}:${item.sessionKey ?? item.sourceId}`,
      occurredAtMs: item.occurredAtMs,
      receivedAtMs: input.receivedAtMs,
      payload: {
        kind: 'poll_item',
        itemId: item.id,
        status: item.status,
        ref: item.ref,
        title: item.title,
        ...(item.body ? { body: item.body } : {}),
        attributes: item.attributes,
        ...(input.receipt ? { receipt: input.receipt } : {}),
      },
    })
  }
}
