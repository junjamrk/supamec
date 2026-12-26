import type { DatabaseSync } from 'node:sqlite'
import { ensureBrainMemoryControlsSchema } from '../storage/migrations/100-brain-memory-controls.ts'
import { computeRunCosts, isHarnessRunPaused } from './run-controls.ts'
import { isExternalCliRuntime, type HarnessSession } from './schema.ts'
import { HarnessPolicyError, type HarnessCoreState, type LaunchSessionInput, type QueuedSessionLaunch } from './types.ts'

interface LaunchQueueOptions {
  db?: DatabaseSync
  /** Denials live in memory, so a launch that outlives Core has to carry its own. */
  sessionToolsDeny: Map<string, Set<string>>
}

/**
 * What each helper has been promised and its program has not been given yet: its assignment, then what was said to it
 * since, in that order. An entry leaves only when the program has it, so a start that fails, a pause or a crash loses
 * nothing. `waiting` entries start as soon as the run and a slot allow. `deferred` ones wait for an earlier task, or
 * for the owner after an interruption or a failed start. Every change is written through to the database, so a restart finds the
 * same entries. Callbacks (`onEvent`) belong to a live caller and are dropped.
 */
export class LaunchQueue {
  private readonly waiting = new Map<string, QueuedSessionLaunch>()
  private readonly deferred = new Map<string, QueuedSessionLaunch>()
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

  /** Promised in any way: waiting for a slot, for an earlier task or for the owner, starting, or left over from a failed start. */
  pending(sessionId: string): QueuedSessionLaunch | undefined {
    return this.waiting.get(sessionId) ?? this.deferred.get(sessionId)
  }

  put(item: QueuedSessionLaunch): void {
    this.deferred.delete(item.sessionId)
    this.waiting.set(item.sessionId, item)
    this.write('queued', item)
  }

  /** Adds to what this helper was already promised. Its assignment stays first and nothing is replaced. */
  add(item: QueuedSessionLaunch): void {
    this.put(merged(this.pending(item.sessionId), item))
  }

  defer(item: QueuedSessionLaunch): void {
    this.waiting.delete(item.sessionId)
    this.deferred.set(item.sessionId, item)
    this.write('deferred', item)
  }

  /** Something said to a helper that is still waiting for an earlier task. It is told with that task. */
  append(sessionId: string, text: string): void {
    const item = this.pending(sessionId)
    if (!item) return
    const next = { ...item, messages: [...item.messages, text] }
    if (this.deferred.has(sessionId)) this.defer(next)
    else this.put(next)
  }

  /** The owner interrupted the helper, or its start failed: what it was promised is kept, and nothing starts it by itself. */
  hold(sessionId: string): void {
    const item = this.waiting.get(sessionId)
    if (item) this.defer(item)
  }

  /** The program has `given`. Returns what was said while it was starting, which stays here until that is passed on too. */
  handOver(given: QueuedSessionLaunch): readonly string[] {
    const late = this.pending(given.sessionId)?.messages.slice(given.messages.length) ?? []
    if (late.length) this.put({ ...given, op: 'resume', launch: { prompt: '' }, messages: late })
    else this.remove(given.sessionId)
    return late
  }

  /** The caller of a launch that failed still has its text. Only what others said meanwhile stays. */
  withdraw(sessionId: string): void {
    const item = this.pending(sessionId)
    const [prompt, ...messages] = item?.messages ?? []
    if (item && prompt) this.put({ ...item, op: 'launch', launch: { prompt }, messages })
    else this.remove(sessionId)
  }

  remove(sessionId: string): void {
    const held = this.deferred.delete(sessionId)
    if (this.waiting.delete(sessionId) || held) {
      this.db?.prepare('DELETE FROM harness_pending_launches WHERE session_id = ?').run(sessionId)
    }
  }

