import type { DatabaseSync } from 'node:sqlite'
import type { McpShapeTool } from '../chief/tools.ts'
import type { ChannelWriter, PackRoutineSeed, ScenarioPack, ScenarioPackRegistry } from '../pack-ports.ts'
import { packChoicesSql } from '../storage/migrations/049-delegation-lifecycle.ts'

type Release = (uninstall: boolean) => void | Promise<void>
type Install = (pack: ScenarioPack) => Release | Promise<Release>

export interface PackCapabilitiesChangedEvent {
  readonly packId: string
  readonly action: 'enable' | 'disable' | 'reload'
  readonly enabled: boolean
  readonly tools: boolean
  readonly resources: boolean
}

export interface ScenarioPackToolPlanePort {
  get?(name: string): McpShapeTool | undefined
  register?(tool: McpShapeTool, opts?: { replace?: boolean; sourceTag?: string }): unknown
  registerMany?(tools: readonly McpShapeTool[], opts?: { replace?: boolean; sourceTag?: string }): void
  unregisterBySource(sourceFilter: string): number
  toMcpTools?(opts?: Record<string, unknown>): readonly McpShapeTool[]
}

export interface ScenarioPackChannelRouterPort {
  mountPack(pack: ScenarioPack): () => void
}

export interface ScenarioPackRoutinePort {
  mountPack?(pack: ScenarioPack): () => void
  suspendPack?(packId: string): void
}

export interface ScenarioPackRuntimeOptions {
  toolPlane?: ScenarioPackToolPlanePort
  channelRouter?: ScenarioPackChannelRouterPort
  routinePort?: ScenarioPackRoutinePort
  onCapabilitiesChanged?: (event: PackCapabilitiesChangedEvent) => void | Promise<void>
  mcpServer?: { notifyCapabilitiesChanged(opts?: { tools?: boolean; resources?: boolean }): void | Promise<void> }
}

async function releaseAll(releases: readonly Release[], uninstall: boolean): Promise<void> {
  const errors: unknown[] = []
  for (const release of [...releases].reverse()) {
    try { await release(uninstall) } catch (error) { errors.push(error) }
  }
  if (errors.length) throw new AggregateError(errors, 'Scenario pack cleanup failed')
}

function requiresRestart(pack?: ScenarioPack): boolean {
  return Boolean(pack && (pack.observations?.length || pack.connectors?.length || pack.capabilities?.length || pack.createRuntimeConnectors ||
    pack.createVoiceService || pack.createPeopleDirectory || pack.policyDefaults || pack.firstPartyModelPrefixes?.length || pack.sensitiveEnvPatterns?.length ||
    pack.sensitiveAppNames?.length || pack.perceptionVocabulary || pack.imAppPatterns?.length || pack.urgentCategories?.length || pack.domainContractKeywords?.length ||
    pack.packAuthorizedDomains?.length || pack.recognizers?.length || pack.cardHandlers?.length))
}

/** One owner per engine. Startup, hot enable, and rollback use the same bindings. */
export class ScenarioPackRuntime {
  private readonly registry: ScenarioPackRegistry
  private readonly db: DatabaseSync
  private readonly owner: string
  private readonly load: (id: string) => Promise<ScenarioPack | null | undefined>
  private readonly opts: ScenarioPackRuntimeOptions
  private readonly bindings: Install[] = []
  private readonly mounted = new Map<string, Release[]>()
  private readonly managed = new Set<string>()
  private readonly packToolLayers = new Map<string, Map<string, McpShapeTool>>()
  private readonly activeTools = new Map<string, McpShapeTool>()
  private readonly packRoutineLayers = new Map<string, Map<string, PackRoutineSeed & { packId: string }>>()
  private readonly activeRoutines = new Map<string, PackRoutineSeed & { packId: string }>()
  private readonly packWriterLayers = new Map<string, Map<string, ChannelWriter & { packId: string }>>()
  private readonly activeWriters = new Map<string, ChannelWriter & { packId: string }>()
  private readonly activeWebhookHandlers = new Map<string, NonNullable<ScenarioPack['handleWebhookEvent']>>()
  private readonly portReleases = new Map<string, Array<(uninstall: boolean) => void>>()
  private readonly capabilityListeners = new Set<(event: PackCapabilitiesChangedEvent) => void | Promise<void>>()
  private pending: Promise<unknown> = Promise.resolve()

