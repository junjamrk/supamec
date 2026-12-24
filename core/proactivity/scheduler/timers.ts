import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { InboxTimerKind, TrustDomain } from '../../contracts/plan-to-nine.ts'
import type { UnifiedInbox } from '../../connectors/unified-inbox.ts'
import { ensureUnifiedInboxTimersSourcesSchema } from '../../storage/migrations/098-unified-inbox-timers-sources.ts'
import { withStoreSavepoint } from '../../storage/savepoint.ts'
import { latestMissedOccurrence, nextScheduledMinute } from './cron.ts'

/** For whoever acts on a timer that went off while the Mac was asleep. */
export function lateNote(scheduledForMs: number, nowMs: number): string | undefined {
  const minutes = Math.round((nowMs - scheduledForMs) / 60_000)
  if (minutes < 2) return undefined
  return minutes >= 60 ? `Late by ${Math.floor(minutes / 60)}h ${minutes % 60}m` : `Late by ${minutes}m`
}

export type TimerStatus = 'scheduled' | 'fired' | 'cancelled' | 'cancelled_with_matter'

export interface TimerRecord {
  readonly timerId: string
  readonly owner: string
  readonly kind: InboxTimerKind
  readonly matterId: string | null
  readonly sourceId: string | null
  readonly sessionId: string | null
  readonly scheduleExpr: string | null
  readonly timeZone: string
  readonly dueAtMs: number
  readonly repeatIntervalMs: number | null
  readonly lastFiredAtMs: number | null
  readonly status: TimerStatus
  readonly payload: Readonly<Record<string, unknown>>
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

export interface ScheduleTimerInput {
  readonly timerId?: string
  readonly owner: string
  readonly kind: InboxTimerKind
  readonly matterId?: string
  readonly sourceId?: string
  readonly sessionId?: string
  readonly scheduleExpr?: string
  readonly timeZone?: string
  readonly dueAtMs: number
  readonly repeatIntervalMs?: number
  readonly instructions?: string
  readonly payload?: Readonly<Record<string, unknown>>
  readonly nowMs?: number
}

export interface FiredTimerResult {
  readonly timerId: string
  readonly kind: InboxTimerKind
  readonly matterId: string | null
  readonly scheduledForMs: number
  readonly firedAtMs: number
  readonly delayedByMs: number
  readonly coalescedMissCount: number
  readonly inboxId: string
  readonly deduplicated: boolean
  readonly nextDueAtMs: number | null
}

function rowToTimer(row: Record<string, unknown>): TimerRecord {
  return {
    timerId: String(row.timer_id),
    owner: String(row.owner),
    kind: String(row.kind) as InboxTimerKind,
    matterId: row.matter_id == null ? null : String(row.matter_id),
    sourceId: row.source_id == null ? null : String(row.source_id),
    sessionId: row.session_id == null ? null : String(row.session_id),
    scheduleExpr: row.schedule_expr == null ? null : String(row.schedule_expr),
    timeZone: String(row.time_zone ?? 'UTC'),
    dueAtMs: Number(row.due_at_ms),
    repeatIntervalMs: row.repeat_interval_ms == null ? null : Number(row.repeat_interval_ms),
    lastFiredAtMs: row.last_fired_at_ms == null ? null : Number(row.last_fired_at_ms),
    status: String(row.status) as TimerStatus,
    payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
  }
}

/**
 * Compute coalesced sleep catch-up for a periodic timer:
 * returns the most recent missed slot <= nowMs, how many slots were missed, and the next future slot > nowMs.
 */
function computePeriodicCatchUp(timer: TimerRecord, nowMs: number): {
  scheduledForMs: number
  coalescedMissCount: number
  nextDueAtMs: number | null
} {
  if (timer.scheduleExpr) {
    const missed = latestMissedOccurrence(timer.scheduleExpr, timer.dueAtMs, nowMs, timer.timeZone, true)
    const scheduledForMs = missed ? Math.max(timer.dueAtMs, missed.latestMs) : timer.dueAtMs
    const coalescedMissCount = missed ? Math.max(1, missed.missedCount) : 1
    const nextAfterNow = nextScheduledMinute(timer.scheduleExpr, Math.max(nowMs, scheduledForMs), timer.timeZone) ?? null
    return { scheduledForMs, coalescedMissCount, nextDueAtMs: nextAfterNow }
  }

  if (timer.repeatIntervalMs && timer.repeatIntervalMs > 0) {
    const interval = timer.repeatIntervalMs
    const elapsed = Math.max(0, nowMs - timer.dueAtMs)
    const steps = Math.floor(elapsed / interval)
    const latestMissed = timer.dueAtMs + steps * interval
    return { scheduledForMs: latestMissed, coalescedMissCount: steps + 1, nextDueAtMs: latestMissed + interval }
  }

  return { scheduledForMs: timer.dueAtMs, coalescedMissCount: 1, nextDueAtMs: null }
}

/**
 * Separate SQLite timer store (B3) supporting follow-ups, periodic crons, reminders,
 * proactive openings, and push subscription renewals.
 * On expiry, timers drop idempotent `timer_due` entries into `UnifiedInbox` with `delayedByMs` catch-up notes.
 */
export class TimerService {
  private readonly db: DatabaseSync
  private readonly nowMs: () => number

