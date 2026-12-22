import { publishResult } from '../automation-results.ts'
import { routineUsageKey, waitPrefix } from '../routine-usage.ts'
// Adapted from Cindy packages/maker-scheduler/src/engine/scheduler.ts and
// packages/maker-scheduler/src/interfaces/schedule-storage.ts (17b5d3c3).
// Copyright 2026 XD Inc. Licensed under Apache-2.0.
// Changed to atomically claim and finalize owner-scoped occurrences in SQLite.
// Only a known failure may be retried. A lost heartbeat leaves the effects unknown.
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { withStoreSavepoint } from '../../storage/savepoint.ts'
import {
  automationPlanSchema,
  type AutomationOutcome,
  type AutomationRun,
  type RoutineKind,
  type RoutineMatchConfig,
  type RoutineRecord,
  type RoutineState,
  type SkippedAutomation,
} from '../routine-types.ts'

const HEARTBEAT_MS = 15_000
const STALE_MS = 60_000

type Claim = Pick<AutomationRun, 'owner' | 'routineId' | 'occurrenceKey' | 'startedAt'> & { claimId: string }
type Admission = SkippedAutomation | { claim: Claim }
type FinishedRun = Exclude<AutomationRun, { state: 'running' }>

export function readRoutine(row: Record<string, unknown>): RoutineRecord {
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
    ...(typeof row.plan_json === 'string' ? { plan: automationPlanSchema.parse(JSON.parse(row.plan_json)) } : {}),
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

function readRun(row: Record<string, unknown>): AutomationRun {
  const key = {
    owner: String(row.owner),
    routineId: String(row.routine_id),
    occurrenceKey: String(row.occurrence_key),
    startedAt: Number(row.started_at),
  }
  const state = row.state
  if (state === 'running') return { ...key, state }
  const finishedAt = Number(row.finished_at)
  if (state === 'completed' || state === 'idle') return { ...key, state, finishedAt, result: String(row.result) }
  if (state === 'failed' || state === 'interrupted') return { ...key, state, finishedAt, reason: String(row.reason) }
  throw new Error('Invalid automation run state')
}

export class AutomationRunStore {
  private readonly db: DatabaseSync
  private readonly nowMs: () => number

  constructor(db: DatabaseSync, nowMs: () => number) {
    this.db = db
    this.nowMs = nowMs
    this.interruptStale()
  }

  interruptStale(): void {
    const now = this.nowMs()
    this.db.prepare(`UPDATE automation_runs
        SET state = 'interrupted', reason = 'Run heartbeat expired', finished_at = max(started_at, ?),
            heartbeat_at = NULL, claim_id = NULL
        WHERE state = 'running' AND heartbeat_at <= ?`).run(now, now - STALE_MS)
  }

  list(owner: string, routineId: string, limit: number): AutomationRun[] {
    return this.db.prepare(`SELECT * FROM automation_runs WHERE owner = ? AND routine_id = ?
      ORDER BY started_at DESC, rowid DESC LIMIT ?`).all(owner, routineId, limit).map(readRun)
  }

  get(owner: string, routineId: string, occurrenceKey: string): AutomationRun | null {
    const row = this.db.prepare(`SELECT * FROM automation_runs
      WHERE owner = ? AND routine_id = ? AND occurrence_key = ?`).get(owner, routineId, occurrenceKey)
    return row ? readRun(row) : null
  }

  isRunning(owner: string, routineId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM automation_runs
      WHERE owner = ? AND routine_id = ? AND state = 'running'`).get(owner, routineId)
  }

  claim(routine: RoutineRecord, occurrenceKey: string, startedAt: number, mode: 'cron' | 'event' | 'manual'): Admission {
    if (!occurrenceKey.trim()) throw new Error('An occurrence key is required')
    if (this.db.isTransaction) throw new Error('A run must be committed before dispatch')
    const { owner, routineId } = routine
    return withStoreSavepoint(this.db, () => {
      // The sweep takes SQLite's write lock before any eligibility reads.
      this.interruptStale()
      const prior = this.get(owner, routineId, occurrenceKey)
      if (prior && (prior.state !== 'failed' || (mode !== 'manual' && prior.reason.startsWith(waitPrefix)))) {
        return { executed: false, skippedReason: 'duplicate_occurrence' }
      }
      if (this.isRunning(owner, routineId)) return { executed: false, skippedReason: 'previous_round_active' }

      const row = this.db.prepare('SELECT * FROM routines WHERE owner = ? AND routine_id = ?').get(owner, routineId)
      if (!row || !isDeepStrictEqual(readRoutine(row), routine) || (mode !== 'manual' && routine.state !== 'active')) {
        return { executed: false, skippedReason: 'inactive' }
      }
      if ((routine.plan || routine.agentSpecId) && !this.db.prepare(`SELECT 1 FROM agent_specs
          WHERE owner = ? AND spec_id = ? AND deleted_at IS NULL AND COALESCE(enabled, 1) = 1`)
        .get(owner, routine.agentSpecId)) {
        return { executed: false, skippedReason: 'inactive' }
      }
      const cooldown = routine.match?.cooldownMs
      const retrying = prior && routine.lastOccurrenceKey === occurrenceKey
      if (mode === 'event' && !retrying && typeof cooldown === 'number' && cooldown > 0 &&
          routine.lastRunAt !== null && startedAt - routine.lastRunAt < cooldown) {
        return { executed: false, skippedReason: 'cooldown' }
      }
      const claimId = randomUUID()
      const inserted = this.db.prepare(`INSERT INTO automation_runs
        (owner, routine_id, occurrence_key, state, started_at, claim_id, heartbeat_at)
        VALUES (?, ?, ?, 'running', ?, ?, ?)
        ON CONFLICT(owner, routine_id, occurrence_key) DO UPDATE SET
          state = 'running', started_at = excluded.started_at, claim_id = excluded.claim_id,
          heartbeat_at = excluded.heartbeat_at, finished_at = NULL, reason = NULL
        WHERE state = 'failed'`).run(owner, routineId, occurrenceKey, startedAt, claimId, this.nowMs())
      if (!inserted.changes) return { executed: false, skippedReason: 'duplicate_occurrence' }
      const usageKey = routineUsageKey(routine, occurrenceKey)
      if (usageKey) this.db.prepare('UPDATE automation_runs SET usage_key=? WHERE owner=? AND routine_id=? AND claim_id=?')
        .run(usageKey, owner, routineId, claimId)
      this.db.prepare(`UPDATE routines SET last_occurrence_key = ?, last_run_at = ?, updated_at = ?
        WHERE owner = ? AND routine_id = ?`).run(occurrenceKey, startedAt, startedAt, owner, routineId)
      return { claim: { owner, routineId, occurrenceKey, startedAt, claimId } }
    })
  }

  heartbeat(claim: Claim): NodeJS.Timeout {
    const touch = this.db.prepare(`UPDATE automation_runs SET heartbeat_at = ?
      WHERE owner = ? AND routine_id = ? AND state = 'running' AND claim_id = ?`)
    const timer = setInterval(() => {
      if (!this.db.isOpen) return clearInterval(timer)
      try {
        if (!touch.run(this.nowMs(), claim.owner, claim.routineId, claim.claimId).changes) clearInterval(timer)
      } catch {
        // Retry transient writer contention on the next beat. An expired claim cannot finalize.
      }
    }, HEARTBEAT_MS)
    return timer.unref()
  }

  record(routineId: string, at: number, failed: boolean, claimId?: string): void {
    this.db.prepare(`UPDATE routines SET last_run_at = ?, updated_at = ?,
        last_failure_at = CASE WHEN ? THEN ? ELSE last_failure_at END,
        last_occurrence_key = CASE WHEN ? AND kind = 'cron' THEN NULL ELSE last_occurrence_key END
      WHERE routine_id = ? AND (? IS NULL OR EXISTS (
        SELECT 1 FROM automation_runs WHERE owner = routines.owner AND routine_id = routines.routine_id
          AND state = 'running' AND claim_id = ? AND occurrence_key = routines.last_occurrence_key
      ))`).run(at, at, Number(failed), at, Number(failed), routineId, claimId ?? null, claimId ?? null)
  }

  finish(claim: Claim, outcome: AutomationOutcome, failedAt?: number): FinishedRun {
    const { owner, routineId, occurrenceKey, startedAt, claimId } = claim
    const finishedAt = Math.max(startedAt, this.nowMs(), failedAt ?? startedAt)
    return withStoreSavepoint(this.db, () => {
      const updated = this.db.prepare(`UPDATE automation_runs SET state = ?, finished_at = ?, result = ?, reason = ?,
          claim_id = NULL, heartbeat_at = NULL
        WHERE owner = ? AND routine_id = ? AND occurrence_key = ? AND state = 'running' AND claim_id = ?`)
        .run(outcome.state, finishedAt, 'result' in outcome ? outcome.result : null,
          'reason' in outcome ? outcome.reason : null, owner, routineId, occurrenceKey, claimId)
      if (!updated.changes) {
        const stored = this.get(owner, routineId, occurrenceKey)
        if (stored?.state === 'interrupted') return stored
        return { owner, routineId, occurrenceKey, startedAt, finishedAt, state: 'interrupted', reason: 'Run claim lost' }
      }
      if (outcome.state === 'completed' && outcome.publication) {
        publishResult(this.db, claim, outcome.publication, outcome.result, finishedAt)
      }
      if ('reason' in outcome && failedAt === undefined) {
        this.db.prepare(`UPDATE routines SET last_failure_at = ?,
          last_occurrence_key = CASE WHEN kind = 'cron' THEN NULL ELSE last_occurrence_key END
          WHERE owner = ? AND routine_id = ? AND last_occurrence_key = ?`).run(startedAt, owner, routineId, occurrenceKey)
      }
      return { ...outcome, owner, routineId, occurrenceKey, startedAt, finishedAt }
    })
  }
}

export function automationAuthority(db: DatabaseSync, owner: string, routineId: string, agentSpecId: string, fromPack: boolean) {
  const select = db.prepare(`SELECT r.*, a.claim_id FROM routines r JOIN automation_runs a
    ON a.owner = r.owner AND a.routine_id = r.routine_id AND a.occurrence_key = r.last_occurrence_key
    WHERE r.owner = ? AND r.routine_id = ? AND a.state = 'running' AND a.started_at = r.last_run_at`)
  const binding = fromPack && db.prepare(`
    SELECT p.revision, p.pack FROM pack_routine_owners r JOIN pack_preset_owners p USING(owner, pack)
    WHERE r.owner = ? AND r.id = ? AND p.id = ? AND r.resume_state IS NULL`)
  return {
    current() {
      const row = select.get(owner, routineId)
      return row && { claim: row.claim_id, routine: readRoutine(row) }
    },
    binding: binding ? () => binding.get(owner, routineId, agentSpecId) : undefined,
  }
}

export function packRunsSince(db: DatabaseSync, owner: string, pack: string, since: number) {
  const used = db.prepare(`
      SELECT COUNT(*) AS n FROM automation_runs a JOIN pack_routine_owners r
      ON r.owner = a.owner AND r.id = a.routine_id WHERE a.owner = ? AND r.pack = ?
      AND a.started_at > ? AND a.state != 'failed'`).get(owner, pack, since)
  return Number(used?.n)
}
