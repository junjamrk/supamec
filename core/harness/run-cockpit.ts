import { enqueueSessionForConcurrency, isSessionQueued, queuedLaunch } from './launch-queue.ts'
import { computeRunCosts, getRunControlRecord, reportedCostUsd, saveRunControlPatch, type RunCosts } from './run-controls.ts'
import type { HarnessSession } from './schema.ts'
import { HarnessPolicyError, type HarnessCoreState } from './types.ts'

export type RunCockpitStage =
  | 'planning'
  | 'executing'
  | 'verifying'
  | 'paused'
  | 'completed'
  | 'blocked'
  | 'stopped'

export interface RunCockpitHelperEntry {
  sessionId: string
  role: string
  kind: string
  runtimeId: string
  model: string
  state: string
  workspaceMode: string
  worktreePath: string | null
  usedTokens: number
  /** Null when the agent reported no price. */
  costUsd: number | null
  summary: string | null
  queuedReason?: string
  blockedReason?: string | null
  /** Set while a live session has produced no output for a long time. It is still running. */
  quietSinceMs?: number
}

export interface RunCockpitView {
  runId: string
  owner: string
  title: string
  goal: string
  state: string
  stage: RunCockpitStage
  paused: boolean
  pauseReason: string
  maxConcurrency: number
  activeHelpers: RunCockpitHelperEntry[]
  queuedHelpers: RunCockpitHelperEntry[]
  blockedHelpers: RunCockpitHelperEntry[]
  completedHelpers: RunCockpitHelperEntry[]
  tasks: {
    total: number
    open: number
    claimed: number
    review: number
    done: number
  }
  /** `usedTokens` is every token the agents handled. The limit counts `newTokens` and `writtenTokens`. */
  cost: RunCosts & { budgetTokens: number, usedTokens: number, newTokens: number, writtenTokens: number, rereadTokens: number }
}

export async function pauseHarnessRun(params: {
  core: HarnessCoreState
  interruptSession: (sessionId: string, reason?: string) => Promise<HarnessSession>
  runId: string
  reason?: string
}): Promise<RunCockpitView> {
  const { core, interruptSession, runId } = params
  const run = core.store.getRun(runId)
  if (!run) throw new HarnessPolicyError('not_found', 'I5', `Run not found: ${runId}`)
  if (run.state === 'stopped' || run.outboxFrozen) {
    throw new HarnessPolicyError('invalid_state', 'I5', `Cannot pause stopped/frozen run: ${runId}`)
  }
  const reason = params.reason?.trim() || 'Paused by owner'
  const now = core.nowMs()
  saveRunControlPatch(core, run, { paused: true, pauseReason: reason })

  for (const q of core.launchQueue.queued(runId)) core.launchQueue.put({ ...q, reason: 'run_paused' })

  // A program that is still starting is turned back when it is up. One that waits for an approval works too.
  const works = (s: HarnessSession | null): boolean => s?.state === 'running'
    || (s?.state === 'blocked' && core.runtimeHandles.has(s.sessionId))
  const candidates = core.store.listSessions({ runId }).filter(s => works(s) && s.kind !== 'chief' && s.role !== 'chief_coordinator')
  const pausedSessionIds: string[] = []
  for (const s of candidates) {
    // It may have finished or been stopped while the one before it was interrupted.
    if (!works(core.store.getSession(s.sessionId))) continue
    try {
      const interrupted = interruptSession(s.sessionId, reason)
      // Stored before the wait: a crash in it must not leave the helper with nothing to go on with.
      core.launchQueue.add(queuedLaunch(core, { runId, sessionId: s.sessionId, op: 'resume', launch: { prompt: '' }, reason: 'run_paused' }))
      await interrupted
      const latest = core.store.getSession(s.sessionId)
      if (latest && latest.state !== 'stopped') {
        pausedSessionIds.push(s.sessionId)
        enqueueSessionForConcurrency(core, {
          runId,
          sessionId: s.sessionId,
          op: 'resume',
          launch: { prompt: '' },
          reason: 'run_paused',
        })
      }
    } catch {
      // ignore session that already stopped during interrupt
    }
  }
  const latestRun = core.store.getRun(runId)
  if (latestRun && latestRun.state !== 'stopped' && !latestRun.outboxFrozen) {
    core.store.updateRunState(runId, 'waiting', { nowMs: now })
    core.emitAndRecordEvent({
      runId,
      kind: 'run.paused',
      payload: { reason, pausedSessions: pausedSessionIds },
      nowMs: now,
      canonicalSse: { event: 'run.state', payload: { state: 'waiting', paused: true, reason } },
    })
  }
  return buildRunCockpitView(core, runId)
}

