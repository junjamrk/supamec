import { z } from 'zod'
import type { McpShapeTool } from '../../chief/tools.ts'
import { hasHelperBinding, isHelperSpec } from '../../harness/helper-spec.ts'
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

const DELEGATION_TOOLS = ['invoke_subagent', 'harness_spawn', 'send_message', 'spawn', 'run_workflow']
/** Fields that would pick a runtime, model or workspace the roster spec did not grant. */
const BINDING_OVERRIDES = ['runtimeId', 'model', 'cwd', 'sandboxTier', 'providerCeiling']

export function checkDelegate(options: CoreMcpServerOptions, name: string, args: Record<string, unknown>): void {
  const { binding, owner, harness } = options
  if (!binding || !harness) return
  if (!DELEGATION_TOOLS.includes(name)) return
  const parent = harness.store.getSession(binding.sessionId)
  if (!parent || parent.runId !== binding.runId) throw new Error('Foreground session required')
  const assertRosterSpec = (specId: unknown): void => {
    const spec = typeof specId === 'string' && harness.store.getAgentSpec(specId)
    if (!spec || spec.owner !== owner || !spec.enabled || spec.specId === parent.agentSpecId ||
        !isHelperSpec(spec) || !hasHelperBinding(spec)) throw new Error('Choose another enabled assistant from list_agent_specs')
  }
  const assertNoBindingOverride = (target: Record<string, unknown>): void => {
    if (BINDING_OVERRIDES.some(key => target[key] !== undefined)) {
      throw new Error('Use a roster specId in the current session without overriding its binding')
    }
  }
  if (name === 'run_workflow') {
    for (const step of Array.isArray(args.steps) ? args.steps : []) {
      const agent = step && typeof step === 'object' ? (step as Record<string, unknown>).agent : null
      if (!agent || typeof agent !== 'object') continue
      assertNoBindingOverride(agent as Record<string, unknown>)
      assertRosterSpec((agent as Record<string, unknown>).agentSpecId)
    }
    if (args.runId && args.runId !== parent.runId) {
      throw new Error('Use a roster specId in the current session without overriding its binding')
    }
    return
  }
  if (name === 'spawn') assertNoBindingOverride(args)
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