  private write(state: 'queued' | 'deferred', item: QueuedSessionLaunch): void {
    const { onEvent: _callback, ...launch } = item.launch
    this.db?.prepare(`
      INSERT INTO harness_pending_launches(session_id, run_id, state, op, launch_json, tools_deny_json, reason, enqueued_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET state = excluded.state, op = excluded.op, launch_json = excluded.launch_json,
        tools_deny_json = excluded.tools_deny_json, reason = excluded.reason, enqueued_at = excluded.enqueued_at
    `).run(item.sessionId, item.runId, state, item.op, JSON.stringify({ ...launch, messages: item.messages }),
      JSON.stringify([...this.sessionToolsDeny.get(item.sessionId) ?? []]), item.reason, item.enqueuedAt)
  }

  /** Recovery writes the work a crash cut off to the database after this queue was read. */
  reload(): void {
    if (this.db) this.load(this.db)
  }

  private load(db: DatabaseSync): void {
    ensureBrainMemoryControlsSchema(db)
    for (const row of db.prepare('SELECT * FROM harness_pending_launches ORDER BY enqueued_at, rowid').all()) {
      const sessionId = String(row.session_id)
      if (this.pending(sessionId)) continue
      const { messages = [], ...launch } = JSON.parse(String(row.launch_json)) as LaunchSessionInput & { messages?: string[] }
      const denied = JSON.parse(String(row.tools_deny_json)) as string[]
      if (denied.length) this.sessionToolsDeny.set(sessionId, new Set(denied))
      ;(row.state === 'deferred' ? this.deferred : this.waiting).set(sessionId, {
        runId: String(row.run_id), sessionId, op: row.op === 'resume' ? 'resume' : 'launch', launch, messages,
        enqueuedAt: Number(row.enqueued_at), reason: String(row.reason),
      })
    }
  }
}

function merged(prior: QueuedSessionLaunch | undefined, item: QueuedSessionLaunch): QueuedSessionLaunch {
  if (!prior) return item
  const said = (from: QueuedSessionLaunch) => [from.launch.prompt, ...from.messages].filter(text => text.trim())
  return item.launch.assignedTaskId && !prior.launch.assignedTaskId
    ? { ...item, messages: [...item.messages, ...said(prior)] }
    : { ...prior, reason: item.reason, messages: [...prior.messages, ...said(item)] }
}

/** Everything the helper was promised, as one prompt. */
export function promisedLaunch(item: QueuedSessionLaunch): LaunchSessionInput {
  const first = item.launch.prompt.trim() || (item.messages.length ? 'Continue.' : '')
  return { ...item.launch, prompt: [first, ...item.messages].filter(Boolean).join('\n\n') }
}

/** Waits for a slot or a paused run. A helper that is starting, or whose start failed, is not queued. */
export function isSessionQueued(core: HarnessCoreState, sessionId: string): boolean {
  return core.launchQueue.get(sessionId) !== undefined && !core.launchingSessions.has(sessionId)
    && core.store.getSession(sessionId)?.state === 'waiting'
}

/** Thrown inside a launch whose program came up after the run was paused, the helper interrupted or Core closed. */
export class LaunchHeld extends Error {}

export function launchRefused(sessionId: string, refusal: 'stopped' | 'held'): Error {
  return refusal === 'held' ? new LaunchHeld()
    : new HarnessPolicyError('invalid_state', 'I5', `Cannot launch session '${sessionId}': session or run was stopped during startup`)
}

