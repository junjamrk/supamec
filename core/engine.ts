import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ApiEvent } from './api-schemas.ts'
import { Capabilities } from './capabilities.ts'
import { createApi } from './http.ts'
import type { PersonalAccess } from './personal-api.ts'
import type { PersonalAgent, PersonalPolicy, CheckedWatchSource } from './personal-agent.ts'
import type { Claim } from './knowledge/select.ts'
import type { SourceSnapshot, Watch } from './watch/decide.ts'
import type { Capability, Clock, ModelPort, ModelRequest, UserSessionConnector } from './ports.ts'
import { ChatWorker,type ChatIntakeConfig } from './derive/chat-worker.ts'
import type { ChatLine, ChatScope, ChatVerdict } from './derive/chat-intake.ts'
import { CardRouter } from './derive/card-router.ts'
import { builtinRecognizers, createRecognizerRegistry } from './derive/recognizers/index.ts'
import type { ArgusBinding, RecognizedSignal, Recognizer, RecognizerRegistry } from './derive/recognizers/index.ts'
import { ChiefAgent } from './chief/agent.ts'
import { createExtendedChiefTools, type McpShapeTool, type SensitivityLevel } from './chief/tools.ts'
import { DiffService } from './harness/diff-service.ts'
import { HarnessEngine, type HarnessEngineOptions, type WorktreePreparer } from './harness/engine.ts'
import { AgentSpecSyncService } from './harness/spec-sync.ts'
import { createHarnessTools, type HarnessToolset } from './harness/tools.ts'
import {
  createDefaultDreamEvalRunner,
  createLlmDreamConsolidator,
  DreamEngine,
  type DreamConsolidator,
  type DreamEvalRunner,
} from './knowledge/dream.ts'
import { DualBrainKB } from './knowledge/dual-brain.ts'
import { MemoryRouter } from './knowledge/memory-router.ts'
import { McpClientHub } from './mcp/client-hub.ts'
import type { ChatModelPort } from './model/aiu-gateway.ts'
import { AutoSendBreaker } from './outbound/breaker.ts'
import { OutboundGate, type OutboundConnector } from './outbound/gate.ts'
import { plainText, type Ref } from './domain.ts'
import { PluginRegistry, WebhookDeduplicator, type RegisteredPlugin } from './plugins/sdk.ts'
import { UnifiedPolicyGate } from './policy/gate.ts'
import { AcpRuntimeAdapter, type AcpRuntimeAdapterOptions } from './runtime/acp-adapter.ts'
import { RuntimeRegistry } from './runtime/adapter.ts'
import { ClaudeRuntimeAdapter } from './runtime/claude-adapter.ts'
import { CodexRuntimeAdapter } from './runtime/codex-adapter.ts'
import { MicroVmRuntimeAdapter } from './runtime/microvm-adapter.ts'
import { PtyRuntimeAdapter } from './runtime/pty-adapter.ts'
import { SkillLoader } from './skills/loader.ts'
import { SourceRunner } from './sources.ts'
import type { BriefingSchedule } from './notifications/briefing-time.ts'
import { scheduleBriefings, UnifiedBriefingService } from './notifications/briefings.ts'
import { Store } from './storage/store.ts'
import { CardSource, type CardWatchBinding, type DiscoveryWatchBinding } from './watch/card-source.ts'
import { ProjectDocuments, type ProjectDocument } from './knowledge/project-document.ts'
import {
  validateOrDegradeChatTitle,
  type EntityFreshnessEntry,
  type VerdictContext,
} from './contract/validate.ts'
import { AmbientJudge } from './proactivity/ambient-judge.ts'
import { AttentionEngine } from './proactivity/attention.ts'
import { evaluateProactiveTrigger, type ProactiveDecision, type ProactivityPolicy } from './proactivity/engine.ts'
import type { FrontAppTracker } from './proactivity/live.ts'
import { RoutineScheduler, type RoutineRecord } from './proactivity/routines.ts'
import type { FunnelTier } from './storage/super-agent.ts'
import { bytedancePack } from '../packs/bytedance/index.ts'
import { codingPack } from '../packs/coding/index.ts'
import { feishuPack } from '../packs/feishu/index.ts'
import { researchPack } from '../packs/research/index.ts'
import { ScenarioPackRegistry, type ScenarioPack } from '../packs/types.ts'

export { freshnessOf } from './capabilities.ts'
interface PersonalWorkerOptions {
  owner: string
  briefing?:BriefingSchedule
  policy: PersonalPolicy
  chatIntake?:ChatIntakeConfig
  cardBindings?: readonly CardWatchBinding[]
  discoveryBindings?: readonly DiscoveryWatchBinding[]
  discoveryIntervalMs?:number
  documents?: readonly ProjectDocument[]
  documentRefreshMs?: number
  /** Routed reads available only to this personal worker. */
  capabilities?: Capability[]
  /** Tier-0 deterministic 12-recognizer bot card router (plus L3 fallback for unknown cards). */
  cardRouter?: {
    tenant: string
    defaultProject?: string
    argusBindings?: readonly ArgusBinding[]
    registry?: RecognizerRegistry
    observeOnly?: boolean
    persistSignals?: boolean
    onWatchRepo?: (repo: string, atMs: number) => void
    onWakeDiscovery?: (signal: RecognizedSignal) => void
  }
  /** OutboundGate WAL + startup recovery for owner-approved drafts. */
  outbound?: {
    connector: OutboundConnector
    autoSendConnector?: OutboundConnector
    larkCliConnector?: OutboundConnector
    larkxConnector?: OutboundConnector
    observeOnly?: boolean
    sleep?: (ms: number) => Promise<void>
    approvalTtlMs?: number
    grantVersion?: string
  }
  /** Built-in Phase-1 Chief interactive Q&A & drafting loop (6 MCP-isomorphic pure TS tools). */
  chief?: {
    model: ChatModelPort
    defaultProject?: string
    timeZone?: string
    streamSensitivity?: (stream: Ref) => SensitivityLevel
  }
  /** Optional triage ModelPort (used for ChatWorker classification when chatIntake omits an explicit override). */
  triageModel?: ModelPort
  /** Proactivity policy for `evaluateProactiveTrigger` during ingestion/tick evaluation. */
  proactivity?: ProactivityPolicy & { getFrontApp?: () => string | undefined; routineIntervalMs?: number }
  frontAppTracker?: FrontAppTracker
  onProactiveDecision?: (
    decision: ProactiveDecision,
    context: { kind: 'candidate' | 'receipt', ref: string, title: string, tier: FunnelTier },
  ) => void
  onError?: (error: unknown) => void
}
export interface EngineOptions {
  connectors: Record<string, UserSessionConnector>
  capabilities: Capability[]
  clock: Clock
  dbPath: string
  personalAccess?: PersonalAccess
  personalWorker?: PersonalWorkerOptions
  apiPort: number
  runtime?: {
    runtimeRegistry?: RuntimeRegistry
    maxConcurrentSessions?: number
    runCanaryProbeOnSpawn?: boolean
    worktreePreparer?: WorktreePreparer
    stallPollIntervalMs?: number
    agentsDir?: string
    watchAgentSpecs?: boolean
    acp?: Pick<AcpRuntimeAdapterOptions, 'defaultCommand' | 'defaultArgs' | 'rpcTimeoutMs' | 'wrapWithSeatbelt'>
    acpCommand?: string
    acpArgs?: readonly string[]
    freezeRunOutboundIntents?: HarnessEngineOptions['freezeRunOutboundIntents']
    cancelRunHelpers?: HarnessEngineOptions['cancelRunHelpers']
  }
  knowledge?: {
    baseDir?: string
    privateKbPath?: string
    workKbPath?: string
    preferBunGBrain?: boolean
    regressionDir?: string
    defaultDreamConsolidate?: DreamConsolidator
    defaultDreamEvalRunner?: DreamEvalRunner
    dreamIntervalMs?: number
  }
  security?: {
    sessionTokenSecret?: string
    egressBrokerSocketPath?: string
    coreMcpServerUrl?: string
    enableStdioMcpMount?: boolean
    webhookSecrets?: Readonly<Record<string, string>>
  }
  skills?: {
    workspaceDir?: string
    userSkillsDir?: string
    builtinPlaybooksDir?: string
    watch?: boolean
  }
  mcp?: {
    configPath?: string
    clientHub?: McpClientHub
  }
  packs?: readonly ScenarioPack[]
  plugins?: readonly RegisteredPlugin[]
}

