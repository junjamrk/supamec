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
import type { ChatLine, ChatVerdict } from './derive/chat-intake.ts'
import { CardRouter } from './derive/card-router.ts'
import type { ArgusBinding } from './derive/recognizers/index.ts'
import { ChiefAgent, type ChiefAskInput, type ChiefAskResult } from './chief/agent.ts'
import { createExtendedChiefTools, type ChiefToolContext, type SensitivityLevel } from './chief/tools.ts'
import { HarnessEngine, type WorktreePreparer } from './harness/engine.ts'
import { createHarnessTools, type HarnessToolset } from './harness/tools.ts'
import type { AsyncLocalEmbedder } from './knowledge/apple-nl-embedder.ts'
import {
  createDefaultDreamEvalRunner,
  createLlmDreamConsolidator,
  DreamEngine,
  type DreamConsolidator,
  type DreamEvalRunner,
} from './knowledge/dream.ts'
import { DualBrainKB } from './knowledge/dual-brain.ts'
import type { ChatModelPort } from './model/aiu-gateway.ts'
import { AutoSendBreaker } from './outbound/breaker.ts'
import { OutboundGate, type OutboundConnector } from './outbound/gate.ts'
import type { Ref } from './domain.ts'
import { AcpRuntimeAdapter } from './runtime/acp-adapter.ts'
import { RuntimeRegistry } from './runtime/adapter.ts'
import { ClaudeRuntimeAdapter } from './runtime/claude-adapter.ts'
import { CodexRuntimeAdapter } from './runtime/codex-adapter.ts'
import { MicroVmRuntimeAdapter } from './runtime/microvm-adapter.ts'
import { PtyRuntimeAdapter } from './runtime/pty-adapter.ts'
import { SourceRunner } from './sources.ts'
import type { BriefingSchedule } from './notifications/briefing-time.ts'
import { scheduleBriefings } from './notifications/briefings.ts'
import { Store } from './storage/store.ts'
import { CardSource, type CardWatchBinding, type DiscoveryWatchBinding } from './watch/card-source.ts'
import { ProjectDocuments, type ProjectDocument } from './knowledge/project-document.ts'
import {
  validateOrDegradeChatTitle,
  validateOrDegradeChiefAnswer,
  type ChiefObligationSummary,
  type EntityFreshnessEntry,
  type VerdictContext,
} from './contract/validate.ts'
import { evaluateProactiveTrigger, type ProactiveDecision, type ProactivityPolicy } from './proactivity/engine.ts'
import type { FunnelTier } from './storage/super-agent.ts'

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
    observeOnly?: boolean
    onWatchRepo?: (repo: string, atMs: number) => void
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
  proactivity?: ProactivityPolicy & { getFrontApp?: () => string | undefined }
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
  }
  knowledge?: {
    baseDir?: string
    privateKbPath?: string
    workKbPath?: string
    preferBunGBrain?: boolean
    asyncEmbedder?: AsyncLocalEmbedder
    embedderMode?: string
    onEmbedderClose?: () => void
    regressionDir?: string
    defaultDreamConsolidate?: DreamConsolidator
    defaultDreamEvalRunner?: DreamEvalRunner
    dreamIntervalMs?: number
  }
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

