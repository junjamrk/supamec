import { twinRevisions } from '../reading/twin.ts'
import { isAutomationOutcome } from '../proactivity/automation-plan.ts'
import { existsSync, watch as watchFs, type FSWatcher } from 'node:fs'
import type { ScenarioPackRegistry } from '../pack-ports.ts'
import type { ApiEvent } from '../api/schemas.ts'
import { cloneCapabilityDescriptor } from '../capabilities.ts'
import type { Clock, Capability, UserSessionConnector } from '../ports.ts'
import type { ChatWorker } from '../derive/chat-worker.ts'
import { formatRef, type Change, type Ref } from '../domain.ts'
import type { HookBus } from '../hooks/bus.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import type { MemoryRouter } from '../knowledge/memory-router.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate, type OutboundConnector } from '../outbound/gate.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import type { PersonalAccess } from '../api/routes/personal.ts'
import type { CheckedWatchSource, PersonalAgent } from '../personal/agent.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import type { DelegationCoordinator } from '../proactivity/delegation-coordinator.ts'
import type { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { type RoutineScheduler } from '../proactivity/routines.ts'
import { InboxSourceRuntime, resolveInboxSourceRuntime } from '../connectors/inbox-runtime.ts'
import { SensorBus } from '../connectors/sensor-bus.ts'
import { SourceRunner, type SourceRunnerOptions } from '../connectors/source-runner.ts'
import { extractConnectorMeta } from '../connectors/source-runner-helpers.ts'
import type { Store } from '../storage/store.ts'
import type { CardSource } from '../watch/card-source.ts'
import { runIsolatedGit } from '../workspace/isolated-git.ts'
import type { EngineOptions, PersonalWorkerOptions } from './types.ts'

export interface EngineAutoSendConnectorDeps {
  owner: string
  store: {
    getAllowRiskAutoSend?(owner: string): boolean
    getRuntimeMode?(owner: string, opts?: { defaultLiveWrites?: boolean }): { liveWrites: boolean }
  }
  observeOnly?: boolean
  manualConnector: OutboundConnector
  autoSendConnector?: OutboundConnector
  channelRouter?: OutboundChannelRouter
  connectors?: Record<string, UserSessionConnector>
}

export function createEngineAutoSendConnector(deps: EngineAutoSendConnectorDeps): OutboundConnector {
  const isObserveModeActive = () =>
    typeof deps.store.getRuntimeMode === 'function'
      ? !deps.store.getRuntimeMode(deps.owner, { defaultLiveWrites: deps.observeOnly !== true }).liveWrites
      : deps.observeOnly === true
  if (typeof deps.store.getRuntimeMode !== 'function' && deps.observeOnly === true) {
    return { write: async () => ({ state: 'unsupported' }), reconcile: async () => ({ state: 'unknown' }) }
  }
  if (deps.autoSendConnector) {
    const explicit = deps.autoSendConnector
    return {
      write: async (target, op, key, grant) => isObserveModeActive() ? { state: 'unsupported' } : explicit.write(target, op, key, grant),
      reconcile: async (key) => isObserveModeActive() ? { state: 'unknown' } : explicit.reconcile(key),
    }
  }
  const allowRisk = (owner: string) =>
    deps.store.getAllowRiskAutoSend?.(owner)
    ?? false
  const router = deps.channelRouter
  return {
    async write(target, op, idempotencyKey, grant) {
      if (isObserveModeActive()) return { state: 'unsupported' }
      if (router) {
        const defaults = router.getDefaults()
        const useRisk = allowRisk(deps.owner)
        const chan = useRisk && defaults.riskAutoChannel ? defaults.riskAutoChannel : defaults.autoChannel
        const writer = router.getWriter(chan) ?? router.getWriter(defaults.autoChannel) ?? router.getWriter(defaults.manualChannel)
        if (writer) {
          return writer.write({
            channel: writer.channelId,
            kind: op.kind,
            action: op.kind === 'reply' ? 'reply_message' : 'send_message',
            target,
            targetRef: target,
            payload: op as Record<string, unknown>,
            redLines: [],
            idempotencyKey,
            reversibility: 'irreversible',
          }, grant)
        }
      }
      return deps.manualConnector.write(target, op, idempotencyKey, grant)
    },
    async reconcile(idempotencyKey) {
      if (isObserveModeActive()) return { state: 'unknown' }
      if (router) {
        const defaults = router.getDefaults()
        const useRisk = allowRisk(deps.owner)
        const primaryChan = useRisk && defaults.riskAutoChannel ? defaults.riskAutoChannel : defaults.autoChannel
        const primary = router.getWriter(primaryChan)
        if (primary?.reconcile) {
          const res = await primary.reconcile(idempotencyKey)
          if (res.state !== 'unknown') return res
        }
        const fallback = router.getWriter(defaults.autoChannel)
        if (fallback && fallback !== primary && fallback.reconcile) {
          const res = await fallback.reconcile(idempotencyKey)
          if (res.state !== 'unknown') return res
        }
      }
      return deps.manualConnector.reconcile(idempotencyKey)
    },
  }
}

export function normalizePersonalCapability(
  cap: Capability,
  discoveryManaged: ReadonlySet<string>,
): Capability {
  const aclScope = cap.descriptor.aclScope ?? 'owner'
  const schedulable = cap.descriptor.schedulable ?? !discoveryManaged.has(cap.descriptor.name)
  if (cap.descriptor.aclScope === aclScope && cap.descriptor.schedulable === schedulable) {
    return cap
  }
  const descriptor = cloneCapabilityDescriptor(cap.descriptor, {
    aclScope,
    schedulable,
  })
  return {
    descriptor,
    discover: (queryName) => cap.discover(queryName),
    get: (entityKey) => cap.get(entityKey),
    ...(cap.legacyConclusionEn ? { legacyConclusionEn: (v) => cap.legacyConclusionEn!(v) } : {}),
    ...(cap.responsibility ? { responsibility: (item) => cap.responsibility!(item) } : {}),
    ...(cap.projectObligation ? { projectObligation: (obs, ctx) => cap.projectObligation!(obs, ctx) } : {}),
    ...(cap.authorizeEvidence ? { authorizeEvidence: (s) => cap.authorizeEvidence!(s) } : {}),
    ...(cap.getAuthorized ? { getAuthorized: (s) => cap.getAuthorized!(s) } : {}),
    ...(cap.discoverAuthorized ? { discoverAuthorized: (q, s) => cap.discoverAuthorized!(q, s) } : {}),
    ...(cap.discoverKeys ? { discoverKeys: (q, s) => cap.discoverKeys!(q, s) } : {}),
  }
}

export function personalScheduler(
  agent: PersonalAgent,
  clock: Clock,
  options: PersonalWorkerOptions,
  inboxChanged: () => void,
  source?: CheckedWatchSource,
  onInboxDelivered?: (beforeId: string | undefined, atMs: number) => void,
) {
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
    drain: consume,
    start() { unsubscribe = agent.onWorkCommitted(arm); return consume() },
    async stop() {
      stopped = true
      unsubscribe?.()
      cancel?.()
      await running
    },
  }
}