function wrapValidatedChatModel(base: ModelPort, clock: Clock): ModelPort {
  return {
    model: base.model,
    async generate<T>(request: ModelRequest<T>): Promise<T> {
      const output = await base.generate(request)
      if (request.purpose !== 'classify' || request.schemaName !== 'owner_chat_items') {
        return output
      }
      if (!output || typeof output !== 'object' || !('items' in output) || !Array.isArray((output as { items: unknown }).items)) {
        return output
      }
      const allowedEvents = new Set<string>()
      const anchorTexts = new Map<string, string>()
      try {
        const parsedCtx = JSON.parse(request.context) as { new?: ChatLine[] }
        for (const row of parsedCtx.new ?? []) {
          if (row?.id) {
            allowedEvents.add(row.id)
            anchorTexts.set(row.id, row.text ?? '')
          }
        }
      } catch { /* non-JSON context falls back to empty allowed set */ }

      const ctx: VerdictContext = {
        now: clock.now(),
        allowedEvents,
        entities: new Map<string, EntityFreshnessEntry>(),
      }
      const items = (output as { items: ChatVerdict[] }).items.map(item => {
        if (!item || item.kind === 'none') return item
        const anchorText = anchorTexts.get(item.anchor) ?? item.quote ?? item.summary
        const checked = validateOrDegradeChatTitle(
          {
            conclusion: item.summary,
            ...(item.reason ? { why: item.reason } : {}),
            anchorEvent: item.anchor as Ref,
          },
          anchorText,
          ctx,
        )
        if (!checked.degraded) return item
        return {
          ...item,
          summary: checked.conclusion,
          ...(item.reason ? { reason: null } : {}),
        }
      })
      return { ...(output as Record<string, unknown>), items } as T
    },
  }
}

function normalizePersonalCapability(
  cap: Capability,
  discoveryManaged: ReadonlySet<string>,
): Capability {
  const aclScope = cap.descriptor.aclScope ?? 'owner'
  const schedulable = cap.descriptor.schedulable ?? !discoveryManaged.has(cap.descriptor.name)
  if (cap.descriptor.aclScope === aclScope && cap.descriptor.schedulable === schedulable) {
    return cap
  }
  const descriptor: Capability['descriptor'] = {
    ...cap.descriptor,
    aclScope,
    schedulable,
  }
  return {
    descriptor,
    discover: (queryName) => cap.discover(queryName),
    get: (entityKey) => cap.get(entityKey),
    ...(cap.legacyConclusionEn ? { legacyConclusionEn: (v) => cap.legacyConclusionEn!(v) } : {}),
    ...(cap.responsibility ? { responsibility: (item) => cap.responsibility!(item) } : {}),
    ...(cap.authorizeEvidence ? { authorizeEvidence: (s) => cap.authorizeEvidence!(s) } : {}),
    ...(cap.getAuthorized ? { getAuthorized: (s) => cap.getAuthorized!(s) } : {}),
    ...(cap.discoverAuthorized ? { discoverAuthorized: (q, s) => cap.discoverAuthorized!(q, s) } : {}),
    ...(cap.discoverKeys ? { discoverKeys: (q, s) => cap.discoverKeys!(q, s) } : {}),
  }
}

function personalScheduler(agent: PersonalAgent, clock: Clock, options: PersonalWorkerOptions,
  inboxChanged: () => void, source?: CheckedWatchSource, onInboxDelivered?: (beforeId: string | undefined, atMs: number) => void) {
  let stopped = false
  let unsubscribe: (() => void) | undefined
  let cancel: (() => void) | undefined
  let scheduledAt: number | undefined
  let running: Promise<void> | undefined
  let retryAt = -Infinity
  const now = () => clock.now().getTime()

  function arm() {
    if (stopped || running) return
    const due = agent.nextWakeAt(options.owner)
    const current = now()
    // Node timers can wait at most a signed 32-bit millisecond interval.
    const at = due === null ? undefined : Math.min(current + 2_147_483_647, Math.max(current, due, retryAt))
    if (at === scheduledAt) return
    cancel?.()
    scheduledAt = at
    cancel = at === undefined ? undefined : clock.schedule(at - current, async () => {
      scheduledAt = undefined
      cancel = undefined
      await consume()
    })
  }
  function consume(): Promise<void> {
    if (running) return running
    if (stopped) return Promise.resolve()
    const at = now(), due = agent.nextWakeAt(options.owner)
    if (due === null || due > at || at < retryAt) {
      arm()
      return Promise.resolve()
    }
    const before = agent.inbox.latestID(options.owner)
    running = Promise.resolve().then(() => agent.run(options.owner, at, options.policy, now, source))
      .catch((error: unknown) => {
        retryAt = now() + 5_000
        if (options.onError) options.onError(error)
        else console.error('Personal Watch worker failed', error)
      }).finally(() => {
        // A later source may fail after an earlier receipt has already committed.
        if (agent.inbox.latestID(options.owner) !== before) {
          onInboxDelivered?.(before, now())
          inboxChanged()
        }
        running = undefined
        arm()
      })
    return running
  }
  return {
    drain:consume,
    start() { unsubscribe = agent.onWorkCommitted(arm); return consume() },
    async stop() {
      stopped = true
      unsubscribe?.()
      cancel?.()
      await running
    },
  }
}

export interface EngineAutoSendConnectorDeps {
  owner: string
  store: { getAllowLarkxAutoSend(owner: string): boolean }
  observeOnly?: boolean
  manualConnector: OutboundConnector
  autoSendConnector?: OutboundConnector
  larkCliConnector?: OutboundConnector
  larkxConnector?: OutboundConnector
  connectors: Record<string, UserSessionConnector>
}