  constructor(
    registry: ScenarioPackRegistry,
    db: DatabaseSync,
    owner: string,
    load: (id: string) => Promise<ScenarioPack | null | undefined>,
    opts: ScenarioPackRuntimeOptions = {},
  ) {
    this.registry = registry
    this.db = db
    this.owner = owner
    this.load = load
    this.opts = opts
    db.exec(packChoicesSql)
    if (!registry.runtime) registry.runtime = this
    for (const pack of registry.list()) {
      this.managed.add(pack.id)
      this.indexPackMaps(pack)
    }
  }

  onCapabilitiesChanged(listener: (event: PackCapabilitiesChangedEvent) => void | Promise<void>): () => void {
    this.capabilityListeners.add(listener)
    return () => { this.capabilityListeners.delete(listener) }
  }

  private async emitCapabilitiesChanged(event: PackCapabilitiesChangedEvent): Promise<void> {
    if (this.opts.onCapabilitiesChanged) await this.opts.onCapabilitiesChanged(event)
    if (this.opts.mcpServer) await this.opts.mcpServer.notifyCapabilitiesChanged({ tools: event.tools, resources: event.resources })
    for (const listener of [...this.capabilityListeners]) {
      await listener(event)
    }
  }

  private refreshLayeredMap<T>(layersMap: Map<string, Map<string, T>>, activeMap: Map<string, T>, key: string): void {
    const layers = layersMap.get(key)
    if (!layers || layers.size === 0) {
      layersMap.delete(key)
      activeMap.delete(key)
      return
    }
    const sorted = [...layers.entries()].sort(([a], [b]) => a.localeCompare(b))
    activeMap.set(key, sorted.at(-1)![1])
  }

  private indexPackMaps(pack: ScenarioPack): void {
    this.unindexPackMaps(pack.id, false)
    const cleanups: Array<(uninstall: boolean) => void> = []

    for (const tool of pack.tools ?? []) {
      let layers = this.packToolLayers.get(tool.name)
      if (!layers) { layers = new Map(); this.packToolLayers.set(tool.name, layers) }
      layers.set(pack.id, tool)
      this.refreshLayeredMap(this.packToolLayers, this.activeTools, tool.name)
    }
    if (this.opts.toolPlane && (pack.tools?.length ?? 0) > 0) {
      const sourceTag = `pack:${pack.id}`
      if (this.opts.toolPlane.registerMany) {
        this.opts.toolPlane.registerMany(pack.tools!, { replace: true, sourceTag })
      } else if (this.opts.toolPlane.register) {
        for (const t of pack.tools!) this.opts.toolPlane.register(t, { replace: true, sourceTag })
      }
      cleanups.push(() => { this.opts.toolPlane?.unregisterBySource(sourceTag) })
    }

    for (const routine of pack.routines ?? []) {
      const key = routine.routineId ?? `${pack.id}.${routine.kind}.${routine.title}`
      let layers = this.packRoutineLayers.get(key)
      if (!layers) { layers = new Map(); this.packRoutineLayers.set(key, layers) }
      layers.set(pack.id, { ...routine, packId: pack.id })
      this.refreshLayeredMap(this.packRoutineLayers, this.activeRoutines, key)
    }
    if (this.opts.routinePort?.mountPack) {
      const off = this.opts.routinePort.mountPack(pack)
      cleanups.push(() => off())
    } else if (this.opts.routinePort?.suspendPack) {
      cleanups.push((uninstall) => { if (uninstall) this.opts.routinePort?.suspendPack?.(pack.id) })
    }

    for (const writer of pack.channelWriters ?? []) {
      let layers = this.packWriterLayers.get(writer.channelId)
      if (!layers) { layers = new Map(); this.packWriterLayers.set(writer.channelId, layers) }
      layers.set(pack.id, { ...writer, packId: pack.id })
      this.refreshLayeredMap(this.packWriterLayers, this.activeWriters, writer.channelId)
    }
    if (pack.handleWebhookEvent) {
      this.activeWebhookHandlers.set(pack.id, pack.handleWebhookEvent)
    }
    if (this.opts.channelRouter) {
      const off = this.opts.channelRouter.mountPack(pack)
      cleanups.push(() => off())
    }
    if (cleanups.length > 0) this.portReleases.set(pack.id, cleanups)
  }

