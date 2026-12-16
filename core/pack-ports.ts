import type { CoreContext } from './context.ts'
import type { McpShapeTool } from './chief/tools.ts'
import type { CardFallbackHandler, Recognizer } from './derive/recognizers/types.ts'
import type { ActionIntent, Category, ExtensibleSendChannel } from './domain.ts'
import type { AgentSpecSeed } from './harness/agent-spec.ts'
import type { AnyHookRegistration, HookBus } from './hooks/bus.ts'
import type { DualBrainKB, WrittenPageResult } from './knowledge/dual-brain.ts'
import type { TrustTag } from './knowledge/trust.ts'
import type { DynamicPackLoaderBuildOptions, DynamicPackLoaderPort, DynamicPackManifestSummary, DynamicPackStatusSummary } from './extensions/dynamic-pack-ports.ts'
import type { OutboundConnector } from './outbound/gate.ts'
import type { OutboundStore } from './outbound/intents.ts'
import type { Capability, Clock, ModelPort, UserSessionConnector, WriteResult } from './ports.ts'
import type { ConnectorManifest, ConnectorSetup } from './connectors/manifest.ts'
import type { SecretVault } from './security/vault.ts'
import type { CodeIntelStore } from './storage/code-intel-store.ts'
import type { PackHostStorePort } from './pack-storage-ports.ts'
import type { WorkspaceContextManager } from './workspace/context-manager.ts'

export type { DynamicPackLoaderBuildOptions, DynamicPackLoaderPort, DynamicPackManifestSummary,
  DynamicPackStatusSummary, PluginHostGrants } from './extensions/dynamic-pack-ports.ts'
export type { SourcePerception } from './perception/source-events.ts'
export type { UserSessionConnector } from './ports.ts'
export type { Change } from './domain.ts'
export type { ConnectorAccount, ConnectorManifest, ConnectorSetup, ConnectorSetupContext, ConnectorSetupField,
  ConnectorSetupResult } from './connectors/manifest.ts'

export interface PackCatalog {
  readonly builtinIds: readonly string[]
  readonly standaloneDefaults: readonly string[]
  /** Declarative listings, readable without loading a pack or contacting a source. */
  readonly connectorManifests?: readonly ConnectorManifest[]
  loadBuiltin(id: string, config?: Record<string, unknown>): ScenarioPack | null
  createDynamicLoader(options: DynamicPackLoaderBuildOptions): DynamicPackLoaderPort
}

export interface ScenarioPackChannel {
  readonly channelId: ExtensibleSendChannel
  readonly kind: string
  readonly displayName: string
  readonly requiresRedlineCheck: boolean
}

export interface ScenarioPackCategory {
  readonly id: Category
  readonly label: string
  readonly description?: string
}

export interface ScenarioPackCapabilityEntry {
  readonly id: string
  readonly entityTypes: readonly string[]
  readonly create?: (clock: Clock, opts?: Record<string, unknown>) => Capability
}

export interface ScenarioPackConnectorEntry {
  readonly id: string
  readonly displayName: string
  readonly kind: 'im' | 'replay' | 'forge' | 'research' | (string & {})
  /** Only a direct host mount or the pack's scoped runtime factory may instantiate this entry. */
  readonly requireExplicitMount?: boolean
  readonly create?: (opts: Record<string, unknown>) => UserSessionConnector
}

export interface OutboundDriftWarning {
  readonly oldValue: string
  readonly newValue: string
  readonly newSourceRef: string
  readonly decidedAt: string
  readonly topicKey: string
}

export interface ChannelWriterPreview {
  readonly summary: string
  readonly diff?: string
  readonly target?: string
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly driftWarning?: OutboundDriftWarning
}

export interface ChannelWriterRedlineResult {
  readonly blocked: boolean
  readonly redLines: readonly string[]
  readonly reason?: string
}

export type WorkPagePublisher = (input: { slug: string; title: string; content: string; source: string }) =>
  Promise<{ slug: string; version: string }>