  constructor(db: DatabaseSync, opts: { nowMs?: () => number } = {}) {
    this.db = db
    this.nowMs = opts.nowMs ?? (() => Date.now())
    ensureUnifiedInboxTimersSourcesSchema(this.db)
  }

  schedule(input: ScheduleTimerInput): TimerRecord {
    const now = input.nowMs ?? this.nowMs()
    const timerId = input.timerId?.trim() || `tmr_${randomUUID()}`
    const payload: Record<string, unknown> = {
      ...(input.payload ?? {}),
      ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
    }
    return withStoreSavepoint(this.db, () => {
      // Security (#137): Reject cross-owner timer_id collision instead of overwriting another owner's timer!
      const existing = this.db.prepare('SELECT owner FROM timers WHERE timer_id = ?').get(timerId) as { owner?: string } | undefined
      if (existing && String(existing.owner) !== input.owner) {
        throw new Error(`Timer '${timerId}' belongs to a different owner`)
      }
      this.db.prepare(`
        INSERT INTO timers (
          timer_id, owner, kind, matter_id, source_id, session_id, schedule_expr, time_zone,
          due_at_ms, repeat_interval_ms, last_fired_at_ms, schedule_updated_at_ms, status, payload_json, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'scheduled', ?, ?, ?)
        ON CONFLICT(timer_id) DO UPDATE SET
          kind = excluded.kind,
          matter_id = excluded.matter_id,
          source_id = excluded.source_id,
          session_id = excluded.session_id,
          time_zone = excluded.time_zone,
          due_at_ms = excluded.due_at_ms,
          schedule_expr = excluded.schedule_expr,
          repeat_interval_ms = excluded.repeat_interval_ms,
          schedule_updated_at_ms = excluded.schedule_updated_at_ms,
          status = 'scheduled',
          payload_json = excluded.payload_json,
          updated_at_ms = excluded.updated_at_ms
        WHERE timers.owner = excluded.owner
      `).run(
        timerId,
        input.owner,
        input.kind,
        input.matterId ?? null,
        input.sourceId ?? null,
        input.sessionId ?? null,
        input.scheduleExpr ?? null,
        input.timeZone ?? 'UTC',
        Math.floor(input.dueAtMs),
        input.repeatIntervalMs ? Math.max(1_000, Math.floor(input.repeatIntervalMs)) : null,
        now,
        JSON.stringify(payload),
        now,
        now,
      )
      return this.get(timerId)!
    })
  }

  get(timerId: string): TimerRecord | null {
    const row = this.db.prepare('SELECT * FROM timers WHERE timer_id = ?').get(timerId) as Record<string, unknown> | undefined
    return row ? rowToTimer(row) : null
  }

