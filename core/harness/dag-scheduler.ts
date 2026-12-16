import type { SharedTask } from './schema.ts'
import type { HarnessStore } from './store.ts'
import { HarnessPolicyError, type HarnessCoreState } from './types.ts'
import type { MailboxRouter } from './mailbox.ts'

export class TaskDagScheduler {
  private readonly core: HarnessCoreState
  private readonly mailbox: MailboxRouter

  constructor(core: HarnessCoreState, mailbox: MailboxRouter) {
    this.core = core
    this.mailbox = mailbox
  }

  createTask(input: {
    taskId?: string
    runId: string
    sessionId?: string
    title: string
    description?: string
    requiredRole?: string | null
    dependsOn?: readonly string[]
  }): SharedTask {
    const now = this.core.nowMs()
    const run = this.core.store.getRun(input.runId)
    if (!run) {
      throw new HarnessPolicyError('not_found', 'I1', `Run not found: ${input.runId}`)
    }
    const task = this.core.store.createTask({
      taskId: input.taskId,
      runId: input.runId,
      title: input.title,
      description: input.description,
      requiredRole: input.requiredRole,
      dependsOn: input.dependsOn,
      nowMs: now,
    })
    this.core.emitAndRecordEvent({
      runId: input.runId,
      sessionId: input.sessionId ?? null,
      kind: 'task.created',
      payload: { taskId: task.taskId, title: task.title, version: task.version, status: task.status },
      nowMs: now,
      canonicalSse: {
        event: 'task.updated',
        payload: { taskId: task.taskId, title: task.title, version: task.version, status: task.status },
      },
    })
    return task
  }

  claimTask(input: {
    runId: string
    taskId: string
    sessionId: string
    expectedVersion?: number
  }): ReturnType<HarnessStore['claimTask']> {
    const now = this.core.nowMs()
    const res = this.core.store.claimTask({
      taskId: input.taskId,
      sessionId: input.sessionId,
      expectedVersion: input.expectedVersion,
      nowMs: now,
    })
    if (res.claimed && res.task) {
      this.core.emitAndRecordEvent({
        runId: input.runId,
        sessionId: input.sessionId,
        kind: 'task.claimed',
        payload: {
          taskId: res.task.taskId,
          version: res.task.version,
          status: res.task.status,
          claimedBySessionId: input.sessionId,
        },
        nowMs: now,
        canonicalSse: {
          event: 'task.updated',
          payload: {
            taskId: res.task.taskId,
            version: res.task.version,
            status: res.task.status,
            claimedBySessionId: input.sessionId,
          },
        },
      })
    }
    return res
  }

  updateTask(input: {
    runId: string
    taskId: string
    sessionId?: string
    expectedVersion: number
    status?: SharedTask['status']
    resultSummary?: string | null
    claimedBySessionId?: string | null
  }): ReturnType<HarnessStore['updateTask']> {
    const now = this.core.nowMs()
    const res = this.core.store.updateTask({
      taskId: input.taskId,
      expectedVersion: input.expectedVersion,
      status: input.status,
      resultSummary: input.resultSummary,
      claimedBySessionId: input.claimedBySessionId,
      nowMs: now,
    })
    if (res.updated && res.task) {
      this.core.emitAndRecordEvent({
        runId: input.runId,
        sessionId: input.sessionId ?? null,
        kind: 'task.updated',
        payload: {
          taskId: res.task.taskId,
          version: res.task.version,
          status: res.task.status,
          resultSummary: res.task.resultSummary,
        },
        nowMs: now,
        canonicalSse: {
          event: 'task.updated',
          payload: {
            taskId: res.task.taskId,
            version: res.task.version,
            status: res.task.status,
            resultSummary: res.task.resultSummary,
          },
        },
      })
      if (res.task.status === 'done') {
        this.detectAndWakeUnlockedTasks(input.runId, res.task, input.sessionId ?? null, now)
      }
      if (res.task.status === 'done' || res.task.status === 'cancelled') {
        this.core.maybeTransitionRunToWaiting(input.runId, now)
      }
    }
    return res
  }

  private detectAndWakeUnlockedTasks(
    runId: string,
    completedTask: SharedTask,
    sourceSessionId: string | null,
    nowMs: number,
  ): void {
    const allTasks = this.core.store.listTasks(runId)
    const doneIds = new Set(allTasks.filter((t) => t.status === 'done').map((t) => t.taskId))
    const newlyUnlocked = allTasks.filter(
      (t) =>
        t.status === 'open' &&
        t.dependsOn.includes(completedTask.taskId) &&
        t.dependsOn.every((depId) => doneIds.has(depId)),
    )
    if (newlyUnlocked.length === 0) return

    const runSessions = this.core.store.listSessions({ runId }).filter((s) => s.state !== 'stopped')
    const rootCoord =
      runSessions.find((s) => s.kind === 'chief' || s.kind === 'coordinator' || s.role === 'chief_coordinator' || s.depth === 0) ??
      null

    for (const unlocked of newlyUnlocked) {
      this.core.emitAndRecordEvent({
        runId,
        sessionId: sourceSessionId,
        kind: 'task.unlocked',
        payload: {
          taskId: unlocked.taskId,
          title: unlocked.title,
          requiredRole: unlocked.requiredRole,
          unlockedByTaskId: completedTask.taskId,
        },
        nowMs,
        canonicalSse: {
          event: 'task.updated',
          payload: {
            taskId: unlocked.taskId,
            title: unlocked.title,
            status: unlocked.status,
            unlocked: true,
            unlockedByTaskId: completedTask.taskId,
          },
        },
      })

      const roleTarget = unlocked.requiredRole
        ? runSessions.find((s) => s.role === unlocked.requiredRole && s.state === 'waiting')
        : undefined
      const wakeTarget = roleTarget ?? rootCoord
      if (wakeTarget && wakeTarget.sessionId !== sourceSessionId) {
        this.mailbox.enqueueWakeup({
          targetSessionId: wakeTarget.sessionId,
          sourceSessionId,
          priority: 6,
          kind: 'task_unlocked',
          payload: {
            taskId: unlocked.taskId,
            title: unlocked.title,
            requiredRole: unlocked.requiredRole,
            unlockedByTaskId: completedTask.taskId,
          },
          dedupeKey: `task_unlocked:${unlocked.taskId}:${wakeTarget.sessionId}`,
        })
      }
    }
  }
}
