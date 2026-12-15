import {
  type CanonicalToolDescriptor,
  type HookBus,
  type HookRegistration,
  readMecEnv,
  type ToolDefaultPolicy,
  type UnifiedToolPlane,
} from '../core/sdk/index.ts'
import { McpClientHub, type McpTransportFactory, type RegisteredMcpTool } from '../core/sdk/plugin-host.ts'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  buildCanonicalPluginSigningPayload,
  isSemverCompatible,
  resolveContainedPluginFile,
  validateDeclaredPermissions,
  computePluginDirectoryDigest,
  verifyPluginIntegrity,
  resolvePluginMcpCommand,
  verifyPluginSignature,
} from './dynamic-loader-security.ts'
import {
  CURRENT_PLUGIN_ENGINE_VERSION,
  dynamicPackManifestSchema,
  PLUGIN_PERMISSION_SCOPES,
  pluginKinds,
  pluginManifestSchema,
  registerLegacyHooksOnBus,
  type AfterToolCallHookContext,
  type BeforeDraftSubmitHookContext,
  type BeforeDraftSubmitHookResult,
  type BeforeToolCallHookContext,
  type BeforeToolCallHookResult,
  type DynamicPackLoaderOptions,
  type DynamicPackManifest,
  type DynamicPackStatusEntry,
  type DynamicPluginLoaderOptions,
  type EventIngestedHookContext,
  type LoadedPackRecord,
  type PackHooks,
  type PluginApiContext,
  type PluginHooks,
  type PluginKind,
  type PluginManifest,
  type PluginPermissionScope,
  type PluginStatusEntry,
  type SessionCompletedHookContext,
  type TrustedPluginPublicKeys,
} from './dynamic-loader-types.ts'
import type { ScenarioPack, ScenarioPackRegistry } from './types.ts'

export {
  buildCanonicalPluginSigningPayload,
  CURRENT_PLUGIN_ENGINE_VERSION,
  dynamicPackManifestSchema,
  isSemverCompatible,
  PLUGIN_PERMISSION_SCOPES,
  pluginKinds,
  pluginManifestSchema,
  resolveContainedPluginFile,
  validateDeclaredPermissions,
  computePluginDirectoryDigest,
  verifyPluginIntegrity,
  resolvePluginMcpCommand,
  verifyPluginSignature,
}
export type {
  AfterToolCallHookContext,
  BeforeDraftSubmitHookContext,
  BeforeDraftSubmitHookResult,
  BeforeToolCallHookContext,
  BeforeToolCallHookResult,
  DynamicPackLoaderOptions,
  DynamicPackManifest,
  DynamicPackStatusEntry,
  DynamicPluginLoaderOptions,
  EventIngestedHookContext,
  PackHooks,
  PluginApiContext,
  PluginHooks,
  PluginKind,
  PluginManifest,
  PluginPermissionScope,
  PluginStatusEntry,
  SessionCompletedHookContext,
  TrustedPluginPublicKeys,
}

function resolveDefaultPluginsDir(): string {
  const envState = readMecEnv(process.env, 'MEC_STATE_DIR')?.trim()
  const baseDir = envState ? resolve(envState) : join(homedir(), '.mec')
  return join(baseDir, 'plugins')
}

export class DynamicPackLoader {
  readonly pluginsDir: string
  readonly hostVersion: string
  readonly hookBus?: HookBus
  readonly packRegistry?: ScenarioPackRegistry
  readonly mcpClientHub: McpClientHub
  readonly toolPlane?: UnifiedToolPlane
  private readonly ownsMcpClientHub: boolean
  private readonly trustedPluginIds: Set<string>
  private readonly trustedPublicKeys?: TrustedPluginPublicKeys
  private readonly pluginGrants: NonNullable<DynamicPackLoaderOptions['pluginGrants']>
  private readonly requireIntegrity: boolean
  private readonly mcpTransportFactory?: McpTransportFactory
  private readonly states = new Map<string, LoadedPackRecord>()
  private readonly disabledIds: Set<string>
  private importNonce = 0

