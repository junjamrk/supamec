import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  detectOutboundFollowupIntent,
  evaluateCronMatch,
  hashWatchSnapshot,
} from './routine-evaluators.ts'
import { runDailyCheckinItemsFlow, runSlaDueScanFlow } from './routine-scans.ts'
import {
  CHECKIN_AUTO_PARK_MS,
  CHECKIN_FAILURE_COOLDOWN_MS,
  CHECKIN_IDLE_THRESHOLD_MS,
  CHECKIN_MIN_INTERVAL_MS,
  CHECKIN_SCAN_INTERVAL_MS,
  DAILY_CHECKIN_ALLOWED_TOOLS,
  ensureRoutinesAndAttentionSchema,
  ROUTINES_AND_ATTENTION_SQL,
  routinesAndAttentionMigration,
  SLA_DRAFT_REMINDER_OVERDUE_MS,
  SLA_SOFT_WINDOW_MS,
  type CreateRoutineInput,
  type CronTickResult,
  type DailyCheckinItem,
  type DailyCheckinOutcome,
  type DailyCheckinTool,
  type EventDispatchResult,
  type EventTriggerInput,
  type FollowupWatchCapsule,
  type OutboundFollowupDetection,
  type RoutineKind,
  type RoutineMatchConfig,
  type RoutineRecord,
  type RoutineState,
  type SlaCandidateItem,
  type SlaEscalationResult,
  type SlaEscalationStep,
  type SlaEscalationTone,
  type UpdateRoutineInput,
  type WatchDiffResult,
} from './routine-types.ts'
import { UnifiedLoopLedger } from './unified-loops.ts'

export {
  CHECKIN_AUTO_PARK_MS,
  CHECKIN_FAILURE_COOLDOWN_MS,
  CHECKIN_IDLE_THRESHOLD_MS,
  CHECKIN_MIN_INTERVAL_MS,
  CHECKIN_SCAN_INTERVAL_MS,
  DAILY_CHECKIN_ALLOWED_TOOLS,
  detectOutboundFollowupIntent,
  ensureRoutinesAndAttentionSchema,
  evaluateCronMatch,
  hashWatchSnapshot,
  ROUTINES_AND_ATTENTION_SQL,
  routinesAndAttentionMigration,
  SLA_DRAFT_REMINDER_OVERDUE_MS,
  SLA_SOFT_WINDOW_MS,
  type CreateRoutineInput,
  type CronTickResult,
  type DailyCheckinItem,
  type DailyCheckinOutcome,
  type DailyCheckinTool,
  type EventDispatchResult,
  type EventTriggerInput,
  type FollowupWatchCapsule,
  type OutboundFollowupDetection,
  type RoutineKind,
  type RoutineMatchConfig,
  type RoutineRecord,
  type RoutineState,
  type SlaCandidateItem,
  type SlaEscalationResult,
  type SlaEscalationStep,
  type SlaEscalationTone,
  type UpdateRoutineInput,
  type WatchDiffResult,
}

