import { randomUUID } from 'node:crypto'
import type { RuntimePermissionBridge, RuntimePermissionDecision, RuntimePermissionRequest } from '../../runtime/adapter.ts'
import { isAcpMutationKind } from '../../runtime/acp-adapter/client-policy.ts'
import { immutableSet } from '../../sdk/collections.ts'
import type { MailboxRouter } from '../mailbox.ts'
import type { HarnessRun, HarnessSession } from '../schema.ts'
import type { ApprovalWaiterOutcome, HarnessCoreState } from '../types.ts'

const READ_ONLY_KINDS = immutableSet(['read', 'search', 'think'])

/** Policy tool name for an agent tool call; owner rules attach to it (`acp.edit`, `acp.execute`, ...). */
export function acpPolicyToolName(kind: string): string {
  return `acp.${kind || 'other'}`
}

/**
 * Answers an ACP agent's permission prompts with the host policy gate. Questions the gate cannot
 * settle become persisted owner approvals; the agent stays blocked on its prompt until the owner
 * decides through the approvals API or the turn is cancelled.
 */
export function createAcpPermissionBridge(
  core: HarnessCoreState,
  mailbox: MailboxRouter,
  ctx: { session: HarnessSession; run: HarnessRun },
): RuntimePermissionBridge {
  return async (request, signal) => {
    const session = core.store.getSession(ctx.session.sessionId) ?? ctx.session
    const toolName = acpPolicyToolName(request.kind)
    const args = permissionArgs(request)
    const mutation = isAcpMutationKind(request.kind)
    const evaluate = (args: Record<string, unknown>) => core.policyGate
      ? core.policyGate.evaluateToolCall({
          owner: ctx.run.owner,
          tool: toolName,
          args,
          toolKind: READ_ONLY_KINDS.has(request.kind) ? 'read_only' : request.kind,
          cwd: session.worktreePath ?? session.cwd,
          scopeChain: [
            `agent:${session.agentSpecId ?? session.role}`,
            ...(ctx.run.originStream ? [`chat:${ctx.run.originStream}`] : []),
            'owner',
          ],
          taintTags: session.taintTags,
        })
      : { decision: 'require_approval' as const, reason: 'no_policy_gate' }
    let verdict = evaluate(args)
    if (mutation) {
      for (const { path } of request.locations) {
        if (verdict.decision === 'deny') break
        if (path === args.path) continue
        const location = evaluate({ ...args, path })
        if (location.decision !== 'always_allow') verdict = location
      }
    }
    const settle = (decision: RuntimePermissionDecision, reason: string, approvalId?: string): RuntimePermissionDecision => {
      core.emitAndRecordEvent({
        runId: session.runId,
        sessionId: session.sessionId,
        kind: 'runtime.permission',
        taintTags: session.taintTags,
        payload: { toolCallId: request.toolCallId, nativeSessionId: request.nativeSessionId, toolName, decision, reason, approvalId: approvalId ?? null },
        nowMs: core.nowMs(),
      })
      return decision
    }

    if (verdict.decision === 'always_allow') return settle('allow', verdict.reason)
    if (verdict.decision === 'deny') return settle('reject', verdict.reason)
    // A stored session/tool grant cannot establish which file or turn the owner approved.
    if (!mutation && core.store.approvals.consumeGrant(session.sessionId, toolName, core.nowMs())) return settle('allow', 'owner_grant')
    if (signal.aborted) return settle('reject', 'turn_cancelled')

    const approvalId = `appr_${randomUUID()}`
    const outcome = await new Promise<ApprovalWaiterOutcome>((resolve) => {
      const onAbort = () => {
        const now = core.nowMs()
        core.approvalWaiters.delete(approvalId)
        core.store.approvals.decide(approvalId, 'cancelled', now, 'turn_cancelled')
        const current = core.store.getSession(session.sessionId)
        if (current?.state === 'blocked' && current.blockedReason === 'policy_approval_required') {
          core.store.updateSession(session.sessionId, { state: 'running', blockedReason: null }, now)
        }
        resolve('cancelled')
      }
      core.approvalWaiters.set(approvalId, (decided) => {
        signal.removeEventListener('abort', onAbort)
        resolve(decided)
      })
      signal.addEventListener('abort', onAbort, { once: true })
      requestOwnerApproval(core, mailbox, { session, run: ctx.run, request, toolName, args, reason: verdict.reason, approvalId })
    })
    return settle(outcome === 'approved' ? 'allow' : 'reject', `owner_${outcome}`, approvalId)
  }
}

function permissionArgs(request: RuntimePermissionRequest): Record<string, unknown> {
  const raw = request.rawInput
  return {
    ...(raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : raw === undefined ? {} : { input: raw }),
    ...(isAcpMutationKind(request.kind) && request.locations.length === 1 ? { path: request.locations[0]?.path } : {}),
    ...(request.locations.length ? { paths: request.locations.map((l) => l.path) } : {}),
    readOnly: READ_ONLY_KINDS.has(request.kind),
  }
}

function requestOwnerApproval(
  core: HarnessCoreState,
  mailbox: MailboxRouter,
  input: {
    session: HarnessSession
    run: HarnessRun
    request: RuntimePermissionRequest
    toolName: string
    args: Record<string, unknown>
    reason: string
    approvalId: string
  },
): void {
  const { session, request, toolName, approvalId } = input
  const now = core.nowMs()
  core.store.approvals.create({
    approvalId,
    runId: session.runId,
    sessionId: session.sessionId,
    owner: input.run.owner,
    toolName,
    title: request.title,
    args: input.args,
    reason: input.reason,
    source: 'acp',
    nativeSessionId: request.nativeSessionId,
    toolCallId: request.toolCallId,
    createdAt: now,
  })
  const blocked = core.store.updateSession(
    session.sessionId,
    {
      state: 'blocked',
      blockedReason: 'policy_approval_required',
      summary: `Blocked awaiting approval for ${request.title}: ${input.reason}`.slice(0, 400),
    },
    now,
  ) ?? session
  core.emitAndRecordEvent({
    runId: session.runId,
    sessionId: session.sessionId,
    kind: 'approval.required',
    taintTags: blocked.taintTags,
    payload: {
      approvalId,
      toolName,
      title: request.title,
      toolCallId: request.toolCallId,
      args: input.args,
      reason: input.reason,
      blockedReason: 'policy_approval_required',
    },
    nowMs: now,
    canonicalSse: {
      event: 'session.state',
      payload: { state: 'blocked', blockedReason: 'policy_approval_required', approvalId, toolName },
    },
  })
  if (blocked.parentSessionId) {
    mailbox.enqueueWakeup({
      targetSessionId: blocked.parentSessionId,
      sourceSessionId: session.sessionId,
      priority: 10,
      kind: 'approval_required',
      payload: { approvalId, sessionId: session.sessionId, toolName, reason: input.reason },
      dedupeKey: `approval:${approvalId}`,
    })
  }
}
