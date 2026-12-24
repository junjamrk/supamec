import { immutableSet } from '../sdk/collections.ts'
import type { TaskDagScheduler } from './dag-scheduler.ts'
import { findHelperSpec, listHelperSpecs } from './helper-spec.ts'
import type { MailboxRunnerBridge, MailboxRouter } from './mailbox.ts'
import {
  enqueueSessionForConcurrency,
  handleQueuedLaunchFailure,
  isSessionQueued,
  tryAcquireConcurrencySlot,
} from './launch-queue.ts'
import { isHarnessRunPaused } from './run-controls.ts'
import { emitLearningSignal } from './runner/shared.ts'
import { extractCanonicalRuntimeId, isExternalCliRuntime, type HarnessSession, type SharedTask } from './schema.ts'
import type { SessionSpawner } from './spawner.ts'
import { isTaskDependencySatisfied } from './store/sessions-and-tasks.ts'
import { limitNotice } from './turn-limits.ts'
import type { HarnessCoreState } from './types.ts'
import { reviewChildWork } from './verifier-evidence.ts'

const NON_RETRYABLE_ERROR_RE =
  /\b(?:budget_exceeded|policy_approval_required|privilege_escalation|taint_violation|sandbox_violation|finish_contract_unmet|unauthorized|forbidden|aborted|unknown\s+model|invalid[_\s]+model|model[_\s]+not[_\s]+found|400|401|403|404|422)\b/iu

const TRANSIENT_RETRYABLE_ERROR_RE =
  /\b(?:429|500|502|503|504|rate[_\s-]?limit|overloaded|temporar(?:y|ily)|timeout|timed?\s*out|econnreset|econnrefused|etimedout|epipe|fetch\s+failed|network|socket\s+hang\s+up|transient|service\s+unavailable|bad\s+gateway|gateway\s+timeout)\b/iu

/**
 * Determines whether a failed assistant turn should auto-retry once in the same worktree (`G5`).
 */
export function shouldAutoRetryAssistantTurn(params: {
  core: HarnessCoreState
  session: HarnessSession
  stoppedReason: string
  errorMessage?: string
}): boolean {
  const { core, session, stoppedReason, errorMessage } = params
  if (session.kind === 'chief' || session.role === 'chief_coordinator') return false
  if (session.state === 'stopped' || session.abortIntent !== null) return false
  if (stoppedReason !== 'error' && stoppedReason !== 'timeout') return false
  const priorRetries = core.sessionRetryCounts.get(session.sessionId) ?? 0
  if (priorRetries >= 1) return false
  if (errorMessage && NON_RETRYABLE_ERROR_RE.test(errorMessage)) return false
  if (stoppedReason === 'timeout') return true
  return Boolean(errorMessage && TRANSIENT_RETRYABLE_ERROR_RE.test(errorMessage))
}

function collectObservedSessionTools(core: HarnessCoreState, runId: string, sessionId: string): string[] {
  const names = new Set<string>()
  try {
    for (const cp of core.store.listToolCheckpoints(sessionId)) {
      if (cp.toolName?.trim()) names.add(cp.toolName.trim())
    }
  } catch { /* ignore */ }
  try {
    let afterSeq = 0
    for (;;) {
      const page = core.store.listEvents(runId, { sessionId, afterSeq, limit: 500 })
      if (page.length === 0) break
      for (const ev of page) {
        if (ev.kind === 'loop.tool_end' || ev.kind === 'mcp.tool_end' || ev.kind === 'loop.tool_start') {
          const p = ev.payload && typeof ev.payload === 'object' ? (ev.payload as Record<string, unknown>) : null
          if (typeof p?.toolName === 'string' && p.toolName.trim()) names.add(p.toolName.trim())
        }
      }
      afterSeq = page[page.length - 1]!.seq
      if (page.length < 500) break
    }
  } catch { /* ignore */ }
  return [...names]
}

/**
 * `G1` Single Scheduler Task Completion & `HOST_FACTS` Gate:
 * - A writable task needs a change the host observed. A failing check blocks it. A passing check makes it verified.
 *   Without a usable check it completes as done and says it was not verified, so dependents still start.
 * - Revalidates session/run state & attempt timestamp after async `reviewChildWork` so stopped/interrupted sessions are never overwritten!
 * - Commits `updateTask` + all dispatch `markSettled` rows atomically inside `runInTransaction`, checking `upd.updated`!
 */
