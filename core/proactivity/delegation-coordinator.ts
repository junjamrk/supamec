import {
  DelegationStore,
  type DelegationLifecycleState,
  type DelegationRecord,
  type ExternalVerificationReceipt,
  type FencedMutationResult,
} from '../storage/delegation-store.ts'
import type { EventMailboxStore } from '../storage/event-mailbox.ts'
import {
  executeHarnessDelegationFlow,
  executeRoutineDelegationFlow,
  recoverRetryableDelegationsFlow,
  type DelegationRuntimeDeps,
  type ExecuteHarnessDelegationInput,
  type HarnessDelegationReplayDescriptor,
  type HarnessExecutionPort,
  type RoutineDelegationOutcome,
  type RoutineDelegationTriggerOptions,
} from './delegation-execution.ts'
import {
  resolveCrossSourceLoopsFlow,
  type ResolveCrossSourceLoopsInput,
} from './delegation-loop-matchers.ts'
import type { RoutineRecord } from './routines.ts'
import type { UnifiedLoopLedger } from './unified-loops.ts'

export {
  DelegationStore,
  type DelegationLifecycleState,
  type DelegationRecord,
  type DelegationRuntimeDeps,
  type ExecuteHarnessDelegationInput,
  type ExternalVerificationReceipt,
  type FencedMutationResult,
  type HarnessDelegationReplayDescriptor,
  type HarnessExecutionPort,
  type ResolveCrossSourceLoopsInput,
  type RoutineDelegationOutcome,
  type RoutineDelegationTriggerOptions,
}

export interface DelegationCoordinatorOptions {
  delegations: DelegationStore
  openLoops: UnifiedLoopLedger
  mailbox?: EventMailboxStore
  nowMs?: () => number
  runtimeDeps?: DelegationRuntimeDeps
  onCancelRun?: (runId: string | null, sessionId: string | null) => Promise<void> | void
  onRevokeSessionTokens?: (target: { sessionId: string | null; runId: string | null }) => Promise<void> | void
}

export interface DispatchExecutionOutput {
  runId?: string
  sessionId?: string
  artifactRef?: string | null
  externalReceipt?: ExternalVerificationReceipt | null
  requireExternalReceipt?: boolean
  entityKeys?: readonly string[]
  correlationTokens?: readonly string[]
}

export interface DispatchDelegationInput {
  owner: string
  triggerId: string
  sourceId: string
  logicalEventKey: string
  sourceRevision?: string
  agentSpecId?: string | null
  agentSpecRevision?: number | null
  artifactRef?: string | null
  completionCriteria?: Record<string, unknown>
  mailboxId?: string | null
  swallowError?: boolean
  nowMs?: number
  execute: (claim: DelegationRecord, action: 'claimed' | 'retried') => Promise<DispatchExecutionOutput | void>
}

export interface DispatchDelegationResult {
  deduplicated: boolean
  action: 'claimed' | 'retried' | 'attached_existing'
  delegation: DelegationRecord
  supersededIds: string[]
  resolvedLoopIds: string[]
  fenced?: Extract<FencedMutationResult, { ok: false }>
  error?: string
}

export interface CompleteDelegationInput {
  delegationId: string
  leaseEpoch?: number
  artifactRef?: string | null
  externalReceipt?: ExternalVerificationReceipt | null
  requireExternalReceipt?: boolean
  unknownReason?: string
  mailboxId?: string | null
  entityKeys?: readonly string[]
  correlationTokens?: readonly string[]
  nowMs?: number
}

export type CompleteDelegationResult =
  | { ok: true; record: DelegationRecord; resolvedLoopIds: string[] }
  | {
      ok: false
      status: 404 | 409
      reason: 'not_found' | 'stale_lease' | 'cancelled' | 'superseded' | 'missing_receipt_proof'
      record: DelegationRecord | null
      resolvedLoopIds: string[]
    }

export interface CancelDelegationOptions {
  reason?: string
  nowMs?: number
  onCancelRun?: (runId: string | null, sessionId: string | null) => Promise<void> | void
  onRevokeSessionTokens?: (target: { sessionId: string | null; runId: string | null }) => Promise<void> | void
}