  list(owner: string, opts: { status?: TimerStatus; matterId?: string; kind?: InboxTimerKind } = {}): readonly TimerRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM timers
      WHERE owner = ?
        AND (? IS NULL OR status = ?)
        AND (? IS NULL OR matter_id = ?)
        AND (? IS NULL OR kind = ?)
      ORDER BY due_at_ms ASC, timer_id ASC
    `).all(
      owner,
      opts.status ?? null, opts.status ?? null,
      opts.matterId ?? null, opts.matterId ?? null,
      opts.kind ?? null, opts.kind ?? null,
    ) as Array<Record<string, unknown>>
    return rows.map(rowToTimer)
  }

  cancel(owner: string, timerId: string, nowMs = this.nowMs()): boolean {
    const res = this.db.prepare(`
      UPDATE timers SET status = 'cancelled', updated_at_ms = ?
      WHERE owner = ? AND timer_id = ? AND status = 'scheduled'
    `).run(nowMs, owner, timerId)
    return Number(res.changes ?? 0) > 0
  }

  /** Atomically cancel every scheduled timer bound to a resolved/closed matter (C1/B3/E7). */
  cancelByMatter(owner: string, matterId: string, nowMs = this.nowMs()): readonly string[] {
    return withStoreSavepoint(this.db, () => {
      const rows = this.db.prepare(`
        SELECT timer_id FROM timers WHERE owner = ? AND matter_id = ? AND status = 'scheduled'
      `).all(owner, matterId) as Array<{ timer_id: string }>
      const ids = rows.map(r => String(r.timer_id))
      if (ids.length > 0) {
        this.db.prepare(`
          UPDATE timers SET status = 'cancelled_with_matter', updated_at_ms = ?
          WHERE owner = ? AND matter_id = ? AND status = 'scheduled'
        `).run(nowMs, owner, matterId)
      }
      return ids
    })
  }

  /**
   * Expire all due timers for `owner` as of `nowMs`, dropping idempotent `timer_due` entries into `UnifiedInbox`.
   * Periodic timers coalesce missed sleep slots into ONE immediate run; late follow-ups carry `delayedByMs`.
   */
  fireDueTimers(owner: string, inbox: UnifiedInbox, nowMs = this.nowMs()): readonly FiredTimerResult[] {
    return withStoreSavepoint(this.db, () => {
      const dueRows = this.db.prepare(`
        SELECT * FROM timers
        WHERE owner = ? AND status = 'scheduled' AND due_at_ms <= ?
        ORDER BY due_at_ms ASC, timer_id ASC
      `).all(owner, nowMs) as Array<Record<string, unknown>>

      const fired: FiredTimerResult[] = []
      for (const raw of dueRows) {
        const timer = rowToTimer(raw)
        const isPeriodic = timer.kind === 'periodic' || timer.kind === 'subscription_renewal' || Boolean(timer.scheduleExpr || timer.repeatIntervalMs)
        const { scheduledForMs, coalescedMissCount, nextDueAtMs } = isPeriodic
          ? computePeriodicCatchUp(timer, nowMs)
          : { scheduledForMs: timer.dueAtMs, coalescedMissCount: 1, nextDueAtMs: null }
        const delayedByMs = Math.max(0, nowMs - scheduledForMs)
        const base = typeof timer.payload.instructions === 'string' ? timer.payload.instructions : undefined
        const instructions = [base, isPeriodic ? undefined : lateNote(scheduledForMs, nowMs)].filter(Boolean).join('\n') || undefined

        const trustDomain: TrustDomain = {
          domainId: `timer:trusted:${timer.kind}`,
          trusted: true,
          localOnly: false,
          sensitivity: 'normal',
          sourceId: timer.sourceId ?? `timer:${timer.kind}`,
        }

        const enqueued = inbox.enqueue({
          owner,
          sourceId: timer.sourceId ?? `timer:${timer.kind}`,
          externalId: `timer:${timer.timerId}`,
          revision: String(scheduledForMs),
          ...(timer.sessionId ? { sessionId: timer.sessionId } : {}),
          ...(timer.matterId ? { matterId: timer.matterId } : {}),
          trustDomain,
          batchWindowKey: `timer:${timer.kind}:${timer.sessionId ?? timer.timerId}`,
          occurredAtMs: scheduledForMs,
          receivedAtMs: nowMs,
          payload: {
            kind: 'timer_due',
            timerId: timer.timerId,
            timerKind: timer.kind,
            ...(timer.matterId ? { matterId: timer.matterId } : {}),
            scheduledForMs,
            firedAtMs: nowMs,
            delayedByMs,
            coalescedMissCount,
            ...(instructions ? { instructions } : {}),
          },
        })

        if (isPeriodic && nextDueAtMs !== null) {
          this.db.prepare(`
            UPDATE timers SET due_at_ms = ?, last_fired_at_ms = ?, updated_at_ms = ?
            WHERE timer_id = ?
          `).run(nextDueAtMs, nowMs, nowMs, timer.timerId)
        } else {
          this.db.prepare(`
            UPDATE timers SET status = 'fired', last_fired_at_ms = ?, updated_at_ms = ?
            WHERE timer_id = ?
          `).run(nowMs, nowMs, timer.timerId)
        }

        fired.push({
          timerId: timer.timerId,
          kind: timer.kind,
          matterId: timer.matterId,
          scheduledForMs,
          firedAtMs: nowMs,
          delayedByMs,
          coalescedMissCount,
          inboxId: enqueued.entry.inboxId,
          deduplicated: enqueued.deduplicated,
          nextDueAtMs: isPeriodic ? nextDueAtMs : null,
        })
      }
      return fired
    })
  }

  pruneFinished(owner: string, olderThanMs: number): number {
    const res = this.db.prepare(`
      DELETE FROM timers
      WHERE owner = ? AND status IN ('fired','cancelled','cancelled_with_matter') AND updated_at_ms < ?
    `).run(owner, olderThanMs)
    return Number(res.changes ?? 0)
  }
}