const NON_COMPLETION_STOP_REASONS = immutableSet([
  'max_tokens', 'max_turns', 'max_turn_requests', 'budget_exceeded', 'error', 'timeout', 'aborted', 'cancelled', 'interrupted',
])

function containsTurnLimitNotice(text: string): boolean {
  if (!text) return false
  for (const m of [
    limitNotice('max_turns', 1),
    limitNotice('max_tokens', 1),
    limitNotice('budget_exceeded', 1, true),
    limitNotice('budget_exceeded', 1, false),
    limitNotice('timeout', 1),
  ]) {
    if (m && text.includes(m)) return true
  }
  return false
}

export async function settleClaimedSessionTasksOnSuccess(params: {
  core: HarnessCoreState
  dagScheduler: TaskDagScheduler
  sessionId: string
  summaryText: string
  stoppedReason?: string
}): Promise<void> {
  const { core, dagScheduler, sessionId, summaryText, stoppedReason } = params
  if (core.closed) return
  const session = core.store.getSession(sessionId)
  if (!session || session.state !== 'waiting' || session.abortIntent !== null) return
  const preReviewRun = core.store.getRun(session.runId)
  if (!preReviewRun || preReviewRun.state === 'stopped' || preReviewRun.outboxFrozen) return
  const preReviewUpdatedAt = session.updatedAt

  // Reject settling tasks as done when the current turn ended on cancellation, error, or turn/token/cost limit!
  if (stoppedReason && NON_COMPLETION_STOP_REASONS.has(stoppedReason)) return
  if (containsTurnLimitNotice(`${summaryText}\n${session.summary ?? ''}`)) return

  if (stoppedReason !== 'completed') {
    const startKinds = ['runtime.started', 'loop.launched', 'loop.resumed'] as const
    let latestStartSeq = -1
    for (const k of startKinds) {
      const ev = core.store.latestSessionEvent(session.runId, sessionId, k)
      if (ev && ev.seq > latestStartSeq) latestStartSeq = ev.seq
    }
    const termKinds = ['runtime.completed', 'runtime.interrupted', 'runtime.aborted', 'runtime.error', 'loop.finished'] as const
    let latestTermEv: ReturnType<typeof core.store.latestSessionEvent> = null
    for (const k of termKinds) {
      const ev = core.store.latestSessionEvent(session.runId, sessionId, k)
      if (ev && ev.seq > latestStartSeq && (!latestTermEv || ev.seq >= latestTermEv.seq)) {
        latestTermEv = ev
      }
    }
    if (latestTermEv) {
      if (latestTermEv.kind === 'runtime.interrupted' || latestTermEv.kind === 'runtime.aborted' || latestTermEv.kind === 'runtime.error') {
        return
      }
      const p = latestTermEv.payload && typeof latestTermEv.payload === 'object'
        ? (latestTermEv.payload as Record<string, unknown>)
        : null
      const terminalReason = String(p?.stopReason ?? p?.stoppedReason ?? '').trim()
      if (NON_COMPLETION_STOP_REASONS.has(terminalReason)) {
        if (terminalReason === 'max_tokens' || terminalReason === 'budget_exceeded') {
          core.store.updateSession(sessionId, { state: 'blocked', blockedReason: terminalReason }, core.nowMs())
        }
        return
      }
    }
  }

  const claimedTasks = core.store
    .listTasks(session.runId)
    .filter(t => t.status === 'claimed' && t.claimedBySessionId === sessionId)
  if (claimedTasks.length === 0) return

  const otherSessionIds = core.store
    .listSessions({ runId: session.runId })
    .map(s => s.sessionId)
    .filter(id => id !== sessionId)
  const hostReview = await reviewChildWork(core, session.runId, otherSessionIds)

  if (core.closed) return
  const latestSession = core.store.getSession(sessionId)
  const latestRun = core.store.getRun(session.runId)
  if (
    !latestSession
    || !latestRun
    || latestRun.state === 'stopped'
    || latestRun.outboxFrozen
    || latestSession.state !== 'waiting'
    || latestSession.abortIntent !== null
    || latestSession.updatedAt !== preReviewUpdatedAt
  ) {
    return
  }

  const now = core.nowMs()
  const isReadOnlyFlagged =
    latestSession.sandboxTier === 'seatbelt_ro'
    || latestSession.desiredPermission === 'read_only'
    || Boolean(core.sessionToolsDeny.get(sessionId)?.has('__READ_ONLY__'))
  const requiresAffirmativeHostFacts =
    !isReadOnlyFlagged
    && (
      latestSession.workspaceMode === 'worktree'
      || latestSession.sandboxTier === 'seatbelt_rw'
      || latestSession.sandboxTier === 'srt'
      || hostReview.evidence.length > 0
    )

  if (hostReview.verdict === 'failed' || (requiresAffirmativeHostFacts && hostReview.verdict !== 'verified' && hostReview.verdict !== 'tentative')) {
    const failNote = hostReview.verdict === 'failed'
      ? 'HOST_FACTS verification failed: host test run exited non-zero'
      : 'HOST_FACTS verification missing: the host observed no change from this writable task'
    core.store.runInTransaction(() => {
      const checkSess = core.store.getSession(sessionId)
      if (!checkSess || checkSess.state === 'stopped') return
      core.store.updateSession(
        sessionId,
        { state: 'blocked', blockedReason: failNote, summary: `${summaryText.slice(0, 400)}\n[${failNote}]` },
        now,
      )
      for (const ct of claimedTasks) {
        core.store.orchestration.markSettled(session.runId, ct.taskId, sessionId, 'failed', now)
      }
    })
    core.emitAndRecordEvent({
      runId: session.runId,
      sessionId,
      kind: hostReview.verdict === 'failed' ? 'task.host_facts_failed' : 'task.host_facts_missing',
      payload: { taskIds: claimedTasks.map(t => t.taskId), verdict: hostReview.verdict, refs: hostReview.refs },
      nowMs: now,
    })
    return
  }

  const unverifiedNote = hostReview.verdict !== 'tentative' ? ''
    : hostReview.unusableCheck ? `未核对：仓库自带的检查说明不了这次改动（${hostReview.unusableCheck}）`
      : '未核对：这个仓库没有可运行的检查，只确认了改动存在'
  if (unverifiedNote) {
    core.emitAndRecordEvent({
      runId: session.runId, sessionId, kind: 'task.completed_unverified',
      payload: { taskIds: claimedTasks.map(t => t.taskId), refs: hostReview.refs, reason: hostReview.unusableCheck ?? 'no_check' },
      nowMs: now,
    })
  }
  const observedToolsUsed = collectObservedSessionTools(core, session.runId, sessionId)
  if (hostReview.verdict === 'verified') {
    const spec = core.store.executionSpec(latestSession)
    if (spec?.memoryScope !== 'none') {
      emitLearningSignal(core, {
        kind: 'harness_trajectory',
        owner: latestRun.owner,
        brain: 'work',
        scopeKey: `dag:${latestSession.role}`,
        payload: {
          runId: session.runId,
          sessionId,
          role: latestSession.role,
          goal: claimedTasks[0]!.title.slice(0, 240),
          summary: summaryText.slice(0, 360),
          steps: [
            `Claim and execute DAG task "${claimedTasks[0]!.title}"`,
            `Pass HOST_FACTS machine verification (${hostReview.refs.slice(0, 3).join(', ')})`,
          ],
          toolsUsed: observedToolsUsed,
          outcome: 'success',
          completed: true,
          verdict: 'verified',
        },
      })
    }
  }

  core.store.runInTransaction(() => {
    const txSess = core.store.getSession(sessionId)
    const txRun = core.store.getRun(session.runId)
    if (!txSess || !txRun || txRun.state === 'stopped' || txSess.state !== 'waiting' || txSess.abortIntent !== null) {
      return
    }
    for (const task of claimedTasks) {
      const latest = core.store.getTask(task.taskId)
      if (!latest || latest.status !== 'claimed' || latest.claimedBySessionId !== sessionId) continue
      const ownSummary = (summaryText || latestSession.summary || `Completed ${latest.title}`).trim().slice(0, 1_200)
      const cleanSummary = unverifiedNote ? `[${unverifiedNote}]\n${ownSummary}` : ownSummary
      if (latest.requiresVerification) {
        dagScheduler.updateTask({
          runId: session.runId,
          sessionId,
          taskId: latest.taskId,
          status: 'ready_for_verification',
          expectedVersion: latest.version,
          resultSummary: cleanSummary,
        })
      } else {
        const upd = dagScheduler.updateTask({
          runId: session.runId,
          sessionId,
          taskId: latest.taskId,
          status: 'done',
          expectedVersion: latest.version,
          resultSummary: cleanSummary,
        })
        if (upd.updated) {
          core.store.orchestration.markSettled(session.runId, latest.taskId, sessionId, 'completed', now)
        }
      }
    }
  })
}