function wrapValidatedChief(base: ChiefAgent, store: Store, clock: Clock, owner: string): ChiefAgent {
  const originalAsk = base.ask.bind(base)
  base.ask = async (
    input: ChiefAskInput,
    baseCtx: Omit<ChiefToolContext, 'onCitation' | 'onDraftCreated'>,
  ): Promise<ChiefAskResult> => {
    const result = await originalAsk(input, baseCtx)
    const now = clock.now()
    const allowedEvents = new Set<string>()
    const entities = new Map<string, EntityFreshnessEntry>()

    for (const ref of result.citations) {
      if (store.archive.event(ref as Ref)) {
        allowedEvents.add(ref)
        continue
      }
      const cached = store.entity(ref)
      if (cached) {
        entities.set(ref, {
          lastConfirmedAt: cached.last_confirmed_at,
          freshness: cached.observation.freshness,
          ...(cached.error ? { error: cached.error } : {}),
        })
      }
    }

    const midnight = new Date(now)
    midnight.setHours(0, 0, 0, 0)
    const ledger = store.ledger(midnight.toISOString())
    const obligations: ChiefObligationSummary[] = []
    for (const ob of [...ledger.pending_me, ...ledger.waiting_other]) {
      obligations.push({
        conclusion: ob.conclusion,
        ...(ob.entityKey ? { entityKey: ob.entityKey } : {}),
        ...(ob.evidence[0]?.ref && store.archive.event(ob.evidence[0].ref as Ref)
          ? { eventRef: ob.evidence[0].ref as Ref }
          : {}),
      })
    }
    for (const cand of store.superAgent.listCandidates(owner, { state: 'open' })) {
      obligations.push({
        conclusion: cand.title,
        ...(cand.entityKey ? { entityKey: cand.entityKey } : {}),
        ...(cand.anchor && store.archive.event(cand.anchor as Ref) ? { eventRef: cand.anchor as Ref } : {}),
      })
    }

    const verdictCtx: VerdictContext = {
      now,
      allowedEvents,
      entities,
    }
    const candidateAnswer = result.stoppedReason === 'model_error' ? '' : result.answer
    const localActionToolNames = new Set([
      'query_knowledge_base',
      'write_knowledge_page',
      'manage_memory',
      'harness_spawn',
      'harness_board',
      'harness_control',
    ])
    const onlyLocalActionTools =
      result.draftKeys.length === 0
      && result.toolCalls.length > 0
      && result.toolCalls.some(t => t.ok && localActionToolNames.has(t.name))
      && result.toolCalls.every(t => localActionToolNames.has(t.name))
      && result.validation?.outcome === 'accepted'
      && !/(?:已发送给|已代发|消息已发|审批已通过|MR\s*已合并|PR\s*已合并)/iu.test(candidateAnswer)
    if (onlyLocalActionTools) return result
    const checked = validateOrDegradeChiefAnswer(
      { answer: candidateAnswer, citations: result.citations, obligations },
      verdictCtx,
    )
    if (!checked.degraded) return result
    return {
      ...result,
      answer: checked.answer,
    }
  }
  return base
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
  let activeHarness: HarnessEngine | undefined
  let activeDualBrain: DualBrainKB | undefined
  let activeDreamEngine: DreamEngine | undefined
  let activeRuntimeRegistry: RuntimeRegistry | undefined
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
    let harnessRef: HarnessEngine | undefined
    let stallTimer: NodeJS.Timeout | undefined
    let dreamTimer: NodeJS.Timeout | undefined
    shutdown = async () => {
      if (stallTimer) { clearInterval(stallTimer); stallTimer = undefined }
      if (dreamTimer) { clearInterval(dreamTimer); dreamTimer = undefined }
      activePersonal = undefined
      activeDocuments = undefined
      activeDiscovery = undefined
      activeOutboundGate = undefined
      activeHarness = undefined
      activeDualBrain = undefined
      activeDreamEngine = undefined
      activeRuntimeRegistry = undefined
      try {
        try {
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
      caps = new Capabilities(options.capabilities, options.clock, store, publish, config?.capabilities)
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
      let cardRouter: CardRouter | undefined
      if (config?.cardRouter) {
        cardRouter = new CardRouter({
          store,
          owner: config.owner,
          tenant: config.cardRouter.tenant,
          defaultProject: config.cardRouter.defaultProject,
          argusBindings: config.cardRouter.argusBindings,
          observeOnly: config.cardRouter.observeOnly,
          onWatchRepo: config.cardRouter.onWatchRepo,
        })
      }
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
          contextRevProvider: (o, scopeKey) => store.superAgent.getContextRev(o, scopeKey),
        })
        await outboundGate.recoverOnStartup(config.owner)
        activeOutboundGate = outboundGate
      }
      const chief = config?.chief
        ? wrapValidatedChief(
            new ChiefAgent(config.chief.model, createExtendedChiefTools(), () => options.clock.now().getTime()),
            store,
            options.clock,
            config.owner,
          )
        : undefined
      const runtimeRegistry = options.runtime?.runtimeRegistry ?? new RuntimeRegistry()
      if (!runtimeRegistry.has('acp')) runtimeRegistry.register(new AcpRuntimeAdapter())
      if (!runtimeRegistry.has('claude')) runtimeRegistry.register(new ClaudeRuntimeAdapter())
      if (!runtimeRegistry.has('codex')) runtimeRegistry.register(new CodexRuntimeAdapter())
      if (!runtimeRegistry.has('pty')) runtimeRegistry.register(new PtyRuntimeAdapter())
      if (!runtimeRegistry.has('microvm')) runtimeRegistry.register(new MicroVmRuntimeAdapter())
      activeRuntimeRegistry = runtimeRegistry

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
        asyncEmbedder: options.knowledge?.asyncEmbedder,
        embedderMode: options.knowledge?.embedderMode,
        onClose: options.knowledge?.onEmbedderClose,
        nowMs: () => options.clock.now().getTime(),
      })
      activeDualBrain = dualBrain
      const regressionDir = options.knowledge?.regressionDir ?? join(dualBrain.baseDir, 'dream-regressions')
      const ownerForKnowledge = config?.owner ?? access?.owner ?? 'owner'
      const defaultDreamConsolidate =
        options.knowledge?.defaultDreamConsolidate
        ?? (config?.chief?.model
          ? createLlmDreamConsolidator({
              modelPort: config.chief.model,
              store,
              dualBrain,
              owner: ownerForKnowledge,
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

      let harnessToolsRef: HarnessToolset | undefined
      const harness = new HarnessEngine({
        store: store.harness,
        runtimeRegistry,
        modelPort: config?.chief?.model,
        workBrainDir: dualBrain.workBrainDir,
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
      activeHarness = harness
      const harnessTools: HarnessToolset = createHarnessTools(harness, {
        defaultOwner: ownerForKnowledge,
        dualBrain,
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
            const recent = store.personal.inbox.page(config.owner, null, 20).items
            for (const item of recent) {
              if (item.id === beforeId) break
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
      api = createApi(store, sources, caps, options.clock, restricted, cards,chats,verifyBriefing,{
        outboundGate,
        cardRouter,
        chief,
        harness,
        harnessTools,
        runtimeRegistry,
        dualBrain,
        dreamEngine,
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
        briefings=scheduleBriefings(config.owner,options.clock,config.briefing,store.briefings,api.ledger,api.checkBriefing,worker.drain,config.onError)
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
    harness(): HarnessEngine | undefined {
      return activeHarness
    },
    dualBrain(): DualBrainKB | undefined {
      return activeDualBrain
    },
    dreamEngine(): DreamEngine | undefined {
      return activeDreamEngine
    },
    runtimeRegistry(): RuntimeRegistry | undefined {
      return activeRuntimeRegistry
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
