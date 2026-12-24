import { ensureBrainMemoryControlsSchema } from '../storage/migrations/100-brain-memory-controls.ts'
import type { MailboxRouter } from './mailbox.ts'
import type { HarnessRun, HarnessSession } from './schema.ts'
import {
  HarnessPolicyError,
  type HarnessCoreState,
  type LaunchSessionInput,
  type QueuedSessionLaunch,
  type StallDetectionReport,
} from './types.ts'

export interface RunControlRecord {
  runId: string
  owner: string
  paused: boolean
  pauseReason: string
  budgetCeilingUsd: number | null
  estimatedCostUsd: number
  actualCostUsd: number
  updatedAt: number
}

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
  costUsd: number
  summary: string | null
  queuedReason?: string
  blockedReason?: string | null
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
  cost: {
    estimatedCostUsd: number
    actualCostUsd: number
    budgetCeilingUsd: number | null
    budgetExceeded: boolean
    budgetTokens: number
    usedTokens: number
  }
}

export function setDeferredTaskLaunch(core: HarnessCoreState, sessionId: string, launch: LaunchSessionInput): void {
  core.deferredTaskLaunches.set(sessionId, { ...launch })
}

export function takeDeferredTaskLaunch(core: HarnessCoreState, sessionId: string): LaunchSessionInput | undefined {
  const found = core.deferredTaskLaunches.get(sessionId)
  core.deferredTaskLaunches.delete(sessionId)
  return found
}

export function isSessionQueued(core: HarnessCoreState, sessionId: string): boolean {
  return core.queuedLaunches.some(q => q.sessionId === sessionId)
}

