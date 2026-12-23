import {
  isExternalCliRuntime,
  isSensitivityPermitted,
  resolveProviderSensitivityCeiling,
  sensitivityFromTaintTags,
  type HarnessSession,
  type ProviderCeiling,
} from '../schema.ts'
import {
  HarnessPolicyError,
  type HarnessCoreState,
  type LaunchSessionInput,
  type PendingPolicyApproval,
} from '../types.ts'
import { isMcpApproval } from '../store/approvals.ts'
import { emitLearningSignal } from './shared.ts'

// The event loop can run the decision handler before an overdue timeout callback.
function expireApprovals(core: HarnessCoreState): void {
  for (const waiter of core.approvalWaiters.values()) {
    if (waiter.expired?.()) waiter.settle('cancelled')
  }
}

export async function resolvePendingApprovalOp(
  core: HarnessCoreState,
  sessionId: string,
  opts: { approved: boolean; approvalId?: string; reason?: string; resumeAfterApprove?: boolean },
  relaunchSession: (sessionId: string, input: LaunchSessionInput) => Promise<HarnessSession>,
): Promise<HarnessSession> {
  const now = core.nowMs()
  const session = core.store.getSession(sessionId)
  if (!session) {
    throw new HarnessPolicyError('not_found', 'I4', `Session not found: ${sessionId}`)
  }
  expireApprovals(core)
  const pending = opts.approvalId
    ? core.store.approvals.get(opts.approvalId)
    : core.store.approvals.listPending({ sessionId }).at(-1) ?? null
  if (!pending || pending.status !== 'pending') {
    throw new HarnessPolicyError('not_found', 'I4', `No pending policy approval for session '${sessionId}'`)
  }
  if (pending.sessionId !== sessionId) {
    throw new HarnessPolicyError('invalid_state', 'I4', `Approval id mismatch for session '${sessionId}'`)
  }
  const waiter = core.approvalWaiters.get(pending.approvalId)
  if (isMcpApproval(pending.approvalId) && (!waiter || session.state !== 'blocked' ||
      session.blockedReason !== 'policy_approval_required' || session.abortIntent)) {
    core.store.approvals.decide(pending.approvalId, 'cancelled', now, 'request_closed')
    waiter?.settle('cancelled')
    throw new HarnessPolicyError('invalid_state', 'I4', 'MCP request is no longer active')
  }
  if (!core.store.approvals.decide(pending.approvalId, opts.approved ? 'approved' : 'rejected', now, opts.reason)) {
    throw new HarnessPolicyError('invalid_state', 'I4', `Approval '${pending.approvalId}' was already settled`)
  }

  const resolvedPayload = { approvalId: pending.approvalId, toolName: pending.toolName, approved: opts.approved, ...(opts.reason ? { reason: opts.reason } : {}) }
  if (!opts.approved) emitApprovalRejectedSignal(core, session, pending, opts.reason)

  if (waiter) {
    if (opts.approved && !isMcpApproval(pending.approvalId)) core.store.approvals.markConsumed(pending.approvalId, now)
    waiter.settle(opts.approved ? 'approved' : 'rejected')
    const running = core.store.approvals.listPending({ sessionId }).length
      ? session : core.store.updateSession(sessionId, { state: 'running', blockedReason: null }, now)!
    core.emitAndRecordEvent({
      runId: session.runId, sessionId, kind: 'approval.resolved', taintTags: running.taintTags, payload: resolvedPayload, nowMs: now,
      canonicalSse: { event: 'session.state', payload: { state: running.state, blockedReason: running.blockedReason } },
    })
    return running
  }

  if (!opts.approved) {
    const updated = core.store.updateSession(
      sessionId,
      { state: 'blocked', blockedReason: opts.reason ?? `policy_approval_rejected:${pending.toolName}` },
      now,
    )!
    core.emitAndRecordEvent({
      runId: session.runId, sessionId, kind: 'approval.resolved', taintTags: updated.taintTags, payload: resolvedPayload, nowMs: now,
      canonicalSse: { event: 'session.state', payload: { state: 'blocked', blockedReason: updated.blockedReason } },
    })
    return updated
  }

  const waiting = core.store.updateSession(sessionId, { state: 'waiting', blockedReason: null }, now)!
  core.emitAndRecordEvent({
    runId: session.runId, sessionId, kind: 'approval.resolved', taintTags: waiting.taintTags, payload: resolvedPayload, nowMs: now,
    canonicalSse: { event: 'session.state', payload: { state: 'waiting', blockedReason: null } },
  })
  // 不保存原生会话的程序靠本机记录接续，批准之后同样走这条路。
  // 外部程序上的幕僚自己管历史，仍然只认原生会话，否则这一轮会重复带上记录。
  const ownsHistory = session.kind === 'chief' && isExternalCliRuntime(session.runtimeId)
  const resumable = Boolean(session.nativeSessionId) || (!ownsHistory && core.store.hasResumableTranscript(sessionId))
  if (opts.resumeAfterApprove !== false && resumable) {
    return relaunchSession(sessionId, {
      prompt: `[Policy Approval Granted] Owner approved one call of '${pending.toolName}' (${pending.approvalId}). Continue and execute now.`,
    })
  }
  return waiting
}

