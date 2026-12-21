import { existsSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, sep } from 'node:path'
import type { ScenarioManifest, UnifiedToolPlane } from '../core/sdk/index.ts'
import type { McpClientHub, PluginHostGrant } from '../core/sdk/plugin-host.ts'

type DeclarativeScenario = Extract<ScenarioManifest, { trust: 'declarative' }>
type McpServer = DeclarativeScenario['tools']['mcp'][number]

export function authorizeMcp(
  server: McpServer, grant: PluginHostGrant | undefined, pluginsDir: string,
) {
  if (!isAbsolute(server.command) || !grant?.allowedMcpCommands?.length) {
    throw new Error('Declarative MCP requires a host-approved absolute command')
  }
  const command = realpathSync(server.command)
  const bundleRoot = realpathSync(pluginsDir) + sep
  if (command.startsWith(bundleRoot) || !statSync(command).isFile() ||
    !grant.allowedMcpCommands.some(path => isAbsolute(path) && existsSync(path) && realpathSync(path) === command)) {
    throw new Error('MCP command must be a host-approved file outside the scenario directory')
  }
  const args = grant.allowedMcpArgs ?? []
  if (args.length !== server.args.length || args.some((arg, i) => arg !== server.args[i])) {
    throw new Error('MCP arguments do not match the host grant')
  }
  if (args.some(arg => arg.includes(pluginsDir + sep) || arg.includes(bundleRoot) ||
    (isAbsolute(arg) && existsSync(arg) && realpathSync(arg).startsWith(bundleRoot)))) {
    throw new Error('MCP arguments cannot reference bundled files')
  }
  const domains = grant.allowedDomains ?? []
  const permissions = (grant.permissions ?? []).filter(scope =>
    (scope === 'tools' || scope === 'fs' || (scope === 'network' && domains.length > 0)) && server.permissions.includes(scope))
  const allowedDomains = permissions.includes('network') ? domains : []
  return {
    permissions,
    command,
    args: [...args],
    sandbox: allowedDomains.length ? 'seatbelt' as const : server.sandbox ?? 'seatbelt',
    readOnly: !permissions.includes('fs'),
    allowNetwork: allowedDomains.length > 0,
    allowedDomains,
    sensitivityCeiling: 'normal' as const,
    requiresApproval: !permissions.includes('tools'),
  }
}

export async function mountMcp(
  id: string, config: ReturnType<typeof authorizeMcp>, cwd: string, hub: McpClientHub,
  toolPlane: UnifiedToolPlane | undefined, cleanup: Array<() => void | Promise<void>>,
) {
  const serverId = `plugin_${id.replaceAll('.', '_')}`
  if (hub.configuredServers.some(server => server.id === serverId)) {
    throw new Error(`MCP server '${serverId}' is already configured`)
  }
  const source = `plugin:${id}` as const
  cleanup.push(async () => {
    toolPlane?.unregisterBySource(source)
    await hub.unregisterManagedServer(serverId)
  })
  const { permissions, ...entry } = config
  const tools = await hub.registerManagedServer(serverId, { ...entry, cwd }, { skipToolPlaneSync: true })
  for (const tool of tools) {
    toolPlane?.register({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      readOnly: tool.readOnly,
      replay: tool.replay,
      toolKind: tool.readOnly ? 'read' : 'write',
      connector: tool.serverId,
      source,
      category: tool.readOnly ? 'read' : 'external_write',
      defaultPolicy: tool.requiresApproval ? 'require_approval' : 'always_allow',
      sandboxRequirement: config.sandbox === 'seatbelt' ? (config.readOnly ? 'seatbelt_ro' : 'seatbelt_rw') : 'in_process_safe',
      sensitivityCeiling: tool.sensitivityCeiling,
      execute: (input, ctx) => tool.execute(input, {
        maxSensitivity: ctx.maxSensitivity,
        taintTags: ctx.taintTags,
        policyGate: ctx.policyGate,
        owner: ctx.owner,
        enforceApproval: tool.requiresApproval,
      }),
    })
  }
  return { mcpServerId: serverId, permissions }
}
