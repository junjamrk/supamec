import type { DatabaseSync } from 'node:sqlite'
import type { InboxTimerKind } from '../../contracts/plan-to-nine.ts'
import { isTerminalMatterStatus } from '../../personal/matters-types.ts'
import { isAutoLevel } from '../../policy/autonomy.ts'
import { SessionPreferences } from '../../sessions/state.ts'
import { DEADLINE_ALERT_MS } from '../attention-math.ts'
import { DEFAULT_WAITING_OTHER_MS, type RoutineRecord } from '../routine-types.ts'
import { nextScheduledMinute } from './cron.ts'
import type { TimerService } from './timers.ts'

const ROUTINE = 'routine:'
const UNANSWERED = 'unanswered:'

type MatterRow = {
  matter_id: string; status: string; due_at_ms: number | null; updated_at_ms: number
  primary_session_id: string | null; reschedule_json: string | null
}

/**
 * Works out which timers should exist from what is true now, so a restart, a crash or a missed change cannot leave one
 * missing or ringing for something that is over. Every matter timer carries the matter's id in `timers.matter_id`.
 */
export class TimerPlanner {
  private readonly db: DatabaseSync
  private readonly timers: TimerService
  private readonly owner: string
  private plannedTo = 0

  constructor(db: DatabaseSync, timers: TimerService, owner: string) {
    this.db = db
    this.timers = timers
    this.owner = owner
  }

  planMatters(nowMs: number): void {
    const changed = this.db.prepare(`
      SELECT matter_id, status, due_at_ms, updated_at_ms, primary_session_id, reschedule_json
      FROM matters WHERE owner = ? AND updated_at_ms >= ?
    `).all(this.owner, this.plannedTo) as MatterRow[]
    for (const matter of changed) this.planMatter(matter, nowMs)
    // Writers stamp a matter with the time of the event that changed it, which can be a little behind the clock.
    this.plannedTo = nowMs - 5 * 60_000
  }

  /**
   * The owner spoke last in a session that may act on its own, and nobody has answered for two days. Whether that message
   * wanted an answer is asked when the timer goes off. Until then there may be no matter to hang it on.
   */
  planUnanswered(nowMs: number): void {
    const wanted = new Set<string>()
    const head = this.db.prepare(`SELECT r.event, r.occurred, r.received, r.lane, json_extract(e.data,'$.isSelf') AS own
      FROM reading_items r JOIN events e ON e.id = r.event WHERE r.owner = ? AND r.session = ? ORDER BY r.occurred DESC, r.rowid DESC LIMIT 1`)
    for (const [sessionId, preference] of new SessionPreferences(this.db).list(this.owner)) {
      if (preference.muted || !preference.level || !isAutoLevel(preference.level)) continue
      const last = head.get(this.owner, sessionId)
      if (!last || Number(last.own) !== 1 || last.lane !== 'live' || Number(last.received) < preference.autonomyAt) continue
      const timerId = UNANSWERED + sessionId
      wanted.add(timerId)
      if (this.timers.get(timerId)?.payload.basis === last.event) continue
      this.timers.schedule({ timerId, owner: this.owner, kind: 'follow_up', sessionId, nowMs,
        dueAtMs: Date.parse(String(last.occurred)) + DEFAULT_WAITING_OTHER_MS, payload: { basis: last.event } })
    }
    for (const timer of this.timers.list(this.owner, { status: 'scheduled', kind: 'follow_up' })) {
      if (timer.timerId.startsWith(UNANSWERED) && !wanted.has(timer.timerId)) this.timers.cancel(this.owner, timer.timerId, nowMs)
    }
  }

  /** @returns whether a schedule is new or changed, so its current minute may already be due. */
  planRoutines(routines: readonly RoutineRecord[], nowMs: number): boolean {
    let changed = false
    const wanted = new Set<string>()
    for (const routine of routines) {
      if (routine.state !== 'active' || !routine.scheduleExpr) continue
      const timerId = ROUTINE + routine.routineId, timeZone = routine.match?.timeZone ?? 'UTC'
      wanted.add(timerId)
      const known = this.timers.get(timerId)
      if (known?.status === 'scheduled' && known.scheduleExpr === routine.scheduleExpr && known.timeZone === timeZone) continue
      const dueAtMs = nextScheduledMinute(routine.scheduleExpr, nowMs, timeZone)
      if (dueAtMs === undefined) continue
      this.timers.schedule({ timerId, owner: this.owner, kind: 'periodic', scheduleExpr: routine.scheduleExpr, timeZone, dueAtMs, nowMs })
      changed = true
    }
    for (const timer of this.timers.list(this.owner, { status: 'scheduled', kind: 'periodic' })) {
      if (timer.timerId.startsWith(ROUTINE) && !wanted.has(timer.timerId)) this.timers.cancel(this.owner, timer.timerId, nowMs)
    }
    return changed
  }

  private planMatter(matter: MatterRow, nowMs: number) {
    const { matter_id: matterId, status, due_at_ms: due, updated_at_ms: updated } = matter
    if (isTerminalMatterStatus(status)) { this.timers.cancelByMatter(this.owner, matterId, nowMs); return }
    // The owner still has to act: tell them shortly before the deadline.
    this.want(matter, 'reminder', due !== null && due > nowMs && (status === 'pending_owner' || status === 'in_progress')
      ? { dueAtMs: due - DEADLINE_ALERT_MS, basis: due } : undefined, nowMs)
    // Someone else owes something: ask when it was due, or after two quiet days. Any news restarts the wait.
    this.want(matter, 'follow_up', status === 'waiting_other'
      ? { dueAtMs: due !== null && due > updated ? due : updated + DEFAULT_WAITING_OTHER_MS, basis: updated } : undefined, nowMs)
    // A changed time is worth confirming right away.
    const moved = matter.reschedule_json ? JSON.parse(matter.reschedule_json) as { detectedAtMs: number; confirmedByOwner: boolean } : undefined
    this.want(matter, 'proactive_opening', moved && !moved.confirmedByOwner
      ? { dueAtMs: moved.detectedAtMs, basis: moved.detectedAtMs } : undefined, nowMs)
  }

  private want(matter: MatterRow, kind: InboxTimerKind, plan: { dueAtMs: number; basis: number } | undefined, nowMs: number) {
    const timerId = `${kind}:${matter.matter_id}`
    const known = this.timers.get(timerId)
    if (!plan) { if (known) this.timers.cancel(this.owner, timerId, nowMs); return }
    // Already planned for the same fact, whether it is still waiting, went off, or was dealt with.
    if (known && known.payload.basis === plan.basis) return
    this.timers.schedule({
      timerId, owner: this.owner, kind, matterId: matter.matter_id, dueAtMs: plan.dueAtMs, nowMs, payload: { basis: plan.basis },
      ...(matter.primary_session_id ? { sessionId: matter.primary_session_id } : {}),
    })
  }
}
