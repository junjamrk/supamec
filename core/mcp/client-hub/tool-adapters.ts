import type { ChiefToolContext, McpShapeTool } from '../../chief/tools.ts'
import type { HarnessLoopTool } from '../../harness/agent-loop.ts'
import type { AgentSpec } from '../../harness/schema.ts'
import type { HarnessTool, HarnessToolContext, HarnessToolset } from '../../harness/tools.ts'
import type { PolicyGatePort } from '../../ports.ts'
import type { RegisteredTool, SensitivityLevel, ToolExecutionContext } from '../../tools/registry.ts'
import type {
  McpToolExecuteContext,
  McpToolLoopOptions,
  McpToolRegistry,
  RegisteredMcpTool,
} from './types.ts'

export function mapMcpToChiefTools(tools: readonly RegisteredMcpTool[]): McpShapeTool[] {
  return tools.map(tool => ({
    name: tool.name, description: tool.description, inputSchema: tool.inputSchema, readOnly: tool.readOnly, replay: tool.replay,
    execute: (input: unknown, ctx: ChiefToolContext) => {
      const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as { policyGate?: PolicyGatePort; owner?: string; approved?: boolean }
      return tool.execute((input ?? {}) as Record<string, unknown>, {
        maxSensitivity: ctx?.maxSensitivity, taintTags: ctx?.getTurnTaint?.()?.taintTags,
        policyGate: rec.policyGate, owner: rec.owner, approved: rec.approved, enforceApproval: tool.requiresApproval,
      })
    },
  }))
}

export function mapMcpToHarnessTools(tools: readonly RegisteredMcpTool[]): HarnessTool[] {
  return tools.map(tool => ({
    name: tool.name, description: tool.description, inputSchema: tool.inputSchema, readOnly: tool.readOnly, replay: tool.replay,
    execute: (input: unknown, ctx: HarnessToolContext) => {
      const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as { maxSensitivity?: SensitivityLevel; taintTags?: readonly string[]; policyGate?: PolicyGatePort; owner?: string; approved?: boolean }
      return tool.execute((input ?? {}) as Record<string, unknown>, {
        maxSensitivity: rec.maxSensitivity, taintTags: rec.taintTags, policyGate: rec.policyGate, owner: rec.owner, approved: rec.approved, enforceApproval: tool.requiresApproval,
      })
    },
  }))
}

export function mapMcpToRegisteredTools(tools: readonly RegisteredMcpTool[]): RegisteredTool[] {
  return tools.map(tool => ({
    name: tool.name, description: tool.description, inputSchema: tool.inputSchema, readOnly: tool.readOnly, replay: tool.replay,
    toolKind: tool.readOnly ? 'read' : 'write', connector: tool.serverId, source: 'mcp',
    execute: (input: unknown, ctx: ToolExecutionContext) => tool.execute((input ?? {}) as Record<string, unknown>, {
      maxSensitivity: ctx.maxSensitivity, taintTags: ctx.taintTags, policyGate: ctx.policyGate, owner: ctx.owner, enforceApproval: tool.requiresApproval,
    }),
  }))
}