  private unindexPackMaps(packId: string, uninstall: boolean): void {
    const cleanups = this.portReleases.get(packId)
    this.portReleases.delete(packId)
    for (const fn of [...(cleanups ?? [])].reverse()) fn(uninstall)

    for (const [toolName, layers] of [...this.packToolLayers.entries()]) {
      if (layers.delete(packId)) this.refreshLayeredMap(this.packToolLayers, this.activeTools, toolName)
    }
    for (const [routineKey, layers] of [...this.packRoutineLayers.entries()]) {
      if (layers.delete(packId)) this.refreshLayeredMap(this.packRoutineLayers, this.activeRoutines, routineKey)
    }
    for (const [channelId, layers] of [...this.packWriterLayers.entries()]) {
      if (layers.delete(packId)) this.refreshLayeredMap(this.packWriterLayers, this.activeWriters, channelId)
    }
    this.activeWebhookHandlers.delete(packId)
  }

  /**
   * Returns an immutable point-in-time list of currently mounted tools.
   * Already-started async executions finish cleanly if a pack is disabled mid-flight,
   * whereas new invocations through a saved reference after unmount fail closed.
   */
  snapshotActiveTools(): readonly McpShapeTool[] {
    if (this.opts.toolPlane?.toMcpTools) {
      const planeTools = this.opts.toolPlane.toMcpTools()
      return Object.freeze(planeTools.map((t) => {
        const execute: McpShapeTool['execute'] = (input, ctx) => Promise.resolve(t.execute(input, ctx))
        return Object.freeze({ ...t, execute })
      }))
    }
    return Object.freeze([...this.activeTools.values()].map((t) => {
      const execute: McpShapeTool['execute'] = (input, ctx) => {
        const live = this.activeTools.get(t.name)
        if (!live) {
          return Promise.reject(new Error(`Tool '${t.name}' is disabled or unmounted`))
        }
        return Promise.resolve(live.execute(input, ctx))
      }
      return Object.freeze({ ...t, execute })
    }))
  }

  getActiveTools(): ReadonlyMap<string, McpShapeTool> {
    return new Map(this.activeTools)
  }

  getActiveRoutines(): ReadonlyMap<string, PackRoutineSeed & { packId: string }> {
    return new Map(this.activeRoutines)
  }

  getActiveChannelWriters(): ReadonlyMap<string, ChannelWriter & { packId: string }> {
    return new Map(this.activeWriters)
  }

  getActiveWebhookHandlers(): ReadonlyMap<string, NonNullable<ScenarioPack['handleWebhookEvent']>> {
    return new Map(this.activeWebhookHandlers)
  }

  rememberDynamicChoice(id: string, enabled: boolean) {
    if (enabled) this.db.prepare('DELETE FROM scenario_pack_choices WHERE owner=? AND pack=?').run(this.owner, id)
    else this.saveChoice(id, false)
  }

  disabledPacks(): Set<string> {
    return new Set(this.db.prepare('SELECT pack FROM scenario_pack_choices WHERE owner=? AND enabled=0').all(this.owner).map(row => String(row.pack)))
  }