export async function resumeHarnessRun(params: {
  core: HarnessCoreState
  runId: string
}): Promise<RunCockpitView> {
  const { core, runId } = params
  const run = core.store.getRun(runId)
  if (!run) throw new HarnessPolicyError('not_found', 'I5', `Run not found: ${runId}`)
  if (run.state === 'stopped' || run.outboxFrozen) {
    throw new HarnessPolicyError('invalid_state', 'I5', `Cannot resume stopped/frozen run: ${runId}`)
  }
  const now = core.nowMs()
  saveRunControlPatch(core, run, { paused: false, pauseReason: '' })
  for (const q of core.launchQueue.queued(runId)) {
    if (q.reason === 'run_paused') core.launchQueue.put({ ...q, reason: 'queued_for_concurrency' })
  }
  const costs = computeRunCosts(core, run)
  if (!costs.budgetExceeded) {
    const hasPendingWork = core.launchQueue.queued(runId).length > 0
      || core.store.listSessions({ runId, state: 'running' }).length > 0
      || core.store.listTasks(runId).some(t => t.status !== 'done')
    const nextRunState = hasPendingWork ? 'running' : 'waiting'
    core.store.updateRunState(runId, nextRunState, { blockedReason: null, nowMs: now })
    core.emitAndRecordEvent({
      runId,
      kind: 'run.resumed',
      payload: { queuedCount: core.launchQueue.queued(runId).length },
      nowMs: now,
      canonicalSse: { event: 'run.state', payload: { state: nextRunState, paused: false } },
    })
    core.onSessionSlotFreed?.()
  }
  return buildRunCockpitView(core, runId)
}

export async function updateHarnessRunBudgetCeiling(params: {
  core: HarnessCoreState
  interruptSession: (sessionId: string, reason?: string) => Promise<HarnessSession>
  runId: string
  budgetCeilingUsd: number | null
}): Promise<RunCockpitView> {
  const { core, interruptSession, runId, budgetCeilingUsd } = params
  const run = core.store.getRun(runId)
  if (!run) throw new HarnessPolicyError('not_found', 'I5', `Run not found: ${runId}`)
  const cleanCeiling = budgetCeilingUsd !== null && Number.isFinite(budgetCeilingUsd) && budgetCeilingUsd > 0
    ? Number(budgetCeilingUsd)
    : null
  saveRunControlPatch(core, run, { budgetCeilingUsd: cleanCeiling })
  const postCosts = computeRunCosts(core, run)
  const now = core.nowMs()
  if (postCosts.budgetExceeded && cleanCeiling !== null) {
    await enforceRunBudgetCeiling({ core, interruptSession, runId })
  } else if (!postCosts.budgetExceeded && run.state === 'blocked' && run.blockedReason === 'budget_exceeded') {
    for (const s of core.store.listSessions({ runId, state: 'blocked' })) {
      if (s.blockedReason === 'budget_exceeded') {
        core.store.updateSession(s.sessionId, { state: 'waiting', blockedReason: null }, now)
      }
    }
    core.store.updateRunState(runId, 'waiting', { blockedReason: null, nowMs: now })
    core.emitSseEvent({
      event: 'run.state', runId, sessionId: null, ts: now, payload: { state: 'waiting', blockedReason: null },
    })
  }
  return buildRunCockpitView(core, runId)
}

export async function enforceRunBudgetCeiling(params: {
  core: HarnessCoreState
  interruptSession: (sessionId: string, reason?: string) => Promise<HarnessSession>
  runId: string
}): Promise<boolean> {
  const { core, interruptSession, runId } = params
  const run = core.store.getRun(runId)
  if (!run || run.state === 'stopped') return false
  const costs = computeRunCosts(core, run)
  if (!costs.budgetExceeded) return false
  const now = core.nowMs()
  for (const q of core.launchQueue.queued(runId)) {
    if (!isSessionQueued(core, q.sessionId)) continue
    core.store.updateSession(q.sessionId, { state: 'blocked', blockedReason: 'budget_exceeded' }, now)
  }
  for (const s of core.store.listSessions({ runId, state: 'running' })) {
    if (s.kind === 'chief' || s.role === 'chief_coordinator') continue
    try {
      await interruptSession(s.sessionId, 'budget_exceeded')
      const latest = core.store.getSession(s.sessionId)
      if (latest && latest.state !== 'stopped') {
        core.store.updateSession(s.sessionId, { state: 'blocked', blockedReason: 'budget_exceeded' }, now)
      }
    } catch { /* ignore */ }
  }
  core.store.updateRunState(runId, 'blocked', { blockedReason: 'budget_exceeded', nowMs: now })
  core.emitAndRecordEvent({
    runId,
    kind: 'run.budget_exceeded',
    payload: costs,
    nowMs: now,
    canonicalSse: { event: 'run.state', payload: { state: 'blocked', blockedReason: 'budget_exceeded' } },
  })
  return true
}