export interface CancelDelegationResult {
  ok: boolean
  record: DelegationRecord | null
  runCancelled: boolean
  tokensRevoked: boolean
}

export interface ReconcileSessionOutcomeInput {
  delegationId?: string
  runId?: string | null
  sessionId?: string | null
  leaseEpoch?: number
  sessionState: string
  runState?: string | null
  blockedReason?: string | null
  requireExternalReceipt?: boolean
  mailboxId?: string | null
  nowMs?: number
}

export class DelegationCoordinator {
  private readonly delegations: DelegationStore
  private readonly openLoops: UnifiedLoopLedger
  private readonly mailbox?: EventMailboxStore
  private readonly nowMs: () => number
  private runtimeDeps?: DelegationRuntimeDeps
  private readonly onCancelRun?: (runId: string | null, sessionId: string | null) => Promise<void> | void
  private readonly onRevokeSessionTokens?: (target: { sessionId: string | null; runId: string | null }) => Promise<void> | void

  constructor(opts: DelegationCoordinatorOptions) {
    this.delegations = opts.delegations
    this.openLoops = opts.openLoops
    this.mailbox = opts.mailbox
    this.nowMs = opts.nowMs ?? (() => Date.now())
    this.runtimeDeps = opts.runtimeDeps
    this.onCancelRun = opts.onCancelRun
    this.onRevokeSessionTokens = opts.onRevokeSessionTokens
  }

  bindRuntimeDeps(deps: DelegationRuntimeDeps): void {
    this.runtimeDeps = { ...this.runtimeDeps, ...deps }
  }

  async dispatch(input: DispatchDelegationInput): Promise<DispatchDelegationResult> {
    const now = input.nowMs ?? this.nowMs()
    const outcome = this.delegations.claimOrAttach({
      owner: input.owner, triggerId: input.triggerId, sourceId: input.sourceId,
      logicalEventKey: input.logicalEventKey, sourceRevision: input.sourceRevision,
      agentSpecId: input.agentSpecId, agentSpecRevision: input.agentSpecRevision,
      artifactRef: input.artifactRef, completionCriteria: input.completionCriteria, nowMs: now,
    })

    if (outcome.action === 'attached_existing') {
      if (this.mailbox && input.mailboxId) {
        const mb = this.mailbox.getById(input.mailboxId)
        if (mb && mb.delegationId === null) {
          this.mailbox.transitionStatus(input.mailboxId, {
            status: mb.status === 'ingested' ? 'delegated' : mb.status,
            delegationId: outcome.record.delegationId, nowMs: now,
          })
        }
      }
      return {
        deduplicated: true, action: outcome.action, delegation: outcome.record,
        supersededIds: outcome.supersededIds, resolvedLoopIds: [],
      }
    }

    if (this.mailbox && input.mailboxId) {
      this.mailbox.transitionStatus(input.mailboxId, {
        status: 'delegated', delegationId: outcome.record.delegationId,
        incrementAttempt: true, lastError: null, nowMs: now,
      })
    }

    let execOutput: DispatchExecutionOutput | void
    try {
      execOutput = await input.execute(outcome.record, outcome.action)
    } catch (err) {
      const failNow = input.nowMs ?? this.nowMs()
      const message = err instanceof Error ? err.message : String(err)
      const failed = this.delegations.markRetryableFailed(outcome.record.delegationId, {
        error: message, leaseEpoch: outcome.record.leaseEpoch, nowMs: failNow,
      })
      if (this.mailbox && input.mailboxId) {
        this.mailbox.transitionStatus(input.mailboxId, {
          status: 'failed', delegationId: outcome.record.delegationId, lastError: message, nowMs: failNow,
        })
      }
      if (input.swallowError) {
        return {
          deduplicated: false, action: outcome.action,
          delegation: failed.record ?? this.delegations.getById(outcome.record.delegationId) ?? outcome.record,
          supersededIds: outcome.supersededIds, resolvedLoopIds: [], error: message,
          ...(!failed.ok ? { fenced: failed } : {}),
        }
      }
      throw err
    }

    const afterExecNow = input.nowMs ?? this.nowMs()
    let current = outcome.record
    if (execOutput && (execOutput.runId !== undefined || execOutput.sessionId !== undefined || execOutput.artifactRef !== undefined)) {
      const bound = this.delegations.bindExecution(outcome.record.delegationId, {
        runId: execOutput.runId, sessionId: execOutput.sessionId, artifactRef: execOutput.artifactRef,
        leaseEpoch: outcome.record.leaseEpoch, nowMs: afterExecNow,
      })
      if (!bound.ok) {
        return {
          deduplicated: false, action: outcome.action, delegation: bound.record ?? current,
          supersededIds: outcome.supersededIds, resolvedLoopIds: [], fenced: bound,
        }
      }
      current = bound.record
    }

    if (execOutput && (execOutput.externalReceipt !== undefined || execOutput.requireExternalReceipt !== undefined)) {
      const completed = this.completeExecution({
        delegationId: outcome.record.delegationId, leaseEpoch: outcome.record.leaseEpoch,
        artifactRef: execOutput.artifactRef ?? input.artifactRef ?? current.artifactRef,
        externalReceipt: execOutput.externalReceipt, requireExternalReceipt: execOutput.requireExternalReceipt,
        mailboxId: input.mailboxId, entityKeys: execOutput.entityKeys,
        correlationTokens: execOutput.correlationTokens, nowMs: afterExecNow,
      })
      return {
        deduplicated: false, action: outcome.action, delegation: completed.record ?? current,
        supersededIds: outcome.supersededIds, resolvedLoopIds: completed.resolvedLoopIds,
        ...(!completed.ok ? { fenced: { ok: false, status: completed.status, reason: completed.reason, record: completed.record } } : {}),
      }
    }

    return {
      deduplicated: false, action: outcome.action, delegation: current,
      supersededIds: outcome.supersededIds, resolvedLoopIds: [],
    }
  }

