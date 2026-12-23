import { isDeepStrictEqual } from 'node:util'
import type { McpShapeTool } from '../../chief/tools.ts'
import type { PolicyGatePort } from '../../ports.ts'
import type { CoreMcpServerOptions } from './core-server.ts'

function blocked(reason: string, requiresApproval = false) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify({
      ok: false, blocked: true, error: reason,
      decision: requiresApproval ? 'require_approval' : 'deny',
      code: requiresApproval ? 'policy_approval_required' : 'policy_denied',
    }) }],
  }
}

export async function checkMcpPolicy(
  options: CoreMcpServerOptions,
  tool: McpShapeTool,
  parsed: unknown,
  request: AbortSignal,
  activeTools: () => readonly McpShapeTool[],
): Promise<{ error: ReturnType<typeof blocked> } | { registryGate?: PolicyGatePort }> {
  const { policyGate, owner, binding, harness } = options
  if (!policyGate) return binding && !tool.readOnly ? { error: blocked('policy_unavailable') } : {}
  const args = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  const plane = options.tools ? undefined : options.toolPlane
  const descriptor = plane?.getDescriptor(tool.name)
  const session = () => binding && harness?.store.getSession(binding.sessionId)
  const evaluate = () => {
    const input = {
      owner, tool: tool.name, args, toolKind: tool.readOnly ? 'read' : 'write',
      cwd: typeof args.cwd === 'string' ? args.cwd : typeof args.workspaceRoot === 'string' ? args.workspaceRoot : undefined,
      targetUrl: typeof args.url === 'string' ? args.url : typeof args.targetUrl === 'string' ? args.targetUrl : undefined,
      taintTags: [...(options.taintTags ?? []), ...(session()?.taintTags ?? [])],
    }
    const outer = policyGate.evaluateToolCall(input)
    if (!descriptor || outer.decision === 'deny') return outer
    const inner = policyGate.evaluateToolCall({
      ...input, toolKind: descriptor.toolKind ?? input.toolKind, connector: descriptor.connector, category: descriptor.category,
    })
    return inner.decision === 'deny' || outer.decision === 'always_allow' ? inner : outer
  }
  const verdict = evaluate()
  if (verdict.decision === 'deny') return { error: blocked(verdict.reason) }
  if (verdict.decision === 'always_allow') return {}
  if (verdict.decision !== 'require_approval' || !harness || !binding) return { error: blocked(verdict.reason, true) }

  // Leave the SDK client (60 s default) time to receive a denial. Shorter clients can cancel independently.
  const timeout = Math.min(55_000, options.approvalTimeoutMs ?? 55_000)
  const deadline = performance.now() + timeout
  const expired = () => performance.now() >= deadline
  const signal = AbortSignal.any([request, AbortSignal.timeout(timeout)])
  const decision = await harness.requestMcpApproval({
    ...binding, owner, toolName: tool.name, args, reason: verdict.reason, expired,
  }, signal)
  if (decision !== 'approved' || signal.aborted || expired()) {
    return { error: blocked(expired() || signal.reason?.name === 'TimeoutError' ? 'approval_timeout' : 'owner_' + decision) }
  }

  const current = session()
  const available = activeTools().find(t => t.name === tool.name)
  if (!available || !current || current.abortIntent ||
      (current.state !== 'running' && !(current.state === 'blocked' && current.blockedReason === 'policy_approval_required')) ||
      (descriptor ? plane?.getDescriptor(tool.name) !== descriptor : available !== tool) ||
      options.authorizationCurrent?.() === false) return { error: blocked('authorization_changed') }
  const latest = evaluate()
  if (latest.decision === 'deny' || (latest.decision === 'require_approval' && latest.reason !== verdict.reason)) return { error: blocked(latest.reason) }

  if (!descriptor) return {}
  // Every evaluation of this one call may use the live decision, including the tool's own re-check.
  // The signal ends it when this call returns, so another tool, other arguments, a later call and
  // every explicit deny go through the original gate.
  return {
    registryGate: {
      evaluateToolCall(input) {
        const result = policyGate.evaluateToolCall(input)
        if (result.decision !== 'require_approval') return result
        if (signal.aborted || expired() || input.owner !== owner || input.tool !== tool.name ||
            !isDeepStrictEqual(input.args, args)) return result
        return { ...result, decision: 'always_allow', reason: 'approved_once' }
      },
    },
  }
}
