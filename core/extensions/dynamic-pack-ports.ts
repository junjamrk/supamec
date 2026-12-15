import type { HookBus } from '../hooks/bus.ts'
import type { McpClientHub, McpTransportFactory } from '../mcp/client-hub.ts'
import type { ScenarioPackRegistry } from '../pack-ports.ts'
import type { UnifiedToolPlane } from '../tools/registry.ts'

export interface DynamicPackManifestSummary {
  id: string
  name: string
  version: string
  kind: 'pack' | 'plugin' | 'mcp' | 'hook' | 'connector'
  description?: string
  permissions: readonly string[]
  [key: string]: unknown
}

export interface DynamicPackStatusSummary {
  id: string
  name: string
  version: string
  kind: string
  enabled: boolean
  loaded: boolean
  trust: 'trusted' | 'untrusted'
  permissions: readonly string[]
  sourceDir: string
  mcpServerId?: string
  error?: string
}

export interface PluginHostGrant {
  permissions?: readonly ('tools' | 'network' | 'fs')[]
  allowedMcpCommands?: readonly string[]
  allowedDomains?: readonly string[]
}

export type PluginHostGrants = Readonly<Record<string, PluginHostGrant>>

export interface DynamicPackLoaderBuildOptions {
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

export interface DynamicPackLoaderPort {
  readonly pluginsDir: string
  loadAll(): Promise<{ loaded: string[]; failed: Array<{ id: string; error: string }> }>
  loadPack(pluginDir: string): Promise<unknown>
  unloadPack(packId: string): Promise<boolean>
  enablePack(packId: string): Promise<DynamicPackStatusSummary | null>
  disablePack(packId: string): Promise<DynamicPackStatusSummary | null>
  listPacks(): DynamicPackStatusSummary[]
  closeAll(): Promise<void>
}