  constructor(options: DynamicPackLoaderOptions = {}) {
    this.pluginsDir = resolve(options.pluginsDir ?? resolveDefaultPluginsDir())
    this.hostVersion = options.hostVersion ?? CURRENT_PLUGIN_ENGINE_VERSION
    this.trustedPluginIds = new Set(options.trustedPluginIds ?? [])
    this.disabledIds = new Set(options.disabledIds ?? [])
    this.trustedPublicKeys = options.trustedPublicKeys
    this.hookBus = options.hookBus
    this.packRegistry = options.packRegistry
    this.toolPlane = options.toolPlane
    this.pluginGrants = options.pluginGrants ?? {}
    this.requireIntegrity = options.requireIntegrity ?? false
    this.mcpTransportFactory = options.mcpTransportFactory
    this.ownsMcpClientHub = !options.mcpClientHub
    this.mcpClientHub = options.mcpClientHub ?? new McpClientHub({
      ...(this.mcpTransportFactory ? { transportFactory: this.mcpTransportFactory } : {}),
    })
  }

  async loadAll(): Promise<{ loaded: string[]; failed: Array<{ id: string; error: string }> }> {
    const loaded: string[] = []
    const failed: Array<{ id: string; error: string }> = []
    if (!existsSync(this.pluginsDir)) {
      return { loaded, failed }
    }
    const entries = readdirSync(this.pluginsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const pluginDir = join(this.pluginsDir, entry.name)
      const manifestPath = join(pluginDir, 'plugin.json')
      if (!existsSync(manifestPath)) continue
      try {
        const record = await this.loadPack(pluginDir)
        if (record.loaded) loaded.push(record.manifest.id)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        failed.push({ id: entry.name, error: msg })
      }
    }
    return { loaded, failed }
  }

  private verifyPackTrust(pluginDir: string, manifest: PluginManifest, isHostTrustedId: boolean): LoadedPackRecord['trust'] {
    if (this.requireIntegrity && !manifest.integrity) {
      throw new Error(`Plugin '${manifest.id}' missing required SHA-256 integrity hash`)
    }
    const directoryDigest = manifest.integrity || manifest.signature
      ? computePluginDirectoryDigest(pluginDir, manifest)
      : undefined
    if (manifest.integrity && directoryDigest && !verifyPluginIntegrity(directoryDigest, manifest.integrity)) {
      throw new Error(`SHA-256 directory integrity mismatch for plugin '${manifest.id}'`)
    }

    const hasConfiguredPublicKeys = Array.isArray(this.trustedPublicKeys)
      ? this.trustedPublicKeys.length > 0
      : Boolean(this.trustedPublicKeys && Object.keys(this.trustedPublicKeys).length > 0)
    let isSignatureTrusted = false
    if (manifest.signature && directoryDigest && hasConfiguredPublicKeys) {
      isSignatureTrusted = verifyPluginSignature({
        directoryDigest,
        manifest,
        trustedPublicKeys: this.trustedPublicKeys,
      })
      if (!isSignatureTrusted) {
        throw new Error(`Cryptographic signature verification failed for plugin '${manifest.id}'`)
      }
    }

    return isHostTrustedId || isSignatureTrusted ? 'trusted' : 'untrusted'
  }

  async loadPlugin(pluginDirInput: string): Promise<LoadedPackRecord> {
    return await this.loadPack(pluginDirInput)
  }

