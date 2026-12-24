import type { ScenarioPackRegistry } from '../pack-ports.ts'
import type { AppMarket } from './app-market.ts'
import type { DirectoryAppRuntime } from './directory-app-runtime.ts'
import type { ScenarioLoaderPort } from './scenario-loader-ports.ts'
import { summarizeManifestPermissions } from './app-publish-linter.ts'

export type UnifiedExtensionKind =
  | 'directory_app_v2'
  | 'catalog_app_v1'
  | 'builtin_pack'
  | 'dynamic_plugin'

export interface UnifiedExtensionItem {
  readonly id: string
  readonly kind: UnifiedExtensionKind
  readonly name: string
  readonly version: string
  readonly description: string
  readonly trust: string
  readonly enabled: boolean
  readonly active: boolean
  readonly processState?: string
  readonly permissions: readonly string[]
  readonly tabsCount?: number
  readonly provenance?: string
  readonly publisherKeyId?: string | null
  readonly digest?: string
  readonly sourcePath?: string
  readonly restartRequired?: boolean
}

export interface ExtensionRegistryDeps {
  readonly directoryApps?: DirectoryAppRuntime
  readonly appMarket?: AppMarket
  readonly packRegistry?: ScenarioPackRegistry
  readonly scenarioLoader?: ScenarioLoaderPort
}

/**
 * Unified Extension Management Plane (`H12`):
 * Merges `DirectoryAppRuntime` (`supamec.app.v2`), legacy `AppMarket` (`supamec.scenario.v1`),
 * built-in `ScenarioPackRegistry` packs, and dynamic `ScenarioLoader` plugins/MCPs into one
 * coherent inventory and lifecycle facade backing `/api/apps`, `/api/packs`, and `/api/plugins`.
 */
export class ExtensionRegistry {
  private readonly deps: ExtensionRegistryDeps

  constructor(deps: ExtensionRegistryDeps) {
    this.deps = deps
  }

  listAll(filter?: { readonly kind?: UnifiedExtensionKind }): UnifiedExtensionItem[] {
    const items: UnifiedExtensionItem[] = []
    const directoryAppIds = new Set<string>()

    // 1. First-class Directory Apps (`supamec.app.v2`) — single authoritative lifecycle source.
    if (this.deps.directoryApps) {
      for (const app of this.deps.directoryApps.listApps()) {
        directoryAppIds.add(app.id)
        if (filter?.kind && filter.kind !== 'directory_app_v2') continue
        const install = this.deps.directoryApps.getApp(app.id)
        items.push({
          id: app.id,
          kind: 'directory_app_v2',
          name: app.name,
          version: app.version,
          description: app.description,
          trust: 'isolated-process',
          enabled: app.enabled,
          active: app.enabled && app.processState !== 'disabled_repeated_crash',
          processState: app.processState,
          permissions: install ? summarizeManifestPermissions(install.manifest) : [],
          tabsCount: app.tabs.length,
          provenance: app.provenance,
          publisherKeyId: app.publisherKeyId,
          digest: app.snapshotSha256,
          sourcePath: app.directoryPath,
        })
      }
    }

    // 2. Legacy v1 Catalog Apps (`AppMarket`)
    if (this.deps.appMarket && (!filter?.kind || filter.kind === 'catalog_app_v1')) {
      for (const app of this.deps.appMarket.list()) {
        items.push({
          id: app.id,
          kind: 'catalog_app_v1',
          name: app.name,
          version: app.version,
          description: app.description,
          trust: app.trust,
          enabled: app.enabled,
          active: app.active,
          permissions: app.permissions,
          publisherKeyId: app.publisher ?? null,
          digest: app.digest,
          restartRequired: app.restartRequired,
        })
      }
    }

    // 3. Built-in Scenario Packs
    if (this.deps.packRegistry && (!filter?.kind || filter.kind === 'builtin_pack')) {
      const activeIds = new Set<string>()
      for (const pack of this.deps.packRegistry.list()) {
        if (this.deps.appMarket?.owns(pack)) continue
        activeIds.add(pack.id)
        items.push({
          id: pack.id,
          kind: 'builtin_pack',
          name: pack.displayName,
          version: pack.version,
          description: pack.description ?? '',
          trust: pack.manifest?.trust ?? 'trusted-worker',
          enabled: true,
          active: true,
          permissions: [],
        })
      }
      for (const builtinId of this.deps.packRegistry.catalog?.builtinIds ?? []) {
        if (activeIds.has(builtinId)) continue
        const loaded = this.deps.packRegistry.loadBuiltin(builtinId)
        if (!loaded) continue
        items.push({
          id: loaded.id,
          kind: 'builtin_pack',
          name: loaded.displayName,
          version: loaded.version,
          description: loaded.description ?? '',
          trust: loaded.manifest?.trust ?? 'trusted-worker',
          enabled: false,
          active: false,
          permissions: [],
        })
      }
    }

    // 4. Dynamic Plugins / Declarative MCPs (`ScenarioLoader`) — deduplicate any app-v2 already managed by DirectoryAppRuntime.
    const loader = this.deps.scenarioLoader ?? this.deps.packRegistry?.getDynamicLoader()
    if (loader && (!filter?.kind || filter.kind === 'dynamic_plugin')) {
      for (const plugin of loader.listPacks()) {
        if (plugin.kind === 'app-v2' && directoryAppIds.has(plugin.id)) continue
        items.push({
          id: plugin.id,
          kind: 'dynamic_plugin',
          name: plugin.name,
          version: plugin.version,
          description: plugin.mcpServerId ? `MCP server (${plugin.mcpServerId})` : `Dynamic ${plugin.kind}`,
          trust: plugin.trust,
          enabled: plugin.enabled,
          active: plugin.loaded,
          permissions: [...plugin.permissions],
          sourcePath: plugin.sourceDir,
        })
      }
    }

    return items.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id))
  }

  async setEnabled(kind: UnifiedExtensionKind, id: string, enabled: boolean, digest?: string): Promise<void> {
    if (kind === 'directory_app_v2') {
      if (!this.deps.directoryApps) throw new Error('DirectoryAppRuntime unavailable')
      if (enabled) await this.deps.directoryApps.enableApp(id, digest ? { approvedDigest: digest } : undefined)
      else await this.deps.directoryApps.disableApp(id)
      return
    }
    if (kind === 'catalog_app_v1') {
      if (!this.deps.appMarket || !digest) throw new Error('AppMarket and approval digest required')
      await this.deps.appMarket.apply(id, enabled ? 'enable' : 'disable', digest)
      return
    }
    if (kind === 'builtin_pack') {
      if (!this.deps.packRegistry?.runtime) throw new Error('ScenarioPackRuntime unavailable')
      await this.deps.packRegistry.runtime.change(id, enabled ? 'enable' : 'disable')
      return
    }
    const loader = this.deps.scenarioLoader ?? this.deps.packRegistry?.getDynamicLoader()
    if (!loader) throw new Error('ScenarioLoader unavailable')
    if (enabled) await loader.enablePack(id, digest)
    else await loader.disablePack(id)
  }
}
