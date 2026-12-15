import { randomUUID } from 'node:crypto'
import type { ApiVerificationReceipt } from '../api/schemas.ts'
import { validateTaskVerificationGrounding } from '../contract/validate.ts'
import { extractCanonicalRuntimeId, isExternalCliRuntime, type SharedTask } from './schema.ts'
import type { SharedTaskWithVerification, UpdateTaskWithVerificationResult } from './store/sessions-and-tasks.ts'
import type { HarnessStore } from './store.ts'
import { HarnessPolicyError, type HarnessCoreState } from './types.ts'
import type { MailboxRunnerBridge, MailboxRouter } from './mailbox.ts'
import type { SessionSpawner } from './spawner.ts'
import {
  executeAutonomousDagVerification,
  type AutonomousVerificationInput,
  type AutonomousVerificationResult,
} from './dag-auto-verifier.ts'
import { isSessionBlockedByUnmetFinishContract } from './finish-contract.ts'

export type { AutonomousVerificationInput, AutonomousVerificationResult }

export interface CreateGenerateVerifyPairInput {
  runId: string
  sessionId?: string
  generateTaskId?: string
  verifyTaskId?: string
  generateTitle: string
  generateDescription?: string
  generateRequiredRole?: string | null
  verifyTitle?: string
  verifyDescription?: string
  verifyRequiredRole?: string | null
  dependsOn?: readonly string[]
  generateRequiresVerification?: boolean
}

export interface CreateGenerateVerifyPairResult {
  generateTask: SharedTaskWithVerification
  verifyTask: SharedTaskWithVerification
}

export interface IndependentVerificationLockResult {
  locked: boolean
  frozenOutbox: boolean
  revertedDraftKeys: string[]
  missingTaskIds: string[]
}

export interface VerificationOutboundLockStore {
  getIntent(owner: string, key: string): { state: string } | null
  revertToDraft(owner: string, key: string, reason: string, nowMs: number): unknown
}

function isReceiptIndependentAndPassing(task: SharedTaskWithVerification): boolean {
  const rec = task.verificationReceipt
  if (!rec || rec.passed !== true) return false
  if (typeof rec.verifierSessionId !== 'string' || !rec.verifierSessionId.trim()) return false
  if (typeof rec.groundingScore === 'number' && rec.groundingScore < 0.5) return false
  const claimedBy = task.claimedBySessionId?.trim() || ''
  if (!claimedBy || rec.verifierSessionId.trim() === claimedBy) return false
  return true
}

export function precreateGenerateVerifyPair(
  scheduler: TaskDagScheduler,
  input: CreateGenerateVerifyPairInput,
): CreateGenerateVerifyPairResult {
  return scheduler.createGenerateVerifyPair(input)
}

export class TaskDagScheduler {
  private readonly core: HarnessCoreState
  private readonly mailbox: MailboxRouter
  private runner: MailboxRunnerBridge | null = null
  private spawner: SessionSpawner | null = null

  constructor(core: HarnessCoreState, mailbox: MailboxRouter) {
    this.core = core
    this.mailbox = mailbox
  }

  bind(deps: { runner?: MailboxRunnerBridge; spawner?: SessionSpawner }): void {
    if (deps.runner) this.runner = deps.runner
    if (deps.spawner) this.spawner = deps.spawner
  }