  async loadPack(pluginDirInput: string): Promise<LoadedPackRecord> {
    const pluginDir = resolve(pluginDirInput)
    const manifestPath = join(pluginDir, 'plugin.json')
    if (!existsSync(manifestPath)) {
      throw new Error(`Missing plugin.json in ${pluginDir}`)
    }
    const rawJson = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown
    const manifest = pluginManifestSchema.parse(rawJson)

    const engineConstraint = manifest.engineVersion ?? manifest.engines?.mec ?? manifest.engines?.supamec
    if (engineConstraint && !isSemverCompatible(this.hostVersion, engineConstraint)) {
      throw new Error(
        `Plugin '${manifest.id}' requires engine '${engineConstraint}', incompatible with host '${this.hostVersion}'`,
      )
    }

    validateDeclaredPermissions(manifest, [])

    const disabledByHost = this.disabledIds.has(manifest.id)
    const grant = Object.hasOwn(this.pluginGrants, manifest.id) ? this.pluginGrants[manifest.id] : undefined
    const isHostTrustedId = this.trustedPluginIds.has(manifest.id)
    if ((grant || isHostTrustedId) && realpathSync(pluginDir) !== join(realpathSync(this.pluginsDir), manifest.id)) {
      throw new Error(`Plugin '${manifest.id}' host policy requires the matching installed directory`)
    }

    const existing = this.states.get(manifest.id)
    if (existing && existing.sourceDir !== pluginDir) {
      throw new Error(`Plugin '${manifest.id}' is already installed from a different directory`)
    }
    const cleanupFns: Array<() => Promise<void> | void> = []

    const trust = disabledByHost
      ? existing?.trust ?? (isHostTrustedId ? 'trusted' : 'untrusted')
      : this.verifyPackTrust(pluginDir, manifest, isHostTrustedId)
    if (existing?.loaded && existing.trust === 'trusted' && trust !== 'trusted') {
      throw new Error(`Plugin '${manifest.id}' requires host trust for replacement`)
    }
    if (disabledByHost || manifest.enabled === false) {
      await this.unloadPack(manifest.id)
      const disabledRecord: LoadedPackRecord = {
        manifest,
        sourceDir: pluginDir,
        trust,
        enabled: false,
        loaded: false,
        cleanupFns,
      }
      this.states.set(manifest.id, disabledRecord)
      return disabledRecord
    }

    const entrypointName = manifest.entrypoint ?? (
      existsSync(join(pluginDir, 'index.ts'))
        ? 'index.ts'
        : existsSync(join(pluginDir, 'index.mjs'))
          ? 'index.mjs'
          : 'index.js'
    )

    if (trust === 'untrusted') {
      const cmd = manifest.mcp
        ? resolvePluginMcpCommand(pluginDir, manifest.mcp.command, grant?.allowedMcpCommands ?? [])
        : process.execPath
      const args = manifest.mcp?.args ?? [resolveContainedPluginFile(pluginDir, entrypointName)]
      const requestedDomains = grant?.allowedDomains ?? []
      const effectivePermissions = (grant?.permissions ?? []).filter(scope =>
        manifest.permissions.includes(scope) && (scope !== 'network' || requestedDomains.length > 0))
      const allowedDomains = effectivePermissions.includes('network') ? requestedDomains : []
      // Seatbelt (bwrap on Linux) confines sockets to the authenticated host broker.
      const sandboxMode = allowedDomains.length > 0 ? 'seatbelt' : manifest.mcp?.sandbox ?? 'seatbelt'
      const serverId = `plugin_${manifest.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`
      const serverEntry = {
        command: cmd,
        args,
        cwd: pluginDir,
        sandbox: sandboxMode,
        readOnly: !effectivePermissions.includes('fs'),
        allowNetwork: allowedDomains.length > 0,
        allowedDomains,
        sensitivityCeiling: 'normal' as const,
        requiresApproval: !effectivePermissions.includes('tools'),
      }
      await this.unloadPack(manifest.id)
      try {
        const discovered = await this.mcpClientHub.registerManagedServer(serverId, serverEntry, {
          skipToolPlaneSync: true,
        })
        this.syncUntrustedPluginToolsToToolPlane(manifest.id, discovered, sandboxMode, effectivePermissions)
      } catch (error) {
        this.toolPlane?.unregisterBySource(`plugin:${manifest.id}`)
        await this.mcpClientHub.unregisterManagedServer(serverId)
        throw error
      }
      cleanupFns.push(async () => {
        this.toolPlane?.unregisterBySource(`plugin:${manifest.id}`)
        await this.mcpClientHub.unregisterManagedServer(serverId)
      })

      const record: LoadedPackRecord = {
        manifest,
        sourceDir: pluginDir,
        trust,
        enabled: true,
        loaded: true,
        mcpServerId: serverId,
        effectivePermissions,
        cleanupFns,
      }
      this.states.set(manifest.id, record)
      return record
    }

    const entryReal = resolveContainedPluginFile(pluginDir, entrypointName)

    await this.unloadPack(manifest.id)
    this.importNonce += 1
    const modUrl = `${pathToFileURL(entryReal).href}?v=${this.importNonce}`
    const imported = await import(modUrl) as Record<string, unknown>

    let registeredHooks: PluginHooks | undefined
    let registeredDispose: (() => Promise<void> | void) | undefined

    const candidatePack = (imported.pack ?? (
      imported.default && typeof imported.default === 'object' && 'id' in (imported.default as object) && 'version' in (imported.default as object)
        ? imported.default
        : undefined
    )) as ScenarioPack | undefined

    const registerTrustedPack = (pack: ScenarioPack) => {
      if (pack.id !== manifest.id) throw new Error('Signed manifest and scenario pack IDs must match')
      if (pack.tools?.length) {
        validateDeclaredPermissions(manifest, ['tools'])
      }
      if ((pack.channelWriters?.length ?? 0) > 0) {
        validateDeclaredPermissions(manifest, ['outbound'])
      }
      this.packRegistry?.register(pack)
      if (this.hookBus && pack.hooks && pack.hooks.length > 0) {
        for (const h of pack.hooks) {
          cleanupFns.push(this.hookBus.register(h))
        }
      }
      if (this.toolPlane && pack.tools?.length) {
        const source = `pack:${pack.id}` as const
        for (const t of pack.tools ?? []) {
          this.toolPlane.register({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
            readOnly: t.readOnly,
            replay: t.replay ?? (t.readOnly ? 'safe' : 'unsafe'),
            source,
            category: t.readOnly ? 'read' : 'external_write',
            defaultPolicy: t.readOnly ? 'always_allow' : 'require_approval',
            sandboxRequirement: 'in_process_safe',
            execute: (input, ctx) => {
              return t.execute(input, {
                ...(ctx as unknown as Record<string, unknown>),
                owner: ctx.owner,
                origin: ctx.origin ?? 'agent_inferred',
              } as never)
            },
          }, { replace: true })
        }
      }
      cleanupFns.push(() => {
        this.toolPlane?.unregisterBySource(`pack:${pack.id}`)
        this.packRegistry?.unregister(pack.id)
      })
    }

    if (candidatePack) {
      registerTrustedPack(candidatePack)
    }

    const exportedPlugin = (imported.plugin ?? (
      imported.default && typeof imported.default === 'object' && 'hooks' in (imported.default as object)
        ? imported.default
        : undefined
    )) as { hooks?: PluginHooks; dispose?: () => Promise<void> | void } | undefined

    if (exportedPlugin?.hooks) {
      registeredHooks = exportedPlugin.hooks
      registeredDispose = exportedPlugin.dispose
    }

    const registerFn = (typeof imported.register === 'function'
      ? imported.register
      : typeof imported.default === 'function'
        ? imported.default
        : undefined) as ((api: PluginApiContext) => Promise<void> | void) | undefined

    if (registerFn) {
      const api: PluginApiContext = {
        manifest,
        registerHook: (hook) => {
          if (hook.event === 'beforeMemoryWrite' || hook.event === 'onMemoryRead') {
            validateDeclaredPermissions(manifest, ['memory'])
          }
          if (hook.event === 'beforeDraftCreate' || hook.event === 'beforeOutboundSubmit') {
            validateDeclaredPermissions(manifest, ['outbound'])
          }
          if (hook.kind === 'http') {
            validateDeclaredPermissions(manifest, ['network'])
          }
          if (!this.hookBus) return
          const unreg = this.hookBus.register({ ...hook, id: `${manifest.id}:${hook.id}` } as HookRegistration)
          cleanupFns.push(unreg)
        },
        registerPack: (pack) => {
          registerTrustedPack(pack)
        },
        registerHooks: (hooks) => {
          registeredHooks = { ...(registeredHooks ?? {}), ...hooks }
        },
      }
      await registerFn(api)
    }

    if (registeredHooks?.beforeDraftSubmit) {
      validateDeclaredPermissions(manifest, ['outbound'])
    }
    if (registeredHooks?.beforeToolCall) {
      validateDeclaredPermissions(manifest, ['tools'])
    }
    if (registeredHooks && this.hookBus) {
      registerLegacyHooksOnBus(this.hookBus, manifest.id, registeredHooks, cleanupFns)
    }
    if (registeredDispose) {
      const disposeFn = registeredDispose
      cleanupFns.push(() => disposeFn())
    }

    const record: LoadedPackRecord = {
      manifest,
      sourceDir: pluginDir,
      trust,
      enabled: true,
      loaded: true,
      cleanupFns,
    }
    this.states.set(manifest.id, record)
    return record
  }

