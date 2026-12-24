// Dispatch adapted from Cindy packages/maker-scheduler/src/engine/scheduler.ts (17b5d3c3).
// Copyright 2026 XD Inc. Licensed under Apache-2.0.
// Changed to share one SQLite claim across local cron, event and manual callbacks.
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { ensureAutomationRunsSchema } from '../storage/migrations/067-automation-runs.ts'
import { ensureUnifiedInboxTimersSourcesSchema } from '../storage/migrations/098-unified-inbox-timers-sources.ts'
import { isAutomationOutcome } from './automation-plan.ts'
import { hashWatchSnapshot } from './routine-evaluators.ts'
import { evaluateCronCatchUp, evaluateCronMatch, type CronMatchOptions, type CronMatchResult } from './scheduler/cron.ts'
import { nextBriefingAt } from './automation-catalog.ts'
import { runDailyCheckinItemsFlow, runSlaDueScanFlow, type RoutineScanHost } from './routine-scans.ts'
import {
  automationPlanSchema,
  CHECKIN_SCAN_INTERVAL_MS,
  DEFAULT_WAITING_OTHER_MS,
  ensureRoutinesAndAttentionSchema,
  type AutomationDispatchResult,
  type AutomationOutcome,
  type AutomationRun,
  type AutomationTriggerResult,
  type CreateRoutineInput,
  type CronTickResult,
  type DailyCheckinOutcome,
  type EventDispatchResult,
  type EventTriggerInput,
  type RoutineKind,
  type RoutineRecord,
  type RoutineState,
  type SlaCandidateItem,
  type SlaEscalationResult,
  type UpdateRoutineInput,
  type WatchDiffResult,
} from './routine-types.ts'
import { RoutineEventAdmission } from './scheduler/admission.ts'
import { matchesRoutineEvent } from './scheduler/events.ts'
import { AutomationRunStore, readRoutine } from './scheduler/storage.ts'
import { UnifiedLoopLedger } from './unified-loops.ts'

export * from './routine-types.ts'
export { detectOutboundFollowupIntent } from './routine-evaluators.ts'
export { evaluateCronCatchUp, evaluateCronMatch, hashWatchSnapshot, matchesRoutineEvent, type CronMatchOptions, type CronMatchResult }

export function formatLateFollowUpNote(scheduledForMs: number, nowMs: number): { readonly delayedByMs: number; readonly note?: string } {
  const delayedByMs = Math.max(0, Math.floor(nowMs - scheduledForMs))
  if (delayedByMs < 60_000) return { delayedByMs: 0 }
  const mins = Math.round(delayedByMs / 60_000)
  return {
    delayedByMs,
    note: mins >= 60
      ? `Delayed by ${Math.floor(mins / 60)}h ${mins % 60}m after sleep/offline (delayedByMs=${delayedByMs})`
      : `Delayed by ${mins}m after sleep/offline (delayedByMs=${delayedByMs})`,
  }
}

type TriggerContext = { routineId: string; claimId: string; failedAt?: number }
type Trigger = (routine: RoutineRecord, occurrenceKey: string) => AutomationTriggerResult

export class RoutineScheduler {
  static fromStore(
    store: { readonly rawDb: DatabaseSync },
    opts: { nowMs?: () => number; defaultPendingMeSlaMs?: number; defaultWaitingOtherSlaMs?: number } = {},
  ): RoutineScheduler {
    return new RoutineScheduler(store.rawDb, opts)
  }

  private readonly db: DatabaseSync
  private readonly nowMs: () => number
  private readonly activeRounds = new Set<string>()
  private readonly admission = new RoutineEventAdmission()
  private readonly runs: AutomationRunStore
  private readonly callback = new AsyncLocalStorage<TriggerContext>()
  private readonly loops: UnifiedLoopLedger
  private readonly defaultPendingMeSlaMs: number
  private readonly defaultWaitingOtherSlaMs: number
  private readonly lastCheckinScanAt = new Map<string, number>()