export interface ChannelWriter {
  readonly channelId: ExtensibleSendChannel
  readonly displayName?: string
  previewDiff?(intent: ActionIntent): Promise<ChannelWriterPreview> | ChannelWriterPreview
  redlineCheck?(intent: ActionIntent): Promise<ChannelWriterRedlineResult> | ChannelWriterRedlineResult
  write(intent: ActionIntent, grant?: string): Promise<WriteResult>
  reconcile?(idempotencyKey: string): Promise<WriteResult>
}

export type DomainActionAdapter = ChannelWriter

export interface PackRoutineSeed {
  readonly routineId?: string
  readonly kind: 'cron' | 'event' | 'watch_diff' | 'sla_due' | 'daily_checkin'
  readonly title: string
  readonly scheduleExpr?: string | null
  readonly match?: Record<string, unknown> | null
  readonly agentSpecId?: string | null
  readonly enabled?: boolean
}

export interface PackPolicyDefaults {
  readonly isolatedDomainExclusions?: readonly string[]
  readonly allowedActionProtocols?: readonly string[]
  readonly modelPresets?: Readonly<Record<string, unknown>>
}

export interface PackCliProbe {
  readonly id: string
  readonly bin: string
  readonly args?: readonly string[]
  readonly hint?: string
}

export interface PackBootstrapContext {
  readonly context: Pick<CoreContext, 'commands' | 'sourceHooks'>
  readonly owner: string
  readonly hookBus?: HookBus
  readonly registry?: ScenarioPackRegistry
  readonly codeIntelStore?: CodeIntelStore
  readonly workspaceContextManager?: WorkspaceContextManager
  readonly activeWorkspaceRoot?: string | null
  readonly onError?: (error: unknown) => void
  readonly [key: string]: unknown
}

export type PackRuntimeCleanup = () => Promise<void> | void

export interface PackRuntimeConnectorContext {
  readonly tenant: string
  readonly owner: string
  readonly grantVersion: string
  readonly liveCliMode: boolean
  readonly writeEnabled: boolean
  readonly enabledInConfig?: boolean
  readonly connectorConfig?: Readonly<Record<string, unknown>>
  readonly clock: Clock
  readonly vault?: SecretVault
}

export interface PackRuntimeConnectorResult {
  readonly connectors?: Readonly<Record<string, UserSessionConnector>>
  readonly outboundConnector?: OutboundConnector
}

export interface VoiceTranscriptSegment {
  speaker: string
  track?: 'self' | 'remote'
  startMs: number
  endMs?: number
  text: string
  confidence?: number
  seq?: number
}

export interface VoiceMeetingTranscript {
  meetingId: string
  title: string
  owner: string
  selfSpeaker?: string
  startedAtIso: string
  source?: 'macos_coreaudio_tap' | 'asr_local' | 'lark_vc_minutes' | (string & {})
  participants?: readonly string[]
  segments: readonly VoiceTranscriptSegment[]
  summary?: string
  tags?: readonly string[]
}

export interface VoiceStreamChunkInput {
  owner?: string
  meetingId: string
  title?: string
  selfSpeaker?: string
  startedAtIso?: string
  source?: string
  seq?: number
  track: 'self' | 'remote'
  speaker?: string
  startMs: number
  endMs?: number
  text: string
  confidence?: number
  isFinal?: boolean
  final?: boolean
  tags?: readonly string[]
}

export interface VoiceExtractedLoop {
  loopId: string
  dedupeKey: string
  direction: 'i_owe' | 'owed_to_me' | 'waiting_on'
  title: string
  speaker: string
  sourceQuote: string
  entityKeys: string[]
}

export interface VoiceIngestResult {
  meetingId: string
  slug: string
  page?: WrittenPageResult
  openLoopsCreated: VoiceExtractedLoop[]
  summaryMarkdown: string
}