export function wakeUnlockedDagTasks(params: {
  core: HarnessCoreState
  dagScheduler: TaskDagScheduler
  mailbox: MailboxRouter
  runner: MailboxRunnerBridge | null
  spawner: SessionSpawner | null
  completedTask: SharedTask
  sourceSessionId: string | null
  nowMs: number
}): void {
  const { core, dagScheduler, mailbox, runner, spawner, completedTask, sourceSessionId, nowMs } = params
  const { runId } = completedTask
  const allTasks = core.store.listTasks(runId)
  const doneIds = new Set(allTasks.filter(isTaskDependencySatisfied).map(t => t.taskId))
  const newlyUnlocked = allTasks.filter(
    t => t.status === 'open' && t.dependsOn.includes(completedTask.taskId) && t.dependsOn.every(depId => doneIds.has(depId)),
  )
  if (newlyUnlocked.length === 0) return

  const run = core.store.getRun(runId)
  if (!run || run.state === 'stopped' || run.outboxFrozen) return
  const runPaused = isHarnessRunPaused(core, runId)
  const reservations = core.store.orchestration.listDispatches({ runId, owner: run.owner, activeOnly: true })
    .filter(dispatch => dispatch.status === 'pending')
  const reservedSessions = new Set(reservations.map(dispatch => dispatch.sessionId))
  const runSessions = core.store.listSessions({ runId }).filter(s => s.state !== 'stopped')
  const specs = listHelperSpecs(core.store, run.owner)
  const rootCoord =
    runSessions.find(s => s.kind === 'chief' || s.kind === 'coordinator' || s.role === 'chief_coordinator' || s.depth === 0) ?? null

  const canExecute = (sess: { runtimeId: string }): boolean =>
    (extractCanonicalRuntimeId(sess.runtimeId) === 'internal' && !isExternalCliRuntime(sess.runtimeId) && Boolean(core.modelPort))
    || Boolean(core.resolveRuntimeAdapter(sess.runtimeId))

  const buildTaskPrompt = (t: SharedTask): string =>
    `Execute unlocked task "${t.title}" (taskId: ${t.taskId}).${t.description ? `\n\nDescription:\n${t.description}` : ''}\n\nUpstream task completed: "${completedTask.title}" (${completedTask.taskId})${completedTask.resultSummary ? ` — ${completedTask.resultSummary}` : ''}`

  for (const unlocked of newlyUnlocked) {
    core.emitAndRecordEvent({
      runId,
      sessionId: sourceSessionId,
      kind: 'task.unlocked',
      payload: { taskId: unlocked.taskId, title: unlocked.title, requiredRole: unlocked.requiredRole, unlockedByTaskId: completedTask.taskId },
      nowMs,
      canonicalSse: {
        event: 'task.updated',
        payload: { taskId: unlocked.taskId, title: unlocked.title, status: unlocked.status, unlocked: true, unlockedByTaskId: completedTask.taskId },
      },
    })

    const reservation = reservations.find(dispatch => dispatch.taskId === unlocked.taskId)
    const target = runSessions.find((s) => {
      if (s.state !== 'waiting' || core.executions.has(s.sessionId) || core.launchingSessions.has(s.sessionId) || isSessionQueued(core, s.sessionId)) return false
      if (reservation) return s.sessionId === reservation.sessionId
      if (s.agentSpecId && !specs.some(spec => spec.specId === s.agentSpecId)) return false
      return s.role === unlocked.requiredRole && s.kind !== 'chief' && s.sessionId !== sourceSessionId && !reservedSessions.has(s.sessionId)
    })
    if (target && runner && canExecute(target)) {
      const claimed = dagScheduler.claimTask({
        runId, taskId: unlocked.taskId, sessionId: target.sessionId, expectedVersion: unlocked.version,
      })
      if (claimed.claimed) {
        const deferred = core.launchQueue.takeDeferred(target.sessionId)
        const basePrompt = buildTaskPrompt(unlocked)
        const launchReq = deferred
          ? { ...deferred, prompt: deferred.prompt ? `${deferred.prompt}\n\n${basePrompt}` : basePrompt, assignedTaskId: unlocked.taskId }
          : { prompt: basePrompt, assignedTaskId: unlocked.taskId }
        const slotAcquired = !runPaused && tryAcquireConcurrencySlot(core, target.sessionId)
        if (!slotAcquired) {
          enqueueSessionForConcurrency(core, {
            runId, sessionId: target.sessionId, op: 'launch', launch: launchReq,
            reason: runPaused ? 'run_paused' : 'queued_for_concurrency',
          })
        } else {
          core.store.orchestration.markDispatched(runId, unlocked.taskId, target.sessionId, nowMs)
          queueMicrotask(() => {
            if (core.closed) { core.launchingSessions.delete(target.sessionId); return }
            const latest = core.store.getTask(unlocked.taskId)
            if (latest?.status !== 'claimed' || latest.claimedBySessionId !== target.sessionId) {
              core.launchingSessions.delete(target.sessionId)
              return
            }
            core.launchingSessions.delete(target.sessionId)
            void runner.launchSession(target.sessionId, launchReq).catch((err) => {
              handleQueuedLaunchFailure(core, {
                runId, sessionId: target.sessionId, op: 'launch', launch: launchReq, enqueuedAt: nowMs, reason: 'unlocked_task_launch',
              }, err)
            })
          })
        }
        continue
      }
    }

    if (!reservation && !target && unlocked.requiredRole && spawner && runner && rootCoord) {
      const matchingSpec = specs.find(s => s.specId === unlocked.requiredRole) ?? findHelperSpec(specs, unlocked.requiredRole)
      if (matchingSpec) {
        const prompt = buildTaskPrompt(unlocked)
        const role = unlocked.requiredRole
        queueMicrotask(() => {
          void (async () => {
            try {
              const latestTask = core.store.getTask(unlocked.taskId)
              if (!latestTask || latestTask.status !== 'open') return
              const spawned = await spawner.spawn({
                runId, parentSessionId: rootCoord.sessionId, kind: 'worker', agentSpecId: matchingSpec.specId,
                role, mode: 'single', summary: `Auto-spawned for unlocked task: ${unlocked.title}`,
              })
              const spawnedSession = spawned.sessions[0]
              if (spawnedSession && canExecute(spawnedSession)) {
                const claimed = dagScheduler.claimTask({
                  runId, taskId: unlocked.taskId, sessionId: spawnedSession.sessionId, expectedVersion: unlocked.version,
                })
                if (claimed.claimed) {
                  await runner.launchSession(spawnedSession.sessionId, { prompt, assignedTaskId: unlocked.taskId })
                }
              }
            } catch { /* Best-effort auto-spawn */ }
          })()
        })
        continue
      }
    }

    const wakeTarget = target ?? rootCoord
    if (wakeTarget && wakeTarget.sessionId !== sourceSessionId) {
      mailbox.enqueueWakeup({
        targetSessionId: wakeTarget.sessionId, sourceSessionId, priority: 6, kind: 'task_unlocked',
        payload: { taskId: unlocked.taskId, title: unlocked.title, requiredRole: unlocked.requiredRole, unlockedByTaskId: completedTask.taskId },
        dedupeKey: `task_unlocked:${unlocked.taskId}:${wakeTarget.sessionId}`,
      })
    }
  }
}
