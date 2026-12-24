import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { OutboxSchedulePolicy } from '../../contracts/plan-to-nine.ts'
import { wallTimeFormatter } from '../../notifications/briefing-time.ts'
import { ensureUnifiedInboxTimersSourcesSchema } from '../../storage/migrations/098-unified-inbox-timers-sources.ts'
import { withStoreSavepoint } from '../../storage/savepoint.ts'

export type OutboxEntryKind = 'outbound_intent' | 'reminder' | 'alert'
export type OutboxQueueStatus =
  | 'pending'
  | 'claiming'
  | 'held_locked'
  | 'held_dnd'
  | 'throttled'
  | 'dispatched'
  | 'failed'
  | 'cancelled'

export interface OutboxScheduledItem {
  readonly entryId: string
  readonly deliveryIdempotencyKey: string
  readonly owner: string
  readonly recipientKey: string
  readonly kind: OutboxEntryKind
  readonly urgent: boolean
  readonly coalesceKey: string | null
  readonly payload: Readonly<Record<string, unknown>>
  readonly scheduledForMs: number
  readonly attempts: number
  readonly maxAttempts: number
  readonly status: OutboxQueueStatus
  readonly generation: number
  readonly holdReason: string | null
  readonly lastError: string | null
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

export interface EnqueueOutboxInput {
  readonly entryId?: string
  readonly owner: string
  readonly recipientKey: string
  readonly kind: OutboxEntryKind
  readonly urgent?: boolean
  readonly coalesceKey?: string
  /** What a second arrival with the same coalesceKey does to one still queued. Default: merge both payloads. */
  readonly onQueued?: 'merge' | 'replace' | 'keep'
  readonly payload: Readonly<Record<string, unknown>>
  readonly scheduledForMs?: number
  readonly maxAttempts?: number
  readonly nowMs?: number
}

export interface DrainResult {
  readonly ok: boolean
  readonly retryable?: boolean
  readonly error?: string
  /** Nothing needed showing any more. It closes the entry without using up the owner's daily interruptions. */
  readonly dropped?: boolean
  /** The owner cannot be reached right now. Waiting is not a failed attempt, so it can last as long as it has to. */
  readonly hold?: string
}

export interface OutboxSchedulerOptions {
  readonly policy?: Partial<OutboxSchedulePolicy>
  readonly baseRetryBackoffMs?: number
  readonly maxRetryBackoffMs?: number
  readonly claimLeaseTtlMs?: number
  readonly nowMs?: () => number
  readonly isScreenLocked?: (owner: string) => boolean
}

export interface OutboxDrainReport {
  readonly dispatched: readonly string[]
  readonly heldLocked: readonly string[]
  readonly heldDnd: readonly string[]
  readonly throttled: readonly string[]
  readonly retried: readonly string[]
  readonly failed: readonly string[]
}

const DEFAULT_POLICY: OutboxSchedulePolicy = {
  throttleWindowMs: 15_000,
  maxInterruptsPerDay: 20,
  replayDeferredAlertsOnUnlock: true,
}

function rowToItem(row: Record<string, unknown>): OutboxScheduledItem {
  const entryId = String(row.entry_id)
  const generation = Number(row.generation ?? 0)
  return {
    entryId,
    deliveryIdempotencyKey: `outbox:${entryId}:g${generation}`,
    owner: String(row.owner),
    recipientKey: String(row.recipient_key),
    kind: String(row.kind) as OutboxEntryKind,
    urgent: Number(row.urgent) === 1,
    coalesceKey: row.coalesce_key == null ? null : String(row.coalesce_key),
    payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
    scheduledForMs: Number(row.scheduled_for_ms),
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? 5),
    status: String(row.status) as OutboxQueueStatus,
    generation,
    holdReason: row.hold_reason == null ? null : String(row.hold_reason),
    lastError: row.last_error == null ? null : String(row.last_error),
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
  }
}

function minuteOfDayInTz(nowMs: number, timeZone: string): number {
  const parts = wallTimeFormatter(timeZone).formatToParts(nowMs)
  let h = 0
  let m = 0
  for (const p of parts) {
    if (p.type === 'hour') h = Number(p.value) % 24
    if (p.type === 'minute') m = Number(p.value)
  }
  return h * 60 + m
}