export function buildCodemodeLoopTools(
  source: readonly RegisteredMcpTool[],
  opts: McpToolLoopOptions = {},
): HarnessLoopTool[] {
  const byName = new Map(source.map(t => [t.name, t]))
  const resolveExecCtx = (): McpToolExecuteContext => {
    const dynamic = opts.getContext?.()
    return {
      maxSensitivity: dynamic?.maxSensitivity ?? opts.maxSensitivity, taintTags: dynamic?.taintTags ?? opts.taintTags,
      policyGate: dynamic?.policyGate ?? opts.policyGate, owner: dynamic?.owner ?? opts.owner,
      approved: dynamic?.approved ?? opts.approved, enforceApproval: opts.enforceApproval ?? true,
    }
  }
  const discoverTool: HarnessLoopTool = {
    name: 'mcp_discover', replay: 'safe',
    description: `Discover available remote MCP tools (${source.length} registered) by keyword or serverId before calling mcp_call.`,
    parameters: { type: 'object', properties: { query: { type: 'string', description: 'Optional substring filter over tool name/description' }, serverId: { type: 'string', description: 'Optional MCP serverId filter' } } },
    execute: async (params) => {
      const q = typeof params?.query === 'string' ? params.query.trim().toLowerCase() : ''
      const sid = typeof params?.serverId === 'string' ? params.serverId.trim() : ''
      const matches = source
        .filter(t => (!sid || t.serverId === sid) && (!q || t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)))
        .map(t => ({ name: t.name, serverId: t.serverId, description: t.description, readOnly: t.readOnly, requiresApproval: t.requiresApproval, sensitivityCeiling: t.sensitivityCeiling, inputSchema: t.inputJsonSchema }))
      return { count: matches.length, tools: matches }
    },
  }
  const callTool: HarnessLoopTool = {
    name: 'mcp_call', replay: 'unsafe',
    description: 'Invoke a discovered MCP tool by qualified name (e.g. mcp.<server>.<tool>) with validated arguments.',
    parameters: { type: 'object', properties: { tool: { type: 'string', description: 'Qualified MCP tool name' }, arguments: { type: 'object', description: 'Arguments matching the tool inputSchema' } }, required: ['tool'] },
    execute: async (params) => {
      const name = typeof params?.tool === 'string' ? params.tool.trim() : ''
      const target = byName.get(name)
      if (!target) throw new Error(`Unknown MCP tool in codemode: ${name}`)
      const args = (params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)) ? (params.arguments as Record<string, unknown>) : {}
      const parsed = target.inputSchema.parse(args)
      const execCtx = resolveExecCtx()
      return target.execute(parsed, { ...execCtx, enforceApproval: execCtx.enforceApproval ?? target.requiresApproval })
    },
  }
  return [discoverTool, callTool]
}

export function mapMcpToLoopTools(
  source: readonly RegisteredMcpTool[],
  defaultCodemodeThreshold: number | undefined,
  opts?: McpToolLoopOptions,
): HarnessLoopTool[] {
  const threshold = opts?.codemodeThreshold ?? defaultCodemodeThreshold
  if (threshold !== undefined && threshold >= 0 && source.length > threshold) {
    return buildCodemodeLoopTools(source, opts)
  }
  return source.map(tool => ({
    name: tool.name, description: tool.description, parameters: tool.inputJsonSchema, replay: tool.replay,
    execute: async (params: Record<string, unknown>) => {
      const dynamic = opts?.getContext?.()
      return tool.execute(params ?? {}, {
        maxSensitivity: dynamic?.maxSensitivity ?? opts?.maxSensitivity, taintTags: dynamic?.taintTags ?? opts?.taintTags,
        policyGate: dynamic?.policyGate ?? opts?.policyGate, owner: dynamic?.owner ?? opts?.owner,
        approved: dynamic?.approved ?? opts?.approved, enforceApproval: opts?.enforceApproval ?? tool.requiresApproval,
      })
    },
  }))
}

export function registerMcpToolsIntoToolset(
  hub: McpToolRegistry,
  existingTools: readonly HarnessTool[],
  spec?: Pick<AgentSpec, 'mcpServers' | 'toolsDeny' | 'maxSensitivity'>,
): HarnessToolset {
  const selected = spec ? hub.forAgentSpec(spec) : hub.list()
  const merged: HarnessTool[] = [...existingTools, ...hub.toHarnessTools(selected)]
  const byName = new Map<string, HarnessTool>(merged.map(t => [t.name, t]))
  return {
    tools: merged,
    byName,
    async invoke(name, rawArgs, ctx) {
      const found = byName.get(name)
      if (!found) throw new Error(`Unknown tool: ${name}`)
      return found.execute(found.inputSchema.parse(rawArgs ?? {}), ctx)
    },
    toLoopTools(ctx) {
      const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as { maxSensitivity?: SensitivityLevel; taintTags?: readonly string[]; policyGate?: PolicyGatePort; owner?: string }
      return hub.toLoopTools(selected, { maxSensitivity: rec.maxSensitivity ?? spec?.maxSensitivity, taintTags: rec.taintTags, policyGate: rec.policyGate, owner: rec.owner })
    },
  }
}