export function buildRunCockpitView(core: HarnessCoreState, runId: string): RunCockpitView {
  const run = core.store.getRun(runId)
  if (!run) throw new HarnessPolicyError('not_found', 'I5', `Run not found: ${runId}`)
  const ctrl = getRunControlRecord(core, run)
  const sessions = core.store.listSessions({ runId })
  const tasks = core.store.listTasks(runId)
  const dispatches = core.store.orchestration.listDispatches({ runId, owner: run.owner, activeOnly: true })
  const queuedIds = new Map<string, string>()
  for (const q of core.launchQueue.queued(runId)) queuedIds.set(q.sessionId, q.reason)
  for (const d of dispatches) {
    if (d.status === 'pending' && !queuedIds.has(d.sessionId)) {
      queuedIds.set(d.sessionId, 'waiting_on_upstream_task')
    }
  }

  const toEntry = (s: HarnessSession, queuedReason?: string): RunCockpitHelperEntry => ({
    sessionId: s.sessionId,
    role: s.role,
    kind: s.kind ?? 'worker',
    runtimeId: s.runtimeId,
    model: s.model,
    state: s.state,
    workspaceMode: s.workspaceMode,
    worktreePath: s.worktreePath ?? null,
    usedTokens: s.usedTokens,
    costUsd: reportedCostUsd(s),
    summary: s.summary ?? null,
    ...(queuedReason ? { queuedReason } : {}),
    ...(s.state === 'blocked' ? { blockedReason: s.blockedReason ?? null } : {}),
    ...(s.state === 'running' && core.progress.get(s.sessionId)?.quietSince !== undefined
      ? { quietSinceMs: core.progress.get(s.sessionId)!.quietSince! }
      : {}),
  })

  const helpers = sessions.filter(s => s.kind !== 'chief' && s.role !== 'chief_coordinator')
  const activeHelpers = helpers.filter(s => s.state === 'running').map(s => toEntry(s))
  const queuedHelpers = helpers
    .filter(s => s.state === 'waiting' && queuedIds.has(s.sessionId))
    .map(s => toEntry(s, queuedIds.get(s.sessionId)))
  const blockedHelpers = helpers
    .filter(s => s.state === 'blocked')
    .map(s => toEntry(s))
  const completedHelpers = helpers
    .filter(s => s.state === 'waiting' && !queuedIds.has(s.sessionId) && Boolean(s.summary))
    .map(s => toEntry(s))

  const taskCounts = {
    total: tasks.length,
    open: tasks.filter(t => t.status === 'open').length,
    claimed: tasks.filter(t => t.status === 'claimed').length,
    review: tasks.filter(t => t.status === 'ready_for_verification').length,
    done: tasks.filter(t => t.status === 'done').length,
  }
  const hasStoppedTasks = tasks.some(t => t.status === 'blocked')
  const hasUnfinishedTasks = taskCounts.open > 0 || taskCounts.claimed > 0 || taskCounts.review > 0

  const costs = computeRunCosts(core, run, sessions)
  const rereadTokens = sessions.reduce((sum, s) => sum + (s.cachedInputTokens ?? 0), 0)
  const writtenTokens = sessions.reduce((sum, s) => sum + (s.outputTokens ?? 0), 0)
  let stage: RunCockpitStage = 'executing'
  if (run.state === 'stopped') stage = 'stopped'
  else if (ctrl.paused) stage = 'paused'
  else if (run.state === 'blocked' || costs.budgetExceeded || ((blockedHelpers.length > 0 || hasStoppedTasks) && activeHelpers.length === 0 && queuedHelpers.length === 0)) stage = 'blocked'
  else if (taskCounts.review > 0 || helpers.some(s => s.state === 'running' && /verif/iu.test(s.role))) stage = 'verifying'
  else if (taskCounts.total > 0 && taskCounts.done === taskCounts.total && activeHelpers.length === 0 && queuedHelpers.length === 0 && blockedHelpers.length === 0) stage = 'completed'
  else if (hasUnfinishedTasks || activeHelpers.length > 0 || queuedHelpers.length > 0) stage = 'executing'
  else if (taskCounts.done === 0 && run.state === 'running' && helpers.length === 0) stage = 'planning'
  else if (run.state === 'waiting' && !hasUnfinishedTasks && blockedHelpers.length === 0) {
    // A run without tasks is what its helpers did last. One that was stopped has not completed anything.
    const last = helpers.reduce<HarnessSession | undefined>((latest, s) => latest && latest.updatedAt > s.updatedAt ? latest : s, undefined)
    stage = last?.state === 'stopped' ? 'stopped' : 'completed'
  }

  return {
    runId: run.runId,
    owner: run.owner,
    title: run.title,
    goal: run.goal,
    state: run.state,
    stage,
    paused: ctrl.paused,
    pauseReason: ctrl.pauseReason,
    maxConcurrency: core.maxConcurrentSessions,
    activeHelpers,
    queuedHelpers,
    blockedHelpers,
    completedHelpers,
    tasks: taskCounts,
    cost: {
      ...costs,
      budgetTokens: run.budgetTokens,
      usedTokens: run.usedTokens,
      newTokens: Math.max(0, run.usedTokens - rereadTokens - writtenTokens),
      writtenTokens,
      rereadTokens,
    },
  }
}