type RetirementSubscriptions = Map<UserSessionConnector, (stop: () => void) => void>

export function initializeRuntimeConnectors(
  options: EngineOptions,
  store: Store,
  packRegistry: ScenarioPackRegistry,
  access: PersonalAccess | undefined,
  packConnectorRetirement: RetirementSubscriptions,
): Record<string, UserSessionConnector> {
  const runtimeConnectors: Record<string, UserSessionConnector> = { ...options.connectors }
  for (const [name, factory] of Object.entries(options.connectorFactories ?? {})) {
    if (!runtimeConnectors[name]) {
      runtimeConnectors[name] = factory({ db: store.rawDb, clock: options.clock })
    }
  }
  // Instantiate optional pack connectors configured cleanly via packs
  for (const pack of packRegistry.list()) {
    const packCfg = options.packConfigs?.[pack.id]
    for (const connEntry of pack.connectors ?? []) {
      if (connEntry.requireExplicitMount || (pack.createRuntimeConnectors && options.hostManagedConnectorKinds?.includes(connEntry.kind))) continue
      if (!runtimeConnectors[connEntry.id] && connEntry.create && packCfg) {
        try {
          const created = connEntry.create({
            ...packCfg,
            db: store.rawDb,
            persistence: store.rawDb,
            clock: options.clock,
            ...(options.security?.vault ? { vault: options.security.vault } : {}),
          })
          runtimeConnectors[connEntry.id] = created
          packConnectorRetirement.set(created, stop => packRegistry.onRetired(pack, stop))
        } catch {
          // Optional pack connector may require external config not supplied in current profile.
        }
      }
    }
  }
  if (Object.values(runtimeConnectors).some(connector => connector.archiveAccess === 'private')) {
    if (!access?.owner || !access.token) throw Error('Personal source requires a private workspace')
    store.protectArchive()
  }
  return runtimeConnectors
}