export interface VoiceStreamPort {
  ingestStreamChunk(chunk: VoiceStreamChunkInput): Promise<{
    meetingId: string
    track: 'self' | 'remote'
    bufferedCount: number
    finalized?: VoiceIngestResult
  }>
  finalizeStreamedMeeting(
    owner: string,
    meetingId: string,
    opts?: { title?: string; summary?: string; tags?: readonly string[]; nowMs?: number },
  ): Promise<VoiceIngestResult>
  ingestTranscript(
    transcript: VoiceMeetingTranscript,
    opts?: { trustTag?: TrustTag; nowMs?: number; triageModel?: ModelPort },
  ): Promise<VoiceIngestResult>
}

export type KnowledgePageWriter = Pick<DualBrainKB, 'writePage'>

export interface VoiceServiceFactoryDeps {
  readonly onTranscript?: (transcript: VoiceMeetingTranscript) => Promise<void>
  readonly dualBrain?: KnowledgePageWriter
  readonly store?: PackHostStorePort
  readonly loopLedger?: LoopLedgerPort
  readonly triageModel?: ModelPort
  readonly nowMs?: () => number
}

export interface PackWebhookEventContext {
  readonly owner: string
  readonly headers?: Readonly<Record<string, string | string[] | undefined>>
  readonly packKv?: PackKVStore
  readonly loopLedger?: LoopLedgerPort
  readonly nowMs?: number
}

export interface ChannelCapability {
  readonly channels: readonly ScenarioPackChannel[]
  readonly channelWriters?: readonly ChannelWriter[]
  readonly bindWorkPagePublisher?: (publish: WorkPagePublisher) => readonly ChannelWriter[]
}

export interface RecognitionCapability {
  readonly categories: readonly ScenarioPackCategory[]
  readonly recognizers: readonly Recognizer[]
  readonly cardHandlers?: readonly CardFallbackHandler[]
}

export interface ConnectorCapability {
  readonly capabilities: readonly ScenarioPackCapabilityEntry[]
  readonly connectors: readonly ScenarioPackConnectorEntry[]
  readonly createRuntimeConnectors?: (ctx: PackRuntimeConnectorContext) => PackRuntimeConnectorResult | undefined
  readonly connectorSetups?: readonly ConnectorSetup[]
}

export interface ToolCapability {
  readonly bindWorkspaceTools?: (ports: {
    codeIntelStore: CodeIntelStore
    getActiveWorkspaceRoot: () => string | null
  }) => readonly McpShapeTool[]
  readonly tools: readonly McpShapeTool[]
}

export interface RoutineCapability {
  readonly routines?: readonly PackRoutineSeed[]
  readonly agentPresets?: readonly AgentSpecSeed[]
}

export interface VoiceCapability {
  readonly createVoiceService: (deps: VoiceServiceFactoryDeps) => VoiceStreamPort
}

export interface WebhookCapability {
  readonly handleWebhookEvent: (payload: unknown, ctx: PackWebhookEventContext) => Promise<unknown> | unknown
}

export interface PerceptionVocabulary {
  readonly conceptAliases?: readonly { conceptId: string; terms: readonly string[] }[]
  readonly identifierPatterns?: readonly RegExp[]
  readonly ticketTerms?: readonly string[]
  readonly imAppPatterns?: readonly RegExp[]
}

export interface ScenarioPack extends
  Partial<ChannelCapability>, Partial<RecognitionCapability>, Partial<ConnectorCapability>,
  Partial<ToolCapability>, Partial<RoutineCapability>, Partial<VoiceCapability>, Partial<WebhookCapability> {
  readonly id: string
  readonly displayName: string
  readonly version: string
  readonly description?: string
  readonly observations?: readonly import('./connectors/observation-source.ts').ObservationEntry[]
  readonly packAuthorizedDomains?: readonly string[]
  readonly hooks?: readonly AnyHookRegistration[]
  readonly policyDefaults?: PackPolicyDefaults
  readonly uiLabels?: Readonly<Record<string, string>>
  readonly perceptionVocabulary?: Omit<PerceptionVocabulary, 'imAppPatterns'>
  readonly domainContractKeywords?: readonly string[]
  readonly imAppPatterns?: readonly RegExp[]
  readonly sensitiveAppNames?: readonly string[]
  readonly sensitiveEnvPatterns?: readonly string[]
  readonly firstPartyModelPrefixes?: readonly string[]
  readonly urgentCategories?: readonly string[]
  readonly cliProbes?: readonly PackCliProbe[]
  readonly bootstrapRuntime?: (ctx: PackBootstrapContext) => Promise<PackRuntimeCleanup | void> | PackRuntimeCleanup | void
}

