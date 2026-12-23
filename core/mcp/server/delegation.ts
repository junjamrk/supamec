import { z } from 'zod'
import type { McpShapeTool } from '../../chief/tools.ts'
import { delegationActor, refuseDispatch } from '../../harness/delegation-guard.ts'
import type { CoreMcpServerOptions } from './core-server.ts'

export function rosterTool(tool: McpShapeTool): McpShapeTool {
  if (tool.name === 'list_agent_specs') {
    return { ...tool, description: 'List other enabled assistants by specId, name and description.' }
  }
  if (tool.name !== 'invoke_subagent' && tool.name !== 'harness_spawn') return tool
  if (!(tool.inputSchema instanceof z.ZodObject)) throw new Error('Expected a delegation tool schema')
  const schema = tool.inputSchema.omit({ role: true, model: true, cwd: true, runtimeId: true, sandboxTier: true }).strict()
  return {
    ...tool,
    description: tool.name === 'invoke_subagent'
      ? 'Choose a specId from list_agent_specs by description. Wait inline with waitForResultMs or get notified later. Follow up with send_message using the returned sessionId.'
      : 'Spawn one or more assistants by specId from list_agent_specs in this run.',
    inputSchema: tool.name === 'invoke_subagent' ? schema.required({ specId: true }) : schema,
  }
}

export const DELEGATION_TOOLS = ['invoke_subagent', 'harness_spawn', 'send_message', 'spawn', 'run_workflow']

export function checkDelegate(options: CoreMcpServerOptions, name: string, args: Record<string, unknown>): void {
  const { binding, owner, harness } = options
  if (!binding || !harness) return
  if (!DELEGATION_TOOLS.includes(name)) return
  const parent = harness.store.getSession(binding.sessionId)
  if (!parent || parent.runId !== binding.runId) throw new Error('Foreground session required')
  const caller = delegationActor(parent)
  const assertRosterSpec = (specId: unknown, overrides?: Record<string, unknown>): void => {
    const refusal = refuseDispatch(harness.store, owner, caller, {
      action: name, specId, ...(overrides ? { bindingOverrides: overrides } : {}),
    })
    if (refusal) throw new Error(refusal.reason)
  }
  if (name === 'run_workflow') {
    for (const step of Array.isArray(args.steps) ? args.steps : []) {
      if (!step || typeof step !== 'object') continue
      const { agent, tool, args: stepArgs } = step as Record<string, unknown>
      if (agent && typeof agent === 'object') {
        const spec = agent as Record<string, unknown>
        assertRosterSpec(spec.agentSpecId, spec)
        continue
      }
      // A tool step is that tool called by this same caller, so it faces the same check.
      if (typeof tool === 'string' && DELEGATION_TOOLS.includes(tool)) {
        checkDelegate(options, tool, (stepArgs && typeof stepArgs === 'object' ? stepArgs : {}) as Record<string, unknown>)
      }
    }
    if (args.runId && args.runId !== parent.runId) {
      throw new Error('Use a roster specId in the current session without overriding its binding')
    }
    return
  }
  if (name === 'spawn') assertRosterSpec(args.agentSpecId ?? args.specId, args)
  let id = args.specId ?? args.agentSpecId
  if (name === 'send_message') {
    const to = args.recipient ?? args.sessionId
    const target = typeof to === 'string' && harness.store.getSession(to)
    if (!target || target.parentSessionId !== parent.sessionId || target.runId !== parent.runId ||
        (args.sessionId && args.sessionId !== to)) throw new Error('Follow up only with a direct child of this session')
    id = target.agentSpecId
  }
  if ((args.runId && args.runId !== parent.runId) || (args.agentSpecId && args.specId && args.agentSpecId !== args.specId)) {
    throw new Error('Use a roster specId in the current session without overriding its binding')
  }
  assertRosterSpec(id)
}