export function buildPersonalCapabilities(
  options: EngineOptions,
  packRegistry: ScenarioPackRegistry,
  config: PersonalWorkerOptions | undefined,
): Capability[] | undefined {
  const packCapabilities: Capability[] = []
  for (const pack of packRegistry.list()) {
    const packCfg = options.packConfigs?.[pack.id]
    for (const capEntry of pack.capabilities ?? []) {
      if (capEntry.create && packCfg) {
        try {
          packCapabilities.push(capEntry.create(options.clock, packCfg))
        } catch {
          // Skip unconfigured pack capabilities gracefully.
        }
      }
    }
  }
  const discoveryManaged = new Set((config?.discoveryBindings ?? []).map(b => b.capability))
  const combinedPersonalCaps = [...(config?.capabilities ?? []), ...packCapabilities]
  return combinedPersonalCaps.length > 0
    ? combinedPersonalCaps.map(cap => normalizePersonalCapability(cap, discoveryManaged))
    : undefined
}

export async function wireOutboundChannelRouterAndGate(params: {
  options: EngineOptions
  config: PersonalWorkerOptions | undefined
  store: Store
  packRegistry: ScenarioPackRegistry
  runtimeConnectors: Record<string, UserSessionConnector>
  hookBus: HookBus
  openLoops: UnifiedLoopLedger
  policyGate: UnifiedPolicyGate
  memoryRouter: MemoryRouter
  dualBrain: DualBrainKB
  delegationCoordinator?: DelegationCoordinator
  sessionAllowed?: import('../outbound/gate.ts').OutboundGateDeps['sessionAllowed']
}): Promise<{ channelRouter: OutboundChannelRouter; outboundGate: OutboundGate | undefined }> {
  const {
    options, config, store, packRegistry, runtimeConnectors,
    hookBus, openLoops, policyGate, memoryRouter, dualBrain, delegationCoordinator,
  } = params

  const channelRouter = new OutboundChannelRouter({ publishWorkPage: input => dualBrain.publishWorkPage(input) })
  if (packRegistry.runtime) {
    await packRegistry.runtime.bind(pack => {
      const release = channelRouter.mountPack(pack)
      try {
        for (const channel of pack.channels ?? []) store.outbound.registerChannel({ ...channel, packId: pack.id })
      } catch (error) { release(); throw error }
      return release
    })
  } else channelRouter.syncFromRegistry(packRegistry)
  if (packRegistry.runtime) {
    const disabled = packRegistry.runtime.disabledPacks()
    for (const channel of store.outbound.listChannels()) {
      if (disabled.has(channel.packId)) channelRouter.disablePackChannel(channel.channelId)
    }
  }
  const imChannels = packRegistry.allChannels().filter(c => c.kind === 'im')
  if (imChannels.length > 0) {
    const manualIm = imChannels.find(c => c.channelId.includes('manual'))?.channelId
    const riskIm = imChannels.find(c => c.channelId.includes('risk'))?.channelId
    const autoIm = imChannels.find(c => !c.channelId.includes('manual') && !c.channelId.includes('risk'))?.channelId
      ?? imChannels[0]?.channelId
    channelRouter.setDefaults({
      ...(manualIm ? { manualChannel: manualIm } : {}),
      ...(autoIm ? { autoChannel: autoIm } : {}),
      ...(riskIm ? { riskAutoChannel: riskIm } : {}),
    })
  }
  if (config?.outbound?.channelDefaults) {
    channelRouter.setDefaults(config.outbound.channelDefaults)
  }
  for (const writer of config?.outbound?.channelWriters ?? []) {
    channelRouter.registerWriter(writer)
  }

  let outboundGate: OutboundGate | undefined
  if (config?.outbound) {
    const observeOnly =
      config.outbound.observeOnly
      ?? config.cardRouter?.observeOnly
      ?? false
    const defaults = channelRouter.getDefaults()
    for (const connector of Object.values(runtimeConnectors)) {
      if (connector.manualDelivery) channelRouter.registerManualDelivery(connector.manualDelivery, true)
    }
    const explicitAutoConnector = config.outbound.autoSendConnector ?? config.outbound.sendConnector
    if (!channelRouter.hasWriter(defaults.manualChannel)) {
      const manualConn = config.outbound.connector
      channelRouter.registerWriter({
        channelId: defaults.manualChannel,
        write: (intent, grant) => manualConn.write(
          (intent.targetRef ?? intent.target) as Ref,
          (intent.op ?? intent.payload) as Parameters<OutboundConnector['write']>[1],
          intent.idempotencyKey ?? `manual_${options.clock.now().getTime()}`, grant ?? 'local-v1',
        ),
        reconcile: (key) => manualConn.reconcile(key),
      })
    }
    if (explicitAutoConnector && !channelRouter.hasWriter(defaults.autoChannel)) {
      const autoConn = explicitAutoConnector
      channelRouter.registerWriter({
        channelId: defaults.autoChannel,
        write: (intent, grant) => autoConn.write(
          (intent.targetRef ?? intent.target) as Ref,
          (intent.op ?? intent.payload) as Parameters<OutboundConnector['write']>[1],
          intent.idempotencyKey ?? `auto_${options.clock.now().getTime()}`, grant ?? 'local-v1',
        ),
        reconcile: (key) => autoConn.reconcile(key),
      })
    }
    if (!explicitAutoConnector) {
      const writableConnectors = Object.entries(runtimeConnectors)
        .filter(([, conn]) => typeof conn.write === 'function')
      if (writableConnectors.length > 0) {
        const primaryAutoEntry =
          writableConnectors.find(([id]) => id.endsWith('-cli') || id.includes('cli'))
          ?? writableConnectors[0]
        if (primaryAutoEntry && !channelRouter.hasWriter(defaults.autoChannel)) {
          const [, autoConn] = primaryAutoEntry
          channelRouter.registerWriter({
            channelId: defaults.autoChannel,
            write: (intent, grant) =>
              autoConn.write!(
                (intent.targetRef ?? intent.target) as Ref,
                (intent.op ?? intent.payload) as Parameters<OutboundConnector['write']>[1],
                intent.idempotencyKey ?? `auto_${options.clock.now().getTime()}`,
                grant ?? 'local-v1',
              ),
            ...(typeof autoConn.reconcile === 'function'
              ? { reconcile: (key: string) => autoConn.reconcile!(key) }
              : {}),
          })
        }
        const secondaryRiskEntry = writableConnectors.find(([id]) => id !== primaryAutoEntry?.[0])
        if (secondaryRiskEntry && defaults.riskAutoChannel && !channelRouter.hasWriter(defaults.riskAutoChannel)) {
          const [, riskConn] = secondaryRiskEntry
          channelRouter.registerWriter({
            channelId: defaults.riskAutoChannel,
            write: (intent, grant) =>
              riskConn.write!(
                (intent.targetRef ?? intent.target) as Ref,
                (intent.op ?? intent.payload) as Parameters<OutboundConnector['write']>[1],
                intent.idempotencyKey ?? `risk_${options.clock.now().getTime()}`,
                grant ?? 'local-v1',
              ),
            ...(typeof riskConn.reconcile === 'function'
              ? { reconcile: (key: string) => riskConn.reconcile!(key) }
              : {}),
          })
        }
      }
    }
    const autoSendConnector = createEngineAutoSendConnector({
      owner: config.owner,
      store: store.outbound,
      observeOnly,
      manualConnector: config.outbound.connector,
      autoSendConnector: explicitAutoConnector,
      channelRouter,
      connectors: runtimeConnectors,
    })
    outboundGate = new OutboundGate({
      sessionAllowed: params.sessionAllowed,
      store: store.outbound,
      connector: config.outbound.connector,
      autoSendConnector,
      channelRouter,
      hookBus,
      openLoops,
      clock: options.clock,
      observeOnly,
      breaker: new AutoSendBreaker(store.outbound.rawDb, { autoSendEnabled: true }),
      drafts: store.personal.drafts,
      approvalTtlMs: config.outbound.approvalTtlMs,
      sleep: config.outbound.sleep,
      policyGate,
      contextRevProvider: (o, scopeKey) => store.funnel.getContextRev(o, scopeKey),
      snapshotProvider: async (intent) => {
        const payload = intent.actionIntent?.payload
        const forgeDomain = intent.domainIntent?.kind === 'forge.pr' ? intent.domainIntent : undefined
        const rawSnapshot = payload?.snapshot && typeof payload.snapshot === 'object' && !Array.isArray(payload.snapshot)
          ? (payload.snapshot as Record<string, unknown>)
          : undefined
        const worktreePath =
          (typeof payload?.worktreePath === 'string' && payload.worktreePath.trim())
          || (typeof forgeDomain?.worktreePath === 'string' && forgeDomain.worktreePath.trim())
          || (typeof rawSnapshot?.worktreePath === 'string' && rawSnapshot.worktreePath.trim())
          || undefined
        const expectedHeadSha =
          (typeof payload?.expectedHeadSha === 'string' && payload.expectedHeadSha.trim())
          || (typeof forgeDomain?.expectedHeadSha === 'string' && forgeDomain.expectedHeadSha.trim())
          || (typeof rawSnapshot?.expectedHeadSha === 'string' && rawSnapshot.expectedHeadSha.trim())
          || (typeof rawSnapshot?.headSha === 'string' && rawSnapshot.headSha.trim())
          || undefined
        const expectedBranch =
          (typeof payload?.expectedBranch === 'string' && payload.expectedBranch.trim())
          || (typeof forgeDomain?.expectedBranch === 'string' && forgeDomain.expectedBranch.trim())
          || (typeof rawSnapshot?.expectedBranch === 'string' && rawSnapshot.expectedBranch.trim())
          || undefined
        if (worktreePath && (expectedHeadSha || expectedBranch)) {
          if (!existsSync(worktreePath)) return null
          try {
            if (expectedHeadSha) {
              const currentHead = runIsolatedGit(worktreePath, ['rev-parse', 'HEAD']).trim()
              if (currentHead !== expectedHeadSha) return null
            }
            if (expectedBranch) {
              const currentBranch = runIsolatedGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()
              if (currentBranch !== expectedBranch) return null
            }
          } catch {
            return null
          }
        }
        return {
          draftRevision: intent.draftRevision,
          knowledgeRevisions: intent.knowledgeRevisions,
          audience: intent.audience,
          grantVersion: intent.grantVersion,
        }
      },
      knowledgeRevisionProvider: (intent) => {
        const rawClaims = intent.claimRevisions
        const claimIds = Array.isArray(rawClaims)
          ? rawClaims
          : (rawClaims && typeof rawClaims === 'object' ? Object.keys(rawClaims) : [])
        const sessionFacts = intent.sourceReply && !Array.isArray(rawClaims)
        const claimRevisions: Record<string, string> = sessionFacts
          ? twinRevisions(store, intent.owner, claimIds, options.clock.now()) : {}
        if (!sessionFacts) for (const cid of claimIds) {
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
              kbPageShas[entry] = `${key}:${dualBrain.getHeadSha(brain)}`
            } catch {
              kbPageShas[entry] = entry
            }
          }
        }
        return { claimRevisions, kbPageShas }
      },
    })
    await outboundGate.recoverOnStartup(config.owner)
  }

  if (hookBus) {
    hookBus.subscribe('afterOutboundSend', async (payload) => {
      // A reviewed reschedule owns its two loop transitions. It must recheck
      // both grants after read-back before any matching loop can be closed.
      if (payload.state === 'confirmed' && payload.actionIntent?.kind !== 'reschedule_event') {
        const atMs = options.clock.now().getTime()
        if (delegationCoordinator && payload.target) {
          try {
            const evRef = payload.evidence && 'reference' in payload.evidence && typeof payload.evidence.reference === 'string'
              ? payload.evidence.reference.trim()
              : undefined
            const entityKeys = new Set<string>()
            const correlationTokens = new Set<string>()
            const calendar = payload.actionIntent?.domainIntent?.kind === 'calendar.event' || payload.channel === 'calendar_invite'
            const addStructuredId = (rawVal: unknown) => {
              if (typeof rawVal !== 'string') return
              const val = rawVal.trim()
              if (!val || /^\d+$/u.test(val)) return
              entityKeys.add(val)
              const bare = val.replace(/^uid:/iu, '')
              if (calendar && bare && !bare.includes('/') && !bare.includes('#') && !bare.includes(':') && !/^\d+$/u.test(bare)) {
                correlationTokens.add(`uid:${bare}`)
              } else if (/^uid:/iu.test(val)) {
                correlationTokens.add(val)
              }
            }
            if (evRef) addStructuredId(evRef)
            if (payload.receipt) {
              entityKeys.add(payload.receipt)
              if (calendar && payload.receipt.startsWith('ref:')) {
                const segs = payload.receipt.slice(4).split('/')
                if (segs.length >= 4) {
                  try { addStructuredId(decodeURIComponent(segs.slice(3).join('/'))) } catch { addStructuredId(segs.slice(3).join('/')) }
                }
              }
            }
            const act = payload.actionIntent
            const actPayload = act?.payload
            const dom = act?.domainIntent as Record<string, unknown> | undefined
            for (const k of ['uid', 'requestId', 'request_id', 'eventId', 'event_id', 'externalId']) {
              addStructuredId(actPayload?.[k])
              addStructuredId(dom?.[k])
            }
            const rawRepo = actPayload?.repository ?? actPayload?.repo ?? dom?.repository
              ?? (act?.target && act.target.includes('/') && !act.target.startsWith('ref:') ? act.target : undefined)
            const rawNum = actPayload?.number ?? actPayload?.prNumber ?? actPayload?.issueNumber ?? dom?.number ?? dom?.prNumber
            if (typeof rawRepo === 'string' && rawRepo.trim() && (typeof rawNum === 'number' || typeof rawNum === 'string') && String(rawNum).trim()) {
              const kindWord = String(act?.kind ?? dom?.kind ?? '').toLowerCase().includes('issue') ? 'issue' : 'PR'
              const forgeToken = `${rawRepo.trim()} ${kindWord} #${String(rawNum).trim()}`
              entityKeys.add(`${rawRepo.trim()}#${String(rawNum).trim()}`)
              correlationTokens.add(forgeToken)
            }
            const effectiveArtifactRef = evRef || payload.receipt
            delegationCoordinator.resolveCrossSourceLoops({
              owner: payload.owner,
              artifactRef: effectiveArtifactRef,
              receipt: {
                proofKind: `outbound_${payload.channel ?? 'confirmed'}`,
                externalId: effectiveArtifactRef,
                artifactRef: effectiveArtifactRef,
                verifiedAt: atMs,
              },
              entityKeys: [...entityKeys],
              correlationTokens: [...correlationTokens],
              nowMs: atMs,
            })
          } catch {
            // Best-effort cross-source loop closure on confirmed outbound delivery.
          }
        }
      }
    }, { id: 'bridge:afterOutboundSend->cross_source_receipt' })
  }

  return { channelRouter, outboundGate }
}

