import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { registerChiefToolsInRegistry } from '../chief/tools.ts'
import { InboxSourceRuntime, resolveInboxSourceRuntime } from '../connectors/inbox-runtime.ts'
import { createRegisterMcpSourceTool } from '../connectors/mcp-source.ts'
import type { InboxPort } from '../contracts/plan-to-nine.ts'
import { createHostReadSourceBridge, createHostScopedAgentRunner } from '../extensions/app-host-adapters.ts'
import { DIRECTORY_APP_MANIFEST_FILE } from '../extensions/directory-app-manifest.ts'
import { getOrCreateDirectoryAppRuntime, type DirectoryAppRuntime } from '../extensions/directory-app-runtime.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import { createAgentReviewer } from '../outbound/agent-reviewer.ts'
import type { ScenarioPackRegistry } from '../pack-ports.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import type { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import type { RuntimeRegistry } from '../runtime/adapter.ts'
import { defaultWarmAcpPool } from '../runtime/warm-acp-pool.ts'
import { appSessionId } from '../sessions/applications.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { resolveStateDir } from '../storage/paths.ts'
import type { Store } from '../storage/store.ts'
import type { UnifiedToolPlane } from '../tools/registry.ts'
import { createAppBuildAnnouncer } from './app-build-announcer.ts'
import { createAppAlertReader } from './app-alerts.ts'
import { createAppNoticeDelivery } from './app-notices.ts'
import { createHostCodingAgentRunner } from './app-coding-runner.ts'
import { triageModelPort } from './reading.ts'
import type { EngineOptions, MutableBootRefs, PersonalWorkerOptions } from './types.ts'

const CHIEF_FREE_TOOLS = [
  'list_matters',
  'list_clue_frames',
  // Both only save a proposal. The owner approves the source itself, whenever they get to it.
  'propose_source_declaration', 'source_register_mcp',
] as const

// A build changes nothing outside its own folder, and the owner approves what the finished app may do.
const APP_BUILD_TOOLS = ['create_app', 'modify_app', 'preview_app'] as const
// Actions of installed apps. The app action gate decides about each call and asks the owner there.
const APP_ACTION_TOOLS = 'app_*'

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
  for (const toolName of [...CHIEF_FREE_TOOLS, ...APP_BUILD_TOOLS, APP_ACTION_TOOLS]) {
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

  // 3. Track B/F: Ensure shared InboxSourceRuntime & register Chief `source_register_mcp` tool.
  const servicesBag = store.context.services as unknown as Record<string, unknown>
  const inboxRuntime = resolveInboxSourceRuntime(
    servicesBag,
    () => new InboxSourceRuntime({
      db: store.rawDb,
      owner: ownerForKnowledge,
      ...(options.security?.vault ? { vault: options.security.vault } : {}),
      loopLedger: store.openLoops,
      clock: options.clock,
      onError: err => config?.onError?.(err),
    }),
    options.security?.vault ? { vault: options.security.vault } : undefined,
  )
  servicesBag.inboxPort = inboxRuntime.inbox
  if (!toolPlane.has('source_register_mcp')) {
    const mcpSourceTool = createRegisterMcpSourceTool(ownerForKnowledge, inboxRuntime.registry)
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
    outboundGate.setIndependentReviewer(createAgentReviewer(store.context.services.judge, () => options.clock.now().getTime()), true)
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
    const modelPort = triageModelPort(options, config)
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
        host: { store, clock: options.clock, ownerForKnowledge, config, refs }, runtime: () => directoryAppRuntime,
      }),
      ownerLevelFor: app => new SessionPreferences(store.rawDb).list(ownerForKnowledge).get(appSessionId(app))?.level,
      readSource: createHostReadSourceBridge({ db: store.rawDb }),
      nowMs: () => options.clock.now().getTime(),
      timeZone: config?.chief?.timeZone ?? config?.briefing?.timeZone,
    })
    servicesBag.directoryAppRuntime = directoryAppRuntime
    options.appMarket?.attachDirectoryRuntime(directoryAppRuntime)
    inboxRuntime.configure({
      onAppEvent: createAppAlertReader({
        store, owner: ownerForKnowledge, clock: options.clock, runtime: () => directoryAppRuntime, refs, onError: err => config?.onError?.(err),
      }),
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
    delete servicesBag.directoryAppRuntime
    delete servicesBag.appCodingAgentRunner
    delete servicesBag.inboxSourceRuntime
    delete servicesBag.inboxPort
  }
}
