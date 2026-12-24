import type { DatabaseSync } from 'node:sqlite'
import { ensureBrainMemoryControlsSchema } from '../storage/migrations/100-brain-memory-controls.ts'
import { computeRunCosts, isHarnessRunPaused } from './run-controls.ts'
import { isExternalCliRuntime, type HarnessSession } from './schema.ts'
import type { HarnessCoreState, LaunchSessionInput, QueuedSessionLaunch } from './types.ts'

interface LaunchQueueOptions {
  db?: DatabaseSync
  /** Denials live in memory, so a launch that outlives Core has to carry its own. */
  sessionToolsDeny: Map<string, Set<string>>
}

/**
 * Launches that have been promised but not started: `queued` ones wait for a slot or a paused run,
 * `deferred` ones wait for the tasks before them. Every change is written through to the database,
 * so a restart finds the same queue. Callbacks (`onEvent`) belong to a live caller and are dropped.
 */
export class LaunchQueue {
  private readonly waiting = new Map<string, QueuedSessionLaunch>()
  private readonly deferred = new Map<string, LaunchSessionInput>()
  private readonly db?: DatabaseSync
  private readonly sessionToolsDeny: Map<string, Set<string>>

  constructor(options: LaunchQueueOptions) {
    this.db = options.db
    this.sessionToolsDeny = options.sessionToolsDeny
    if (this.db) this.load(this.db)
  }

  queued(runId?: string): QueuedSessionLaunch[] {
    return [...this.waiting.values()].filter(item => runId === undefined || item.runId === runId)
  }

  get(sessionId: string): QueuedSessionLaunch | undefined {
    return this.waiting.get(sessionId)
  }

  /** Queued for a slot, or waiting for an earlier task. */
  isPending(sessionId: string): boolean {
    return this.waiting.has(sessionId) || this.deferred.has(sessionId)
  }

  put(item: QueuedSessionLaunch): void {
    this.waiting.set(item.sessionId, item)
    this.write('queued', item)
  }

  defer(runId: string, sessionId: string, launch: LaunchSessionInput, nowMs: number): void {
    this.deferred.set(sessionId, { ...launch })
    this.write('deferred', { runId, sessionId, op: 'launch', launch, enqueuedAt: nowMs, reason: 'waiting_on_upstream_task' })
  }

  takeDeferred(sessionId: string): LaunchSessionInput | undefined {
    const launch = this.deferred.get(sessionId)
    if (launch) {
      this.deferred.delete(sessionId)
      this.erase(sessionId)
    }
    return launch
  }

  remove(sessionId: string): boolean {
    const removed = this.waiting.delete(sessionId)
    if (removed) this.erase(sessionId)
    return removed
  }

  private write(state: 'queued' | 'deferred', item: QueuedSessionLaunch): void {
    const { onEvent: _callback, ...launch } = item.launch
    this.db?.prepare(`
      INSERT INTO harness_pending_launches(session_id, run_id, state, op, launch_json, tools_deny_json, reason, enqueued_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET state = excluded.state, op = excluded.op, launch_json = excluded.launch_json,
        tools_deny_json = excluded.tools_deny_json, reason = excluded.reason, enqueued_at = excluded.enqueued_at
    `).run(item.sessionId, item.runId, state, item.op ?? 'launch', JSON.stringify(launch),
      JSON.stringify([...this.sessionToolsDeny.get(item.sessionId) ?? []]), item.reason, item.enqueuedAt)
  }

  private erase(sessionId: string): void {
    this.db?.prepare('DELETE FROM harness_pending_launches WHERE session_id = ?').run(sessionId)
  }

  private load(db: DatabaseSync): void {
    ensureBrainMemoryControlsSchema(db)
    for (const row of db.prepare('SELECT * FROM harness_pending_launches ORDER BY enqueued_at, rowid').all()) {
      const sessionId = String(row.session_id)
      const launch = JSON.parse(String(row.launch_json)) as LaunchSessionInput
      const denied = JSON.parse(String(row.tools_deny_json)) as string[]
      if (denied.length) this.sessionToolsDeny.set(sessionId, new Set(denied))
      if (row.state === 'deferred') this.deferred.set(sessionId, launch)
      else {
        this.waiting.set(sessionId, {
          runId: String(row.run_id), sessionId, op: row.op === 'resume' ? 'resume' : 'launch', launch,
          enqueuedAt: Number(row.enqueued_at), reason: String(row.reason),
        })
      }
    }
  }
}

export function isSessionQueued(core: HarnessCoreState, sessionId: string): boolean {
  return core.launchQueue.get(sessionId) !== undefined
}

export function cancelQueuedSessionLaunch(core: HarnessCoreState, sessionId: string): boolean {
  core.launchQueue.takeDeferred(sessionId)
  return core.launchQueue.remove(sessionId)
}

/**
 * Synchronous slot-reservation admission controller (`G3`):
 * Atomically checks active + reserved launching sessions against `maxConcurrentSessions`
 * and reserves `sessionId` in `core.launchingSessions` before any async `await`.
 */