export function matchesRoutineEvent(
  routine: Pick<RoutineRecord, 'kind' | 'match'>,
  event: EventTriggerInput,
): boolean {
  if (routine.kind !== 'event' && routine.kind !== 'watch_diff') return false
  if (routine.kind === 'watch_diff' && event.kind !== 'watch_diff') return false
  const m = routine.match ?? {}
  const matchesKind = !m.eventKind || m.eventKind === event.kind
  const matchesSource = !m.source || m.source === event.source
  const matchesStream = !m.stream || m.stream === event.stream
  const matchesCategory = !m.category || m.category === event.category
  const matchesSender = !m.sender || m.sender === event.sender
  let matchesText = true
  if (m.textPattern) {
    try {
      matchesText = new RegExp(m.textPattern, 'u').test(event.text ?? '')
    } catch {
      matchesText = (event.text ?? '').includes(m.textPattern)
    }
  }
  const targetPath = typeof event.payload?.path === 'string' ? event.payload.path : (event.text ?? '')
  let matchesPaths = true
  if (Array.isArray(m.paths) && m.paths.length > 0) {
    matchesPaths = m.paths.some((p) => {
      if (typeof p !== 'string' || !p.trim()) return false
      const clean = p.trim()
      return targetPath === clean || targetPath.startsWith(clean.endsWith('/') ? clean : `${clean}/`) || targetPath.includes(clean)
    })
  }
  let matchesGlob = true
  if (typeof m.glob === 'string' && m.glob.trim()) {
    const escaped = m.glob
      .trim()
      .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
      .replace(/\*\*/gu, '\0')
      .replace(/\*/gu, '[^/]*')
      .replace(/\0/gu, '.*')
      .replace(/\?/gu, '[^/]')
    matchesGlob = new RegExp(`(?:^|/)${escaped}$`, 'u').test(targetPath) || new RegExp(`^${escaped}$`, 'u').test(targetPath)
  }
  return matchesKind && matchesSource && matchesStream && matchesCategory && matchesSender && matchesText && matchesPaths && matchesGlob
}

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
  private readonly loops: UnifiedLoopLedger
  private readonly defaultPendingMeSlaMs: number
  private readonly defaultWaitingOtherSlaMs: number
  private lastCheckinScanAt = 0

  constructor(db: DatabaseSync, opts: {
    nowMs?: () => number; defaultPendingMeSlaMs?: number; defaultWaitingOtherSlaMs?: number
    /** The process-wide loop ledger; a private one is opened only for isolated use. */
    loops?: UnifiedLoopLedger
  } = {}) {
    this.db = db
    this.nowMs = opts.nowMs ?? (() => Date.now())
    this.defaultPendingMeSlaMs = Math.max(60_000, opts.defaultPendingMeSlaMs ?? 24 * 3_600_000)
    this.defaultWaitingOtherSlaMs = Math.max(60_000, opts.defaultWaitingOtherSlaMs ?? 48 * 3_600_000)
    ensureRoutinesAndAttentionSchema(this.db)
    this.loops = opts.loops ?? new UnifiedLoopLedger(this.db, { nowMs: this.nowMs })
  }

  private mapRoutine(row: Record<string, unknown>): RoutineRecord {
    let match: RoutineMatchConfig | null = null
    if (typeof row.match_json === 'string' && row.match_json.trim()) {
      try {
        match = JSON.parse(row.match_json) as RoutineMatchConfig
      } catch {
        match = null
      }
    }
    return {
      routineId: String(row.routine_id),
      owner: String(row.owner),
      agentSpecId: row.agent_spec_id == null ? null : String(row.agent_spec_id),
      kind: String(row.kind) as RoutineKind,
      title: String(row.title),
      scheduleExpr: row.schedule_expr == null ? null : String(row.schedule_expr),
      match,
      state: String(row.state) as RoutineState,
      calibrationStartedAt: row.calibration_started_at == null ? null : Number(row.calibration_started_at),
      calibrationPositive: Number(row.calibration_positive ?? 0),
      calibrationTotal: Number(row.calibration_total ?? 0),
      lastRunAt: row.last_run_at == null ? null : Number(row.last_run_at),
      lastOccurrenceKey: row.last_occurrence_key == null ? null : String(row.last_occurrence_key),
      lastBaselineHash: row.last_baseline_hash == null ? null : String(row.last_baseline_hash),
      lastFailureAt: row.last_failure_at == null ? null : Number(row.last_failure_at),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  createRoutine(input: CreateRoutineInput): RoutineRecord {
    ensureRoutinesAndAttentionSchema(this.db)
    const now = input.nowMs ?? this.nowMs()
    const routineId = input.routineId?.trim() || `rtn_${randomUUID()}`
    const matchJson = input.match ? JSON.stringify(input.match) : null
    const state: RoutineState = input.state ?? 'active'
    this.db
      .prepare(
        `INSERT INTO routines (
          routine_id, owner, agent_spec_id, kind, title, schedule_expr, match_json, state,
          calibration_started_at, calibration_positive, calibration_total,
          last_run_at, last_occurrence_key, last_baseline_hash, last_failure_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, NULL, NULL, NULL, NULL, ?, ?)`,
      )
      .run(
        routineId,
        input.owner,
        input.agentSpecId ?? null,
        input.kind,
        input.title,
        input.scheduleExpr ?? null,
        matchJson,
        state,
        now,
        now,
      )
    return this.getRoutine(routineId)!
  }

  getRoutine(routineId: string): RoutineRecord | null {
    const row = this.db.prepare('SELECT * FROM routines WHERE routine_id = ?').get(routineId)
    return row ? this.mapRoutine(row) : null
  }

  listRoutines(
    owner: string,
    opts: { kind?: RoutineKind; state?: RoutineState } = {},
  ): RoutineRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM routines
         WHERE owner = ?
           AND (? IS NULL OR kind = ?)
           AND (? IS NULL OR state = ?)
         ORDER BY created_at ASC, routine_id ASC`,
      )
      .all(owner, opts.kind ?? null, opts.kind ?? null, opts.state ?? null, opts.state ?? null)
    return rows.map((r) => this.mapRoutine(r))
  }

  updateRoutine(routineId: string, patch: UpdateRoutineInput): RoutineRecord | null {
    const existing = this.getRoutine(routineId)
    if (!existing) return null
    const now = patch.nowMs ?? this.nowMs()
    const nextKind = patch.kind ?? existing.kind
    const kindChanged = patch.kind !== undefined && patch.kind !== existing.kind
    const nextTitle = patch.title ?? existing.title
    const nextSpecId = patch.agentSpecId !== undefined ? patch.agentSpecId : existing.agentSpecId
    const nextExpr = patch.scheduleExpr !== undefined ? patch.scheduleExpr : existing.scheduleExpr
    const exprChanged = patch.scheduleExpr !== undefined && patch.scheduleExpr !== existing.scheduleExpr
    const prevMatchJson = existing.match ? JSON.stringify(existing.match) : null
    const nextMatchJson =
      patch.match !== undefined
        ? patch.match
          ? JSON.stringify(patch.match)
          : null
        : prevMatchJson
    const matchChanged = patch.match !== undefined && nextMatchJson !== prevMatchJson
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
         SET title = ?, agent_spec_id = ?, kind = ?, schedule_expr = ?, match_json = ?, state = ?, last_occurrence_key = ?, last_baseline_hash = ?, updated_at = ?
         WHERE routine_id = ?`,
      )
      .run(nextTitle, nextSpecId, nextKind, nextExpr, nextMatchJson, nextState, nextOccurrenceKey, nextHash, now, routineId)
    return this.getRoutine(routineId)
  }

  deleteRoutine(owner: string, routineId: string): boolean {
    const res = this.db.prepare('DELETE FROM routines WHERE owner = ? AND routine_id = ?').run(owner, routineId)
    return Number(res.changes) > 0
  }

  markRoundActive(routineId: string): void {
    this.activeRounds.add(routineId)
  }

  markRoundFinished(routineId: string): void {
    this.activeRounds.delete(routineId)
  }

  isRoundActive(routineId: string): boolean {
    return this.activeRounds.has(routineId)
  }

  recordFailure(routineId: string, at = this.nowMs()): RoutineRecord | null {
    this.db
      .prepare(
        `UPDATE routines
         SET last_failure_at = ?,
             last_run_at = ?,
             last_occurrence_key = CASE WHEN kind = 'cron' THEN NULL ELSE last_occurrence_key END,
             updated_at = ?
         WHERE routine_id = ?`,
      )
      .run(at, at, at, routineId)
    return this.getRoutine(routineId)
  }

  recordSuccess(routineId: string, at = this.nowMs()): RoutineRecord | null {
    this.db
      .prepare('UPDATE routines SET last_run_at = ?, updated_at = ? WHERE routine_id = ?')
      .run(at, at, routineId)
    return this.getRoutine(routineId)
  }

  async runCronTick(
    owner: string,
    nowMs = this.nowMs(),
    opts: {
      timeZone?: string
      isPreviousRoundActive?: (routine: RoutineRecord) => boolean
      onTrigger?: (routine: RoutineRecord, occurrenceIso: string) => Promise<void> | void
    } = {},
  ): Promise<CronTickResult[]> {
    const routines = this.listRoutines(owner, { kind: 'cron' })
    const results: CronTickResult[] = []

    for (const routine of routines) {
      if (routine.state !== 'active') {
        results.push({
          routineId: routine.routineId,
          occurrenceKey: '',
          executed: false,
          skippedReason: 'inactive',
        })
        continue
      }
      if (!routine.scheduleExpr) {
        results.push({
          routineId: routine.routineId,
          occurrenceKey: '',
          executed: false,
          skippedReason: 'not_due',
        })
        continue
      }

      const tz = routine.match?.timeZone ?? opts.timeZone ?? 'UTC'
      const { matches, occurrenceIso } = evaluateCronMatch(routine.scheduleExpr, nowMs, tz)
      if (!matches) {
        results.push({
          routineId: routine.routineId,
          occurrenceKey: occurrenceIso,
          executed: false,
          skippedReason: 'not_due',
        })
        continue
      }

      if (routine.lastOccurrenceKey === occurrenceIso) {
        results.push({
          routineId: routine.routineId,
          occurrenceKey: occurrenceIso,
          executed: false,
          skippedReason: 'duplicate_occurrence',
        })
        continue
      }

      if (this.activeRounds.has(routine.routineId) || opts.isPreviousRoundActive?.(routine)) {
        results.push({
          routineId: routine.routineId,
          occurrenceKey: occurrenceIso,
          executed: false,
          skippedReason: 'previous_round_active',
        })
        continue
      }

      const prevFailureAt = routine.lastFailureAt
      this.db
        .prepare(
          `UPDATE routines
           SET last_occurrence_key = ?, last_run_at = ?, updated_at = ?
           WHERE routine_id = ?`,
        )
        .run(occurrenceIso, nowMs, nowMs, routine.routineId)

      if (opts.onTrigger) {
        this.activeRounds.add(routine.routineId)
        let threw = false
        try {
          await opts.onTrigger(this.getRoutine(routine.routineId)!, occurrenceIso)
        } catch {
          threw = true
          this.recordFailure(routine.routineId, nowMs)
        } finally {
          this.activeRounds.delete(routine.routineId)
        }
        if (threw) {
          results.push({
            routineId: routine.routineId,
            occurrenceKey: occurrenceIso,
            executed: false,
            skippedReason: 'execution_failed',
          })
          continue
        }
        const after = this.getRoutine(routine.routineId)
        if (after && ((after.lastFailureAt !== null && after.lastFailureAt !== prevFailureAt) || after.lastOccurrenceKey === null)) {
          if (after.lastOccurrenceKey !== null) {
            this.db.prepare('UPDATE routines SET last_occurrence_key = NULL, updated_at = ? WHERE routine_id = ?').run(nowMs, routine.routineId)
          }
          results.push({
            routineId: routine.routineId,
            occurrenceKey: occurrenceIso,
            executed: false,
            skippedReason: 'execution_failed',
          })
          continue
        }
      }

      results.push({
        routineId: routine.routineId,
        occurrenceKey: occurrenceIso,
        executed: true,
      })
    }

    return results
  }

  async dispatchEvent(
    owner: string,
    event: EventTriggerInput,
    nowMs = this.nowMs(),
    opts: {
      onTrigger?: (routine: RoutineRecord, event: EventTriggerInput) => Promise<void> | void
    } = {},
  ): Promise<EventDispatchResult[]> {
    const routines = this.listRoutines(owner).filter(
      (r) => r.kind === 'event' || (event.kind === 'watch_diff' && r.kind === 'watch_diff'),
    )
    const results: EventDispatchResult[] = []

    for (const routine of routines) {
      if (routine.state !== 'active') {
        results.push({
          routineId: routine.routineId,
          matched: false,
          executed: false,
          skippedReason: 'inactive',
        })
        continue
      }

      const m = routine.match ?? {}
      const matched = matchesRoutineEvent(routine, event)
      if (!matched) {
        results.push({
          routineId: routine.routineId,
          matched: false,
          executed: false,
          skippedReason: 'not_matched',
        })
        continue
      }

      if (this.activeRounds.has(routine.routineId)) {
        results.push({
          routineId: routine.routineId,
          matched: true,
          executed: false,
          skippedReason: 'previous_round_active',
        })
        continue
      }

      const cooldownMs = typeof m.cooldownMs === 'number' && m.cooldownMs > 0 ? m.cooldownMs : 0
      if (cooldownMs > 0 && routine.lastRunAt !== null && nowMs - routine.lastRunAt < cooldownMs) {
        results.push({
          routineId: routine.routineId,
          matched: true,
          executed: false,
          skippedReason: 'cooldown',
        })
        continue
      }

      const occurrenceKey = event.eventId ?? `evt:${nowMs}:${randomUUID().slice(0, 8)}`
      this.db
        .prepare('UPDATE routines SET last_run_at = ?, last_occurrence_key = ?, updated_at = ? WHERE routine_id = ?')
        .run(nowMs, occurrenceKey, nowMs, routine.routineId)

      if (opts.onTrigger) {
        this.activeRounds.add(routine.routineId)
        try {
          await opts.onTrigger(this.getRoutine(routine.routineId)!, event)
        } finally {
          this.activeRounds.delete(routine.routineId)
        }
      }

      results.push({
        routineId: routine.routineId,
        matched: true,
        executed: true,
      })
    }

    return results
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
    } = {},
  ): Promise<SlaEscalationResult[]> {
    return runSlaDueScanFlow(
      {
        db: this.db,
        loops: this.loops,
        collectSlaCandidates: o => this.collectSlaCandidates(o),
        listRoutines: (o, opt) => this.listRoutines(o, opt),
        updateRoutine: (id, p) => this.updateRoutine(id, p),
        recordSuccess: (id, at) => this.recordSuccess(id, at),
      },
      owner,
      nowMs,
      opts,
    )
  }

  async runDailyCheckinScan(
    owner: string,
    nowMs = this.nowMs(),
    opts: {
      items?: readonly DailyCheckinItem[]
      isBusy?: boolean
      forceScan?: boolean
      deliverToInbox?: boolean
      onDeliverInbox?: (outcome: DailyCheckinOutcome) => Promise<void> | void
      evaluateCheckin?: (args: {
        item: DailyCheckinItem
        allowedTools: readonly DailyCheckinTool[]
      }) => Promise<{ tool: DailyCheckinTool; message?: string }> | { tool: DailyCheckinTool; message?: string }
    } = {},
  ): Promise<DailyCheckinOutcome[]> {
    if (!opts.forceScan && this.lastCheckinScanAt > 0 && nowMs - this.lastCheckinScanAt < CHECKIN_SCAN_INTERVAL_MS) {
      return []
    }
    this.lastCheckinScanAt = nowMs
    return runDailyCheckinItemsFlow(
      {
        db: this.db,
        loops: this.loops,
        collectSlaCandidates: o => this.collectSlaCandidates(o),
        listRoutines: (o, opt) => this.listRoutines(o, opt),
        updateRoutine: (id, p) => this.updateRoutine(id, p),
        recordSuccess: (id, at) => this.recordSuccess(id, at),
      },
      owner,
      nowMs,
      opts,
    )
  }
}

export class TriggerEngine extends RoutineScheduler {}