export function cancelQueuedSessionLaunch(core: HarnessCoreState, sessionId: string): boolean {
  let removed = false
  for (let i = core.queuedLaunches.length - 1; i >= 0; i -= 1) {
    if (core.queuedLaunches[i]!.sessionId === sessionId) {
      core.queuedLaunches.splice(i, 1)
      removed = true
    }
  }
  takeDeferredTaskLaunch(core, sessionId)
  return removed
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

function getStoreDb(core: HarnessCoreState) {
  const raw = (core.store as unknown as { rawDb?: import('node:sqlite').DatabaseSync; db?: import('node:sqlite').DatabaseSync })
  return raw.rawDb ?? raw.db ?? core.appStore?.rawDb
}

export function getRunControlRecord(core: HarnessCoreState, run: Pick<HarnessRun, 'runId' | 'owner'>): RunControlRecord {
  const db = getStoreDb(core)
  const now = core.nowMs()
  if (!db) {
    return {
      runId: run.runId, owner: run.owner, paused: false, pauseReason: '',
      budgetCeilingUsd: null, estimatedCostUsd: 0, actualCostUsd: 0, updatedAt: now,
    }
  }
  ensureBrainMemoryControlsSchema(db)
  const row = db.prepare('SELECT * FROM harness_run_controls WHERE run_id = ?').get(run.runId) as Record<string, unknown> | undefined
  if (!row) {
    return {
      runId: run.runId, owner: run.owner, paused: false, pauseReason: '',
      budgetCeilingUsd: null, estimatedCostUsd: 0, actualCostUsd: 0, updatedAt: now,
    }
  }
  return {
    runId: String(row.run_id),
    owner: String(row.owner),
    paused: Number(row.paused ?? 0) === 1,
    pauseReason: String(row.pause_reason ?? ''),
    budgetCeilingUsd: row.budget_ceiling_usd == null ? null : Number(row.budget_ceiling_usd),
    estimatedCostUsd: Number(row.estimated_cost_usd ?? 0),
    actualCostUsd: Number(row.actual_cost_usd ?? 0),
    updatedAt: Number(row.updated_at ?? now),
  }
}

export function saveRunControlPatch(
  core: HarnessCoreState,
  run: Pick<HarnessRun, 'runId' | 'owner'>,
  patch: Partial<Pick<RunControlRecord, 'paused' | 'pauseReason' | 'budgetCeilingUsd' | 'estimatedCostUsd' | 'actualCostUsd'>>,
): RunControlRecord {
  const db = getStoreDb(core)
  const now = core.nowMs()
  const cur = getRunControlRecord(core, run)
  const next: RunControlRecord = {
    ...cur,
    ...(patch.paused !== undefined ? { paused: patch.paused } : {}),
    ...(patch.pauseReason !== undefined ? { pauseReason: patch.pauseReason } : {}),
    ...(patch.budgetCeilingUsd !== undefined ? { budgetCeilingUsd: patch.budgetCeilingUsd } : {}),
    ...(patch.estimatedCostUsd !== undefined ? { estimatedCostUsd: patch.estimatedCostUsd } : {}),
    ...(patch.actualCostUsd !== undefined ? { actualCostUsd: patch.actualCostUsd } : {}),
    updatedAt: now,
  }
  if (db) {
    ensureBrainMemoryControlsSchema(db)
    db.prepare(`
      INSERT INTO harness_run_controls(
        run_id, owner, paused, pause_reason, budget_ceiling_usd, estimated_cost_usd, actual_cost_usd, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        paused = excluded.paused,
        pause_reason = excluded.pause_reason,
        budget_ceiling_usd = excluded.budget_ceiling_usd,
        estimated_cost_usd = excluded.estimated_cost_usd,
        actual_cost_usd = excluded.actual_cost_usd,
        updated_at = excluded.updated_at
    `).run(
      next.runId, next.owner, next.paused ? 1 : 0, next.pauseReason,
      next.budgetCeilingUsd, next.estimatedCostUsd, next.actualCostUsd, now,
    )
  }
  return next
}

export function isHarnessRunPaused(core: HarnessCoreState, runId: string): boolean {
  const run = core.store.getRun(runId)
  if (!run || run.state === 'stopped' || run.outboxFrozen) return false
  return getRunControlRecord(core, run).paused
}

export function sessionEffectiveCostUsd(s: Pick<HarnessSession, 'costUsd' | 'usedTokens'>): number {
  const sCost = Number(s.costUsd ?? 0)
  if (Number.isFinite(sCost) && sCost > 0) return sCost
  if (s.usedTokens > 0) return (s.usedTokens / 1_000_000) * 3.0
  return 0
}

export function computeRunCosts(core: HarnessCoreState, run: HarnessRun, sessions?: readonly HarnessSession[]) {
  const list = sessions ?? core.store.listSessions({ runId: run.runId })
  const ctrl = getRunControlRecord(core, run)
  let effectiveActualUsd = 0
  for (const s of list) {
    effectiveActualUsd += sessionEffectiveCostUsd(s)
  }
  const actualCostUsd = Number(effectiveActualUsd.toFixed(6))
  const plannedHelpers = Math.max(1, list.filter(s => s.depth > 0).length)
  const budgetEstimate = run.budgetTokens > 0
    ? Math.min((run.budgetTokens / 1_000_000) * 3.0, plannedHelpers * 0.05)
    : plannedHelpers * 0.02
  const estimatedCostUsd = Number(Math.max(actualCostUsd, ctrl.estimatedCostUsd || budgetEstimate).toFixed(6))
  const budgetExceeded =
    (ctrl.budgetCeilingUsd !== null && ctrl.budgetCeilingUsd > 0 && actualCostUsd >= ctrl.budgetCeilingUsd)
    || (run.budgetTokens > 0 && run.usedTokens >= run.budgetTokens)
  return {
    actualCostUsd,
    estimatedCostUsd,
    budgetCeilingUsd: ctrl.budgetCeilingUsd,
    budgetExceeded,
  }
}

export function enqueueSessionForConcurrency(
  core: HarnessCoreState,
  item: { runId: string; sessionId: string; op?: 'launch' | 'resume'; launch: LaunchSessionInput; reason?: string },
): void {
  const existingIdx = core.queuedLaunches.findIndex(q => q.sessionId === item.sessionId)
  const prior = existingIdx >= 0 ? core.queuedLaunches[existingIdx] : undefined
  const entry: QueuedSessionLaunch = {
    runId: item.runId,
    sessionId: item.sessionId,
    op: item.op ?? prior?.op ?? 'launch',
    launch: item.op === 'resume' && prior?.op === 'launch' ? prior.launch : item.launch,
    enqueuedAt: core.nowMs(),
    reason: item.reason ?? 'queued_for_concurrency',
  }
  if (entry.op === 'resume' && prior?.op === 'launch') {
    // Session had never launched before pause; keep it as a fresh launch
    entry.op = 'launch'
  }
  if (existingIdx >= 0) core.queuedLaunches[existingIdx] = entry
  else core.queuedLaunches.push(entry)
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
    payload: { reason: entry.reason, op: entry.op, queueDepth: core.queuedLaunches.length },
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
  if (core.closed || core.queuedLaunches.length === 0) return
  let idx = 0
  while (idx < core.queuedLaunches.length) {
    const activeCount = core.store.countActiveGlobalSessions() + core.launchingSessions.size
    if (activeCount >= core.maxConcurrentSessions) break
    const item = core.queuedLaunches[idx]!
    const run = core.store.getRun(item.runId)
    const sess = core.store.getSession(item.sessionId)
    if (!run || run.state === 'stopped' || run.outboxFrozen || !sess || sess.state === 'stopped') {
      core.queuedLaunches.splice(idx, 1)
      continue
    }
    if (isHarnessRunPaused(core, run.runId)) {
      idx += 1
      continue
    }
    const costs = computeRunCosts(core, run)
    if (costs.budgetExceeded) {
      core.queuedLaunches.splice(idx, 1)
      core.store.updateSession(
        sess.sessionId,
        { state: 'blocked', blockedReason: 'budget_exceeded', summary: 'Run budget ceiling reached' },
        core.nowMs(),
      )
      continue
    }
    if (sess.state !== 'waiting' || core.executions.has(sess.sessionId) || core.launchingSessions.has(sess.sessionId)) {
      idx += 1
      continue
    }
    core.queuedLaunches.splice(idx, 1)
    if (item.launch.assignedTaskId) {
      core.store.orchestration.markDispatched(item.runId, item.launch.assignedTaskId, item.sessionId, core.nowMs())
    } else {
      for (const ct of core.store.listTasks(item.runId)) {
        if (ct.status === 'claimed' && ct.claimedBySessionId === item.sessionId) {
          core.store.orchestration.markDispatched(item.runId, ct.taskId, item.sessionId, core.nowMs())
        }
      }
    }
    // tryAcquireConcurrencySlot already reserved item.sessionId in core.launchingSessions;
    // release right before executor(item) so launchSession/resumeSession cleanly re-acquires in the microtask.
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

  for (const q of core.queuedLaunches) {
    if (q.runId === runId) q.reason = 'run_paused'
  }

  const candidates = core.store.listSessions({ runId }).filter(
    s => (s.state === 'running' || core.executions.has(s.sessionId) || core.launchingSessions.has(s.sessionId))
      && s.kind !== 'chief' && s.role !== 'chief_coordinator',
  )
  const pausedSessionIds: string[] = []
  for (const s of candidates) {
    try {
      await interruptSession(s.sessionId, reason)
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
  launchSession: (sessionId: string, input: LaunchSessionInput) => Promise<HarnessSession>
  resumeSession: (sessionId: string, input?: { prompt?: string }) => Promise<HarnessSession>
  runId: string
}): Promise<RunCockpitView> {
  const { core, launchSession, resumeSession, runId } = params
  const run = core.store.getRun(runId)
  if (!run) throw new HarnessPolicyError('not_found', 'I5', `Run not found: ${runId}`)
  if (run.state === 'stopped' || run.outboxFrozen) {
    throw new HarnessPolicyError('invalid_state', 'I5', `Cannot resume stopped/frozen run: ${runId}`)
  }
  const now = core.nowMs()
  saveRunControlPatch(core, run, { paused: false, pauseReason: '' })
  for (const q of core.queuedLaunches) {
    if (q.runId === runId && q.reason === 'run_paused') q.reason = 'queued_for_concurrency'
  }
  const costs = computeRunCosts(core, run)
  if (!costs.budgetExceeded) {
    const hasPendingWork = core.queuedLaunches.some(q => q.runId === runId)
      || core.store.listSessions({ runId, state: 'running' }).length > 0
      || core.store.listTasks(runId).some(t => t.status !== 'done')
    const nextRunState = hasPendingWork ? 'running' : 'waiting'
    core.store.updateRunState(runId, nextRunState, { blockedReason: null, nowMs: now })
    core.emitAndRecordEvent({
      runId,
      kind: 'run.resumed',
      payload: { queuedCount: core.queuedLaunches.filter(q => q.runId === runId).length },
      nowMs: now,
      canonicalSse: { event: 'run.state', payload: { state: nextRunState, paused: false } },
    })
    drainConcurrencyQueue(core, (item) =>
      item.op === 'resume'
        ? resumeSession(item.sessionId, item.launch.prompt ? { prompt: item.launch.prompt } : {})
        : launchSession(item.sessionId, item.launch))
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
  const preCosts = computeRunCosts(core, run)
  saveRunControlPatch(core, run, {
    budgetCeilingUsd: cleanCeiling,
    actualCostUsd: preCosts.actualCostUsd,
    estimatedCostUsd: preCosts.estimatedCostUsd,
  })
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
  for (let i = core.queuedLaunches.length - 1; i >= 0; i -= 1) {
    if (core.queuedLaunches[i]!.runId === runId) {
      const q = core.queuedLaunches.splice(i, 1)[0]!
      core.store.updateSession(q.sessionId, { state: 'blocked', blockedReason: 'budget_exceeded' }, now)
    }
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
    payload: { actualCostUsd: costs.actualCostUsd, budgetCeilingUsd: costs.budgetCeilingUsd },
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
  for (const q of core.queuedLaunches) {
    if (q.runId === runId) queuedIds.set(q.sessionId, q.reason)
  }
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
    costUsd: Number(sessionEffectiveCostUsd(s).toFixed(6)),
    summary: s.summary ?? null,
    ...(queuedReason ? { queuedReason } : {}),
    ...(s.state === 'blocked' ? { blockedReason: s.blockedReason ?? null } : {}),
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
  const hasUnfinishedTasks = taskCounts.open > 0 || taskCounts.claimed > 0 || taskCounts.review > 0

  const costs = computeRunCosts(core, run, sessions)
  let stage: RunCockpitStage = 'executing'
  if (run.state === 'stopped') stage = 'stopped'
  else if (ctrl.paused) stage = 'paused'
  else if (run.state === 'blocked' || costs.budgetExceeded || (blockedHelpers.length > 0 && activeHelpers.length === 0 && queuedHelpers.length === 0)) stage = 'blocked'
  else if (taskCounts.review > 0 || helpers.some(s => s.state === 'running' && /verif/iu.test(s.role))) stage = 'verifying'
  else if (taskCounts.total > 0 && taskCounts.done === taskCounts.total && activeHelpers.length === 0 && queuedHelpers.length === 0 && blockedHelpers.length === 0) stage = 'completed'
  else if (hasUnfinishedTasks || activeHelpers.length > 0 || queuedHelpers.length > 0) stage = 'executing'
  else if (taskCounts.done === 0 && run.state === 'running' && helpers.length === 0) stage = 'planning'
  else if (run.state === 'waiting' && !hasUnfinishedTasks && blockedHelpers.length === 0) stage = 'completed'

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
      estimatedCostUsd: costs.estimatedCostUsd,
      actualCostUsd: costs.actualCostUsd,
      budgetCeilingUsd: costs.budgetCeilingUsd,
      budgetExceeded: costs.budgetExceeded,
      budgetTokens: run.budgetTokens,
      usedTokens: run.usedTokens,
    },
  }
}

function isLiveChildPid(pid: number | null | undefined): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function detectSmartSessionStalls(params: {
  core: HarnessCoreState
  mailbox: MailboxRouter
  revokeEgressTokens: (filter: { sessionId?: string; runId?: string; reason: string }) => void
  abortStalledSession?: (session: HarnessSession, reason: string) => void
  runId: string
  opts?: { stallThresholdMs?: number; maxNoProgressPolls?: number }
}): StallDetectionReport {
  const { core, mailbox, revokeEgressTokens, abortStalledSession, runId, opts = {} } = params
  const now = core.nowMs()
  const thresholdMs = opts.stallThresholdMs ?? core.stallThresholdMs
  const maxPolls = opts.maxNoProgressPolls ?? core.maxNoProgressPolls
  const maxExemptMs = thresholdMs <= 0 ? 0 : Math.max(thresholdMs * 5, thresholdMs)
  const running = core.store.listSessions({ runId, state: 'running' })
  const pendingGates = new Set(
    core.store.approvals.listPending({ runId }).map(g => g.sessionId),
  )
  const blockedSessions: HarnessSession[] = []

  let checkedCount = 0
  for (const s of running) {
    if (
      (s.role === 'chief_coordinator' || s.kind === 'coordinator' || s.kind === 'chief') &&
      !core.executions.has(s.sessionId) &&
      !s.hasLiveExec
    ) {
      continue
    }
    checkedCount += 1
    let tracker = core.progress.get(s.sessionId)
    if (!tracker) {
      tracker = { lastProgressAt: s.updatedAt, lastSignature: 'init', noProgressPolls: 0 }
      core.progress.set(s.sessionId, tracker)
    }

    // Pending owner approval gate: reset progress clock & poll count without incrementing noProgressPolls
    if (pendingGates.has(s.sessionId)) {
      tracker.lastProgressAt = now
      tracker.noProgressPolls = 0
      delete tracker.exemptSince
      continue
    }

    // Active tool execution or live child OS process: bounded exemption up to maxExemptMs without inflating noProgressPolls
    const activeToolStartedAt = core.activeToolCalls.get(s.sessionId)
    const hasLiveActivity = isLiveChildPid(s.pid) || activeToolStartedAt !== undefined
    if (hasLiveActivity && maxExemptMs > 0) {
      tracker.exemptSince ??= activeToolStartedAt ?? tracker.lastProgressAt ?? s.updatedAt
      if (now - tracker.exemptSince < maxExemptMs) {
        tracker.lastProgressAt = now
        tracker.noProgressPolls = 0
        continue
      }
    } else {
      delete tracker.exemptSince
    }

    const lastAt = tracker.lastProgressAt ?? s.updatedAt
    const noProgPolls = tracker.noProgressPolls ?? 0
    const stalledByTime = now - lastAt >= thresholdMs
    const stalledByPolls = noProgPolls >= maxPolls
    if (!stalledByTime && !stalledByPolls) continue

    const reason = stalledByTime
      ? `Stall detected: no progress for ${now - lastAt}ms (threshold ${thresholdMs}ms)`
      : `Stall detected: ${noProgPolls} consecutive no-progress polls`

    abortStalledSession?.(s, reason)
    core.activeToolCalls.delete(s.sessionId)
    const blocked = core.store.updateSession(
      s.sessionId,
      { state: 'blocked', hasLiveExec: false, pid: null, pgid: null, blockedReason: reason },
      now,
    )!
    blockedSessions.push(blocked)
    revokeEgressTokens({ sessionId: s.sessionId, runId, reason })
    core.onSessionSlotFreed?.()
    core.emitAndRecordEvent({
      runId, sessionId: s.sessionId, kind: 'session.blocked', taintTags: blocked.taintTags,
      payload: { reason, forceKilled: false }, nowMs: now,
      canonicalSse: { event: 'session.state', payload: { state: 'blocked', blockedReason: reason } },
    })
    core.emitAndRecordEvent({
      runId, sessionId: s.sessionId, kind: 'owner.notification', taintTags: blocked.taintTags,
      payload: { severity: 'attention', sessionId: s.sessionId, role: s.role, message: `Session ${s.sessionId} (${s.role}) is blocked: ${reason}` },
      nowMs: now,
    })
    if (blocked.parentSessionId) {
      mailbox.enqueueWakeup({
        targetSessionId: blocked.parentSessionId, sourceSessionId: blocked.sessionId,
        priority: 8, kind: 'child_blocked', payload: { childSessionId: blocked.sessionId, reason },
      })
    }
  }

  if (blockedSessions.length > 0) {
    const all = core.store.listSessions({ runId })
    if (!all.some((s) => s.state === 'running' || s.state === 'waiting')) {
      core.store.updateRunState(runId, 'blocked', {
        blockedReason: blockedSessions[0]?.blockedReason ?? 'Stall detected',
        nowMs: now,
      })
      core.emitSseEvent({
        event: 'run.state',
        runId,
        sessionId: null,
        ts: now,
        payload: { state: 'blocked', blockedReason: blockedSessions[0]?.blockedReason ?? 'Stall detected' },
      })
    }
  }

  return { checked: checkedCount, blockedSessions }
}