/**
 * Routes `auto-silent` outbound writes:
 * - Fail-closed dry-run when `observeOnly: true`.
 * - Explicit `autoSendConnector` override if provided.
 * - Live default: `lark-cli --as user --idempotency-key` (`larkCliConnector` / `connectors['feishu-cli']` / `connectors['lark-cli']` / fallback).
 * - Opt-in `allowLarkxAutoSend`: `larkx` (`larkxConnector` / `connectors['larkx']` / fallback).
 */
export function createEngineAutoSendConnector(deps: EngineAutoSendConnectorDeps): OutboundConnector {
  if (deps.observeOnly === true) {
    return {
      async write() {
        return { state: 'unsupported' }
      },
      async reconcile() {
        return { state: 'unknown' }
      },
    }
  }
  if (deps.autoSendConnector) {
    return deps.autoSendConnector
  }
  const larkCliConn: OutboundConnector =
    deps.larkCliConnector
    ?? deps.connectors['feishu-cli']
    ?? deps.connectors['lark-cli']
    ?? deps.manualConnector
  const larkxConn: OutboundConnector =
    deps.larkxConnector
    ?? deps.connectors['larkx']
    ?? deps.manualConnector

  return {
    write(target, op, idempotencyKey, grant) {
      const useLarkx = deps.store.getAllowLarkxAutoSend(deps.owner)
      const selected = useLarkx ? larkxConn : larkCliConn
      return selected.write(target, op, idempotencyKey, grant)
    },
    async reconcile(idempotencyKey) {
      const useLarkx = deps.store.getAllowLarkxAutoSend(deps.owner)
      const primary = useLarkx ? larkxConn : larkCliConn
      const secondary = useLarkx ? larkCliConn : larkxConn
      const res = await primary.reconcile(idempotencyKey)
      if (res.state !== 'unknown' || secondary === primary) return res
      return secondary.reconcile(idempotencyKey)
    },
  }
}

