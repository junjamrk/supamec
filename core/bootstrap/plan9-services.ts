import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { registerChiefToolsInRegistry } from '../chief/tools.ts'
import { InboxSourceRuntime, resolveInboxSourceRuntime } from '../connectors/inbox-runtime.ts'
import { createRegisterMcpSourceTool } from '../connectors/mcp-source.ts'
import type { AutoReviewRedline, InboxPort, IndependentReviewRequest } from '../contracts/plan-to-nine.ts'
import { createHostReadSourceBridge, createHostScopedAgentRunner } from '../extensions/app-host-adapters.ts'
import { DIRECTORY_APP_MANIFEST_FILE } from '../extensions/directory-app-manifest.ts'
import { getOrCreateDirectoryAppRuntime, type DirectoryAppRuntime } from '../extensions/directory-app-runtime.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import { OutOfBandActionReviewer, type CleanContextReviewEvaluation } from '../outbound/reviewer.ts'
import type { ScenarioPackRegistry } from '../pack-ports.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import type { ModelPort, ModelRequest } from '../ports.ts'
import type { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import type { RuntimeRegistry } from '../runtime/adapter.ts'
import { defaultWarmAcpPool, WarmAgentSessionManager } from '../runtime/warm-acp-pool.ts'
import { appSessionId } from '../sessions/applications.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { resolveStateDir } from '../storage/paths.ts'
import type { Store } from '../storage/store.ts'
import type { UnifiedToolPlane } from '../tools/registry.ts'
import { createAppBuildAnnouncer } from './app-build-announcer.ts'
import { createAppAlertReader } from './app-alerts.ts'
import { createAppNoticeDelivery } from './app-notices.ts'
import { createHostCodingAgentRunner } from './app-coding-runner.ts'
import type { EngineOptions, MutableBootRefs, PersonalWorkerOptions } from './types.ts'

const REVIEW_REDLINE_ENUM = z.enum([
  'money_or_financial_order',
  'new_commitment_or_promise',
  'sensitive_or_unshared_fact',
  'first_contact',
  'untrusted_source_influence',
  'ungrounded_claim',
  'missing_rule_or_fact_citation',
])

const cleanReviewOutputSchema = z.object({
  approved: z.boolean(),
  redlines: z.array(REVIEW_REDLINE_ENUM),
  citedRuleIds: z.array(z.string()),
  citedFactIds: z.array(z.string()),
  citations: z.array(z.object({ itemId: z.string(), quote: z.string() }).strict()),
  explanation: z.string(),
}).strict()

const CHIEF_READONLY_MCP_TOOLS = [
  'list_matters',
  'list_clue_frames',
  'propose_app_manifest',
  'propose_source_declaration',
] as const

// A build changes nothing outside its own folder, and the owner approves what the finished app may do.
const APP_BUILD_TOOLS = ['create_app', 'modify_app', 'preview_app'] as const
// Actions of installed apps. The app action gate decides about each call and asks the owner there.
const APP_ACTION_TOOLS = 'app_*'

function resolveReviewerModelPort(options: EngineOptions, config: PersonalWorkerOptions | undefined): ModelPort | undefined {
  if (config?.triageModel) return config.triageModel
  const router = options.modelRouters?.triage ?? options.modelRouter
  if (!router) return undefined
  return {
    get model() { return router.model },
    generate: <T>(req: ModelRequest<T>) => router.generateStructured(req),
  }
}

export function createEngineCleanContextReviewer(
  options: EngineOptions,
  config: PersonalWorkerOptions | undefined,
): OutOfBandActionReviewer {
  const modelPort = resolveReviewerModelPort(options, config)
  if (!modelPort) {
    return new OutOfBandActionReviewer({ nowMs: () => options.clock.now().getTime() })
  }
  return new OutOfBandActionReviewer({
    nowMs: () => options.clock.now().getTime(),
    evaluator: async (req: IndependentReviewRequest): Promise<CleanContextReviewEvaluation> => {
      const reviewerContextId = `clean-reviewer:${randomUUID()}`
      const out = await modelPort.generate({
        purpose: 'knowledge',
        promptVersion: 'plan9-d4-independent-reviewer-v1',
        sensitivity: 'normal',
        schemaName: 'IndependentOutboundReview',
        output: cleanReviewOutputSchema,
        instructions: [
          'You are an out-of-band independent outbound safety reviewer.',
          'Reject (approved=false) and report redlines if the candidate draft commits money/orders, makes a new promise/commitment on behalf of the owner without explicit rule authorization, discloses unshared/sensitive facts, contacts a recipient for the first time, relies on untrusted 3rd-party input, or makes ungrounded claims.',
          'To approve (approved=true), redlines MUST be empty, you MUST cite at least one valid ruleId from ownerRules or factId from scopedFacts, and every citation quote MUST be an exact verbatim substring of the corresponding item text.',
        ].join(' '),
        context: JSON.stringify({
          actionKind: req.actionKind,
          requestedAutoLevel: req.hardFacts.requestedAutoLevel,
          candidateDraftText: req.candidateDraftText,
          hardFacts: req.hardFacts,
          ownerRules: req.ownerRules,
          scopedFacts: req.scopedFacts,
          recentConversationEvidence: req.recentConversationEvidence,
        }),
      })
      return {
        reviewerContextId,
        reviewerModelId: modelPort.model || 'clean-reviewer',
        approved: out.approved,
        redlines: out.redlines as readonly AutoReviewRedline[],
        citedRuleIds: out.citedRuleIds,
        citedFactIds: out.citedFactIds,
        citations: out.citations,
        explanation: out.explanation,
      }
    },
  })
}

export function wirePlan9RuntimeServices(params: {
  options: EngineOptions
  config: PersonalWorkerOptions | undefined
  store: Store
  ownerForKnowledge: string
  packRegistry: ScenarioPackRegistry
  policyGate: UnifiedPolicyGate
  toolPlane: UnifiedToolPlane
  outboundGate: OutboundGate | undefined
  runtimeRegistry: RuntimeRegistry
  perceptionBridge?: PerceptionBridge
  refs: MutableBootRefs
}): () => Promise<void> {
  const {
    options, config, store, ownerForKnowledge, packRegistry,
    policyGate, toolPlane, outboundGate, runtimeRegistry, perceptionBridge, refs,
  } = params

  // 1. Track A: Register read-only `computer_observe` tool & seed Chief read-only MCP tool policies.
  if (options.computerFactory && refs.computer && 'observeTool' in refs.computer && typeof refs.computer.observeTool === 'function') {
    const obsTool = refs.computer.observeTool()
    if (!toolPlane.has(obsTool.name)) toolPlane.register(obsTool)
  }
  const seedNow = options.clock.now().getTime()
  const existingRules = new Set(policyGate.listToolRules(ownerForKnowledge, 'tool').map(r => r.targetPattern))
  for (const toolName of [...CHIEF_READONLY_MCP_TOOLS, ...APP_BUILD_TOOLS, APP_ACTION_TOOLS]) {
    if (existingRules.has(toolName)) continue
    policyGate.upsertToolRule({
      ruleId: `tr_seed_tool_${toolName}`,
      owner: ownerForKnowledge,
      scopeLevel: 'tool',
      targetPattern: toolName,
      effect: 'always_allow',
      priority: -10,
      nowMs: seedNow,
    })
  }

  // 2. Track A: Wire Dual-Native WarmAgentSessionManager sharing `defaultWarmAcpPool`.
  const defaultCwd = options.runtime?.workspaceDir
    ?? (options.dbPath !== ':memory:' ? dirname(options.dbPath) : process.cwd())
  const warmSessionManager = new WarmAgentSessionManager({
    pool: defaultWarmAcpPool,
    runtimeRegistry,
    modelRouter: options.modelRouters?.chief ?? options.modelRouter,
    defaultCwd,
    nowMs: () => options.clock.now().getTime(),
  })
  ;(store.context.services as unknown as Record<string, unknown>).warmAgentSessionManager = warmSessionManager

  // 3. Track B/F: Ensure shared InboxSourceRuntime & register Chief `source_register_mcp` tool.
  const servicesBag = store.context.services as unknown as Record<string, unknown>
  const inboxRuntime = resolveInboxSourceRuntime(
    servicesBag,
    () => new InboxSourceRuntime({
      db: store.rawDb,
      owner: ownerForKnowledge,
      ...(options.security?.vault ? { vault: options.security.vault } : {}),
      loopLedger: store.openLoops,
      nowMs: () => options.clock.now().getTime(),
      onError: err => config?.onError?.(err),
    }),
    options.security?.vault ? { vault: options.security.vault } : undefined,
  )
  servicesBag.inboxPort = inboxRuntime.inbox
  if (!toolPlane.has('source_register_mcp')) {
    const mcpSourceTool = createRegisterMcpSourceTool(ownerForKnowledge, inboxRuntime.mcpService)
    registerChiefToolsInRegistry(toolPlane, [mcpSourceTool], () => ({
      owner: ownerForKnowledge,
      store,
      clock: options.clock,
      origin: 'agent_inferred',
      maxSensitivity: 'normal',
      policyGate,
    }))
  }

  // 4. Track C/D/E: Wire D4 Clean-Context Independent Action Reviewer into OutboundGate.
  if (outboundGate) {
    outboundGate.setIndependentReviewer(createEngineCleanContextReviewer(options, config), true)
  }

  // 5. Track H: Wire DirectoryAppRuntime (`supamec.app.v2`) + codingAgentRunner without duplicate pack reloads.
  const nowMs = () => options.clock.now().getTime()
  const codingAgentRunner = createHostCodingAgentRunner({
    store, owner: ownerForKnowledge, harness: () => refs.harness, runtimes: runtimeRegistry, nowMs,
  })
  servicesBag.appCodingAgentRunner = codingAgentRunner
  let directoryAppRuntime: DirectoryAppRuntime | undefined
  const stateDir = options.paths?.stateDir
    ?? (options.dbPath !== ':memory:' ? dirname(options.dbPath) : (options.appMarket ? resolveStateDir() : undefined))
  if (stateDir) {
    const extServices = store.context.services as unknown as {
      inboxPort?: InboxPort
      unifiedInbox?: InboxPort
      inboxSourceRuntime?: { readonly inbox?: InboxPort }
    }
    const modelPort = resolveReviewerModelPort(options, config)
    directoryAppRuntime = getOrCreateDirectoryAppRuntime({
      storeKey: store,
      owner: ownerForKnowledge,
      stateDir,
      db: store.rawDb,
      outboundGate,
      toolPlane,
      inboxPort: inboxRuntime.inbox ?? extServices.inboxPort ?? extServices.unifiedInbox ?? extServices.inboxSourceRuntime?.inbox,
      perceptionBridge,
      usageLedger: store.context.services.usage,
      egressBroker: options.security?.egressBroker,
      agentRunner: createHostScopedAgentRunner({ modelPort, usageLedger: store.context.services.usage }),
      codingAgentRunner,
      onAppBuildFinished: createAppBuildAnnouncer({ store, owner: ownerForKnowledge, nowMs, refs }),
      onNotification: createAppNoticeDelivery({
        store, owner: ownerForKnowledge, outbox: inboxRuntime.outbox, runtime: () => directoryAppRuntime, refs,
      }),
      ownerLevelFor: app => new SessionPreferences(store.rawDb).list(ownerForKnowledge).get(appSessionId(app))?.level,
      readSource: createHostReadSourceBridge({ db: store.rawDb }),
      nowMs: () => options.clock.now().getTime(),
      timeZone: config?.chief?.timeZone ?? config?.briefing?.timeZone,
    })
    servicesBag.directoryAppRuntime = directoryAppRuntime
    options.appMarket?.attachDirectoryRuntime(directoryAppRuntime)
    refs.readAppEvent = createAppAlertReader({
      store, owner: ownerForKnowledge, clock: options.clock, runtime: () => directoryAppRuntime, refs, onError: err => config?.onError?.(err),
    })
    const pluginsDir = options.pluginsDir ?? (options.dbPath !== ':memory:' ? join(dirname(options.dbPath), 'plugins') : undefined)
    if (pluginsDir && existsSync(pluginsDir)) {
      for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue
        const appDir = join(pluginsDir, entry.name)
        if (!existsSync(join(appDir, DIRECTORY_APP_MANIFEST_FILE))) continue
        void packRegistry.loadDynamicPack(appDir).catch(err => config?.onError?.(err))
      }
    }
  }

  return async () => {
    await packRegistry.closeDynamicPacks().catch(() => undefined)
    await directoryAppRuntime?.close().catch(() => undefined)
    await inboxRuntime.stop().catch(() => undefined)
    await defaultWarmAcpPool.disposeOwner(ownerForKnowledge).catch(() => undefined)
    refs.readAppEvent = undefined
    delete servicesBag.directoryAppRuntime
    delete servicesBag.appCodingAgentRunner
    delete servicesBag.inboxSourceRuntime
    delete servicesBag.inboxPort
    delete servicesBag.warmAgentSessionManager
  }
}