  executeHarnessDelegation(
    input: ExecuteHarnessDelegationInput & { harness?: HarnessExecutionPort },
  ): Promise<DispatchDelegationResult> {
    const harness = input.harness ?? this.runtimeDeps?.getHarness?.()
    if (!harness) {
      throw new Error('Harness runtime is not configured on DelegationCoordinator')
    }
    return executeHarnessDelegationFlow({
      coordinator: this,
      delegations: this.delegations,
      harness,
      input,
      nowMs: this.nowMs,
      onError: this.runtimeDeps?.onError,
    })
  }

  executeRoutineDelegation(
    routine: RoutineRecord,
    triggerOpts?: RoutineDelegationTriggerOptions,
  ): Promise<RoutineDelegationOutcome> {
    return executeRoutineDelegationFlow({
      coordinator: this,
      delegations: this.delegations,
      openLoops: this.openLoops,
      mailbox: this.mailbox,
      runtimeDeps: this.runtimeDeps,
      routine,
      triggerOpts,
      nowMs: this.nowMs,
    })
  }

  recoverRetryableDelegations(owner: string, opts?: { nowMs?: number }): Promise<DelegationRecord[]> {
    return recoverRetryableDelegationsFlow({
      coordinator: this,
      delegations: this.delegations,
      runtimeDeps: this.runtimeDeps,
      owner,
      nowMs: this.nowMs,
      atMs: opts?.nowMs,
    })
  }

