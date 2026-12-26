import type { ChiefToolContext, McpShapeTool } from '../../chief/tools.ts'
import type { PolicyGatePort } from '../../ports.ts'
import type { RegisteredMcpTool } from './types.ts'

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