export function tryAcquireConcurrencySlot(core: HarnessCoreState, sessionId: string): boolean {
  if (core.executions.has(sessionId) || core.launchingSessions.has(sessionId)) {
    return false
  }
  const sess = core.store.getSession(sessionId)
  const selfCountedInDb = Boolean(sess && sess.state === 'running' && sess.hasLiveExec)
  const activeGlobal = Math.max(
    0,
    core.store.countActiveGlobalSessions() - (selfCountedInDb ? 1 : 0),
    core.executions.size - (core.executions.has(sessionId) ? 1 : 0),
  )
  if (activeGlobal + core.launchingSessions.size >= core.maxConcurrentSessions) {
    return false
  }
  core.launchingSessions.add(sessionId)
  return true
}

export function enqueueSessionForConcurrency(
  core: HarnessCoreState,
  item: { runId: string; sessionId: string; op?: 'launch' | 'resume'; launch: LaunchSessionInput; reason?: string },
): void {
  const prior = core.launchQueue.get(item.sessionId)
  // A session that never launched before the pause stays a fresh launch.
  const keepsFreshLaunch = item.op === 'resume' && prior?.op === 'launch'
  const entry: QueuedSessionLaunch = {
    runId: item.runId,
    sessionId: item.sessionId,
    op: keepsFreshLaunch ? 'launch' : item.op ?? prior?.op ?? 'launch',
    launch: keepsFreshLaunch ? prior.launch : item.launch,
    enqueuedAt: core.nowMs(),
    reason: item.reason ?? 'queued_for_concurrency',
  }
  core.launchQueue.put(entry)
  core.store.updateSession(
    item.sessionId,
    {
      state: 'waiting',
      hasLiveExec: false,
      blockedReason: null,
      summary: item.reason === 'run_paused' ? 'Queued (run paused)' : 'Queued (awaiting concurrency slot)',
    },
    entry.enqueuedAt,
  )
  core.emitAndRecordEvent({
    runId: item.runId,
    sessionId: item.sessionId,
    kind: 'session.queued',
    payload: { reason: entry.reason, op: entry.op, queueDepth: core.launchQueue.queued().length },
    nowMs: entry.enqueuedAt,
  })
}

export function handleQueuedLaunchFailure(core: HarnessCoreState, item: QueuedSessionLaunch, err: unknown): void {
  if (core.closed) return
  const failAt = core.nowMs()
  const msg = err instanceof Error ? err.message : String(err)
  const sess = core.store.getSession(item.sessionId)
  if (sess && sess.state !== 'stopped') {
    core.store.updateSession(
      item.sessionId,
      {
        state: 'blocked',
        hasLiveExec: false,
        blockedReason: 'launch_failed',
        summary: msg.slice(0, 300) || 'launch_failed',
      },
      failAt,
    )
    const claimed = core.store.listTasks(item.runId).filter(t => t.status === 'claimed' && t.claimedBySessionId === item.sessionId)
    for (const ct of claimed) {
      core.store.orchestration.markSettled(item.runId, ct.taskId, item.sessionId, 'failed', failAt)
    }
    core.store.returnSessionUnusedBudget(item.sessionId, failAt)
  }
  core.onSessionSlotFreed?.()
  core.maybeTransitionRunToWaiting(item.runId, failAt)
}

export function drainConcurrencyQueue(
  core: HarnessCoreState,
  executor: (item: QueuedSessionLaunch) => Promise<HarnessSession>,
): void {
  if (core.closed) return
  for (const item of core.launchQueue.queued()) {
    const activeCount = core.store.countActiveGlobalSessions() + core.launchingSessions.size
    if (activeCount >= core.maxConcurrentSessions) break
    const run = core.store.getRun(item.runId)
    const sess = core.store.getSession(item.sessionId)
    if (!run || run.state === 'stopped' || run.outboxFrozen || !sess || sess.state === 'stopped') {
      core.launchQueue.remove(item.sessionId)
      continue
    }
    if (isHarnessRunPaused(core, run.runId)) continue
    // Installed programs register after boot, so a missing runtime means "not yet", not "failed".
    if (isExternalCliRuntime(sess.runtimeId) && !core.resolveRuntimeAdapter(sess.runtimeId)) continue
    const costs = computeRunCosts(core, run)
    if (costs.budgetExceeded) {
      core.launchQueue.remove(item.sessionId)
      core.store.updateSession(
        sess.sessionId,
        { state: 'blocked', blockedReason: 'budget_exceeded', summary: 'Run budget ceiling reached' },
        core.nowMs(),
      )
      continue
    }
    if (sess.state !== 'waiting' || core.executions.has(sess.sessionId) || core.launchingSessions.has(sess.sessionId)) {
      continue
    }
    core.launchQueue.remove(item.sessionId)
    core.launchingSessions.add(item.sessionId)
    if (item.launch.assignedTaskId) {
      core.store.orchestration.markDispatched(item.runId, item.launch.assignedTaskId, item.sessionId, core.nowMs())
    } else {
      for (const ct of core.store.listTasks(item.runId)) {
        if (ct.status === 'claimed' && ct.claimedBySessionId === item.sessionId) {
          core.store.orchestration.markDispatched(item.runId, ct.taskId, item.sessionId, core.nowMs())
        }
      }
    }
    // The slot is held until the microtask, where launchSession/resumeSession takes it over in the same tick.
    void Promise.resolve()
      .then(() => {
        core.launchingSessions.delete(item.sessionId)
        if (core.closed) return
        return executor(item)
      })
      .catch((err) => {
        core.launchingSessions.delete(item.sessionId)
        handleQueuedLaunchFailure(core, item, err)
      })
  }
}