  async unloadPlugin(pluginId: string): Promise<boolean> {
    return await this.unloadPack(pluginId)
  }

  async unloadPack(pluginId: string): Promise<boolean> {
    const existing = this.states.get(pluginId)
    if (!existing) {
      return false
    }
    for (const fn of [...existing.cleanupFns].reverse()) {
      await fn()
    }
    existing.loaded = false
    this.states.delete(pluginId)
    return true
  }

  async enablePlugin(pluginId: string): Promise<PluginStatusEntry | null> {
    return await this.enablePack(pluginId)
  }

  async enablePack(pluginId: string): Promise<PluginStatusEntry | null> {
    this.disabledIds.delete(pluginId)
    const existing = this.states.get(pluginId)
    if (!existing) return null
    const reloaded = await this.loadPack(existing.sourceDir)
    return this.toStatusEntry(reloaded)
  }

  async disablePlugin(pluginId: string): Promise<PluginStatusEntry | null> {
    return await this.disablePack(pluginId)
  }

  async disablePack(pluginId: string): Promise<PluginStatusEntry | null> {
    this.disabledIds.add(pluginId)
    const existing = this.states.get(pluginId)
    if (!existing) return null
    for (const fn of [...existing.cleanupFns].reverse()) {
      await fn()
    }
    existing.cleanupFns = []
    existing.enabled = false
    existing.loaded = false
    return this.toStatusEntry(existing)
  }