  constructor(db: DatabaseSync, opts: {
    nowMs?: () => number; defaultPendingMeSlaMs?: number; defaultWaitingOtherSlaMs?: number
    /** The process-wide loop ledger; a private one is opened only for isolated use. */
    loops?: UnifiedLoopLedger
  } = {}) {
    this.db = db
    this.nowMs = opts.nowMs ?? (() => Date.now())
    this.defaultPendingMeSlaMs = Math.max(60_000, opts.defaultPendingMeSlaMs ?? 24 * 3_600_000)
    this.defaultWaitingOtherSlaMs = Math.max(60_000, opts.defaultWaitingOtherSlaMs ?? DEFAULT_WAITING_OTHER_MS)
    ensureRoutinesAndAttentionSchema(this.db)
    ensureAutomationRunsSchema(this.db)
    ensureUnifiedInboxTimersSourcesSchema(this.db)
    this.runs = new AutomationRunStore(this.db, this.nowMs)
    this.loops = opts.loops ?? new UnifiedLoopLedger(this.db, { nowMs: this.nowMs })
  }

  getScheduleUpdatedAt(routineId: string): number | null {
    const row = this.db.prepare('SELECT schedule_updated_at_ms FROM routine_schedule_meta WHERE routine_id = ?')
      .get(routineId) as { schedule_updated_at_ms?: number } | undefined
    return row?.schedule_updated_at_ms != null ? Number(row.schedule_updated_at_ms) : null
  }

  private setScheduleUpdatedAt(routineId: string, atMs: number): void {
    this.db.prepare(`
      INSERT INTO routine_schedule_meta (routine_id, schedule_updated_at_ms)
      VALUES (?, ?)
      ON CONFLICT(routine_id) DO UPDATE SET schedule_updated_at_ms = excluded.schedule_updated_at_ms
    `).run(routineId, atMs)
  }

  createRoutine(input: CreateRoutineInput): RoutineRecord {
    const now = input.nowMs ?? this.nowMs()
    const routineId = input.routineId?.trim() || `rtn_${randomUUID()}`
    const matchJson = input.match ? JSON.stringify(input.match) : null
    const state: RoutineState = input.state ?? 'active'
    this.db
      .prepare(
        `INSERT INTO routines (
          routine_id, owner, agent_spec_id, plan_json, kind, title, schedule_expr, match_json, state,
          calibration_started_at, calibration_positive, calibration_total,
          last_run_at, last_occurrence_key, last_baseline_hash, last_failure_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, NULL, NULL, NULL, NULL, ?, ?)`,
      )
      .run(
        routineId,
        input.owner,
        input.agentSpecId ?? null,
        input.plan == null ? null : JSON.stringify(automationPlanSchema.parse(input.plan)),
        input.kind,
        input.title,
        input.scheduleExpr ?? null,
        matchJson,
        state,
        now,
        now,
      )
    this.setScheduleUpdatedAt(routineId, now)
    return this.getRoutine(routineId)!
  }

  getRoutine(routineId: string): RoutineRecord | null {
    const row = this.db.prepare('SELECT * FROM routines WHERE routine_id = ?').get(routineId)
    return row ? readRoutine(row) : null
  }