/** Why a program that is ready may not go to work. Checked right before it gets its prompt and once it is up. */
export function launchRefusal(core: HarnessCoreState, session: HarnessSession, chief: boolean): 'stopped' | 'held' | null {
  if (core.closed) return 'held'
  const run = core.store.getRun(session.runId)
  const latest = core.store.getSession(session.sessionId)
  if (!run || run.state === 'stopped' || run.outboxFrozen || !latest || latest.state === 'stopped') return 'stopped'
  if (chief) return null
  return isHarnessRunPaused(core, run.runId) || !core.launchQueue.get(session.sessionId) ? 'held' : null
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

type Promised = { runId: string; sessionId: string; op?: 'launch' | 'resume'; launch: LaunchSessionInput; messages?: readonly string[]; reason?: string }

export function queuedLaunch(core: HarnessCoreState, item: Promised): QueuedSessionLaunch {
  return { op: 'launch', messages: [], reason: 'queued_for_concurrency', ...item, enqueuedAt: core.nowMs() }
}

export function markQueued(core: HarnessCoreState, sessionId: string, reason: string): void {
  const item = core.launchQueue.get(sessionId)
  if (!item) return
  const now = core.nowMs()
  if (item.reason !== reason) core.launchQueue.put({ ...item, reason })
  core.store.updateSession(
    sessionId,
    {
      state: 'waiting',
      hasLiveExec: false,
      blockedReason: null,
      summary: reason === 'run_paused' ? 'Queued (run paused)' : 'Queued (awaiting concurrency slot)',
    },
    now,
  )
  core.emitAndRecordEvent({
    runId: item.runId,
    sessionId,
    kind: 'session.queued',
    payload: { reason, op: item.op, queueDepth: core.launchQueue.queued().length },
    nowMs: now,
  })
}

export function enqueueSessionForConcurrency(core: HarnessCoreState, item: Promised): void {
  const entry = queuedLaunch(core, item)
  core.launchQueue.add(entry)
  markQueued(core, entry.sessionId, entry.reason)
}

/** Promises a launch and starts it as soon as the run and a slot allow. A start that fails is shown on the helper. */
export function promiseLaunch(core: HarnessCoreState, item: Promised): void {
  const entry = queuedLaunch(core, item)
  core.launchQueue.add(entry)
  if (core.launchingSessions.has(entry.sessionId)) return
  if (core.store.getSession(entry.sessionId)?.state !== 'waiting') {
    core.store.updateSession(entry.sessionId, { state: 'waiting', blockedReason: null }, entry.enqueuedAt)
  }
  core.onSessionSlotFreed?.()
  if (!core.launchingSessions.has(entry.sessionId)) {
    markQueued(core, entry.sessionId, isHarnessRunPaused(core, entry.runId) ? 'run_paused' : entry.reason)
  }
}

/** Tells a helper that has not been given its assignment yet. Returns false when it has nothing pending. */
export function tellPendingHelper(core: HarnessCoreState, sessionId: string, message: string): boolean {
  const item = core.launchQueue.pending(sessionId)
  if (!item) return false
  const taskId = item.launch.assignedTaskId
  if (taskId && core.store.getTask(taskId)?.status === 'open') core.launchQueue.append(sessionId, message)
  else promiseLaunch(core, { runId: item.runId, sessionId, launch: { prompt: message } })
  return true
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
  start: (sessionId: string) => Promise<HarnessSession>,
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
    if (sess.state !== 'waiting' || core.executions.has(sess.sessionId) || core.launchingSessions.has(sess.sessionId)) {
      continue
    }
    if (isHarnessRunPaused(core, run.runId)) continue
    // Installed programs register after boot, so a missing runtime means "not yet", not "failed".
    if (isExternalCliRuntime(sess.runtimeId) && !core.resolveRuntimeAdapter(sess.runtimeId)) continue
    const costs = computeRunCosts(core, run)
    if (costs.budgetExceeded) {
      core.store.updateSession(
        sess.sessionId,
        { state: 'blocked', blockedReason: 'budget_exceeded', summary: 'Run budget ceiling reached' },
        core.nowMs(),
      )
      continue
    }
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
    // The slot is held until the microtask, where startQueued takes it over in the same tick.
    void Promise.resolve()
      .then(() => {
        core.launchingSessions.delete(item.sessionId)
        if (core.closed) return
        return start(item.sessionId)
      })
      .catch((err) => {
        core.launchingSessions.delete(item.sessionId)
        handleQueuedLaunchFailure(core, item, err)
      })
  }
}