  completeExecution(input: CompleteDelegationInput): CompleteDelegationResult {
    const now = input.nowMs ?? this.nowMs()
    const finished = this.delegations.markExecutionFinished(input.delegationId, {
      leaseEpoch: input.leaseEpoch, artifactRef: input.artifactRef, nowMs: now,
    })
    if (!finished.ok) {
      return { ok: false, status: finished.status, reason: finished.reason, record: finished.record, resolvedLoopIds: [] }
    }

    if (input.externalReceipt) {
      const effectiveRef = input.artifactRef ?? input.externalReceipt.artifactRef ?? finished.record.artifactRef
      const verified = this.delegations.markReceiptVerified(input.delegationId, {
        receipt: input.externalReceipt, leaseEpoch: input.leaseEpoch, artifactRef: effectiveRef, nowMs: now,
      })
      if (!verified.ok) {
        let latestRecord = verified.record
        if (verified.reason === 'missing_receipt_proof' && input.requireExternalReceipt !== false) {
          const fallback = this.delegations.markOutcomeUnknown(input.delegationId, {
            leaseEpoch: input.leaseEpoch, reason: 'Execution finished with rejected or unverified receipt proof', nowMs: now,
          })
          if (fallback.ok) latestRecord = fallback.record
        }
        return { ok: false, status: verified.status, reason: verified.reason, record: latestRecord, resolvedLoopIds: [] }
      }
      const resolvedLoopIds = this.resolveCrossSourceLoops({
        owner: verified.record.owner, artifactRef: verified.record.artifactRef ?? effectiveRef,
        receipt: input.externalReceipt, entityKeys: input.entityKeys,
        correlationTokens: input.correlationTokens, nowMs: now,
      })
      this.markLinkedMailboxesCompleted(verified.record, input.mailboxId, now)
      return { ok: true, record: verified.record, resolvedLoopIds }
    }

    if (input.requireExternalReceipt !== false) {
      const unknown = this.delegations.markOutcomeUnknown(input.delegationId, {
        leaseEpoch: input.leaseEpoch,
        reason: input.unknownReason ?? 'Execution finished without independent external receipt',
        nowMs: now,
      })
      if (!unknown.ok) {
        return { ok: false, status: unknown.status, reason: unknown.reason, record: unknown.record, resolvedLoopIds: [] }
      }
      return { ok: true, record: unknown.record, resolvedLoopIds: [] }
    }

    this.markLinkedMailboxesCompleted(finished.record, input.mailboxId, now)
    return { ok: true, record: finished.record, resolvedLoopIds: [] }
  }

  reconcileSessionOutcome(input: ReconcileSessionOutcomeInput): DelegationRecord | null {
    const now = input.nowMs ?? this.nowMs()
    const rec = input.delegationId
      ? this.delegations.getById(input.delegationId)
      : input.runId
        ? this.delegations.getByRunId(input.runId)
        : null
    if (!rec) return null
    if (input.sessionId && rec.sessionId && rec.sessionId !== input.sessionId) return rec
    if (rec.lifecycleState !== 'dispatched') return rec

    if (input.sessionState === 'running' && input.runState !== 'stopped' && input.runState !== 'cancelled') {
      return rec
    }

    const isLaunchFailure = input.blockedReason === 'launch_failed'
    const reasonText = (input.blockedReason ?? '').trim()
    const isExplicitCancellation =
      !isLaunchFailure
      && (
        input.sessionState === 'killed'
        || input.runState === 'cancelled'
        || (
          (input.sessionState === 'stopped' || input.runState === 'stopped')
          && /\b(?:cancel|cancelled|canceled|killed|owner_|stopped\s+by\s+(?:owner|chief|user)|stopped\s+via\s+harness_control|delegation_cancelled)\b/iu.test(reasonText)
        )
      )
    if (isExplicitCancellation) {
      return this.delegations.cancelAndFence(rec.delegationId, {
        reason: reasonText || 'Worker session stopped',
        nowMs: now,
      })
    }

    const isShutdownOrInterruption =
      !isLaunchFailure
      && (
        input.sessionState === 'stopped'
        || input.runState === 'stopped'
        || input.sessionState === 'interrupted'
      )
    if (isShutdownOrInterruption) {
      const errorMsg =
        /\b(?:shutdown|interrupted|crash|restart)\b/iu.test(reasonText)
          ? (/\bengine\s+shutdown\b/iu.test(reasonText) ? 'Interrupted by engine shutdown' : reasonText)
          : 'Interrupted by engine shutdown'
      const failed = this.delegations.markRetryableFailed(rec.delegationId, {
        error: errorMsg,
        leaseEpoch: input.leaseEpoch ?? rec.leaseEpoch,
        nowMs: now,
      })
      this.markLinkedMailboxesFailed(rec, input.mailboxId, errorMsg, now)
      return failed.record ?? this.delegations.getById(rec.delegationId)
    }

    if (
      isLaunchFailure
      || input.sessionState === 'failed'
      || (input.sessionState === 'blocked' && input.blockedReason !== 'policy_approval_required')
    ) {
      const errorMsg = input.blockedReason || 'Worker execution failed'
      const failed = this.delegations.markRetryableFailed(rec.delegationId, {
        error: errorMsg,
        leaseEpoch: input.leaseEpoch ?? rec.leaseEpoch,
        nowMs: now,
      })
      this.markLinkedMailboxesFailed(rec, input.mailboxId, errorMsg, now)
      return failed.record ?? this.delegations.getById(rec.delegationId)
    }

    if (input.sessionState === 'waiting' || input.sessionState === 'idle' || input.sessionState === 'completed') {
      const reqExt = input.requireExternalReceipt ?? Boolean(rec.completionCriteria?.requireExternalReceipt)
      const done = this.completeExecution({
        delegationId: rec.delegationId,
        leaseEpoch: input.leaseEpoch ?? rec.leaseEpoch,
        requireExternalReceipt: reqExt,
        mailboxId: input.mailboxId,
        nowMs: now,
      })
      return done.record ?? this.delegations.getById(rec.delegationId)
    }

    return rec
  }