  private syncUntrustedPluginToolsToToolPlane(
    pluginId: string,
    tools: readonly RegisteredMcpTool[],
    sandboxMode: 'seatbelt' | 'srt',
    effectivePermissions: readonly PluginPermissionScope[],
  ): void {
    if (!this.toolPlane) return
    const source = `plugin:${pluginId}` as const
    this.toolPlane.unregisterBySource(source)
    const defaultPolicy: ToolDefaultPolicy = effectivePermissions.includes('tools')
      ? 'always_allow'
      : 'require_approval'
    const sandboxRequirement =
      sandboxMode === 'seatbelt'
        ? (effectivePermissions.includes('fs') ? 'seatbelt_rw' : 'seatbelt_ro')
        : 'in_process_safe'

    for (const tool of tools) {
      const descriptor: CanonicalToolDescriptor<Record<string, unknown>, unknown> = {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        readOnly: tool.readOnly,
        replay: tool.replay,
        toolKind: tool.readOnly ? 'read' : 'write',
        connector: tool.serverId,
        source,
        category: tool.readOnly ? 'read' : 'external_write',
        defaultPolicy,
        sandboxRequirement,
        sensitivityCeiling: tool.sensitivityCeiling,
        execute: (input, ctx) => {
          return tool.execute((input ?? {}) as Record<string, unknown>, {
            maxSensitivity: ctx.maxSensitivity,
            taintTags: ctx.taintTags,
            policyGate: ctx.policyGate,
            owner: ctx.owner,
            enforceApproval: tool.requiresApproval,
          })
        },
      }
      this.toolPlane.register(descriptor, { replace: true })
    }
  }

  private toStatusEntry(r: LoadedPackRecord): PluginStatusEntry {
    return {
      id: r.manifest.id,
      name: r.manifest.name,
      version: r.manifest.version,
      kind: r.manifest.kind,
      enabled: r.enabled,
      loaded: r.loaded,
      trust: r.trust,
      permissions: r.trust === 'trusted' ? [...r.manifest.permissions] : [...(r.effectivePermissions ?? [])],
      sourceDir: r.sourceDir,
      ...(r.mcpServerId ? { mcpServerId: r.mcpServerId } : {}),
      ...(r.error ? { error: r.error } : {}),
    }
  }

  listPlugins(): PluginStatusEntry[] {
    return this.listPacks()
  }

  listPacks(): PluginStatusEntry[] {
    return [...this.states.values()]
      .map(r => this.toStatusEntry(r))
      .sort((a, b) => a.id.localeCompare(b.id))
  }

  async closeAll(): Promise<void> {
    for (const id of [...this.states.keys()]) {
      await this.unloadPack(id)
    }
    if (this.ownsMcpClientHub) {
      await this.mcpClientHub.close()
    }
  }
}

export const DynamicPluginLoader = DynamicPackLoader