function emitApprovalRejectedSignal(core: HarnessCoreState, session: HarnessSession, pending: PendingPolicyApproval, reason?: string): void {
  emitLearningSignal(core, {
    kind: 'tool_policy_rejected',
    owner: pending.owner || core.store.getRun(session.runId)?.owner || 'owner',
    brain: 'work',
    sessionId: session.sessionId,
    runId: session.runId,
    payload: {
      sessionId: session.sessionId,
      runId: session.runId,
      approvalId: pending.approvalId,
      toolName: pending.toolName,
      argsSummary: JSON.stringify(pending.args ?? {}).slice(0, 300),
      reason: reason ?? `policy_approval_rejected:${pending.toolName}`,
      role: session.role,
    },
  })
}

export function listPendingApprovalsOp(core: HarnessCoreState, runId?: string): PendingPolicyApproval[] {
  expireApprovals(core)
  return core.store.approvals.listPending(runId ? { runId } : {})
}

export function switchModelOp(
  core: HarnessCoreState,
  input: {
    sessionId: string
    targetModel: string
    targetProviderCeiling?: ProviderCeiling
  },
): HarnessSession {
  const now = core.nowMs()
  const session = core.store.getSession(input.sessionId)
  if (!session) {
    throw new HarnessPolicyError('not_found', 'I3', `Session not found: ${input.sessionId}`)
  }
  if (session.state === 'stopped') {
    throw new HarnessPolicyError('invalid_state', 'I3', `Cannot switch model on stopped session: ${input.sessionId}`)
  }

  const targetCeiling = resolveProviderSensitivityCeiling(
    input.targetModel,
    session.runtimeId,
    input.targetProviderCeiling,
    core.store.packRegistry?.allFirstPartyModelPrefixes(),
  )
  const effectiveSens = sensitivityFromTaintTags(session.taintTags, session.maxSensitivity)

  if (!isSensitivityPermitted(effectiveSens, targetCeiling)) {
    core.emitAndRecordEvent({
      runId: session.runId,
      sessionId: session.sessionId,
      kind: 'security.loophole1_blocked',
      taintTags: session.taintTags,
      payload: {
        fromModel: session.model,
        targetModel: input.targetModel,
        effectiveSensitivity: effectiveSens,
        targetCeiling,
      },
      nowMs: now,
    })
    throw new HarnessPolicyError(
      'taint_violation',
      'I3',
      `Loophole 1 blocked: session '${session.sessionId}' with sensitivity '${effectiveSens}' cannot switch to model '${input.targetModel}' (ceiling '${targetCeiling}')`,
      'L1',
    )
  }

  const activeLoop = core.loops.get(session.sessionId)
  const liveHandle = core.runtimeHandles.get(session.sessionId)
  const isExternal = isExternalCliRuntime(session.runtimeId)
  const isBusyExternal =
    isExternal &&
    Boolean(liveHandle) &&
    (session.state === 'running' || core.executions.has(session.sessionId))

  let updated: HarnessSession
  if (activeLoop) {
    activeLoop.switchModel(input.targetModel)
    updated = core.store.updateSession(
      session.sessionId,
      {
        model: input.targetModel,
        desiredModel: input.targetModel,
        appliedModel: input.targetModel,
        appliedEvidence: 'loop_hot_swap',
        providerCeiling: targetCeiling,
      },
      now,
    )!
  } else if (isBusyExternal) {
    updated = core.store.updateSession(
      session.sessionId,
      {
        desiredModel: input.targetModel,
        appliedModel: session.appliedModel ?? session.model,
        appliedEvidence: 'pending_on_idle',
        providerCeiling: targetCeiling,
      },
      now,
    )!
  } else {
    updated = core.store.updateSession(
      session.sessionId,
      {
        model: input.targetModel,
        desiredModel: input.targetModel,
        appliedModel: input.targetModel,
        appliedEvidence:
          isExternal && session.nativeSessionId ? 'pending_native_resume' : 'persisted_for_next_turn',
        providerCeiling: targetCeiling,
      },
      now,
    )!
  }

  core.emitAndRecordEvent({
    runId: session.runId,
    sessionId: session.sessionId,
    kind: 'session.model_switched',
    taintTags: updated.taintTags,
    payload: {
      fromModel: session.model,
      toModel: updated.desiredModel ?? updated.model,
      appliedModel: updated.appliedModel ?? updated.model,
      appliedEvidence: updated.appliedEvidence,
      providerCeiling: targetCeiling,
    },
    nowMs: now,
  })
  return updated
}