  createTask(input: {
    taskId?: string
    runId: string
    sessionId?: string
    title: string
    description?: string
    requiredRole?: string | null
    dependsOn?: readonly string[]
    requiresVerification?: boolean
    verificationReceipt?: ApiVerificationReceipt | null
  }): SharedTaskWithVerification {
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
      requiresVerification: input.requiresVerification,
      verificationReceipt: input.verificationReceipt,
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

  createGenerateVerifyPair(input: CreateGenerateVerifyPairInput): CreateGenerateVerifyPairResult {
    const generateTask = this.createTask({
      taskId: input.generateTaskId,
      runId: input.runId,
      sessionId: input.sessionId,
      title: input.generateTitle,
      description: input.generateDescription,
      requiredRole: input.generateRequiredRole === undefined ? 'generator' : input.generateRequiredRole,
      dependsOn: input.dependsOn,
      requiresVerification: input.generateRequiresVerification ?? false,
    })
    const verifyTask = this.createTask({
      taskId: input.verifyTaskId,
      runId: input.runId,
      sessionId: input.sessionId,
      title: input.verifyTitle ?? `Verify: ${input.generateTitle}`,
      description: input.verifyDescription ?? `Independent verification required for task ${generateTask.taskId}`,
      requiredRole: input.verifyRequiredRole === undefined ? 'verifier' : input.verifyRequiredRole,
      dependsOn: [generateTask.taskId],
      requiresVerification: true,
    })
    return { generateTask, verifyTask }
  }

  hasIndependentVerificationReceipt(runId: string): boolean {
    if (!runId) return false
    const tasks = this.core.store.listTasks(runId)
    const byId = new Map(tasks.map((t) => [t.taskId, t]))
    return tasks.some((t) => {
      if (!isReceiptIndependentAndPassing(t)) return false
      const verifierId = t.verificationReceipt!.verifierSessionId.trim()
      for (const depId of t.dependsOn) {
        const dep = byId.get(depId)
        if (dep?.claimedBySessionId && dep.claimedBySessionId.trim() === verifierId) {
          return false
        }
      }
      return true
    })
  }

  listUnverifiedRequiredTasks(runId: string): SharedTaskWithVerification[] {
    if (!runId) return []
    return this.core.store
      .listTasks(runId)
      .filter((t) => t.requiresVerification && t.status !== 'cancelled' && !(t.status === 'done' && isReceiptIndependentAndPassing(t)))
  }

  enforceIndependentVerificationLock(input: {
    runId: string
    owner?: string
    outboundStore?: VerificationOutboundLockStore
    draftKeys?: readonly string[]
    requireReceipt?: boolean
    reason?: string
  }): IndependentVerificationLockResult {
    const missing = this.listUnverifiedRequiredTasks(input.runId)
    const needsReceipt = input.requireReceipt === true && !this.hasIndependentVerificationReceipt(input.runId)
    if (missing.length === 0 && !needsReceipt) {
      return { locked: false, frozenOutbox: false, revertedDraftKeys: [], missingTaskIds: [] }
    }
    const now = this.core.nowMs()
    const reason = input.reason ?? 'missing_independent_verification'
    const revertedDraftKeys: string[] = []
    if (input.owner && input.outboundStore && input.draftKeys) {
      for (const dk of input.draftKeys) {
        try {
          const rec = input.outboundStore.getIntent(input.owner, dk)
          if (rec && rec.state === 'approved') {
            input.outboundStore.revertToDraft(input.owner, dk, reason, now)
            revertedDraftKeys.push(dk)
          }
        } catch {
          // best-effort draft lock
        }
      }
    }
    this.core.store.freezeRunOutbox(input.runId, now)
    this.core.store.freezeRunScopedOutboundIntents(input.runId, reason, now)
    const missingTaskIds = missing.map((t) => t.taskId)
    this.core.emitAndRecordEvent({
      runId: input.runId,
      sessionId: null,
      kind: 'task.verification_blocked',
      payload: { errorCode: 'verification_required', reason, missingTaskIds, revertedDraftKeys },
      nowMs: now,
    })
    return { locked: true, frozenOutbox: true, revertedDraftKeys, missingTaskIds }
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
    requiresVerification?: boolean
    verificationReceipt?: ApiVerificationReceipt | null
  }): UpdateTaskWithVerificationResult {
    const now = this.core.nowMs()
    const current = this.core.store.getTask(input.taskId)
    if (
      current &&
      (input.status === 'ready_for_verification' || input.status === 'done') &&
      isSessionBlockedByUnmetFinishContract(this.core, input.sessionId ?? current.claimedBySessionId ?? undefined)
    ) {
      const reason = `Task '${current.taskId}' cannot advance to '${input.status}' until session calls a valid finish(outputSchema) contract`
      return { updated: false, task: current, errorCode: 'verification_required', reason }
    }
    if (current && current.requiresVerification && input.requiresVerification === false) {
      this.core.emitAndRecordEvent({
        runId: input.runId,
        sessionId: input.sessionId ?? null,
        kind: 'task.verification_blocked',
        payload: {
          taskId: current.taskId,
          errorCode: 'verification_required',
          reason: 'Cannot downgrade requiresVerification from true to false',
        },
        nowMs: now,
      })
      return {
        updated: false,
        task: current,
        errorCode: 'verification_required',
        reason: 'Cannot downgrade requiresVerification from true to false',
      }
    }
    if (
      current
      && (input.status === 'claimed' || input.status === 'ready_for_verification' || input.status === 'done')
      && current.dependsOn.length > 0
    ) {
      for (const depId of current.dependsOn) {
        const dep = this.core.store.getTask(depId)
        if (!dep || dep.status !== 'done') {
          const reason = `Task '${current.taskId}' cannot transition to '${input.status}' with unmet dependency '${depId}' (status='${dep?.status ?? 'missing'}')`
          this.core.emitAndRecordEvent({
            runId: input.runId,
            sessionId: input.sessionId ?? null,
            kind: 'task.verification_blocked',
            payload: { taskId: current.taskId, errorCode: 'verification_required', reason, dependencyTaskId: depId },
            nowMs: now,
          })
          return { updated: false, task: current, errorCode: 'verification_required', reason }
        }
        if (dep.requiresVerification && !isReceiptIndependentAndPassing(dep)) {
          const reason = `Upstream dependency '${depId}' lacks an independent passing VerificationReceipt`
          this.core.emitAndRecordEvent({
            runId: input.runId,
            sessionId: input.sessionId ?? null,
            kind: 'task.verification_blocked',
            payload: { taskId: current.taskId, errorCode: 'verification_required', reason, dependencyTaskId: depId },
            nowMs: now,
          })
          return { updated: false, task: current, errorCode: 'verification_required', reason }
        }
      }
    }
    if (input.status === 'ready_for_verification' && current && current.status !== 'claimed') {
      const reason = `Task '${current.taskId}' must be claimed before ready_for_verification (got '${current.status}')`
      this.core.emitAndRecordEvent({
        runId: input.runId,
        sessionId: input.sessionId ?? null,
        kind: 'task.verification_blocked',
        payload: { taskId: current.taskId, errorCode: 'verification_required', reason },
        nowMs: now,
      })
      return { updated: false, task: current, errorCode: 'verification_required', reason }
    }
    if (input.status === 'done' && current) {
      const effectiveRequiresVerification = current.requiresVerification || input.requiresVerification === true
      const effectiveReceipt = input.verificationReceipt !== undefined ? input.verificationReceipt : current.verificationReceipt
      if (effectiveRequiresVerification && current.status !== 'ready_for_verification') {
        const reason = `Verified task '${current.taskId}' must transition claimed -> ready_for_verification -> done (current='${current.status}')`
        this.core.emitAndRecordEvent({
          runId: input.runId,
          sessionId: input.sessionId ?? null,
          kind: 'task.verification_blocked',
          payload: { taskId: current.taskId, errorCode: 'verification_required', reason },
          nowMs: now,
        })
        return { updated: false, task: current, errorCode: 'verification_required', reason }
      }
      if (effectiveRequiresVerification || effectiveReceipt !== null) {
        const check = validateTaskVerificationGrounding({
          requiresVerification: effectiveRequiresVerification,
          verificationReceipt: effectiveReceipt,
          claimedBySessionId: input.claimedBySessionId !== undefined ? input.claimedBySessionId : current.claimedBySessionId,
          callerSessionId: input.sessionId ?? null,
          resultSummary: input.resultSummary !== undefined ? input.resultSummary : current.resultSummary,
        })
        if (!check.ok) {
          this.core.emitAndRecordEvent({
            runId: input.runId,
            sessionId: input.sessionId ?? null,
            kind: 'task.verification_blocked',
            payload: {
              taskId: current.taskId,
              errorCode: check.errorCode,
              reason: check.reason,
              claimedBySessionId: current.claimedBySessionId,
              verifierSessionId: effectiveReceipt?.verifierSessionId ?? null,
            },
            nowMs: now,
          })
          return {
            updated: false,
            task: current,
            errorCode: check.errorCode,
            reason: check.reason ?? check.errorCode,
          }
        }
        const receiptVerifierId = effectiveReceipt?.verifierSessionId?.trim() || ''
        if (receiptVerifierId && current.dependsOn.length > 0 && (effectiveRequiresVerification || current.requiredRole === 'verifier')) {
          for (const depId of current.dependsOn) {
            const dep = this.core.store.getTask(depId)
            if (dep?.claimedBySessionId && dep.claimedBySessionId.trim() === receiptVerifierId) {
              const reason = `Independent verifier required (verifierSessionId='${receiptVerifierId}' matches upstream generator '${dep.taskId}' claimedBySessionId)`
              this.core.emitAndRecordEvent({
                runId: input.runId,
                sessionId: input.sessionId ?? receiptVerifierId,
                kind: 'task.verification_blocked',
                payload: {
                  taskId: current.taskId,
                  errorCode: 'verification_failed_ungrounded',
                  reason,
                  dependencyTaskId: dep.taskId,
                },
                nowMs: now,
              })
              return {
                updated: false,
                task: current,
                errorCode: 'verification_failed_ungrounded',
                reason,
              }
            }
          }
        }
      }
    }
    const res = this.core.store.updateTask({
      taskId: input.taskId,
      expectedVersion: input.expectedVersion,
      status: input.status,
      resultSummary: input.resultSummary,
      claimedBySessionId: input.claimedBySessionId,
      requiresVerification: input.requiresVerification,
      verificationReceipt: input.verificationReceipt,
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

  verifyTask(input: {
    runId: string
    taskId: string
    verifierSessionId: string
    verifierRole?: string
    decision: 'approve' | 'reject'
    evidence: string
    evidenceRefs?: readonly string[]
    groundingScore?: number
    rejectionReason?: string
    expectedVersion?: number
  }): UpdateTaskWithVerificationResult {
    const now = this.core.nowMs()
    const current = this.core.store.getTask(input.taskId)
    if (!current) {
      return { updated: false, task: null, reason: 'task_not_found' }
    }
    if (current.status !== 'ready_for_verification') {
      const reason = `Task '${current.taskId}' must be in ready_for_verification state (got '${current.status}')`
      this.core.emitAndRecordEvent({
        runId: input.runId,
        sessionId: input.verifierSessionId,
        kind: 'task.verification_blocked',
        payload: { taskId: current.taskId, errorCode: 'verification_required', reason },
        nowMs: now,
      })
      return { updated: false, task: current, errorCode: 'verification_required', reason }
    }
    const verifierId = input.verifierSessionId.trim()
    if (isSessionBlockedByUnmetFinishContract(this.core, verifierId)) {
      const reason = `Verifier session '${verifierId}' must satisfy its finish(outputSchema) contract before issuing a VerificationReceipt`
      return { updated: false, task: current, errorCode: 'verification_required', reason }
    }
    const claimedBy = current.claimedBySessionId?.trim() || ''
    if (!claimedBy) {
      const reason = `Independent verifier check requires non-empty claimedBySessionId on task '${current.taskId}'`
      this.core.emitAndRecordEvent({
        runId: input.runId,
        sessionId: verifierId || null,
        kind: 'task.verification_blocked',
        payload: { taskId: current.taskId, errorCode: 'verification_failed_ungrounded', reason },
        nowMs: now,
      })
      return { updated: false, task: current, errorCode: 'verification_failed_ungrounded', reason }
    }
    if (!verifierId || verifierId === claimedBy) {
      const reason = `Independent verifier required (verifierSessionId='${verifierId}' matches claimedBySessionId)`
      this.core.emitAndRecordEvent({
        runId: input.runId,
        sessionId: verifierId || null,
        kind: 'task.verification_blocked',
        payload: { taskId: current.taskId, errorCode: 'verification_failed_ungrounded', reason },
        nowMs: now,
      })
      return { updated: false, task: current, errorCode: 'verification_failed_ungrounded', reason }
    }
    if (current.dependsOn.length > 0 && (current.requiresVerification || current.requiredRole === 'verifier')) {
      for (const depId of current.dependsOn) {
        const dep = this.core.store.getTask(depId)
        if (dep?.claimedBySessionId && dep.claimedBySessionId.trim() === verifierId) {
          const reason = `Independent verifier required (verifierSessionId='${verifierId}' matches upstream generator '${dep.taskId}' claimedBySessionId)`
          this.core.emitAndRecordEvent({
            runId: input.runId,
            sessionId: verifierId,
            kind: 'task.verification_blocked',
            payload: { taskId: current.taskId, errorCode: 'verification_failed_ungrounded', reason, dependencyTaskId: dep.taskId },
            nowMs: now,
          })
          return { updated: false, task: current, errorCode: 'verification_failed_ungrounded', reason }
        }
      }
    }
    const cleanEvidence = input.evidence.trim()
    if (!cleanEvidence) {
      const reason = 'Non-empty evidence string is required for task verification'
      return { updated: false, task: current, errorCode: 'verification_failed_ungrounded', reason }
    }
    const rejReason = input.rejectionReason?.trim() || cleanEvidence
    const evidenceRefs = (input.evidenceRefs && input.evidenceRefs.length > 0 ? [...input.evidenceRefs] : [cleanEvidence]).filter(Boolean)
    const receipt: ApiVerificationReceipt = {
      receiptId: `ver_${randomUUID().slice(0, 12)}`,
      verifierSessionId: verifierId,
      verifierRole: input.verifierRole?.trim() || 'verifier',
      passed: input.decision === 'approve',
      groundingScore: input.groundingScore ?? (input.decision === 'approve' ? 1 : 0),
      evidenceRefs,
      reason: input.decision === 'reject' ? rejReason : cleanEvidence,
      verifiedAt: now,
    }
    if (input.decision === 'approve') {
      return this.updateTask({
        runId: input.runId,
        taskId: input.taskId,
        sessionId: verifierId,
        expectedVersion: input.expectedVersion ?? current.version,
        status: 'done',
        verificationReceipt: receipt,
      })
    }
    const rejectionNote = `[rejected by ${verifierId}]: ${rejReason}`
    const nextSummary = current.resultSummary ? `${current.resultSummary}\n${rejectionNote}` : rejectionNote
    const rejected = this.updateTask({
      runId: input.runId,
      taskId: input.taskId,
      sessionId: verifierId,
      expectedVersion: input.expectedVersion ?? current.version,
      status: 'claimed',
      claimedBySessionId: current.claimedBySessionId,
      resultSummary: nextSummary,
      verificationReceipt: receipt,
    })
    if (rejected.updated && rejected.task && current.claimedBySessionId) {
      this.mailbox.postBoard({
        runId: input.runId,
        fromSessionId: verifierId,
        toSessionId: current.claimedBySessionId,
        topic: 'verification_rejected',
        body: `Task '${current.taskId}' verification rejected: ${rejReason}`,
      })
      this.mailbox.enqueueWakeup({
        targetSessionId: current.claimedBySessionId,
        sourceSessionId: verifierId,
        priority: 4,
        kind: 'verification_rejected',
        payload: { taskId: current.taskId, rejectionReason: rejReason, evidence: cleanEvidence },
        dedupeKey: `task_reject:${current.taskId}:${rejected.task.version}`,
      })
    }
    return rejected
  }

  runAutonomousVerification(input: AutonomousVerificationInput): Promise<AutonomousVerificationResult> {
    return executeAutonomousDagVerification(
      { core: this.core, scheduler: this, spawner: this.spawner, runner: this.runner },
      input,
    )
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

      const canExecute = (sess: { runtimeId: string }): boolean =>
        (extractCanonicalRuntimeId(sess.runtimeId) === 'internal' &&
          !isExternalCliRuntime(sess.runtimeId) &&
          Boolean(this.core.modelPort)) ||
        Boolean(this.core.resolveRuntimeAdapter(sess.runtimeId))

      const buildTaskPrompt = (t: SharedTask): string =>
        `Execute unlocked task "${t.title}" (taskId: ${t.taskId}).${t.description ? `\n\nDescription:\n${t.description}` : ''}\n\nUpstream task completed: "${completedTask.title}" (${completedTask.taskId})${completedTask.resultSummary ? ` — ${completedTask.resultSummary}` : ''}`

      // 1. Check if a session was specifically deferred for this task via spawn(mode: 'tasks')
      const deferredMarker = `[deferred_task:${unlocked.taskId}]`
      const deferredSession = runSessions.find(
        (s) =>
          s.state === 'waiting' &&
          !this.core.executions.has(s.sessionId) &&
          (this.core.deferredTaskBySession.get(s.sessionId) === unlocked.taskId ||
            (typeof s.summary === 'string' && s.summary.includes(deferredMarker))),
      )

      if (deferredSession && this.runner && canExecute(deferredSession)) {
        const claimed = this.claimTask({
          runId,
          taskId: unlocked.taskId,
          sessionId: deferredSession.sessionId,
          expectedVersion: unlocked.version,
        })
        if (claimed.claimed) {
          this.core.deferredTaskBySession.delete(deferredSession.sessionId)
          const cleanSummary = deferredSession.summary
            ? deferredSession.summary.replace(deferredMarker, '').trim()
            : `Assigned task: ${unlocked.title}`
          this.core.store.updateSession(
            deferredSession.sessionId,
            { summary: cleanSummary || `Assigned task: ${unlocked.title}` },
            this.core.nowMs(),
          )
          const runner = this.runner
          const prompt = buildTaskPrompt(unlocked)
          queueMicrotask(() => {
            void runner.launchSession(deferredSession.sessionId, { prompt }).catch(() => {})
          })
          continue
        }
      }

      // 2. Check for an available waiting role-matched worker or auto-spawn an enabled matching AgentSpec
      const roleTarget = unlocked.requiredRole
        ? runSessions.find(
            (s) =>
              s.role === unlocked.requiredRole &&
              s.state === 'waiting' &&
              s.kind !== 'chief' &&
              s.sessionId !== sourceSessionId &&
              !this.core.deferredTaskBySession.has(s.sessionId) &&
              !(typeof s.summary === 'string' && s.summary.includes('[deferred_task:')) &&
              !this.core.executions.has(s.sessionId),
          )
        : undefined

      if (roleTarget && this.runner && canExecute(roleTarget)) {
        const claimed = this.claimTask({
          runId,
          taskId: unlocked.taskId,
          sessionId: roleTarget.sessionId,
          expectedVersion: unlocked.version,
        })
        if (claimed.claimed) {
          const runner = this.runner
          const prompt = buildTaskPrompt(unlocked)
          queueMicrotask(() => {
            void runner.launchSession(roleTarget.sessionId, { prompt }).catch(() => {})
          })
          continue
        }
      }

      if (!roleTarget && unlocked.requiredRole && this.spawner && this.runner && rootCoord) {
        const matchingSpec = this.core.store
          .listAgentSpecs(undefined, { includeDisabled: false })
          .find((s) => s.specId === unlocked.requiredRole || s.role === unlocked.requiredRole)
        if (matchingSpec) {
          const spawner = this.spawner
          const runner = this.runner
          const prompt = buildTaskPrompt(unlocked)
          const role = unlocked.requiredRole
          queueMicrotask(() => {
            void (async () => {
              try {
                const latestTask = this.core.store.getTask(unlocked.taskId)
                if (!latestTask || latestTask.status !== 'open') return
                const spawned = await spawner.spawn({
                  runId,
                  parentSessionId: rootCoord.sessionId,
                  kind: 'worker',
                  agentSpecId: matchingSpec.specId,
                  role,
                  mode: 'single',
                  summary: `Auto-spawned for unlocked task: ${unlocked.title}`,
                })
                const spawnedSession = spawned.sessions[0]
                if (spawnedSession && canExecute(spawnedSession)) {
                  const claimed = this.claimTask({
                    runId,
                    taskId: unlocked.taskId,
                    sessionId: spawnedSession.sessionId,
                    expectedVersion: unlocked.version,
                  })
                  if (claimed.claimed) {
                    await runner.launchSession(spawnedSession.sessionId, { prompt })
                  }
                }
              } catch {
                // Best-effort auto-spawn
              }
            })()
          })
          continue
        }
      }

      const fallbackRoleTarget = unlocked.requiredRole
        ? runSessions.find((s) => s.role === unlocked.requiredRole && s.state === 'waiting' && s.sessionId !== sourceSessionId)
        : undefined
      const wakeTarget = fallbackRoleTarget ?? rootCoord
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
