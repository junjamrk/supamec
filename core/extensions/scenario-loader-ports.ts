import type { HookBus } from '../hooks/bus.ts'
import type { McpClientHub, McpTransportFactory } from '../mcp/client-hub.ts'
import type { ScenarioPackRegistry } from '../pack-ports.ts'
import type { UnifiedToolPlane } from '../tools/registry.ts'
import type { ScenarioManifest } from './scenario-manifest.ts'

export interface ScenarioSummary {
  id: string
  name: string
  version: string
  kind: 'pack' | 'plugin' | 'mcp' | 'hook' | 'connector'
  description?: string
  trust: ScenarioManifest['trust']
  permissions: readonly string[]
  [key: string]: unknown
}

export interface ScenarioLoaderStatus {
  id: string
  name: string
  version: string
  kind: Extract<ScenarioManifest, { trust: 'trusted-worker' }>['worker']['kind'] | 'mcp'
  enabled: boolean
  loaded: boolean
  trust: 'declarative' | 'trusted-worker'
  permissions: readonly string[]
  sourceDir: string
  mcpServerId?: string
  error?: string
}

export const scenarioPermissionScopes = ['tools', 'network', 'fs', 'memory', 'outbound', 'hooks:read', 'hooks:write'] as const
export type ScenarioPermission = typeof scenarioPermissionScopes[number]

export interface PluginHostGrant {
  permissions?: readonly ScenarioPermission[]
  allowedMcpCommands?: readonly string[]
  /** Pin the entire argument vector. An approved interpreter alone must not authorize a script. */
  allowedMcpArgs?: readonly string[]
  allowedDomains?: readonly string[]
}

export type PluginHostGrants = Readonly<Record<string, PluginHostGrant>>

export interface ScenarioLoaderOptions {
  pluginGrants?: PluginHostGrants
  pluginsDir?: string
  hostVersion?: string
  disabledIds?: readonly string[]
  trustedPluginIds?: readonly string[]
  trustedPublicKeys?: readonly string[] | Readonly<Record<string, string>>
  hookBus?: HookBus
  packRegistry?: ScenarioPackRegistry
  mcpClientHub?: McpClientHub
  toolPlane?: UnifiedToolPlane
  requireIntegrity?: boolean
  mcpTransportFactory?: McpTransportFactory
}

export interface ScenarioLoaderPort {
  readonly pluginsDir: string
  loadAll(): Promise<{ loaded: string[]; failed: Array<{ id: string; error: string }> }>
  loadPack(scenarioDir: string): Promise<ScenarioLoaderStatus>
  unloadPack(packId: string): Promise<boolean>
  enablePack(packId: string): Promise<ScenarioLoaderStatus | null>
  disablePack(packId: string): Promise<ScenarioLoaderStatus | null>
  listPacks(): ScenarioLoaderStatus[]
  closeAll(): Promise<void>
}