/** Builtin factories expose their fully populated descriptors to direct callers. */
export interface BuiltinScenarioPack extends ScenarioPack {
  readonly channels: readonly ScenarioPackChannel[]
  readonly categories: readonly ScenarioPackCategory[]
  readonly recognizers: readonly Recognizer[]
  readonly capabilities: readonly ScenarioPackCapabilityEntry[]
  readonly connectors: readonly ScenarioPackConnectorEntry[]
  readonly tools: readonly McpShapeTool[]
  readonly uiLabels: Readonly<Record<string, string>>
}

export type ExtensionPack = ScenarioPack

export interface PackKVEntry<T = unknown> {
  owner: string
  packId: string
  scopeKey: string
  value: T
  updatedAt: number
}

export interface PackKVStore {
  get<T = unknown>(owner: string, packId: string, scopeKey: string): PackKVEntry<T> | null
  set<T = unknown>(owner: string, packId: string, scopeKey: string, value: T, nowMs?: number): PackKVEntry<T>
  list<T = unknown>(owner: string, packId: string, prefix?: string): PackKVEntry<T>[]
  delete(owner: string, packId: string, scopeKey: string): boolean
}

export interface LoopUpsertInput {
  loopId?: string
  owner: string
  kind: 'commitment' | 'waiting_for' | 'follow_up' | 'question' | 'obligation' | 'watch'
  title: string
  summary?: string
  dueAt?: number | null
  sourceRef?: string
  counterparty?: string
  metadata?: Record<string, unknown>
}

export interface LoopLedgerPort {
  upsertLoop(input: LoopUpsertInput): { loopId: string; status: string }
  linkEntity?(loopId: string, entityKey: string, linkKind?: string, createdAt?: number): void
  resolveLoop(owner: string, loopId: string, resolution?: string): boolean
  listOpenLoops(owner: string, opts?: { kind?: string; limit?: number }): Array<{
    loopId: string
    kind: string
    title: string
    status: string
    dueAt: number | null
    sourceRef: string | null
  }>
}

export type PackRelease = (uninstall: boolean) => void | Promise<void>

export class ScenarioPackRegistry {
  catalog?: PackCatalog

  constructor(catalog?: PackCatalog) {
    this.catalog = catalog
  }