export function createSourcesAndWorkspaceWatcher(params: {
  packConnectorRetirement?: RetirementSubscriptions
  options: EngineOptions
  config: PersonalWorkerOptions | undefined
  ownerForKnowledge: string
  runtimeConnectors: Record<string, UserSessionConnector>
  store: Store
  publish: (event: ApiEvent) => void
  cards: CardSource | undefined
  chats: ChatWorker | undefined
  sensorBus: SensorBus
  hookBus: HookBus
  routineScheduler: RoutineScheduler
  processInboundChange: (source: string, member: Ref, row: Change, at: number, grantVersion?: string, live?: boolean) => Promise<void>
  triggerRoutineExecution: (routine: import('../proactivity/routines.ts').RoutineRecord, opts?: import('./timers-and-routines.ts').RoutineTriggerExecOptions) => Promise<unknown>
}) {
  const {
    options, config, ownerForKnowledge, runtimeConnectors, store, publish,
    cards, chats, sensorBus, hookBus, routineScheduler, processInboundChange, triggerRoutineExecution,
  } = params
  const inboxRuntime = resolveInboxSourceRuntime(
    store.context.services as unknown as Record<string, unknown>,
    () => new InboxSourceRuntime({
      db: store.rawDb,
      owner: ownerForKnowledge,
      vault: options.security?.vault,
      loopLedger: store.openLoops,
      clock: options.clock,
      onError: err => config?.onError?.(err),
    }),
    {
      ...(options.security?.vault ? { vault: options.security.vault } : {}),
      onArrival: (receipt, entry) => {
        // A source is mounted a moment after its first messages are stored, and after every restart.
        if (!runtimeConnectors[receipt.connector] && options.clock.now().getTime() - entry.receivedAtMs < 3_600_000 && entry.attemptCount < 60) {
          return { state: 'later', reason: 'source_not_mounted' }
        }
        const reason = chats?.consider(receipt, entry.receivedAtMs)
        return !reason ? { state: 'silent', reason: 'no_reader' }
          : { state: reason === 'briefing' || reason === 'gone' ? 'silent' : 'woke', reason }
      },
      onError: err => config?.onError?.(err),
    },
  )
  const unifiedInbox = inboxRuntime.inbox

  // The archive receipt and queue entry share SourceRunner's input/cursor transaction.
  // Only replay a receipt after the connector has re-established the same grant.
  const scheduleProjection = (
    source: string, member: Ref, version: string, row: Change, live: boolean, deferLive: (stream: Ref) => boolean,
  ) => {
    const { stream } = row
    if (live && deferLive(stream)) return
    const current = runtimeConnectors[source]
    sensorBus.enqueueInbound(stream, row, source, async () => {
      for (const item of store.archive.pendingProjections(stream, source, member, version)) {
        if (!current || runtimeConnectors[source] !== current) return
        // A history flush can also see a live receipt for the same stream.
        if (item.live && deferLive(stream)) continue
        const identity = await current.me()
        if (runtimeConnectors[source] !== current) return
        if (identity.owner !== member || identity.grantVersion !== version) return
        const change = store.archive.forProjection(item.id, { connector: source, sessionOwner: member })
        if (change) {
          try {
            await processInboundChange(source, member, change, item.at, version, item.live)
            if (!runtimeConnectors[source]?.projectPerception && change.isSelf && change.kind === 'message.created') {
              await hookBus.emit('outbound.owner_replied', {
                owner: ownerForKnowledge, stream, conversationId: stream, channel: source, repliedAt: item.at,
              })
            }
          } catch (err) {
            const mbx =
              store.mailbox.getByLogicalKey(ownerForKnowledge, source, change.id, 'default')
              ?? store.mailbox.getByLogicalKey(ownerForKnowledge, source, change.id, member)
            if (mbx && mbx.status === 'ingested') {
              store.mailbox.transitionStatus(mbx.mailboxId, {
                status: 'suppressed_silent',
                routeDecision: `projection_error:${err instanceof Error ? err.name : 'Error'}`,
                nowMs: options.clock.now().getTime(),
              })
            }
          }
        }
        store.archive.finishProjection(source, member, item.id)
        chats?.projectedInbound(ownerForKnowledge)
      }
    }, JSON.stringify([source, member, version, stream]))
  }
  const createRunner = (name: string, connector: UserSessionConnector, grant?: SourceRunnerOptions['expectedGrant']) => {
    let waiting = grant ? new Set<Ref>() : undefined
    // Chat triage scopes a conversation by its installed source, which counts as installed once mounted.
    const registeredEarly: [member: Ref, stream: Ref, version: string][] = []
    const deferLive = (stream: Ref) => {
      if (!waiting) return false
      waiting.add(stream)
      return true
    }
    const resume = (member: Ref, stream: Ref, version: string) => {
      for (const item of store.archive.pendingProjections(stream, name, member, version)) {
        const row = store.archive.forProjection(item.id, { connector: name, sessionOwner: member })
        if (row) return scheduleProjection(name, member, version, row, item.live, deferLive)
        store.archive.finishProjection(name, member, item.id)
      }
    }
    const meta = extractConnectorMeta(connector, name)
    const runner = new SourceRunner(name, connector, options.clock, store, publish,
      (source, member, row, at, version, live) => {
        // Persist watch receipts and chat work before advancing this account's cursor.
        if (!connector.projectPerception) cards?.ingest(source, member, row, at)
        chats?.received(source, member, row, at, version)
        store.archive.queueProjection(source, member, version, row, at, live)
        scheduleProjection(source, member, version, row, live, deferLive)
      },
      (source, member, stream, version) => {
        if (waiting) registeredEarly.push([member, stream, version])
        chats?.registered(source, member, stream, version)
        resume(member, stream, version)
      }, {
        withdrawn: (...args) => chats?.withdrawn(...args),
        ready: (...args) => chats?.ready(...args),
      }, hookBus, {
        mailbox: store.mailbox, unifiedInbox, inboxRuntime,
        canonicalSourceId: meta.sourceId,
        ...(meta.trusted !== undefined ? { trustedSource: meta.trusted } : {}),
        ...(meta.localOnly !== undefined ? { localOnlySource: meta.localOnly } : {}),
        accountId: grant?.owner, expectedGrant: grant,
        owner: ownerForKnowledge,
        initialSyncMode: config?.proactivity?.initialSyncMode ?? options.runtime?.initialSyncMode ?? 'backfill',
      })
    return {
      runner,
      resumeProjections() {
        if (!waiting || !grant) return
        const streams = waiting
        waiting = undefined
        for (const [member, stream, version] of registeredEarly.splice(0)) chats?.registered(name, member, stream, version)
        chats?.ready(name, grant.owner, grant.grantVersion)
        for (const stream of streams) resume(grant.owner, stream, grant.grantVersion)
      },
    }
  }
  const sources = Object.entries(runtimeConnectors).map(([name, connector]) => createRunner(name, connector).runner)
  for (const runner of sources) {
    const connector = runtimeConnectors[runner.name]!
    params.packConnectorRetirement?.get(connector)?.(() => {
      delete runtimeConnectors[runner.name]
      void runner.stop().catch(err => config?.onError?.(err))
    })
  }

  let workspaceWatcher: FSWatcher | undefined
  if (options.runtime?.workspaceDir && options.dbPath !== ':memory:' && existsSync(options.runtime.workspaceDir)) {
    const watchDir = options.runtime.workspaceDir
    const onWatchEvent = (_eventType: string, filename: string | Buffer | null) => {
      const rel = (filename ? String(filename).replace(/\\/gu, '/') : 'workspace').replace(/^\.\/+/u, '')
      if (
        !rel || rel === '.git' || rel.endsWith('/.DS_Store') || rel === '.DS_Store'
        || (rel.startsWith('.git/') && !rel.includes('HEAD'))
        || rel === 'node_modules' || rel.startsWith('node_modules/') || rel.includes('/node_modules/')
        || rel === '.build' || rel.startsWith('.build/') || rel.includes('/.build/')
        || rel === 'dist' || rel.startsWith('dist/') || rel.includes('/dist/')
      ) {
        return
      }
      const nowMs = options.clock.now().getTime()
      const stream = formatRef({ platform: 'local', tenant: 'workspace', kind: 'entity', nativeId: ownerForKnowledge })
      const eventId = formatRef({ platform: 'local', tenant: 'workspace', kind: 'entity',
        nativeId: JSON.stringify([ownerForKnowledge, rel, nowMs]) })
      sensorBus.enqueueWatchDiff({
        kind: 'watch_diff', source: 'workspace_watcher', stream, eventId, text: rel, payload: { path: rel },
      }, async event => {
        await routineScheduler.dispatchEvent(
          ownerForKnowledge,
          event,
          nowMs,
          {
            onTrigger: async (routine) => {
              try {
                const outcome = await triggerRoutineExecution(routine, {
                  nowMs: options.clock.now().getTime(),
                  sourceEvent: { id: event.eventId, stream: event.stream, source: event.source, kind: event.kind },
                })
                if (isAutomationOutcome(outcome)) return outcome
                routineScheduler.recordSuccess(routine.routineId, options.clock.now().getTime())
              } catch (err) {
                routineScheduler.recordFailure(routine.routineId, options.clock.now().getTime())
                config?.onError?.(err)
              }
            },
          },
        ).catch(err => config?.onError?.(err))
      })
    }
    const wantRecursive = process.platform === 'darwin' || process.platform === 'win32'
    try {
      workspaceWatcher = watchFs(watchDir, { recursive: wantRecursive }, onWatchEvent)
      workspaceWatcher.unref?.()
    } catch {
      if (wantRecursive) {
        try { workspaceWatcher = watchFs(watchDir, { recursive: false }, onWatchEvent); workspaceWatcher.unref?.() } catch { /* ignore */ }
      }
    }
  }

  return { sources, workspaceWatcher, createRunner }
}