  async restoreChoices(): Promise<void> {
    for (const row of this.db.prepare('SELECT pack,enabled FROM scenario_pack_choices WHERE owner=? ORDER BY pack').all(this.owner)) {
      const id = String(row.pack)
      if (!row.enabled) {
        this.registry.unregister(id)
        this.unindexPackMaps(id, true)
      } else if (!this.registry.get(id)) {
        const pack = await this.load(id)
        if (pack) {
          this.registry.register(pack)
          this.managed.add(pack.id)
          this.indexPackMaps(pack)
        }
      }
    }
  }

  async bind(install: Install): Promise<void> {
    const added = new Map<string, Release>()
    try {
      for (const pack of this.registry.list()) {
        if (this.managed.has(pack.id)) added.set(pack.id, await install(pack))
      }
    } catch (err) {
      await releaseAll([...added.values()], false)
      throw err
    }
    this.bindings.push(install)
    for (const [id, release] of added) this.mounted.set(id, [...(this.mounted.get(id) ?? []), release])
  }

  private async mount(pack: ScenarioPack): Promise<void> {
    const releases: Release[] = []
    try {
      for (const install of this.bindings) releases.push(await install(pack))
      this.registry.register(pack)
      this.managed.add(pack.id)
      this.indexPackMaps(pack)
      this.mounted.set(pack.id, releases)
    } catch (error) {
      this.unindexPackMaps(pack.id, true)
      await releaseAll(releases, true)
      throw error
    }
  }

  private async unmount(id: string, uninstall: boolean): Promise<void> {
    const releases = this.mounted.get(id) ?? []
    if (uninstall) this.registry.unregister(id)
    await releaseAll(releases, uninstall)
    this.unindexPackMaps(id, uninstall)
    this.mounted.delete(id)
  }

  async activateApp(pack: ScenarioPack) {
    if (!pack.id.startsWith('app.') || this.registry.get(pack.id)) throw new Error('Application id in use')
    await this.mount(pack)
  }

  async retireApp(pack: ScenarioPack) {
    if (this.registry.get(pack.id) !== pack) return
    await this.unmount(pack.id, true)
    this.managed.delete(pack.id)
  }

  change(id: string, action: 'enable' | 'disable' | 'reload'): Promise<{ enabled: boolean; version?: string; restartRequired?: boolean }> {
    const operation = this.pending.then(async () => {
      const previous = this.registry.get(id)
      if (previous && !this.managed.has(id)) throw new Error('Use the dynamic plugin lifecycle for ' + id)
      const next = action === 'disable' ? undefined : action === 'enable' && previous ? previous : (await this.load(id) ?? undefined)
      if (action !== 'disable' && (!next || next.id !== id)) throw new Error('Scenario pack unavailable: ' + id)
      const changing = Boolean(previous !== next || (action === 'reload' && next))
      if (changing && (requiresRestart(previous) || requiresRestart(next))) {
        if (action !== 'reload') this.saveChoice(id, Boolean(next))
        return { enabled: Boolean(previous), version: previous?.version, restartRequired: true }
      }
      if (changing) {
        if (previous) await this.unmount(id, true)
        try {
          if (next) await this.mount(next)
        } catch (error) {
          if (previous) await this.mount(previous)
          throw error
        }
      }
      this.saveChoice(id, Boolean(next))
      if (changing) {
        await this.emitCapabilitiesChanged({
          packId: id,
          action,
          enabled: Boolean(next),
          tools: true,
          resources: true,
        })
      }
      return { enabled: Boolean(next), version: next?.version }
    })
    this.pending = operation.catch(() => {})
    return operation
  }

  private saveChoice(id: string, enabled: boolean): void {
    this.db.prepare('INSERT INTO scenario_pack_choices VALUES(?,?,?) ON CONFLICT(owner,pack) DO UPDATE SET enabled=excluded.enabled')
      .run(this.owner, id, Number(enabled))
  }

  async close(): Promise<void> {
    await this.pending
    for (const id of [...this.mounted.keys()].reverse()) await this.unmount(id, false)
    for (const id of [...this.portReleases.keys()].reverse()) this.unindexPackMaps(id, false)
  }
}