  listRoutines(
    owner: string,
    opts: { kind?: RoutineKind; state?: RoutineState; by?: string } = {},
  ): RoutineRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM routines
         WHERE owner = ?
           AND (? IS NULL OR kind = ?)
           AND (? IS NULL OR state = ?)
           AND (? IS NULL OR agent_spec_id = ?)
         ORDER BY created_at ASC, routine_id ASC`,
      )
      .all(owner, opts.kind ?? null, opts.kind ?? null, opts.state ?? null, opts.state ?? null, opts.by ?? null, opts.by ?? null)
    return rows.map(readRoutine)
  }

  updateRoutine(routineId: string, patch: UpdateRoutineInput): RoutineRecord | null {
    const existing = this.getRoutine(routineId)
    if (!existing) return null
    const now = patch.nowMs ?? this.nowMs()
    const nextKind = patch.kind ?? existing.kind
    const kindChanged = patch.kind !== undefined && patch.kind !== existing.kind
    const nextTitle = patch.title ?? existing.title
    const nextSpecId = patch.agentSpecId !== undefined ? patch.agentSpecId : existing.agentSpecId
    const nextPlan = patch.plan === undefined ? existing.plan : patch.plan
    const nextExpr = patch.scheduleExpr !== undefined ? patch.scheduleExpr : existing.scheduleExpr
    const exprChanged = patch.scheduleExpr !== undefined && patch.scheduleExpr !== existing.scheduleExpr
    const prevMatchJson = existing.match ? JSON.stringify(existing.match) : null
    const nextMatch = patch.match !== undefined ? patch.match : existing.match
    const nextMatchJson = nextMatch ? JSON.stringify(nextMatch) : null
    const matchChanged = patch.match !== undefined && nextMatchJson !== prevMatchJson
    const tzChanged = patch.match !== undefined && patch.match?.timeZone !== existing.match?.timeZone
    const triggerDefinitionChanged = kindChanged || exprChanged || matchChanged
    const nextState = patch.state ?? existing.state
    const nextOccurrenceKey =
      patch.lastOccurrenceKey !== undefined
        ? patch.lastOccurrenceKey
        : triggerDefinitionChanged
          ? null
          : existing.lastOccurrenceKey
    const nextHash =
      patch.lastBaselineHash !== undefined
        ? patch.lastBaselineHash
        : triggerDefinitionChanged
          ? null
          : existing.lastBaselineHash

    this.db
      .prepare(
        `UPDATE routines
         SET title = ?, agent_spec_id = ?, plan_json = ?, kind = ?, schedule_expr = ?, match_json = ?,
             state = ?, last_occurrence_key = ?, last_baseline_hash = ?, updated_at = ?
         WHERE routine_id = ?`,
      )
      .run(nextTitle, nextSpecId, nextPlan == null ? null : JSON.stringify(automationPlanSchema.parse(nextPlan)),
        nextKind, nextExpr, nextMatchJson, nextState, nextOccurrenceKey, nextHash, now, routineId)
    // Persist schedule_updated_at_ms in dedicated metadata table preserved across unrelated match/title edits (#17).
    if (exprChanged || kindChanged || tzChanged) {
      this.setScheduleUpdatedAt(routineId, now)
    }
    return this.getRoutine(routineId)
  }

  deleteRoutine(owner: string, routineId: string): boolean {
    const res = this.db.prepare('DELETE FROM routines WHERE owner = ? AND routine_id = ?').run(owner, routineId)
    if (Number(res.changes) > 0) {
      this.db.prepare('DELETE FROM routine_schedule_meta WHERE routine_id = ?').run(routineId)
      return true
    }
    return false
  }

  markRoundActive(routineId: string): void {
    this.activeRounds.add(routineId)
  }

  markRoundFinished(routineId: string): void {
    this.activeRounds.delete(routineId)
  }

  isRoundActive(routineId: string): boolean {
    if (this.activeRounds.has(routineId)) return true
    const routine = this.getRoutine(routineId)
    return routine !== null && this.runs.isRunning(routine.owner, routineId)
  }

  recordFailure(routineId: string, at = this.nowMs()): RoutineRecord | null {
    const current = this.callback.getStore()
    const context = current?.routineId === routineId ? current : undefined
    if (context) context.failedAt = at
    this.runs.record(routineId, at, true, context?.claimId)
    return this.getRoutine(routineId)
  }

  recordSuccess(routineId: string, at = this.nowMs()): RoutineRecord | null {
    const current = this.callback.getStore()
    this.runs.record(routineId, at, false, current?.routineId === routineId ? current.claimId : undefined)
    return this.getRoutine(routineId)
  }

  getRun(owner: string, routineId: string, occurrenceKey: string): AutomationRun | null {
    return this.runs.get(owner, routineId, occurrenceKey)
  }

  listRuns(owner: string, routineId: string, limit = 50): AutomationRun[] {
    return this.runs.list(owner, routineId, limit)
  }

  async runNow(input: {
    owner: string
    routineId: string
    occurrenceKey: string
    nowMs?: number
    onTrigger: Trigger
  }): Promise<AutomationDispatchResult> {
    const routine = this.getRoutine(input.routineId)
    if (!routine || routine.owner !== input.owner) return { executed: false, skippedReason: 'inactive' }
    return this.runOccurrence(routine, input.occurrenceKey, input.nowMs ?? this.nowMs(), 'manual', input.onTrigger)
  }

  private async runOccurrence(
    routine: RoutineRecord,
    occurrenceKey: string,
    nowMs: number,
    mode: 'cron' | 'event' | 'manual',
    onTrigger?: Trigger,
  ): Promise<AutomationDispatchResult> {
    const { routineId } = routine
    if (this.activeRounds.has(routineId)) return { executed: false, skippedReason: 'previous_round_active' }
    const admission = this.runs.claim(routine, occurrenceKey, nowMs, mode)
    if (!('claim' in admission)) return admission

    const { claim } = admission
    const heartbeat = this.runs.heartbeat(claim)
    // Existing trigger callbacks signal failures with recordFailure, including after an await.
    const context: TriggerContext = { routineId, claimId: claim.claimId }
    let outcome: AutomationOutcome
    try {
      const fired = { ...routine, lastOccurrenceKey: occurrenceKey, lastRunAt: nowMs, updatedAt: nowMs }
      const result = await this.callback.run(context, () => onTrigger?.(fired, occurrenceKey))
      if (context.failedAt !== undefined && result?.state !== 'failed' && result?.state !== 'interrupted') {
        outcome = { state: 'failed', reason: 'Routine executor reported failure' }
      } else if (result === undefined && !routine.plan) {
        outcome = { state: 'completed', result: '' }
      } else {
        outcome = isAutomationOutcome(result) ? result : { state: 'failed', reason: 'Invalid automation outcome' }
      }
    } catch (error) {
      outcome = { state: 'failed', reason: error instanceof Error ? error.message : String(error) }
      if (mode === 'event' && !routine.plan) {
        this.runs.finish(claim, outcome, context.failedAt)
        throw error
      }
    } finally {
      clearInterval(heartbeat)
    }
    const run = this.runs.finish(claim, outcome, context.failedAt)
    if ('reason' in run) return { executed: false, skippedReason: 'execution_failed', run }
    const { owner, startedAt, finishedAt, state, result } = run
    return { executed: true, run: { owner, routineId, occurrenceKey, startedAt, finishedAt, state, result } }
  }

  async runCronTick(
    owner: string,
    nowMs = this.nowMs(),
    opts: {
      timeZone?: string
      maxCatchUpWindowMs?: number
      isPreviousRoundActive?: (routine: RoutineRecord) => boolean
      onTrigger?: Trigger
    } = {},
  ): Promise<Array<CronTickResult & { catchUp?: boolean; delayedByMs?: number; coalescedMissCount?: number }>> {
    this.runs.interruptStale()
    const results: Array<CronTickResult & { catchUp?: boolean; delayedByMs?: number; coalescedMissCount?: number }> = []
    for (const routine of this.listRoutines(owner, { kind: 'cron' })) {
      const { routineId, scheduleExpr } = routine
      if (routine.state !== 'active' || !scheduleExpr) {
        results.push({ routineId, occurrenceKey: '', executed: false,
          skippedReason: routine.state !== 'active' ? 'inactive' : 'not_due' })
        continue
      }
      const tz = routine.match?.timeZone ?? opts.timeZone ?? 'UTC'
      const metaUpdatedAt = this.getScheduleUpdatedAt(routineId)
      const legacyMatchUpdatedAt = typeof routine.match?.scheduleUpdatedAt === 'number'
        ? routine.match.scheduleUpdatedAt
        : null
      const scheduleUpdatedAtMs = metaUpdatedAt !== null && legacyMatchUpdatedAt !== null
        ? Math.max(metaUpdatedAt, legacyMatchUpdatedAt)
        : (metaUpdatedAt ?? legacyMatchUpdatedAt)
      const match = evaluateCronMatch(scheduleExpr, nowMs, tz, {
        lastRunAtMs: routine.lastRunAt,
        createdAtMs: routine.createdAt,
        scheduleUpdatedAtMs,
        maxCatchUpWindowMs: opts.maxCatchUpWindowMs,
      })
      const occurrenceKey = match.occurrenceIso
      if (!match.matches || opts.isPreviousRoundActive?.(routine)) {
        results.push({ routineId, occurrenceKey, executed: false, skippedReason: match.matches ? 'previous_round_active' : 'not_due' })
        continue
      }
      const result = await this.runOccurrence(routine, occurrenceKey, nowMs, 'cron', opts.onTrigger)
      results.push({
        routineId,
        occurrenceKey,
        executed: result.executed,
        ...(match.catchUp ? { catchUp: true } : {}),
        ...(match.delayedByMs !== undefined ? { delayedByMs: match.delayedByMs } : {}),
        ...(match.coalescedMissCount !== undefined ? { coalescedMissCount: match.coalescedMissCount } : {}),
        ...(!result.executed && { skippedReason: result.skippedReason }),
      })
    }
    return results
  }

  async dispatchEvent(
    owner: string,
    event: EventTriggerInput,
    nowMs = this.nowMs(),
    opts: {
      onTrigger?: (routine: RoutineRecord, event: EventTriggerInput) => AutomationTriggerResult
    } = {},
  ): Promise<EventDispatchResult[]> {
    const deliveryId = event.payload?.deliveryId
    const occurrenceKey = event.eventId?.trim() || (typeof deliveryId === 'string' && deliveryId.trim()) || `evt:${randomUUID()}`
    const results: EventDispatchResult[] = []
    let release: (() => void) | null | undefined
    try {
      for (const routine of this.listRoutines(owner)) {
        if (routine.kind !== 'event' && !(routine.kind === 'watch_diff' && event.kind === 'watch_diff')) continue
        const { routineId } = routine
        if (routine.state !== 'active' || !matchesRoutineEvent(routine, event)) {
          results.push({ routineId, matched: false, executed: false,
            skippedReason: routine.state !== 'active' ? 'inactive' : 'not_matched' })
          continue
        }
        if (release === undefined) release = this.admission.acquire(JSON.stringify([owner, event.source]), this.nowMs())
        if (!release) {
          results.push({ routineId, matched: true, executed: false, skippedReason: 'quota_exceeded' })
          continue
        }
        const result = await this.runOccurrence(routine, occurrenceKey, nowMs, 'event', fired => opts.onTrigger?.(fired, event))
        results.push({ routineId, matched: true, executed: result.executed,
          ...(routine.plan && result.executed && { result: { state: result.run.state, result: result.run.result } }),
          ...(!result.executed && { skippedReason: result.skippedReason }) })
      }
      return results
    } finally {
      release?.()
    }
  }

  async evaluateWatchDiff<T>(
    routineId: string,
    fetchSnapshot: () => Promise<T> | T,
    opts: {
      nowMs?: number
      onDiff?: (change: {
        routine: RoutineRecord
        previousHash: string | null
        currentHash: string
        snapshot: T
      }) => Promise<void> | void
    } = {},
  ): Promise<WatchDiffResult<T>> {
    const routine = this.getRoutine(routineId)
    if (!routine) {
      throw new Error(`Routine not found: ${routineId}`)
    }
    if (routine.state !== 'active') {
      const currentHash = routine.lastBaselineHash ?? ''
      return {
        routineId,
        changed: false,
        woken: false,
        llmInvoked: false,
        previousHash: routine.lastBaselineHash,
        currentHash,
      }
    }

    const now = opts.nowMs ?? this.nowMs()
    const snapshot = await fetchSnapshot()
    const currentHash = hashWatchSnapshot(snapshot)
    const previousHash = routine.lastBaselineHash

    if (previousHash === currentHash) {
      this.db
        .prepare('UPDATE routines SET last_run_at = ?, updated_at = ? WHERE routine_id = ?')
        .run(now, now, routineId)
      return {
        routineId,
        changed: false,
        woken: false,
        llmInvoked: false,
        previousHash,
        currentHash,
      }
    }

    const wakeOnFirst = routine.match?.wakeOnFirst !== false
    const shouldWake = previousHash !== null || wakeOnFirst

    this.db
      .prepare('UPDATE routines SET last_baseline_hash = ?, last_run_at = ?, updated_at = ? WHERE routine_id = ?')
      .run(currentHash, now, now, routineId)

    let llmInvoked = false
    if (shouldWake && opts.onDiff) {
      this.activeRounds.add(routineId)
      try {
        await opts.onDiff({
          routine: this.getRoutine(routineId)!,
          previousHash,
          currentHash,
          snapshot,
        })
        llmInvoked = true
      } finally {
        this.activeRounds.delete(routineId)
      }
    }

    return {
      routineId,
      changed: true,
      woken: shouldWake,
      llmInvoked,
      previousHash,
      currentHash,
      snapshot,
    }
  }

  collectSlaCandidates(owner: string): SlaCandidateItem[] {
    let pendingMeSlaMs = this.defaultPendingMeSlaMs
    let waitingOtherSlaMs = this.defaultWaitingOtherSlaMs
    if (this.loops.hasTable('policy_dials')) {
      const dials = this.db.prepare("SELECT field, value_json FROM policy_dials WHERE owner = ? AND scope_key = 'sla_defaults'").all(owner) as Array<{ field: string; value_json: string }>
      for (const d of dials) {
        try {
          const parsed = Number(JSON.parse(d.value_json))
          if (!Number.isFinite(parsed) || parsed <= 0) continue
          if (d.field === 'pending_me_sla_ms') pendingMeSlaMs = parsed
          if (d.field === 'waiting_other_sla_ms') waitingOtherSlaMs = parsed
        } catch { /* ignore */ }
      }
    }
    return this.loops.listActiveSlaLoops(owner).map((loop) => {
      const isPendingMe = loop.state === 'pending_me' || loop.direction === 'i_owe'
      const dueAtMs = loop.slaDueAt ?? loop.dueAt ?? (loop.openedAt + (isPendingMe ? pendingMeSlaMs : waitingOtherSlaMs))
      const source: SlaCandidateItem['source'] =
        loop.kind === 'watch' || loop.originSource === 'watches' ? 'watch'
          : loop.kind === 'candidate' || loop.originSource === 'funnel_candidates' ? 'funnel_candidate'
            : 'open_loop'
      const itemId =
        loop.originSource === 'watches' && loop.originId ? `watch:${loop.originId}`
          : loop.originSource === 'funnel_candidates' && loop.originId ? `fc:${loop.originId}`
            : loop.loopId
      return { itemId, source, title: loop.title, dueAtMs, stream: loop.stream, entityKey: loop.entityKey ?? loop.sourceRef, counterparty: loop.counterparty }
    })
  }

  private scanHost(nowMs: number, onTrigger?: Trigger): RoutineScanHost {
    return {
      db: this.db,
      loops: this.loops,
      collectSlaCandidates: owner => this.collectSlaCandidates(owner),
      listRoutines: (owner, opt) => this.listRoutines(owner, opt),
      updateRoutine: (id, patch) => this.updateRoutine(id, patch),
      recordSuccess: (id, at) => this.recordSuccess(id, at),
      nextBriefingAt: (owner, at) => nextBriefingAt(this, owner, at),
      trigger: onTrigger && ((routine, key) => this.runOccurrence(routine, key, nowMs, 'event', onTrigger)),
    }
  }

  runSlaDueScan(
    owner: string,
    nowMs = this.nowMs(),
    opts: {
      extraItems?: readonly SlaCandidateItem[]
      timeZone?: string
      interruptPerWorkday?: number
      enforceCalibration?: boolean
      isExplicitUrgentSla?: (item: SlaCandidateItem) => boolean
      onEscalate?: (escalation: SlaEscalationResult) => Promise<void> | void
      onTrigger?: Trigger
    } = {},
  ): Promise<SlaEscalationResult[]> {
    return runSlaDueScanFlow(this.scanHost(nowMs, opts.onTrigger), owner, nowMs, opts)
  }

  async runDailyCheckinScan(
    owner: string,
    nowMs = this.nowMs(),
    opts: Parameters<typeof runDailyCheckinItemsFlow>[3] & {
      forceScan?: boolean
      onTrigger?: Trigger
    } = {},
  ): Promise<DailyCheckinOutcome[]> {
    const last = this.lastCheckinScanAt.get(owner)
    if (!opts.forceScan && last !== undefined && nowMs - last < CHECKIN_SCAN_INTERVAL_MS) {
      return []
    }
    if (!opts.pendingOnly) this.lastCheckinScanAt.set(owner, nowMs)
    return runDailyCheckinItemsFlow(this.scanHost(nowMs, opts.onTrigger), owner, nowMs, opts)
  }
}

export class TriggerEngine extends RoutineScheduler {}