export function parseQuietHoursSpec(
  spec: string | undefined,
  timeZone: string,
): OutboxSchedulePolicy['quietHours'] | undefined {
  if (!spec) return undefined
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/u.exec(spec.trim())
  if (!m) return undefined
  const sh = Number(m[1]), sm = Number(m[2]), eh = Number(m[3]), em = Number(m[4])
  if (sh > 23 || sm > 59 || eh > 23 || em > 59) return undefined
  return { startMinuteOfDay: sh * 60 + sm, endMinuteOfDay: eh * 60 + em, timeZone: timeZone || 'UTC' }
}

export function isWithinQuietHours(
  nowMs: number,
  quietHours?: OutboxSchedulePolicy['quietHours'],
): boolean {
  if (!quietHours) return false
  const current = minuteOfDayInTz(nowMs, quietHours.timeZone)
  const { startMinuteOfDay: start, endMinuteOfDay: end } = quietHours
  if (start === end) return false
  return start < end
    ? current >= start && current < end
    : current >= start || current < end
}

/**
 * Outbox Pre-Gate Scheduler (B4) positioned ahead of `OutboundGate` and session alerts.
 * Handles per-recipient throttling, persisted daily `maxInterruptsPerDay` budget, DND quiet hours,
 * burst coalescing with in-flight generation isolation, atomic claim fencing for concurrent drains,
 * exponential retry backoff, and Mac screen-lock reminder holding (replaying queued reminders on unlock).
 */
export class OutboxScheduler {
  private _policy: OutboxSchedulePolicy
  private readonly db: DatabaseSync
  private readonly nowMs: () => number
  private readonly baseRetryBackoffMs: number
  private readonly maxRetryBackoffMs: number
  private readonly claimLeaseTtlMs: number
  /** How long to wait before asking again whether the owner can be reached. */
  private readonly reachableRecheckMs = 30_000
  private readonly lockedOverrides = new Map<string, boolean>()
  private readonly inFlightEntries = new Set<string>()
  private readonly isScreenLockedFn?: (owner: string) => boolean

  constructor(db: DatabaseSync, options: OutboxSchedulerOptions = {}) {
    this.db = db
    this._policy = { ...DEFAULT_POLICY, ...options.policy }
    this.baseRetryBackoffMs = Math.max(1_000, Math.floor(options.baseRetryBackoffMs ?? 10_000))
    this.maxRetryBackoffMs = Math.max(this.baseRetryBackoffMs, Math.floor(options.maxRetryBackoffMs ?? 15 * 60_000))
    this.claimLeaseTtlMs = Math.max(10_000, Math.floor(options.claimLeaseTtlMs ?? 5 * 60_000))
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.isScreenLockedFn = options.isScreenLocked
    ensureUnifiedInboxTimersSourcesSchema(this.db)
  }

  get policy(): OutboxSchedulePolicy { return this._policy }

  updatePolicy(patch: Partial<OutboxSchedulePolicy>): void {
    this._policy = { ...this._policy, ...patch }
  }