  loadBuiltin(id: string, config?: Record<string, unknown>): ScenarioPack | null {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(id)) throw new Error(`Invalid extension pack id '${id}'`)
    return this.catalog?.loadBuiltin(id, config) ?? null
  }

  voiceCapability(): VoiceCapability | undefined {
    return this.list().find((pack): pack is ScenarioPack & VoiceCapability => typeof pack.createVoiceService === 'function')
  }

  runtime?: {
    activateApp?(pack: ScenarioPack): Promise<void>
    retireApp?(pack: ScenarioPack): Promise<void>
    rememberDynamicChoice?(id: string, enabled: boolean): void
    disabledPacks(): Set<string>
    bind(install: (pack: ScenarioPack) => PackRelease | Promise<PackRelease>): Promise<void>
    change(id: string, action: 'enable' | 'disable' | 'reload'): Promise<{ enabled: boolean; version?: string; restartRequired?: boolean }>
  }
  private readonly packs = new Map<string, ScenarioPack>()
  private dynamicLoader?: DynamicPackLoaderPort
  private readonly retireHandlers = new Map<ScenarioPack, Set<() => void>>()

  onRetired(pack: ScenarioPack, stop: () => void): void {
    if (this.packs.get(pack.id) !== pack) { stop(); return }
    const handlers = this.retireHandlers.get(pack) ?? new Set()
    handlers.add(stop)
    this.retireHandlers.set(pack, handlers)
  }

  register(pack: ScenarioPack, opts: { replace?: boolean } = {}): ScenarioPack {
    if (!pack.id.trim()) {
      throw new Error('ScenarioPack id must be non-empty')
    }
    if (!opts.replace && this.packs.has(pack.id)) {
      throw new Error(`Duplicate ScenarioPack id: ${pack.id}`)
    }
    if (opts.replace && this.packs.get(pack.id) !== pack) this.unregister(pack.id)
    this.packs.set(pack.id, pack)
    return pack
  }

  unregister(packId: string): boolean {
    const id = packId.trim()
    if (!id) return false
    const pack = this.packs.get(id)
    if (!pack) return false
    this.packs.delete(id)
    const handlers = this.retireHandlers.get(pack)
    this.retireHandlers.delete(pack)
    for (const stop of handlers ?? []) stop()
    return true
  }

  get(id: string): ScenarioPack | undefined {
    return this.packs.get(id)
  }

  list(): ScenarioPack[] {
    return [...this.packs.values()].sort((a, b) => a.id.localeCompare(b.id))
  }

  allChannels(): Array<ScenarioPackChannel & { packId: string }> {
    const out: Array<ScenarioPackChannel & { packId: string }> = []
    for (const pack of this.list()) {
      for (const ch of pack.channels ?? []) {
        out.push({ ...ch, packId: pack.id })
      }
    }
    return out
  }

  allCategories(): ScenarioPackCategory[] {
    const seen = new Map<string, ScenarioPackCategory>()
    for (const pack of this.list()) {
      for (const cat of pack.categories ?? []) {
        if (!seen.has(cat.id)) seen.set(cat.id, cat)
      }
    }
    return [...seen.values()]
  }

  allRecognizers(): Recognizer[] {
    const seen = new Map<string, Recognizer>()
    for (const pack of this.list()) {
      for (const rec of pack.recognizers ?? []) {
        if (!seen.has(rec.id)) seen.set(rec.id, rec)
      }
    }
    return [...seen.values()]
  }

  getRecognizers(): Recognizer[] {
    return this.allRecognizers()
  }

  allCardHandlers(): CardFallbackHandler[] {
    const seen = new Map<string, CardFallbackHandler>()
    for (const pack of this.list()) {
      for (const handler of pack.cardHandlers ?? []) {
        if (!seen.has(handler.id)) seen.set(handler.id, handler)
      }
    }
    return [...seen.values()]
  }

  getCardHandlers(): CardFallbackHandler[] {
    return this.allCardHandlers()
  }

  allHooks(): AnyHookRegistration[] {
    const out: AnyHookRegistration[] = []
    for (const pack of this.list()) {
      for (const hook of pack.hooks ?? []) {
        out.push(hook)
      }
    }
    return out
  }

  allDomainContractKeywords(): string[] {
    const out = new Set<string>()
    for (const pack of this.list()) {
      for (const kw of pack.domainContractKeywords ?? []) {
        if (kw.trim()) out.add(kw.trim())
      }
    }
    return [...out]
  }

  allSensitiveAppNames(): string[] {
    const out = new Set<string>()
    for (const pack of this.list()) {
      for (const name of pack.sensitiveAppNames ?? []) {
        if (name.trim()) out.add(name.trim())
      }
    }
    return [...out]
  }

  allSensitiveEnvPatterns(): string[] {
    const out = new Set<string>()
    for (const pat of this.list().flatMap(p => p.sensitiveEnvPatterns ?? [])) {
      if (pat.trim()) out.add(pat.trim())
    }
    return [...out]
  }

  allFirstPartyModelPrefixes(): string[] {
    const out = new Set<string>()
    for (const pack of this.list()) {
      for (const prefix of pack.firstPartyModelPrefixes ?? []) {
        if (prefix.trim()) out.add(prefix.trim().toLowerCase())
      }
    }
    return [...out]
  }

  perceptionVocabulary(): PerceptionVocabulary {
    const packs = this.list()
    return {
      conceptAliases: packs.flatMap(pack => pack.perceptionVocabulary?.conceptAliases ?? []),
      identifierPatterns: packs.flatMap(pack => pack.perceptionVocabulary?.identifierPatterns ?? []),
      ticketTerms: packs.flatMap(pack => pack.perceptionVocabulary?.ticketTerms ?? []),
      imAppPatterns: packs.flatMap(pack => pack.imAppPatterns ?? []),
    }
  }

  allUrgentCategories(): string[] {
    const out = new Set<string>()
    for (const pack of this.list()) {
      for (const cat of pack.urgentCategories ?? []) {
        if (cat.trim()) out.add(cat.trim().toLowerCase())
      }
    }
    return [...out]
  }

  allCliProbes(): Array<PackCliProbe & { packId: string }> {
    const out: Array<PackCliProbe & { packId: string }> = []
    for (const pack of this.list()) {
      for (const probe of pack.cliProbes ?? []) {
        out.push({ ...probe, packId: pack.id })
      }
    }
    return out
  }

  private async ensureDynamicLoader(
    pluginsDir?: string,
    opts: Omit<DynamicPackLoaderBuildOptions, 'pluginsDir' | 'packRegistry'> = {},
  ): Promise<DynamicPackLoaderPort> {
    if (!this.dynamicLoader || (pluginsDir && this.dynamicLoader.pluginsDir !== pluginsDir)) {
      if (!this.catalog) throw new Error('A dynamic pack loader must be supplied by the host')
      this.dynamicLoader = this.catalog.createDynamicLoader({
        ...opts,
        ...(pluginsDir ? { pluginsDir } : {}),
        packRegistry: this,
      })
    }
    return this.dynamicLoader
  }

  async loadDynamicPacks(
    pluginsDir?: string,
    opts: Omit<DynamicPackLoaderBuildOptions, 'pluginsDir' | 'packRegistry'> = {},
  ): Promise<{ loaded: string[]; failed: Array<{ id: string; error: string }> }> {
    const loader = await this.ensureDynamicLoader(pluginsDir, opts)
    return await loader.loadAll()
  }

  async loadDynamicPack(
    pluginDir: string,
    opts: Omit<DynamicPackLoaderBuildOptions, 'packRegistry'> = {},
  ) {
    const loader = await this.ensureDynamicLoader(opts.pluginsDir, opts)
    return await loader.loadPack(pluginDir)
  }

  async unloadDynamicPack(packId: string): Promise<boolean> {
    if (!this.dynamicLoader) return false
    return await this.dynamicLoader.unloadPack(packId)
  }

  async enableDynamicPack(packId: string): Promise<DynamicPackStatusSummary | null> {
    if (!this.dynamicLoader) return null
    const status = await this.dynamicLoader.enablePack(packId)
    if (status?.loaded) this.runtime?.rememberDynamicChoice?.(packId, true)
    return status
  }

  async disableDynamicPack(packId: string): Promise<DynamicPackStatusSummary | null> {
    if (!this.dynamicLoader) return null
    const status = await this.dynamicLoader.disablePack(packId)
    if (status) this.runtime?.rememberDynamicChoice?.(packId, false)
    return status
  }

  listDynamicPacks(): DynamicPackStatusSummary[] {
    return this.dynamicLoader?.listPacks() ?? []
  }

  getDynamicLoader<T extends DynamicPackLoaderPort = DynamicPackLoaderPort>(): T | undefined {
    return this.dynamicLoader as T | undefined
  }

  async closeDynamicPacks(): Promise<void> {
    if (this.dynamicLoader) {
      await this.dynamicLoader.closeAll()
      this.dynamicLoader = undefined
    }
  }

  allTools(): McpShapeTool[] {
    const seen = new Map<string, McpShapeTool>()
    for (const pack of this.list()) {
      for (const tool of pack.tools ?? []) {
        if (!seen.has(tool.name)) seen.set(tool.name, tool)
      }
    }
    return [...seen.values()]
  }

  mergedUiLabels(): Record<string, string> {
    const labels: Record<string, string> = {}
    for (const pack of this.list()) {
      Object.assign(labels, pack.uiLabels)
    }
    return labels
  }

  syncChannelsToOutboundStore(store: OutboundStore): void {
    for (const ch of this.allChannels()) {
      store.registerChannel({
        channelId: ch.channelId,
        packId: ch.packId,
        kind: ch.kind,
        displayName: ch.displayName,
        requiresRedlineCheck: ch.requiresRedlineCheck,
      })
    }
  }

  toPluginManifests(): DynamicPackManifestSummary[] {
    return this.list().map(pack => ({
      id: `pack.${pack.id}`,
      name: pack.displayName,
      version: pack.version,
      kind: 'pack' as const,
      description: pack.description,
      permissions: [],
    }))
  }

  allChannelWriters(): Array<ChannelWriter & { packId: string }> {
    const out: Array<ChannelWriter & { packId: string }> = []
    for (const pack of this.list()) {
      for (const writer of pack.channelWriters ?? []) {
        out.push({ ...writer, packId: pack.id })
      }
    }
    return out
  }

  allAgentPresets(): AgentSpecSeed[] {
    const out: AgentSpecSeed[] = []
    for (const pack of this.list()) {
      for (const preset of pack.agentPresets ?? []) {
        out.push(preset)
      }
    }
    return out
  }

  allRoutines(): Array<PackRoutineSeed & { packId: string }> {
    const out: Array<PackRoutineSeed & { packId: string }> = []
    for (const pack of this.list()) {
      for (const r of pack.routines ?? []) {
        out.push({ ...r, packId: pack.id })
      }
    }
    return out
  }

  modelRoutingPresets(): import('./model/router/types.ts').ModelPresetConfig {
    const raw = this.mergedPolicyDefaults().modelPresets
    const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined
    const names = (value: unknown) => Array.isArray(value)
      ? value.map(text).filter((name): name is string => Boolean(name))
      : undefined
    return {
      defaultModel: text(raw.defaultModel),
      triageModel: text(raw.triageModel),
      strongModels: names(raw.strongModels),
      catalog: names(raw.catalog),
      fastModels: names(raw.fastModels),
    }
  }

  mergedPolicyDefaults(): {
    isolatedDomainExclusions: string[]
    allowedActionProtocols: string[]
    modelPresets: Record<string, unknown>
  } {
    const domains = new Set<string>()
    const protocols = new Set<string>(['https:', 'http:'])
    const modelPresets: Record<string, unknown> = {}
    for (const pack of this.list()) {
      for (const d of pack.policyDefaults?.isolatedDomainExclusions ?? []) domains.add(d)
      for (const p of pack.policyDefaults?.allowedActionProtocols ?? []) protocols.add(p)
      if (pack.policyDefaults?.modelPresets) {
        Object.assign(modelPresets, pack.policyDefaults.modelPresets)
      }
    }
    return {
      isolatedDomainExclusions: [...domains],
      allowedActionProtocols: [...protocols],
      modelPresets,
    }
  }


}

export const ExtensionPackRegistry = ScenarioPackRegistry

/** Read-only citations from work-brain pages visible to an external research caller. */
export interface ResearchRetrievalPort {
  searchResearchSources(query: string, limit: number): Promise<Array<{
    slug: string
    title: string
    sourceRef: string
    trustTag: import('./knowledge/trust.ts').TrustTag
    excerpt: string
    score: number
    wikilinks: string[]
    sectionTitle?: string
    startLine?: number
    endLine?: number
  }>>
}