  async cancelDelegation(delegationId: string, opts: CancelDelegationOptions = {}): Promise<CancelDelegationResult> {
    const now = opts.nowMs ?? this.nowMs()
    const record = this.delegations.cancelAndFence(delegationId, { reason: opts.reason, nowMs: now })
    if (!record) return { ok: false, record: null, runCancelled: false, tokensRevoked: false }
    const cancelRun = opts.onCancelRun ?? this.onCancelRun
    const revokeTokens = opts.onRevokeSessionTokens ?? this.onRevokeSessionTokens
    if (revokeTokens) await revokeTokens({ sessionId: record.sessionId, runId: record.runId })
    if (cancelRun) await cancelRun(record.runId, record.sessionId)
    return { ok: true, record, runCancelled: Boolean(cancelRun), tokensRevoked: Boolean(revokeTokens) }
  }

  invalidateStaleRevisions(owner: string, logicalEventKey: string, newSourceRevision: string, nowMs = this.nowMs()): DelegationRecord[] {
    return this.delegations.invalidateBySourceRevision(owner, logicalEventKey, newSourceRevision, nowMs)
  }

  resolveCrossSourceLoops(input: ResolveCrossSourceLoopsInput): string[] {
    return resolveCrossSourceLoopsFlow(this.openLoops, input, input.nowMs ?? this.nowMs())
  }

  private markLinkedMailboxesFailed(
    record: DelegationRecord,
    mailboxId: string | null | undefined,
    errorMsg: string,
    nowMs: number,
  ): void {
    if (!this.mailbox) return
    if (mailboxId) {
      this.mailbox.transitionStatus(mailboxId, {
        status: 'failed',
        delegationId: record.delegationId,
        lastError: errorMsg,
        nowMs,
      })
      return
    }
    for (const item of this.mailbox.listByOwner(record.owner, { status: 'delegated' })) {
      if (item.delegationId === record.delegationId) {
        this.mailbox.transitionStatus(item.mailboxId, {
          status: 'failed',
          delegationId: record.delegationId,
          lastError: errorMsg,
          nowMs,
        })
      }
    }
  }

  private markLinkedMailboxesCompleted(record: DelegationRecord, mailboxId: string | null | undefined, nowMs: number): void {
    if (!this.mailbox) return
    if (mailboxId) {
      this.mailbox.transitionStatus(mailboxId, { status: 'completed', delegationId: record.delegationId, lastError: null, nowMs })
      return
    }
    for (const status of ['delegated', 'failed'] as const) {
      for (const item of this.mailbox.listByOwner(record.owner, { status })) {
        if (item.delegationId === record.delegationId) {
          this.mailbox.transitionStatus(item.mailboxId, { status: 'completed', delegationId: record.delegationId, lastError: null, nowMs })
        }
      }
    }
  }
}