  /** Query screen-lock posture from explicit override, injected callback, or `presence_current.locked`. */
  isScreenLocked(owner: string): boolean {
    if (this.lockedOverrides.has(owner)) return Boolean(this.lockedOverrides.get(owner))
    if (this.isScreenLockedFn) return this.isScreenLockedFn(owner)
    const hasPresence = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='presence_current'").get(),
    )
    if (!hasPresence) return false
    const row = this.db.prepare('SELECT locked FROM presence_current WHERE owner = ?').get(owner) as { locked?: number } | undefined
    return Number(row?.locked ?? 0) === 1
  }

  setScreenLocked(owner: string, locked: boolean, nowMs = this.nowMs()): number {
    if (locked) {
      this.lockedOverrides.set(owner, true)
      return 0
    }
    // Clear override on unlock so subsequent presence_current / callback lock states remain authoritative (#16).
    this.lockedOverrides.delete(owner)
    return this.releaseOnUnlock(owner, nowMs)
  }

  clearScreenLockOverride(owner: string): void {
    this.lockedOverrides.delete(owner)
  }

  /**
   * Release all reminders/alerts currently held while the Mac screen was locked so they deliver on unlock (B4).
   * Does NOT permanently override future `isScreenLocked()` checks.
   */
  releaseOnUnlock(owner: string, nowMs = this.nowMs()): number {
    const res = this.db.prepare(`
      UPDATE outbox_schedule_queue
      SET status = 'pending', hold_reason = NULL, scheduled_for_ms = MIN(scheduled_for_ms, ?), updated_at_ms = ?
      WHERE owner = ? AND status = 'held_locked'
    `).run(nowMs, nowMs, owner)
    return Number(res.changes ?? 0)
  }

  /**
   * Enqueue an item with automatic burst coalescing when `coalesceKey` matches an existing
   * un-claimed pending/held entry. In-flight (`status = 'claiming'`) rows are NEVER mutated,
   * so mid-flight burst arrivals cleanly queue as a fresh row instead of getting marked dispatched!
   */
  enqueue(input: EnqueueOutboxInput): { readonly item: OutboxScheduledItem; readonly coalesced: boolean } {
    const now = input.nowMs ?? this.nowMs()
    const scheduledForMs = Math.floor(input.scheduledForMs ?? now)
    return withStoreSavepoint(this.db, () => {
      if (input.coalesceKey) {
        const existing = this.db.prepare(`
          SELECT * FROM outbox_schedule_queue
          WHERE owner = ? AND recipient_key = ? AND coalesce_key = ?
            AND status IN ('pending','held_locked','held_dnd','throttled')
          ORDER BY created_at_ms ASC LIMIT 1
        `).get(input.owner, input.recipientKey, input.coalesceKey) as Record<string, unknown> | undefined
        if (existing) {
          const prev = rowToItem(existing)
          if (input.onQueued === 'keep') return { item: prev, coalesced: true }
          const mergedItems = Array.isArray(prev.payload.coalescedPayloads)
            ? [...(prev.payload.coalescedPayloads as unknown[]), input.payload]
            : [prev.payload, input.payload]
          const mergedPayload: Readonly<Record<string, unknown>> = input.onQueued === 'replace' ? input.payload : {
            ...prev.payload,
            ...input.payload,
            coalescedCount: mergedItems.length,
            coalescedPayloads: mergedItems.slice(-20),
          }
          const urgent = prev.urgent || Boolean(input.urgent)
          this.db.prepare(`
            UPDATE outbox_schedule_queue
            SET payload_json = ?, urgent = ?, generation = generation + 1,
                scheduled_for_ms = MIN(scheduled_for_ms, ?), updated_at_ms = ?
            WHERE entry_id = ? AND status IN ('pending','held_locked','held_dnd','throttled')
          `).run(JSON.stringify(mergedPayload), urgent ? 1 : 0, scheduledForMs, now, prev.entryId)
          return { item: this.get(prev.entryId)!, coalesced: true }
        }
      }
      const entryId = input.entryId?.trim() || `obx_${randomUUID()}`
      this.db.prepare(`
        INSERT INTO outbox_schedule_queue (
          entry_id, owner, recipient_key, kind, urgent, coalesce_key,
          payload_json, scheduled_for_ms, attempts, max_attempts, status,
          claim_token, claimed_at_ms, generation, hold_reason, last_error, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'pending', NULL, NULL, 0, NULL, NULL, ?, ?)
      `).run(
        entryId,
        input.owner,
        input.recipientKey,
        input.kind,
        input.urgent ? 1 : 0,
        input.coalesceKey ?? null,
        JSON.stringify(input.payload),
        scheduledForMs,
        Math.max(1, Math.floor(input.maxAttempts ?? 5)),
        now,
        now,
      )
      return { item: this.get(entryId)!, coalesced: false }
    })
  }

  get(entryId: string): OutboxScheduledItem | null {
    const row = this.db.prepare('SELECT * FROM outbox_schedule_queue WHERE entry_id = ?').get(entryId) as Record<string, unknown> | undefined
    return row ? rowToItem(row) : null
  }

  list(owner: string, opts: { status?: OutboxQueueStatus; recipientKey?: string; limit?: number } = {}): readonly OutboxScheduledItem[] {
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)))
    const rows = this.db.prepare(`
      SELECT * FROM outbox_schedule_queue
      WHERE owner = ?
        AND (? IS NULL OR status = ?)
        AND (? IS NULL OR recipient_key = ?)
      ORDER BY scheduled_for_ms ASC, created_at_ms ASC
      LIMIT ?
    `).all(
      owner,
      opts.status ?? null, opts.status ?? null,
      opts.recipientKey ?? null, opts.recipientKey ?? null,
      limit,
    ) as Array<Record<string, unknown>>
    return rows.map(rowToItem)
  }

  private lastDispatchedToRecipient(owner: string, recipientKey: string): number | null {
    // Include active 'claiming' rows so concurrent drains reserve recipient throttle atomically inside SQL claim (#16).
    const row = this.db.prepare(`
      SELECT MAX(CASE WHEN status = 'claiming' THEN COALESCE(claimed_at_ms, updated_at_ms) ELSE updated_at_ms END) AS last_at
      FROM outbox_schedule_queue
      WHERE owner = ? AND recipient_key = ? AND status IN ('dispatched', 'claiming')
    `).get(owner, recipientKey) as { last_at: number | null } | undefined
    return row?.last_at == null ? null : Number(row.last_at)
  }

  private interruptsDispatchedInWindow(owner: string, nowMs: number): number {
    const dayWindowStart = nowMs - 86_400_000
    const row = this.db.prepare(`
      SELECT COUNT(*) AS n FROM outbox_schedule_queue
      WHERE owner = ? AND kind IN ('reminder','alert') AND status IN ('dispatched','claiming')
        AND updated_at_ms >= ?
    `).get(owner, dayWindowStart) as { n?: number } | undefined
    return Number(row?.n ?? 0)
  }

  async drainReady(
    owner: string,
    deliver: (item: OutboxScheduledItem) => Promise<DrainResult>,
    nowMs?: number,
  ): Promise<OutboxDrainReport> {
    const startNow = nowMs ?? this.nowMs()
    const initiallyLocked = this.isScreenLocked(owner)

    // Reclaim stale in-flight claims (never reclaiming actively executing in-process claims!), unlock held reminders, and re-open expired holds.
    const candidates = withStoreSavepoint(this.db, () => {
      const staleClaims = this.db.prepare(`
        SELECT entry_id FROM outbox_schedule_queue
        WHERE owner = ? AND status = 'claiming' AND claimed_at_ms IS NOT NULL AND claimed_at_ms <= ?
      `).all(owner, startNow - this.claimLeaseTtlMs) as Array<{ entry_id: string }>
      for (const stale of staleClaims) {
        if (this.inFlightEntries.has(String(stale.entry_id))) continue
        this.db.prepare(`
          UPDATE outbox_schedule_queue
          SET status = 'pending', claim_token = NULL, claimed_at_ms = NULL, updated_at_ms = ?
          WHERE entry_id = ? AND status = 'claiming' AND claimed_at_ms <= ?
        `).run(startNow, stale.entry_id, startNow - this.claimLeaseTtlMs)
      }

      if (!initiallyLocked && this.policy.replayDeferredAlertsOnUnlock) {
        this.releaseOnUnlock(owner, startNow)
      }

      this.db.prepare(`
        UPDATE outbox_schedule_queue
        SET status = 'pending', hold_reason = NULL, updated_at_ms = ?
        WHERE owner = ? AND status IN ('held_dnd','throttled') AND scheduled_for_ms <= ?
      `).run(startNow, owner, startNow)

      return this.db.prepare(`
        SELECT entry_id FROM outbox_schedule_queue
        WHERE owner = ? AND status = 'pending' AND scheduled_for_ms <= ?
        ORDER BY urgent DESC, scheduled_for_ms ASC, created_at_ms ASC
        LIMIT 100
      `).all(owner, startNow) as Array<{ entry_id: string }>
    })

    const dispatched: string[] = []
    const heldLocked: string[] = []
    const heldDnd: string[] = []
    const throttled: string[] = []
    const retried: string[] = []
    const failed: string[] = []

    for (const ref of candidates) {
      const claimToken = `clm_${randomUUID()}`
      // B4 (#14): Re-evaluate LIVE screen-lock, quiet hours, and clock per claim inside the savepoint!
      const claimNow = nowMs !== undefined ? Math.max(nowMs, this.nowMs()) : this.nowMs()
      const locked = this.isScreenLocked(owner)
      const inQuietHours = isWithinQuietHours(claimNow, this.policy.quietHours)
      const claimResult = withStoreSavepoint(this.db, ():
        | { action: 'skip' }
        | { action: 'held_locked' | 'held_dnd' | 'throttled'; entryId: string }
        | { action: 'deliver'; item: OutboxScheduledItem; claimToken: string } => {
        const raw = this.db.prepare(
          "SELECT * FROM outbox_schedule_queue WHERE entry_id = ? AND status = 'pending' AND scheduled_for_ms <= ?",
        ).get(ref.entry_id, claimNow) as Record<string, unknown> | undefined
        if (!raw) return { action: 'skip' }
        const item = rowToItem(raw)

        // 1. Screen-lock holding applies to local reminders & alerts (NOT outbound_intent auto_undo sends).
        if (locked && this.policy.replayDeferredAlertsOnUnlock && item.kind !== 'outbound_intent') {
          this.db.prepare(`
            UPDATE outbox_schedule_queue SET status = 'held_locked', hold_reason = 'screen_locked', updated_at_ms = ?
            WHERE entry_id = ? AND status = 'pending' AND generation = ?
          `).run(claimNow, item.entryId, item.generation)
          return { action: 'held_locked', entryId: item.entryId }
        }

        // 2. DND / Quiet Hours hold non-urgent deliveries.
        if (inQuietHours && !item.urgent) {
          this.db.prepare(`
            UPDATE outbox_schedule_queue
            SET status = 'held_dnd', hold_reason = 'quiet_hours', scheduled_for_ms = ?, updated_at_ms = ?
            WHERE entry_id = ? AND status = 'pending' AND generation = ?
          `).run(claimNow + 5 * 60_000, claimNow, item.entryId, item.generation)
          return { action: 'held_dnd', entryId: item.entryId }
        }

        // 3. Persisted daily interrupt budget (`maxInterruptsPerDay`) for non-urgent alerts/reminders.
        if (item.kind !== 'outbound_intent' && !item.urgent && this.policy.maxInterruptsPerDay > 0) {
          const usedToday = this.interruptsDispatchedInWindow(owner, claimNow)
          if (usedToday >= this.policy.maxInterruptsPerDay) {
            this.db.prepare(`
              UPDATE outbox_schedule_queue
              SET status = 'throttled', hold_reason = 'daily_interrupt_budget', scheduled_for_ms = ?, updated_at_ms = ?
              WHERE entry_id = ? AND status = 'pending' AND generation = ?
            `).run(claimNow + 60 * 60_000, claimNow, item.entryId, item.generation)
            return { action: 'throttled', entryId: item.entryId }
          }
        }

        // 4. Per-recipient throttling (atomic reservation including in-flight 'claiming' rows).
        if (this.policy.throttleWindowMs > 0) {
          const lastSent = this.lastDispatchedToRecipient(owner, item.recipientKey)
          if (lastSent !== null && claimNow - lastSent < this.policy.throttleWindowMs) {
            const nextAt = lastSent + this.policy.throttleWindowMs
            this.db.prepare(`
              UPDATE outbox_schedule_queue
              SET status = 'throttled', hold_reason = 'recipient_throttle', scheduled_for_ms = ?, updated_at_ms = ?
              WHERE entry_id = ? AND status = 'pending' AND generation = ?
            `).run(nextAt, claimNow, item.entryId, item.generation)
            return { action: 'throttled', entryId: item.entryId }
          }
        }

        // 5. Atomically claim row with unique token & generation fence.
        const claimed = this.db.prepare(`
          UPDATE outbox_schedule_queue
          SET status = 'claiming', claim_token = ?, claimed_at_ms = ?, updated_at_ms = ?
          WHERE entry_id = ? AND status = 'pending' AND generation = ?
        `).run(claimToken, claimNow, claimNow, item.entryId, item.generation)
        if (Number(claimed.changes ?? 0) !== 1) return { action: 'skip' }
        return { action: 'deliver', item, claimToken }
      })

      if (claimResult.action === 'held_locked') { heldLocked.push(claimResult.entryId); continue }
      if (claimResult.action === 'held_dnd') { heldDnd.push(claimResult.entryId); continue }
      if (claimResult.action === 'throttled') { throttled.push(claimResult.entryId); continue }
      if (claimResult.action !== 'deliver') continue

      const { item } = claimResult
      const nextAttempt = item.attempts + 1
      let result: DrainResult
      // Renew active claim heartbeat while async delivery runs and guard in-process reclaim (#16).
      this.inFlightEntries.add(item.entryId)
      const heartbeatMs = Math.max(500, Math.floor(this.claimLeaseTtlMs / 3))
      const heartbeat = setInterval(() => {
        try {
          const beatAt = this.nowMs()
          this.db.prepare(`
            UPDATE outbox_schedule_queue
            SET claimed_at_ms = ?, updated_at_ms = ?
            WHERE entry_id = ? AND claim_token = ? AND status = 'claiming'
          `).run(beatAt, beatAt, item.entryId, claimResult.claimToken)
        } catch { /* best-effort claim renewal */ }
      }, heartbeatMs)
      heartbeat.unref?.()
      try {
        result = await deliver(item)
      } catch (err) {
        result = { ok: false, retryable: true, error: err instanceof Error ? err.message : String(err) }
      } finally {
        clearInterval(heartbeat)
        this.inFlightEntries.delete(item.entryId)
      }

      const finishAt = this.nowMs()
      withStoreSavepoint(this.db, () => {
        if (result.hold) {
          const res = this.db.prepare(`
            UPDATE outbox_schedule_queue
            SET status = 'held_dnd', claim_token = NULL, claimed_at_ms = NULL,
                scheduled_for_ms = ?, hold_reason = ?, updated_at_ms = ?
            WHERE entry_id = ? AND claim_token = ? AND status = 'claiming'
          `).run(finishAt + this.reachableRecheckMs, result.hold, finishAt, item.entryId, claimResult.claimToken)
          if (Number(res.changes ?? 0) === 1) heldDnd.push(item.entryId)
        } else if (result.ok && result.dropped) {
          this.db.prepare(`
            UPDATE outbox_schedule_queue
            SET status = 'cancelled', claim_token = NULL, claimed_at_ms = NULL, hold_reason = NULL, updated_at_ms = ?
            WHERE entry_id = ? AND claim_token = ? AND status = 'claiming'
          `).run(finishAt, item.entryId, claimResult.claimToken)
        } else if (result.ok) {
          const res = this.db.prepare(`
            UPDATE outbox_schedule_queue
            SET status = 'dispatched', claim_token = NULL, claimed_at_ms = NULL,
                attempts = ?, hold_reason = NULL, last_error = NULL, updated_at_ms = ?
            WHERE entry_id = ? AND claim_token = ? AND status = 'claiming'
          `).run(nextAttempt, finishAt, item.entryId, claimResult.claimToken)
          if (Number(res.changes ?? 0) === 1) dispatched.push(item.entryId)
        } else if (result.retryable !== false && nextAttempt < item.maxAttempts) {
          const backoff = Math.min(this.maxRetryBackoffMs, this.baseRetryBackoffMs * 2 ** (nextAttempt - 1))
          const res = this.db.prepare(`
            UPDATE outbox_schedule_queue
            SET status = 'pending', claim_token = NULL, claimed_at_ms = NULL,
                attempts = ?, scheduled_for_ms = ?, hold_reason = 'retry_backoff',
                last_error = ?, updated_at_ms = ?
            WHERE entry_id = ? AND claim_token = ? AND status = 'claiming'
          `).run(nextAttempt, finishAt + backoff, (result.error ?? 'delivery_retry').slice(0, 512), finishAt, item.entryId, claimResult.claimToken)
          if (Number(res.changes ?? 0) === 1) retried.push(item.entryId)
        } else {
          const res = this.db.prepare(`
            UPDATE outbox_schedule_queue
            SET status = 'failed', claim_token = NULL, claimed_at_ms = NULL,
                attempts = ?, hold_reason = NULL, last_error = ?, updated_at_ms = ?
            WHERE entry_id = ? AND claim_token = ? AND status = 'claiming'
          `).run(nextAttempt, (result.error ?? 'delivery_failed').slice(0, 512), finishAt, item.entryId, claimResult.claimToken)
          if (Number(res.changes ?? 0) === 1) failed.push(item.entryId)
        }
      })
    }

    return { dispatched, heldLocked, heldDnd, throttled, retried, failed }
  }

  pruneFinished(owner: string, olderThanMs: number): number {
    const res = this.db.prepare(`
      DELETE FROM outbox_schedule_queue
      WHERE owner = ? AND status IN ('dispatched','failed','cancelled') AND updated_at_ms < ?
    `).run(owner, olderThanMs)
    return Number(res.changes ?? 0)
  }
}