export function createEngine(options: EngineOptions) {
  let starting: Promise<string> | undefined
  let stopping: Promise<void> | undefined
  let shutdown: (() => Promise<void>) | undefined
  let activePersonal: PersonalAgent | undefined
  let activeDocuments: ProjectDocuments | undefined
  let activeDiscovery:ReturnType<CardSource['scheduleDiscovery']>|undefined
  let activeOutboundGate: OutboundGate | undefined
  let activeCardRouter: CardRouter | undefined
  let activeHarness: HarnessEngine | undefined
  let activeDualBrain: DualBrainKB | undefined
  let activeMemoryRouter: MemoryRouter | undefined
  let activeDreamEngine: DreamEngine | undefined
  let activeRuntimeRegistry: RuntimeRegistry | undefined
  let activeSpecSync: AgentSpecSyncService | undefined
  let activeDiffService: DiffService | undefined
  let activePolicyGate: UnifiedPolicyGate | undefined
  let activeRoutineScheduler: RoutineScheduler | undefined
  let activeAttentionEngine: AttentionEngine | undefined
  let activeAmbientJudge: AmbientJudge | undefined
  let activeBriefingService: UnifiedBriefingService | undefined
  let activeSkillLoader: SkillLoader | undefined
  let activeMcpClientHub: McpClientHub | undefined
  let activePluginRegistry: PluginRegistry | undefined
  let activePackRegistry: ScenarioPackRegistry | undefined
  function personal(owner?: string) {
    if (!activePersonal || stopping || !options.personalWorker) throw Error('Personal worker is not running')
    if (owner !== undefined && owner !== options.personalWorker.owner) throw Error('Unexpected personal input owner')
    return activePersonal
  }

  async function boot() {
    const store = new Store(options.dbPath)
    let api: ReturnType<typeof createApi> | undefined
    const publish = (event:ApiEvent) => {
      if (event.type==='connector.status' && options.connectors[event.data.name]?.archiveAccess==='private') {
        if (options.personalAccess) api?.inboxEvents.changed(options.personalAccess.owner)
      } else api?.publish(event)
    }
    let sources: SourceRunner[] = []
    let caps: Capabilities | undefined
    let worker: ReturnType<typeof personalScheduler> | undefined
    let briefings:ReturnType<typeof scheduleBriefings>|undefined
    let verifyBriefing:((id:number)=>ReturnType<PersonalAgent["checkDigest"]>)|undefined
    let chats:ChatWorker|undefined
    let documents:ProjectDocuments | undefined
    let discovery:ReturnType<CardSource['scheduleDiscovery']>|undefined
    let dualBrain: DualBrainKB | undefined
    let tempBrainsDir: string | undefined
    let tempAgentsDir: string | undefined
    let harnessRef: HarnessEngine | undefined
    let specSyncRef: AgentSpecSyncService | undefined
    let skillLoaderRef: SkillLoader | undefined
    let mcpClientHubRef: McpClientHub | undefined
    let stallTimer: NodeJS.Timeout | undefined
    let dreamTimer: NodeJS.Timeout | undefined
    let routineTimer: NodeJS.Timeout | undefined
    shutdown = async () => {
      if (stallTimer) { clearInterval(stallTimer); stallTimer = undefined }
      if (dreamTimer) { clearInterval(dreamTimer); dreamTimer = undefined }
      if (routineTimer) { clearInterval(routineTimer); routineTimer = undefined }
      activePersonal = undefined
      activeDocuments = undefined
      activeDiscovery = undefined
      activeOutboundGate = undefined
      activeCardRouter = undefined
      activeHarness = undefined
      activeDualBrain = undefined
      activeMemoryRouter = undefined
      activeDreamEngine = undefined
      activeRuntimeRegistry = undefined
      activeSpecSync = undefined
      activeDiffService = undefined
      activePolicyGate = undefined
      activeRoutineScheduler = undefined
      activeAttentionEngine = undefined
      activeAmbientJudge = undefined
      activeBriefingService = undefined
      activeSkillLoader = undefined
      activeMcpClientHub = undefined
      activePluginRegistry = undefined
      activePackRegistry = undefined
      try {
        try {
          specSyncRef?.close()
          skillLoaderRef?.close()
          await mcpClientHubRef?.close()
          await harnessRef?.shutdownActiveExecutions('Engine shutdown')
          await briefings?.stop()
          try { await Promise.all([documents?.stop(),discovery?.stop(),chats?.stop()]) } finally { await worker?.stop() }
        } finally {
          await api?.close()
          await Promise.all([...sources.map(source => source.stop()), caps?.stop()])
        }
      } finally {
        try { dualBrain?.close() } finally {
          if (tempBrainsDir) rmSync(tempBrainsDir, { recursive: true, force: true })
          if (tempAgentsDir) rmSync(tempAgentsDir, { recursive: true, force: true })
          store.close()
        }
      }
    }
    try {
      const config = options.personalWorker
      const access = options.personalAccess
      if (Object.values(options.connectors).some(connector => connector.archiveAccess === 'private')) {
        if (!access?.owner || !access.token) throw Error('Personal source requires a private workspace')
        store.protectArchive()
      }
      const bound = new ProjectDocuments(store, config?.owner ?? access?.owner ?? '', options.clock,
        config?.documents ?? [], config?.documentRefreshMs ?? 300_000,
        config?.onError ?? (error => console.error('Project document refresh failed', error)))
      documents = bound
      const discoveryManaged = new Set((config?.discoveryBindings ?? []).map(b => b.capability))
      const personalCapabilities = config?.capabilities?.map(cap => normalizePersonalCapability(cap, discoveryManaged))
      caps = new Capabilities(options.capabilities, options.clock, store, publish, personalCapabilities)
      const cards = config && (config.cardBindings?.length || config.discoveryBindings?.length)
        ? new CardSource(config.cardBindings ?? [],config.owner,options.connectors,caps,store,options.clock,config.discoveryBindings) : undefined
      if (cards && config?.discoveryBindings?.length) discovery=cards.scheduleDiscovery(config.discoveryIntervalMs,
        config.onError ?? (error=>console.error('Private business discovery failed',error)))
      if(config?.chatIntake) {
        if(!access || access.owner!==config.owner || config.chatIntake.scopes.some(s=>s.owner!==access.owner))throw Error('Chat intake requires its own personal workspace')
        store.protectArchive()
        const intakeModel = wrapValidatedChatModel(config.chatIntake.model ?? config.triageModel!, options.clock)
        chats=new ChatWorker(store,options.clock,{ ...config.chatIntake, model: intakeModel },options.connectors,(l,version,from)=>
          sources.find(s=>s.name===l.scope.connector)?.available(l.scope.stream,l.scope.sessionOwner,version,from)===true)
      }
      const ownerForKnowledge = config?.owner ?? access?.owner ?? 'owner'
      const policyGate = new UnifiedPolicyGate(store.rawDb, {
        nowMs: () => options.clock.now().getTime(),
      })
      activePolicyGate = policyGate

      const packRegistry = new ScenarioPackRegistry()
      for (const pack of options.packs ?? [feishuPack, bytedancePack, codingPack, researchPack]) {
        packRegistry.register(pack)
      }
      packRegistry.syncChannelsToOutboundStore(store.outbound)
      activePackRegistry = packRegistry

      const pluginRegistry = new PluginRegistry()
      for (const manifest of packRegistry.toPluginManifests()) {
        if (!pluginRegistry.get(manifest.id)) {
          pluginRegistry.register({ manifest })
        }
      }
      for (const plugin of options.plugins ?? []) {
        if (!pluginRegistry.get(plugin.manifest.id)) {
          pluginRegistry.register(plugin)
        }
      }
      activePluginRegistry = pluginRegistry

      let cardRouter: CardRouter | undefined
      if (config?.cardRouter) {
        let effectiveRecognizerRegistry: RecognizerRegistry | undefined = config.cardRouter.registry
        if (!effectiveRecognizerRegistry) {
          const recMap = new Map<string, Recognizer>()
          for (const rec of builtinRecognizers) recMap.set(rec.id, rec)
          for (const rec of packRegistry.allRecognizers()) {
            if (!recMap.has(rec.id)) recMap.set(rec.id, rec)
          }
          effectiveRecognizerRegistry = createRecognizerRegistry([...recMap.values()])
        }
        cardRouter = new CardRouter({
          store,
          owner: config.owner,
          tenant: config.cardRouter.tenant,
          defaultProject: config.cardRouter.defaultProject,
          argusBindings: config.cardRouter.argusBindings,
          registry: effectiveRecognizerRegistry,
          observeOnly: config.cardRouter.observeOnly,
          persistSignals: config.cardRouter.persistSignals,
          onWatchRepo: config.cardRouter.onWatchRepo,
          onWakeDiscovery: (signal) => {
            config.cardRouter?.onWakeDiscovery?.(signal)
            if (discovery) {
              void discovery.refresh().catch(error => (config.onError ?? (err => console.error('Private business discovery failed', err)))(error))
            }
          },
        })
        activeCardRouter = cardRouter
      }

      const brainsBaseDir = options.knowledge?.baseDir
        ?? (options.dbPath !== ':memory:'
          ? join(dirname(options.dbPath), 'brains')
          : (tempBrainsDir = mkdtempSync(join(tmpdir(), 'aiu-brains-'))))
      dualBrain = new DualBrainKB({
        baseDir: brainsBaseDir,
        privateKbPath: options.knowledge?.privateKbPath,
        workKbPath: options.knowledge?.workKbPath,
        store,
        preferBunGBrain: options.knowledge?.preferBunGBrain,
        nowMs: () => options.clock.now().getTime(),
      })
      activeDualBrain = dualBrain
      const memoryRouter = new MemoryRouter({
        store,
        dualBrain,
        nowMs: () => options.clock.now().getTime(),
      })
      await memoryRouter.init(ownerForKnowledge)
      activeMemoryRouter = memoryRouter

      let outboundGate: OutboundGate | undefined
      if (config?.outbound) {
        const observeOnly =
          config.outbound.observeOnly
          ?? config.cardRouter?.observeOnly
          ?? (config.chatIntake?.scopes.length
            ? config.chatIntake.scopes.every(s => s.observeOnly === true)
            : false)
        const autoSendConnector = createEngineAutoSendConnector({
          owner: config.owner,
          store: store.outbound,
          observeOnly,
          manualConnector: config.outbound.connector,
          autoSendConnector: config.outbound.autoSendConnector,
          larkCliConnector: config.outbound.larkCliConnector,
          larkxConnector: config.outbound.larkxConnector,
          connectors: options.connectors,
        })
        outboundGate = new OutboundGate({
          store: store.outbound,
          connector: config.outbound.connector,
          autoSendConnector,
          clock: options.clock,
          breaker: new AutoSendBreaker(store.outbound.rawDb, { autoSendEnabled: !observeOnly }),
          drafts: store.personal.drafts,
          approvalTtlMs: config.outbound.approvalTtlMs,
          sleep: config.outbound.sleep,
          policyGate,
          contextRevProvider: (o, scopeKey) => store.superAgent.getContextRev(o, scopeKey),
          knowledgeRevisionProvider: (intent) => {
            const claimRevisions: Record<string, string> = {}
            const rawClaims = intent.claimRevisions
            const claimIds = Array.isArray(rawClaims)
              ? rawClaims
              : (rawClaims && typeof rawClaims === 'object' ? Object.keys(rawClaims) : [])
            for (const cid of claimIds) {
              const claim = memoryRouter.claims.getClaim(intent.owner, cid)
              claimRevisions[cid] = claim ? `${claim.status}:${claim.tRecordedAt}` : 'missing'
            }
            const kbPageShas: Record<string, string> = {}
            const rawPages = intent.kbPageShas
            const pageEntries = Array.isArray(rawPages)
              ? rawPages
              : (rawPages && typeof rawPages === 'object' ? Object.entries(rawPages).map(([k, v]) => `${k}:${v}`) : [])
            for (const entry of pageEntries) {
              const parts = entry.split(':')
              const brain = parts[0]
              const slug = parts[1]
              if (brain === 'work' || brain === 'private') {
                const key = slug ? `${brain}:${slug}` : entry
                try {
                  kbPageShas[entry] = `${key}:${dualBrain!.getHeadSha(brain)}`
                } catch {
                  kbPageShas[entry] = entry
                }
              }
            }
            return { claimRevisions, kbPageShas }
          },
        })
        await outboundGate.recoverOnStartup(config.owner)
        activeOutboundGate = outboundGate
      }

      const skillLoader = new SkillLoader({
        ...(options.skills?.workspaceDir ? { workspaceDir: options.skills.workspaceDir } : {}),
        ...(options.skills?.userSkillsDir ? { userSkillsDir: options.skills.userSkillsDir } : {}),
        ...(options.skills?.builtinPlaybooksDir ? { builtinPlaybooksDir: options.skills.builtinPlaybooksDir } : {}),
        watch: options.skills?.watch ?? false,
      })
      skillLoaderRef = skillLoader
      activeSkillLoader = skillLoader

      const mcpClientHub = options.mcp?.clientHub ?? new McpClientHub({
        ...(options.mcp?.configPath ? { configPath: options.mcp.configPath } : {}),
      })
      mcpClientHubRef = mcpClientHub
      activeMcpClientHub = mcpClientHub
      if (mcpClientHub.configuredServers.length > 0) {
        await mcpClientHub.connectAll().catch(() => undefined)
      }

      const baseChiefTools = createExtendedChiefTools()
      const mergedToolMap = new Map<string, McpShapeTool>()
      for (const tool of baseChiefTools) mergedToolMap.set(tool.name, tool)
      for (const tool of packRegistry.allTools()) {
        if (!mergedToolMap.has(tool.name)) mergedToolMap.set(tool.name, tool)
      }
      const chief = config?.chief
        ? new ChiefAgent(config.chief.model, [...mergedToolMap.values()], () => options.clock.now().getTime())
        : undefined
      const runtimeRegistry = options.runtime?.runtimeRegistry ?? new RuntimeRegistry()
      if (!runtimeRegistry.has('acp')) {
        const acpDefaultCommand =
          options.runtime?.acp?.defaultCommand
          ?? options.runtime?.acpCommand
          ?? process.env.AIU_ACP_COMMAND?.trim()
          ?? undefined
        const acpDefaultArgs = options.runtime?.acp?.defaultArgs ?? options.runtime?.acpArgs
        runtimeRegistry.register(new AcpRuntimeAdapter({
          ...(acpDefaultCommand ? { defaultCommand: acpDefaultCommand } : {}),
          ...(acpDefaultArgs ? { defaultArgs: acpDefaultArgs } : {}),
          ...(options.runtime?.acp?.rpcTimeoutMs !== undefined ? { rpcTimeoutMs: options.runtime.acp.rpcTimeoutMs } : {}),
          ...(options.runtime?.acp?.wrapWithSeatbelt !== undefined ? { wrapWithSeatbelt: options.runtime.acp.wrapWithSeatbelt } : {}),
        }))
      }
      if (!runtimeRegistry.has('claude')) runtimeRegistry.register(new ClaudeRuntimeAdapter())
      if (!runtimeRegistry.has('codex')) runtimeRegistry.register(new CodexRuntimeAdapter())
      if (!runtimeRegistry.has('pty')) runtimeRegistry.register(new PtyRuntimeAdapter())
      if (!runtimeRegistry.has('microvm')) runtimeRegistry.register(new MicroVmRuntimeAdapter())
      activeRuntimeRegistry = runtimeRegistry

      const regressionDir = options.knowledge?.regressionDir ?? join(dualBrain.baseDir, 'dream-regressions')
      const defaultDreamConsolidate =
        options.knowledge?.defaultDreamConsolidate
        ?? (config?.chief?.model
          ? createLlmDreamConsolidator({
              modelPort: config.chief.model,
              store,
              dualBrain,
              owner: ownerForKnowledge,
              streamSensitivity: config.chief.streamSensitivity,
            })
          : undefined)
      const defaultDreamEvalRunner =
        options.knowledge?.defaultDreamEvalRunner
        ?? createDefaultDreamEvalRunner({ regressionDir })
      const dreamEngine = new DreamEngine({
        store,
        dualBrain,
        nowMs: () => options.clock.now().getTime(),
        regressionDir,
        defaultConsolidate: defaultDreamConsolidate,
        defaultEvalRunner: defaultDreamEvalRunner,
      })
      activeDreamEngine = dreamEngine

      const agentsDir = options.runtime?.agentsDir
        ?? (options.dbPath !== ':memory:'
          ? join(dirname(options.dbPath), 'agents')
          : (tempAgentsDir = mkdtempSync(join(tmpdir(), 'aiu-agents-'))))
      const specSync = new AgentSpecSyncService({
        store: store.harness,
        agentsDir,
        defaultOwner: ownerForKnowledge,
        nowMs: () => options.clock.now().getTime(),
        onError: config?.onError,
      })
      specSync.syncAll()
      if (options.runtime?.watchAgentSpecs) {
        specSync.startWatch()
      }
      specSyncRef = specSync
      activeSpecSync = specSync

      const diffService = new DiffService({
        store: store.harness,
        nowMs: () => options.clock.now().getTime(),
      })
      activeDiffService = diffService

      const routineScheduler = new RoutineScheduler(store.rawDb, {
        nowMs: () => options.clock.now().getTime(),
      })
      activeRoutineScheduler = routineScheduler

      const attentionEngine = new AttentionEngine(store.rawDb, {
        timeZone: config?.chief?.timeZone ?? config?.briefing?.timeZone ?? 'Asia/Shanghai',
        nowMs: () => options.clock.now().getTime(),
      })
      activeAttentionEngine = attentionEngine

      const ambientJudge = new AmbientJudge(store.rawDb, {
        nowMs: () => options.clock.now().getTime(),
      })
      activeAmbientJudge = ambientJudge

      const briefingService = new UnifiedBriefingService({
        onNotify: (briefing) => {
          api?.publishCustom('briefing.updated', briefing)
        },
      })
      activeBriefingService = briefingService

      const triggerRoutineExecution = async (
        routine: RoutineRecord,
        triggerOpts?: { nowMs?: number },
      ): Promise<unknown> => {
        const triggerNow = triggerOpts?.nowMs ?? options.clock.now().getTime()
        const matchPrompt = typeof routine.match?.prompt === 'string' ? routine.match.prompt.trim() : ''
        const matchStream = typeof routine.match?.stream === 'string' ? routine.match.stream.trim() : ''
        const matchTarget = typeof routine.match?.target === 'string' ? routine.match.target.trim() : ''
        const promptText = matchPrompt || routine.title
        if (
          harnessRef
          && (routine.agentSpecId || routine.match?.action === 'harness' || routine.kind === 'watch_diff')
        ) {
          const spec = routine.agentSpecId ? harnessRef.store.getAgentSpec(routine.agentSpecId) : null
          const { run } = harnessRef.startRun({
            owner: routine.owner,
            title: `Routine: ${routine.title}`,
            ...(matchStream ? { originStream: matchStream } : {}),
          })
          const spawned = await harnessRef.spawn({
            runId: run.runId,
            mode: 'single',
            ...(routine.agentSpecId ? { agentSpecId: routine.agentSpecId } : {}),
            runtimeId: spec?.runtimeId ?? 'internal',
            role: spec?.role ?? 'worker',
            prompt: promptText,
            autoStart: true,
          })
          return {
            kind: 'harness',
            runId: run.runId,
            sessionId: spawned.sessions[0]?.sessionId ?? null,
          }
        }
        if (chief) {
          const answer = await chief.ask(
            {
              question: promptText,
              sensitivity: 'normal',
            },
            {
              owner: routine.owner,
              store,
              clock: options.clock,
              origin: 'system_observation',
              maxSensitivity: 'normal',
              ledger: api?.ledger,
              caps,
              outboundGate,
              dualBrain,
              memoryRouter,
              dreamEngine,
              harness: harnessRef,
              harnessTools: harnessToolsRef,
              agentSpecSync: specSync,
              skillLoader,
              mcpClientHub,
              defaultProject: config?.chief?.defaultProject,
              grantVersion: config?.outbound?.grantVersion,
              streamSensitivity: config?.chief?.streamSensitivity,
            },
          )
          return {
            kind: 'chief',
            answer: answer.answer,
            draftKeys: answer.draftKeys,
          }
        }
        if (outboundGate && matchTarget) {
          const draft = outboundGate.createDraft({
            owner: routine.owner,
            initiatedBy: 'agent',
            project: config?.chief?.defaultProject ?? 'default',
            sourceRef: `routine:${routine.routineId}`,
            target: matchTarget as Ref,
            targetKind: 'dm',
            op: { kind: 'send', text: promptText },
            knowledgeRevisions: [],
            audience: [],
            grantVersion: config?.outbound?.grantVersion ?? 'local-v1',
            provenance: [{ kind: 'conversation', ref: matchTarget, sensitivity: 'normal' }],
          })
          return {
            kind: 'outbound_draft',
            idempotencyKey: draft.idempotencyKey,
            triggeredAt: triggerNow,
          }
        }
        return { kind: 'recorded', triggeredAt: triggerNow }
      }

      let harnessToolsRef: HarnessToolset | undefined
      const harness = new HarnessEngine({
        store: store.harness,
        runtimeRegistry,
        modelPort: config?.chief?.model,
        workBrainDir: dualBrain.workBrainDir,
        memoryRouter,
        specSync,
        policyGate,
        skillLoader,
        mcpClientHub,
        pluginRegistry,
        ...(options.security?.egressBrokerSocketPath ? { egressBrokerSocketPath: options.security.egressBrokerSocketPath } : {}),
        ...(options.security?.sessionTokenSecret ? { sessionTokenSecret: options.security.sessionTokenSecret } : {}),
        ...(options.security?.coreMcpServerUrl ? { coreMcpServerUrl: options.security.coreMcpServerUrl } : {}),
        ...(options.security?.enableStdioMcpMount !== undefined ? { enableStdioMcpMount: options.security.enableStdioMcpMount } : {}),
        mcpDbPath: options.dbPath,
        mcpBrainsDir: dualBrain.baseDir,
        defaultLoopTools: (session, run) =>
          harnessToolsRef
            ? harnessToolsRef.toLoopTools({
                runId: run.runId,
                owner: run.owner,
                sessionId: session.sessionId,
                source: 'agent',
                isAgentTurn: true,
              })
            : [],
        outboundGate,
        freezeRunOutboundIntents: async (runId, owner, reason) => {
          store.harness.freezeRunScopedOutboundIntents(runId, reason, options.clock.now().getTime())
          await options.runtime?.freezeRunOutboundIntents?.(runId, owner, reason)
        },
        ...(options.runtime?.cancelRunHelpers ? { cancelRunHelpers: options.runtime.cancelRunHelpers } : {}),
        maxConcurrentSessions: options.runtime?.maxConcurrentSessions,
        runCanaryProbeOnSpawn: options.runtime?.runCanaryProbeOnSpawn,
        worktreePreparer: options.runtime?.worktreePreparer,
        nowMs: () => options.clock.now().getTime(),
      })
      harnessRef = harness
      harness.store.recoverOnStartup({
        currentBootEpoch: harness.bootEpoch,
        nowMs: options.clock.now().getTime(),
      })
      harness.subscribeEvents((ev) => {
        api?.publishCustom('harness.event', ev)
      })
      activeHarness = harness
      const harnessTools: HarnessToolset = createHarnessTools(harness, {
        defaultOwner: ownerForKnowledge,
        dualBrain,
        memoryRouter,
        outboundGate,
        superAgentStore: store.superAgent,
        streamSensitivity: config?.chief?.streamSensitivity,
      })
      harnessToolsRef = harnessTools

      const stallPollMs = options.runtime?.stallPollIntervalMs ?? (options.dbPath !== ':memory:' ? 30_000 : 0)
      if (stallPollMs > 0) {
        stallTimer = setInterval(() => {
          try {
            const runningRuns = harness.store.listRuns({ state: 'running', limit: 50 })
            for (const r of runningRuns) {
              harness.detectStalls(r.runId)
            }
          } catch {
            // Stall poll must never terminate the daemon.
          }
        }, Math.max(1_000, stallPollMs))
        stallTimer.unref?.()
      }

      const routineIntervalMs = config?.proactivity?.routineIntervalMs ?? (options.dbPath !== ':memory:' ? 60_000 : 0)
      if (routineIntervalMs > 0) {
        let routineBusy = false
        routineTimer = setInterval(() => {
          if (routineBusy) return
          routineBusy = true
          void (async () => {
            const tickNow = options.clock.now().getTime()
            await routineScheduler.runCronTick(ownerForKnowledge, tickNow, {
              onTrigger: async (routine) => {
                try {
                  await triggerRoutineExecution(routine, { nowMs: options.clock.now().getTime() })
                  routineScheduler.recordSuccess(routine.routineId, options.clock.now().getTime())
                } catch (err) {
                  routineScheduler.recordFailure(routine.routineId, options.clock.now().getTime())
                  config?.onError?.(err)
                }
              },
            })
            await routineScheduler.runSlaDueScan(ownerForKnowledge, tickNow, {
              timeZone: config?.chief?.timeZone ?? config?.briefing?.timeZone,
              onEscalate: async (esc) => {
                if (esc.emitted) {
                  api?.inboxEvents.changed(ownerForKnowledge)
                  api?.publishCustom('routine.sla_escalated', esc)
                }
              },
            })
            await routineScheduler.runDailyCheckinScan(ownerForKnowledge, tickNow, {
              ...(chief
                ? {
                    evaluateCheckin: async ({ item, allowedTools }) => {
                      const res = await chief.ask(
                        {
                          question: `Daily check-in review for "${item.title}" (idle since ${new Date(item.idleSinceMs).toISOString()}). Decide whether to ask the owner or return NO_RESPONSE.`,
                          sensitivity: 'normal',
                          limits: { maxTurns: 2 },
                        },
                        {
                          owner: ownerForKnowledge,
                          store,
                          clock: options.clock,
                          origin: 'system_observation',
                          maxSensitivity: 'normal',
                          ledger: api?.ledger,
                          caps,
                          outboundGate,
                          dualBrain,
                          memoryRouter,
                          dreamEngine,
                          harness: harnessRef,
                          harnessTools: harnessToolsRef,
                          agentSpecSync: specSync,
                          skillLoader,
                          mcpClientHub,
                          defaultProject: config?.chief?.defaultProject,
                          grantVersion: config?.outbound?.grantVersion,
                          streamSensitivity: config?.chief?.streamSensitivity,
                        },
                      )
                      const trimmed = res.answer.trim()
                      if (!trimmed || /^NO_RESPONSE\b/i.test(trimmed)) {
                        return { tool: 'NO_RESPONSE' as const }
                      }
                      return {
                        tool: allowedTools.includes('ask_user') ? ('ask_user' as const) : ('NO_RESPONSE' as const),
                        message: trimmed,
                      }
                    },
                  }
                : {}),
            })
            await ambientJudge.flushReadyRooms(ownerForKnowledge, { nowMs: tickNow })
          })()
            .catch(err => config?.onError?.(err))
            .finally(() => { routineBusy = false })
        }, Math.max(5_000, routineIntervalMs))
        routineTimer.unref?.()
      }

      const dreamIntervalMs = options.knowledge?.dreamIntervalMs ?? 0
      if (dreamIntervalMs > 0 && defaultDreamConsolidate) {
        let dreamBusy = false
        dreamTimer = setInterval(() => {
          if (dreamBusy) return
          dreamBusy = true
          void dreamEngine.runDream({
            owner: ownerForKnowledge,
            triggerKind: 'idle',
            brain: 'work',
            nowMs: options.clock.now().getTime(),
          }).catch(err => config?.onError?.(err)).finally(() => { dreamBusy = false })
        }, Math.max(5_000, dreamIntervalMs))
        dreamTimer.unref?.()
      }

      const resolveProactivityPolicy = (): ProactivityPolicy | undefined => {
        if (!config?.proactivity) return undefined
        const dynamicFront = config.proactivity.getFrontApp?.()
        return dynamicFront !== undefined
          ? { ...config.proactivity, frontApp: dynamicFront }
          : config.proactivity
      }
      sources = Object.entries(options.connectors)
        .map(([name, connector]) => new SourceRunner(name, connector, options.clock, store, publish,
          (source,member,row,at,version)=>{
            cards?.ingest(source,member,row,at)
            const cardOutcome = cardRouter?.route(row,undefined,at)
            if (config && cardOutcome?.candidates.length) {
              for (const cand of cardOutcome.candidates) {
                const decision = evaluateProactiveTrigger(store, {
                  owner: config.owner,
                  trigger: 'event',
                  tier: cand.tier,
                  groupKey: cand.entityKey ?? cand.stream,
                  ref: cand.anchor ?? cand.id,
                  title: cand.title,
                  isP0: cand.urgency === 'immediate',
                  nowMs: at,
                }, resolveProactivityPolicy())
                if (decision.action === 'notify_now') {
                  api?.inboxEvents.changed(config.owner)
                }
                config.onProactiveDecision?.(decision, {
                  kind: 'candidate',
                  ref: cand.anchor ?? cand.id,
                  title: cand.title,
                  tier: cand.tier,
                })
              }
            }
            chats?.ingest(source,member,row,at,version)
            const rowText = row.content ? plainText(row.content) : ''
            const rowMentions: string[] = []
            for (const b of row.content?.blocks ?? []) {
              if (b.type === 'text') {
                for (const sp of b.spans) {
                  if (sp.type === 'mention') rowMentions.push(sp.ref)
                }
              }
            }
            if (!row.isSelf && row.kind === 'message.created') {
              const scope = config?.chatIntake?.scopes.find(
                (s) => s.connector === source && s.sessionOwner === member && s.stream === row.stream,
              ) as (ChatScope & { listening?: string }) | undefined
              const useAmbient = scope
                ? scope.listening !== 'every_message'
                : ambientJudge.getStreamPolicy(ownerForKnowledge, row.stream).effectiveGroupPolicy !== 'every_message'
              if (useAmbient) {
                const ambientRes = ambientJudge.observeMessage({
                  owner: ownerForKnowledge,
                  stream: row.stream,
                  eventId: row.id,
                  senderId: row.author,
                  authorKind: row.authorKind,
                  text: rowText,
                  mentions: rowMentions,
                  ...(row.replyTo ? { replyTo: row.replyTo } : {}),
                  nowMs: at,
                })
                if (ambientRes.accepted) {
                  void ambientJudge.evaluateRoom(ownerForKnowledge, row.stream, { nowMs: at })
                    .catch(err => config?.onError?.(err))
                }
              }
            }
            void routineScheduler.dispatchEvent(
              ownerForKnowledge,
              {
                kind: cardOutcome?.candidates.length ? 'card_signal' : row.kind,
                source,
                stream: row.stream,
                sender: row.author,
                text: rowText,
              },
              at,
              {
                onTrigger: async (routine) => {
                  try {
                    await triggerRoutineExecution(routine, { nowMs: options.clock.now().getTime() })
                    routineScheduler.recordSuccess(routine.routineId, options.clock.now().getTime())
                  } catch (err) {
                    routineScheduler.recordFailure(routine.routineId, options.clock.now().getTime())
                    config?.onError?.(err)
                  }
                },
              },
            ).catch(err => config?.onError?.(err))
          },
          (source,member,stream,version)=>chats?.registered(source,member,stream,version),{
            withdrawn:(...args)=>chats?.withdrawn(...args),ready:(...args)=>chats?.ready(...args)}))
      if (config) {
        const policy = { ...config.policy, canRead: (claim: Claim) => bound.permits(claim) && config.policy.canRead(claim) }
        store.personal.refreshDeliveryPolicy(config.owner,policy,options.clock.now().getTime())
        const source:CheckedWatchSource={
            read:async watch=>(watch.chatBinding?chats?.observation(watch):cards?.read(watch)) ?? null,
            canDeliver:async (watch,prior)=>(watch.chatBinding?chats?.canDeliver(watch,prior):cards?.canDeliver(watch,prior)) ?? false,
            current:(watch,prior)=>!watch.chatBinding || chats?.locallyCurrent(watch,prior)===true}
        verifyBriefing=id=>store.personal.checkDigest(config.owner,id,policy,()=>options.clock.now().getTime(),source)
        worker = personalScheduler(store.personal, options.clock, { ...config, policy },
          () => api?.inboxEvents.changed(config.owner), source, (beforeId, atMs) => {
            let cursor: string | null = beforeId ?? null
            for (let pageIndex = 0; pageIndex < 50; pageIndex += 1) {
              const page = store.personal.inbox.page(config.owner, cursor, 20)
              for (const item of page.items) {
                const decision = evaluateProactiveTrigger(store, {
                  owner: config.owner,
                  trigger: 'sla_time',
                  tier: 'L1',
                  groupKey: item.watchId,
                  ref: item.id,
                  title: item.reason,
                  nowMs: atMs,
                }, resolveProactivityPolicy())
                config.onProactiveDecision?.(decision, {
                  kind: 'receipt',
                  ref: item.id,
                  title: item.reason,
                  tier: 'L1',
                })
              }
              if (!page.hasMore || !page.nextCursor || page.nextCursor === cursor) break
              cursor = page.nextCursor
            }
          })
      }
      const knowledge = access?.knowledge
      const restricted: PersonalAccess | undefined = access && {
        ...access,
        feedStatus: () => sources.filter(source => source.isPrivate).map(source => source.feedStatus()),
        canView: (decision, evidence) => evidence.claims.every(bound.permits) && access.canView(decision, evidence),
        ...(knowledge && { knowledge: {
          ...knowledge, canRead: (claim: Claim) => bound.permits(claim) && knowledge.canRead(claim),
        } }),
      }
      const webhookDeduplicator = new WebhookDeduplicator()
      api = createApi(store, sources, caps, options.clock, restricted, cards,chats,verifyBriefing,{
        owner: ownerForKnowledge,
        ...(restricted?.token ? { authToken: restricted.token } : {}),
        ...(options.security?.sessionTokenSecret ? { sessionTokenSecret: options.security.sessionTokenSecret } : {}),
        outboundGate,
        cardRouter,
        chief,
        harness,
        harnessTools,
        runtimeRegistry,
        dualBrain,
        memoryRouter,
        dreamEngine,
        specSync,
        diffService,
        policyGate,
        routineScheduler,
        attentionEngine,
        ambientJudge,
        briefingService,
        onTriggerRoutine: (routine, opts) => triggerRoutineExecution(routine, opts),
        frontAppTracker: config?.frontAppTracker,
        pluginRegistry,
        packRegistry,
        skillLoader,
        mcpClientHub,
        ...(options.security?.webhookSecrets ? { webhookSecrets: options.security.webhookSecrets } : {}),
        webhookDeduplicator,
        defaultProject: config?.chief?.defaultProject ?? config?.cardRouter?.defaultProject,
        grantVersion: config?.outbound?.grantVersion,
        timeZone: config?.chief?.timeZone ?? config?.briefing?.timeZone,
        streamSensitivity: config?.chief?.streamSensitivity,
      })
      await bound.start()
      await Promise.all([caps.start(), ...sources.filter(source => !source.isPrivate).map(source => source.start()), discovery ? undefined : worker?.start()])
      if (discovery) { await discovery.refresh(); await worker?.start() }
      const address = await api.listen(options.apiPort)
      chats?.start()
      // Private history scans may be long. Pachat and the private inbox must already be reachable.
      for (const source of sources.filter(source => source.isPrivate)) {
        void source.start().catch(() => config?.onError?.(Error('Private chat feed start failed')))
      }
      if (worker) {
        activePersonal = store.personal
        activeDocuments = bound
        activeDiscovery = discovery
      }
      if(config?.briefing && config.briefing.times.length && api.ledger && access?.owner===config.owner && worker){
        const ledgerRef = api.ledger
        const briefingStoreWithHook = {
          open: (...args: Parameters<typeof store.briefings.open>) => store.briefings.open(...args),
          pending: (...args: Parameters<typeof store.briefings.pending>) => store.briefings.pending(...args),
          recent: (...args: Parameters<typeof store.briefings.recent>) => store.briefings.recent(...args),
          commit: (...args: Parameters<typeof store.briefings.commit>) => {
            const committed = store.briefings.commit(...args)
            try {
              const nowDate = options.clock.now()
              const { funnel } = ledgerRef.readMaterialized(config.owner, nowDate)
              briefingService.emit({
                store,
                owner: config.owner,
                now: nowDate,
                funnel,
                timeZone: config.briefing?.timeZone ?? 'Asia/Shanghai',
                attentionEngine,
              })
            } catch (err) {
              config.onError?.(err)
            }
            return committed
          },
        } as unknown as typeof store.briefings
        briefings=scheduleBriefings(config.owner,options.clock,config.briefing,briefingStoreWithHook,api.ledger,api.checkBriefing,worker.drain,config.onError)
        await briefings.start()
      }
      return address
    } catch (error) { await shutdown(); shutdown = undefined; throw error }
  }
  return {
    // Local trusted adapters supply normalized, verified inputs. A pushed observation is
    // stamped on receipt. Only the worker's readSource port can produce a checked read.
    personalInputs: {
      refreshDiscovery() {
        if (!activeDiscovery || stopping) throw Error('Private discovery is not running')
        return activeDiscovery.refresh()
      },
      refreshDocuments() {
        if (!activeDocuments || stopping) throw Error('Personal worker is not running')
        return activeDocuments.refresh()
      },
      create(watch: Watch) { personal(watch.owner).create(watch, options.clock.now().getTime()) },
      remember(claim: Omit<Claim, 'recordedAt'>) { return personal(claim.owner).remember(claim, options.clock.now().getTime()) },
      observe(snapshot: Omit<SourceSnapshot, 'recordedAt' | 'checkedAt'>) {
        personal(snapshot.owner).observe({ ...snapshot, recordedAt: options.clock.now().getTime(), checkedAt: null })
      },
      signal(watchId: string, ref: string) {
        const agent = personal()
        if (agent.watch(watchId)?.owner !== options.personalWorker?.owner) throw Error('Unknown personal watch')
        return agent.signal(watchId, ref, options.clock.now().getTime())
      },
    },
    outboundGate(): OutboundGate | undefined {
      return activeOutboundGate
    },
    cardRouter(): CardRouter | undefined {
      return activeCardRouter
    },
    harness(): HarnessEngine | undefined {
      return activeHarness
    },
    dualBrain(): DualBrainKB | undefined {
      return activeDualBrain
    },
    memoryRouter(): MemoryRouter | undefined {
      return activeMemoryRouter
    },
    dreamEngine(): DreamEngine | undefined {
      return activeDreamEngine
    },
    runtimeRegistry(): RuntimeRegistry | undefined {
      return activeRuntimeRegistry
    },
    specSync(): AgentSpecSyncService | undefined {
      return activeSpecSync
    },
    diffService(): DiffService | undefined {
      return activeDiffService
    },
    policyGate(): UnifiedPolicyGate | undefined {
      return activePolicyGate
    },
    routineScheduler(): RoutineScheduler | undefined {
      return activeRoutineScheduler
    },
    attentionEngine(): AttentionEngine | undefined {
      return activeAttentionEngine
    },
    ambientJudge(): AmbientJudge | undefined {
      return activeAmbientJudge
    },
    briefingService(): UnifiedBriefingService | undefined {
      return activeBriefingService
    },
    skillLoader(): SkillLoader | undefined {
      return activeSkillLoader
    },
    mcpClientHub(): McpClientHub | undefined {
      return activeMcpClientHub
    },
    pluginRegistry(): PluginRegistry | undefined {
      return activePluginRegistry
    },
    packRegistry(): ScenarioPackRegistry | undefined {
      return activePackRegistry
    },
    start(): Promise<string> {
      if (stopping) return stopping.then(() => this.start())
      starting ??= boot().catch(error => { starting = undefined; throw error })
      return starting
    },
    stop(): Promise<void> {
      if (!starting) return Promise.resolve()
      stopping ??= (async () => {
        try { await starting; await shutdown?.() }
        finally { shutdown = undefined; starting = undefined; stopping = undefined }
      })()
      return stopping
    },
  }
}
