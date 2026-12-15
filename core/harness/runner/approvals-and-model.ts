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
import { emitLearningSignal } from './shared.ts'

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
  const pending = core.pendingApprovals.get(sessionId)
  if (!pending) {
    throw new HarnessPolicyError('not_found', 'I4', `No pending policy approval for session '${sessionId}'`)
  }
  if (opts.approvalId && pending.approvalId !== opts.approvalId) {
    throw new HarnessPolicyError('invalid_state', 'I4', `Approval id mismatch for session '${sessionId}'`)
  }

  core.pendingApprovals.delete(sessionId)

  if (!opts.approved) {
    const updated = core.store.updateSession(
      sessionId,
      {
        state: 'blocked',
        blockedReason: opts.reason ?? `policy_approval_rejected:${pending.toolName}`,
      },
      now,
    )!
    core.emitAndRecordEvent({
      runId: session.runId,
      sessionId,
      kind: 'approval.resolved',
      taintTags: updated.taintTags,
      payload: { approvalId: pending.approvalId, toolName: pending.toolName, approved: false, reason: opts.reason },
      nowMs: now,
      canonicalSse: {
        event: 'session.state',
        payload: { state: 'blocked', blockedReason: updated.blockedReason },
      },
    })
    const owner = pending.owner || core.store.getRun(session.runId)?.owner || 'owner'
    emitLearningSignal(core, {
      kind: 'tool_policy_rejected',
      owner,
      brain: 'work',
      sessionId,
      runId: session.runId,
      payload: {
        sessionId,
        runId: session.runId,
        approvalId: pending.approvalId,
        toolName: pending.toolName,
        argsSummary: JSON.stringify(pending.args ?? {}).slice(0, 300),
        reason: opts.reason ?? `policy_approval_rejected:${pending.toolName}`,
        role: session.role,
      },
    })
    return updated
  }

  core.approvedToolGrants.add(`${sessionId}:${pending.toolName}`)
  const waiting = core.store.updateSession(
    sessionId,
    { state: 'waiting', blockedReason: null },
    now,
  )!
  core.emitAndRecordEvent({
    runId: session.runId,
    sessionId,
    kind: 'approval.resolved',
    taintTags: waiting.taintTags,
    payload: { approvalId: pending.approvalId, toolName: pending.toolName, approved: true },
    nowMs: now,
    canonicalSse: {
      event: 'session.state',
      payload: { state: 'waiting', blockedReason: null },
    },
  })

  if (opts.resumeAfterApprove !== false && core.store.hasResumableTranscript(sessionId)) {
    return relaunchSession(sessionId, {
      prompt: `[Policy Approval Granted] Owner approved execution of tool '${pending.toolName}' (${pending.approvalId}). Continue and execute now.`,
    })
  }
  return waiting
}

export function listPendingApprovalsOp(core: HarnessCoreState, runId?: string): PendingPolicyApproval[] {
  const items = [...core.pendingApprovals.values()]
  return runId ? items.filter((p) => p.runId === runId) : items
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
