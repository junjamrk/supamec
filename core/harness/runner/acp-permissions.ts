import { randomUUID } from 'node:crypto'
import type { RuntimePermissionBridge, RuntimePermissionDecision, RuntimePermissionRequest } from '../../runtime/adapter.ts'
import { isAcpMutationKind } from '../../runtime/acp-adapter/client-policy.ts'
import { immutableSet } from '../../sdk/collections.ts'
import type { MailboxRouter } from '../mailbox.ts'
import type { HarnessRun, HarnessSession } from '../schema.ts'
import { isMcpApproval } from '../store/approvals.ts'
import type { ApprovalWaiterOutcome, HarnessCoreState } from '../types.ts'
import { staysInOwnWorktree } from './own-worktree.ts'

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
    // Only the default question is answered here. Owner rules, red lines and untrusted content still ask.
    if (verdict.reason === 'default_require_approval' && session.workspaceMode === 'worktree' && session.worktreePath
      && staysInOwnWorktree(request, session.worktreePath)) return settle('allow', 'own_worktree')
    // A stored session/tool grant cannot establish which file or turn the owner approved.
    if (!mutation && core.store.approvals.consumeGrant(session.sessionId, toolName, core.nowMs())) return settle('allow', 'owner_grant')
    if (signal.aborted) return settle('reject', 'turn_cancelled')

    const approvalId = `appr_${randomUUID()}`
    const outcome = await waitForOwnerApproval(core, mailbox, {
      session, run: ctx.run, request, toolName, args, reason: verdict.reason, approvalId,
    }, signal)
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

interface ApprovalInput {
  session: HarnessSession
  run: HarnessRun
  request: { nativeSessionId?: string; toolCallId: string; title: string }
  toolName: string
  args: Record<string, unknown>
  reason: string
  approvalId: string
  expired?: () => boolean
}

export function cancelMcpApprovals(core: HarnessCoreState, sessionId?: string): void {
  if (!core.approvalWaiters.size || core.closed) return
  for (const { approvalId } of core.store.approvals.listPending({ sessionId })) {
    if (isMcpApproval(approvalId)) core.approvalWaiters.get(approvalId)?.settle('cancelled')
  }
}

export function waitForMcpApproval(
  core: HarnessCoreState, mailbox: MailboxRouter,
  input: Pick<ApprovalInput, 'toolName' | 'args' | 'reason'> & { owner: string; sessionId: string; runId: string; expired: () => boolean },
  signal: AbortSignal,
): Promise<ApprovalWaiterOutcome> {
  const session = core.store.getSession(input.sessionId)
  const run = core.store.getRun(input.runId)
  if (core.closed || !run || run.owner !== input.owner || run.state === 'stopped' || run.outboxFrozen ||
      !session || session.runId !== run.runId || session.abortIntent ||
      (session.state !== 'running' && !(session.state === 'blocked' && session.blockedReason === 'policy_approval_required'))) {
    return Promise.resolve('cancelled')
  }
  const id = randomUUID()
  return waitForOwnerApproval(core, mailbox, {
    ...input, session, run, approvalId: 'appr_mcp_' + id,
    request: { toolCallId: 'mcp:' + id, title: 'MCP · ' + input.toolName, nativeSessionId: session.nativeSessionId ?? undefined },
  }, signal)
}

function waitForOwnerApproval(
  core: HarnessCoreState, mailbox: MailboxRouter, input: ApprovalInput, signal: AbortSignal,
): Promise<ApprovalWaiterOutcome> {
  if (signal.aborted) return Promise.resolve('cancelled')
  const { session, approvalId } = input
  const { sessionId } = session
  return new Promise<ApprovalWaiterOutcome>((resolve, reject) => {
    const onAbort = () => finish('cancelled')
    const finish = (outcome: ApprovalWaiterOutcome) => {
      signal.removeEventListener('abort', onAbort)
      core.approvalWaiters.delete(approvalId)
      if (outcome === 'cancelled' && !core.closed) {
        const now = core.nowMs()
        core.store.approvals.decide(approvalId, 'cancelled', now,
          (input.expired?.() || signal.reason?.name === 'TimeoutError') ? 'approval_timeout' : 'turn_cancelled')
        const current = core.store.getSession(sessionId)
        if (current?.state === 'blocked' && current.blockedReason === 'policy_approval_required' &&
            !core.store.approvals.listPending({ sessionId }).length) {
          core.store.updateSession(sessionId, { state: 'running', blockedReason: null }, now)
        }
      }
      resolve(outcome)
    }
    core.approvalWaiters.set(approvalId, { settle: finish, expired: input.expired })
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      requestOwnerApproval(core, mailbox, input)
    } catch (error) {
      reject(error)
      onAbort()
    }
  })
}

function requestOwnerApproval(core: HarnessCoreState, mailbox: MailboxRouter, input: ApprovalInput): void {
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
      ...(!isMcpApproval(approvalId) && { summary: `Blocked awaiting approval for ${request.title}: ${input.reason}`.slice(0, 400) }),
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
