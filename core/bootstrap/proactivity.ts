import { wireAmbientReading } from './ambient-reading.ts'
import { streamSessionId } from '../sessions/memory.ts'
import { isScopedPage } from '../knowledge/scope.ts'
import { announceCard, triageUnknownCards } from './card-announcements.ts'
import { notifyReadOnlyRequest } from './alert-outbox.ts'
import { stageReadingDraft } from '../reading/draft.ts'
import { handleInbound } from '../sessions/inbound.ts'
import { isAutomationOutcome } from '../proactivity/automation-plan.ts'
import type { SourceFrame } from '../perception/pipeline.ts'
import { projectSourceChange } from '../perception/source-events.ts'
import { PerceptionJudge } from '../perception/judge.ts'
import type { ScenarioPackRegistry } from '../pack-ports.ts'
import type { CardRouter } from '../derive/card-router.ts'
import { participantRefSchema, plainText, streamSchema, type Change, type Ref } from '../domain.ts'
import type { DreamEngine, DreamEvalRunner } from '../knowledge/dream.ts'
import { conversationDocuments } from '../knowledge/conversation-documents.ts'
import { conversationStyle } from '../knowledge/conversation-style.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import { ownerIdentity } from '../knowledge/owner-profile.ts'
import type { MemoryRouter } from '../knowledge/memory-router.ts'
import { UnifiedBriefingService } from '../notifications/briefings.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import type { AmbientEngagement, AmbientBatchEvaluationResult } from '../proactivity/ambient-engagement.ts'
import { ProactiveArbitrator } from '../proactivity/arbitrator.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { DelegationCoordinator } from '../proactivity/delegation-coordinator.ts'
import {
  DEFAULT_PRE_RESEARCH_BUDGET_TOKENS,
  DEFAULT_PRE_RESEARCH_MAX_CONCURRENCY,
  DEFAULT_PRE_RESEARCH_MIN_BATTERY_PERCENT,
  DEFAULT_PRE_RESEARCH_TIMEOUT_MS,
  READ_ONLY_PRE_RESEARCH_TOOLS,
  type DeferredAgencyLevel,
} from '../proactivity/deferred-agency.ts'
import { DeferredAgencyCoordinator, isDeepCodingApp, isWithinQuietHours, judgeProactiveTrigger, type ProactivityPolicy } from '../proactivity/engine.ts'
import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import { chatAudienceScope } from '../proactivity/perception-bridge-helpers.ts'
import { nextBriefingAt } from '../proactivity/automation-catalog.ts'
import { RoutineScheduler, type RoutineRecord } from '../proactivity/routines.ts'
import type { Store } from '../storage/store.ts'
import { createRoutineExecutor, startEngineBackgroundTimers, type RoutineTriggerExecOptions } from './timers-and-routines.ts'
import type { EngineOptions, MutableBootRefs, PersonalWorkerOptions } from './types.ts'
import { hostTimeZone } from '../clock.ts'

function sanitizeStylePlaybookSnippet(raw: string | null | undefined): string {
  if (!raw) return ''
  const strippedFrontmatter = raw.replace(/^---[\s\S]*?---\s*/u, '')
  const clean = strippedFrontmatter
    .replace(/<private_memory[^>]*>[\s\S]*?<\/private_memory>/giu, '')
    .replace(/<private[^>]*>[\s\S]*?<\/private>/giu, '')
    .replace(/^\s*\[private\].*$/gmu, '')
    .replace(/^\s*#\s+.*$/gmu, '')
    .trim()
  return clean.slice(0, 240)
}

export interface ProactivityBundle {
  perceptionJudge: PerceptionJudge
  openLoops: UnifiedLoopLedger
  deferredAgency: DeferredAgencyCoordinator
  routineScheduler: RoutineScheduler
  attentionEngine: AttentionEngine
  ambientEngagement: AmbientEngagement
  briefingService: UnifiedBriefingService
  perceptionBridge: PerceptionBridge
  proactiveArbitrator: ProactiveArbitrator
  delegationCoordinator: DelegationCoordinator
  resolveProactivityPolicy: () => ProactivityPolicy
  triggerRoutineExecution: (routine: RoutineRecord, triggerOpts?: RoutineTriggerExecOptions) => Promise<unknown>
  maybeRunDeferredAgency: (input: {
    stream: string
    conversationKey?: string
    title: string
    sourceRef: string
    preDraftText?: string
    atMs: number
  }) => void
  handleAmbientEvaluationResult: (res: AmbientBatchEvaluationResult, atMs: number) => Promise<void>
  processInboundChange: (source: string, member: Ref, row: Change, at: number, grantVersion?: string, live?: boolean) => Promise<void>
  startBackgroundTimers: () => void
}

export function wireProactivitySubsystems(params: {
  options: EngineOptions
  config: PersonalWorkerOptions | undefined
  store: Store
  ownerForKnowledge: string
  packRegistry: ScenarioPackRegistry
  policyGate: UnifiedPolicyGate
  dualBrain: DualBrainKB
  memoryRouter: MemoryRouter
  dreamEngine: DreamEngine
  refs: MutableBootRefs
  defaultDreamEvalRunner?: DreamEvalRunner
  getCardRouter: () => CardRouter | undefined
  getOutboundGate: () => OutboundGate | undefined
}): ProactivityBundle {
  const {
    options,
    config,
    store,
    ownerForKnowledge,
    packRegistry,
    policyGate,
    dualBrain,
    memoryRouter,
    dreamEngine,
    refs,
    getCardRouter,
    getOutboundGate,
  } = params

  const openLoops = store.openLoops
  const attentionEngine = new AttentionEngine(store.rawDb, {
    people: memoryRouter.people,
    suppressPerceptionInterrupt(owner, scope, ref, isP0, now, near) {
      const policy = config?.proactivity
      const breakthrough = isP0 && policy?.allowP0Breakthrough !== false
      if (!breakthrough && isWithinQuietHours(now, policy?.quietHours ?? '22:30-08:30', policy?.timeZone)) return 'quiet_hours'
      if (!breakthrough && !near && isDeepCodingApp(policy?.getFrontApp?.() ?? policy?.frontApp)) return 'deep_coding'
      const windowMs = Math.max(1_000, Math.floor(policy?.burstCooldownMs ?? 600_000))
      return store.funnel.checkAndRecordCooldown(owner, scope, ref, now, windowMs).emit ? undefined : 'burst_cooldown'
    },
    urgentCategories: () => store.context.packRegistry.allUrgentCategories(),
    initiativeFor: (owner, scope) => policyGate.resolveDials(owner, scope ? [scope] : []).initiative.value,
    timeZone: config?.chief?.timeZone ?? config?.briefing?.timeZone ?? hostTimeZone(),
    nowMs: () => options.clock.now().getTime(),
    nextBriefingAt: (owner, at) => nextBriefingAt(routineScheduler, owner, at),
  })

  const deferredAgency = new DeferredAgencyCoordinator(store, {
    delegation: {
      allows: (owner, stream) => policyGate.resolveDials(owner, [`contact:${stream}`, stream]).initiative.value >= 3,
      subscribe: listener => policyGate.onInitiativeChange(listener),
    },
    maxConcurrentPreResearch: DEFAULT_PRE_RESEARCH_MAX_CONCURRENCY,
    defaultBudgetTokens: DEFAULT_PRE_RESEARCH_BUDGET_TOKENS,
    defaultTimeoutMs: DEFAULT_PRE_RESEARCH_TIMEOUT_MS,
    minBatteryPercentUnplugged: DEFAULT_PRE_RESEARCH_MIN_BATTERY_PERCENT,
    shouldSkipPreResearch: () => {
      const presence = attentionEngine.getLatestPresenceSnapshot(ownerForKnowledge)
      if (
        presence
        && presence.charging === false
        && presence.batteryPercent !== null
        && presence.batteryPercent < DEFAULT_PRE_RESEARCH_MIN_BATTERY_PERCENT
      ) {
        return { skip: true, reason: `battery_${presence.batteryPercent}pct_unplugged` }
      }
      return { skip: false }
    },
  })
  deferredAgency.hydratePendingCards(ownerForKnowledge, options.clock.now().getTime())

  const perceptionBridge = new PerceptionBridge({
    people: memoryRouter.people,
    authorizeSharedMatter: options.authorizeSharedMatter,
    vocabulary: store.context.packRegistry.perceptionVocabulary(),
    clock: options.clock,
    onError: config?.onError,
    db: store.rawDb,
    owner: ownerForKnowledge,
    openLoops: openLoops,
    attentionEngine,
    deferredAgency,
    claimsStore: memoryRouter.claims,
    clockMs: () => options.clock.now().getTime(),
    onSseEvent: (event, data) => {
      refs.api?.publishCustom(event, data)
      if (event === 'perception.urgent_loop' && config) refs.api?.inboxEvents.changed(config.owner)
    },
  })
  store.context.services.perceptionBridge = perceptionBridge
  store.context.services.twinDirectory = {
    person: (owner, handle) => owner === ownerForKnowledge ? memoryRouter.people.resolve(handle) : null,
    pageSlug: (owner, handle) => memoryRouter.people.scanQuery(owner, handle.participantRef, handle.accountId)[0]?.pageSlug,
    refresh: () => memoryRouter.people.project(),
    findByName: (owner, name) => memoryRouter.people.scanQuery(owner, name).map(person => person.pageSlug),
    documents: (owner, sessionId, message) => owner === ownerForKnowledge
      ? conversationDocuments(dualBrain.workAdapter.getDatabase(), owner, sessionId, message) : [],
    identity: owner => owner === ownerForKnowledge ? ownerIdentity(dualBrain.memfs, owner) : '',
    style: (owner, conversation) => owner === ownerForKnowledge ? conversationStyle(store, dualBrain, owner, conversation) : '',
  }

  const routineScheduler = new RoutineScheduler(store.rawDb, {
    nowMs: () => options.clock.now().getTime(),
    loops: store.openLoops,
  })
  const perceptionJudge = new PerceptionJudge(store.rawDb, () => options.clock.now().getTime())
  const ambientModel = config?.chatIntake ? config.chatIntake.model : config?.triageModel
  const { ambientEngagement, latestAmbientReplies } = wireAmbientReading({ store, ownerForKnowledge, refs, config, clock: options.clock })

  const briefingService = new UnifiedBriefingService({
    onNotify: (briefing) => {
      refs.api?.publishCustom('briefing.updated', briefing)
    },
  })

  const proactiveArbitrator = new ProactiveArbitrator({
    delegations: store.delegations,
    mailbox: store.mailbox,
    openLoops,
    nowMs: () => options.clock.now().getTime(),
  })

  const delegationCoordinator = new DelegationCoordinator({
    delegations: store.delegations,
    mailbox: store.mailbox,
    openLoops,
    nowMs: () => options.clock.now().getTime(),
    runtimeDeps: {
      getHarness: () => refs.harness,
      proactiveArbitrator,
      hasPendingProjection: (key) => store.archive.hasPendingProjectionForEvent(key),
      getRoutineState: (routineId) => routineScheduler.getRoutine(routineId)?.state ?? null,
      getActiveWorkspace: (owner) => store.context.services.workspaceSensor?.getLatest(owner)?.activeRepoPath ?? undefined,
      onNotifyInbox: (owner) => refs.api?.inboxEvents.changed(owner),
      onError: config?.onError,
    },
    onCancelRun: async (runId, sessionId) => {
      if (sessionId) {
        await refs.harness?.killSession(sessionId, {
          reason: 'delegation_cancelled',
          cascadeChildren: true,
        }).catch(() => {})
      }
      if (runId) {
        await refs.harness?.stopRun(runId, 'Delegation cancelled').catch(() => {})
      }
    },
    onRevokeSessionTokens: ({ sessionId, runId }) => {
      options.security?.egressBroker?.revokeSessionTokens({
        ...(sessionId ? { sessionId } : {}),
        ...(runId ? { runId } : {}),
        reason: 'delegation_cancelled',
      })
    },
  })

  const triggerRoutineExecution = createRoutineExecutor({
    briefingService,
    attentionEngine,
    defaultDreamEvalRunner: params.defaultDreamEvalRunner,
    options,
    config,
    store,
    dualBrain,
    memoryRouter,
    dreamEngine,
    refs,
    getOutboundGate,
    delegationCoordinator,
    proactiveArbitrator,
  })

  const resolveProactivityPolicy = (): ProactivityPolicy => {
    const dynamicFront = config?.proactivity?.getFrontApp?.()
    return {
      ...(config?.proactivity ?? { quietHours: '22:30-08:30' }),
      attentionEngine,
      policyGate,
      ...(dynamicFront !== undefined ? { frontApp: dynamicFront } : {}),
    }
  }

  const maybeRunDeferredAgency = (input: {
    stream: string
    conversationKey?: string
    title: string
    sourceRef: string
    preDraftText?: string
    atMs: number
  }): void => {
    const resolvedDial = policyGate.resolveDials(
      ownerForKnowledge,
      [`contact:${input.stream}`, input.stream],
    ).initiative.value
    const initiativeLevel = Math.max(0, Math.min(4, Math.floor(resolvedDial))) as DeferredAgencyLevel
    if (initiativeLevel < 2) return
    const streamSens = config?.chief?.streamSensitivity?.(input.stream as Ref) ?? 'normal'
    if (streamSens === 'l4') return
    const safeMaxSensitivity: 'normal' | 'unknown' = streamSens === 'unknown' ? 'unknown' : 'normal'
    void deferredAgency.process({
      owner: ownerForKnowledge,
      conversationKey: input.conversationKey ?? input.stream,
      stream: input.stream,
      project: config?.chief?.defaultProject,
      title: input.title,
      initiativeLevel,
      maxSensitivity: safeMaxSensitivity,
      sourceRef: input.sourceRef,
      budgetTokens: DEFAULT_PRE_RESEARCH_BUDGET_TOKENS,
      timeoutMs: DEFAULT_PRE_RESEARCH_TIMEOUT_MS,
      ...(input.preDraftText ? { preDraftText: input.preDraftText } : {}),
      nowMs: input.atMs,
      ...(initiativeLevel >= 3
        ? {
            runReadOnlyHelper: async (ctx) => {
              const harnessRef = refs.harness
              if (config?.chief?.model && harnessRef) {
                const helperMaxTurns = Math.min(4, ctx.maxSteps)
                const helperTimeoutMs = Math.min(DEFAULT_PRE_RESEARCH_TIMEOUT_MS, ctx.timeoutMs)
                const helperBudgetTokens = Math.min(DEFAULT_PRE_RESEARCH_BUDGET_TOKENS, ctx.budgetTokens)
                const activeWorkspaceCwd = store.context.services.workspaceSensor?.getLatest(ctx.owner)?.activeRepoPath
                  ?? store.context.services.workspaceManager?.getActiveWorkspaceRoot()
                  ?? options.runtime?.workspaceDir
                const { run } = harnessRef.startRun({
                  owner: ctx.owner,
                  title: `Pre-research: ${input.title.slice(0, 80)}`,
                  goal: input.title,
                  originStream: input.stream,
                  originRef: input.sourceRef,
                  maxDepth: 1,
                  maxChildren: 1,
                  budgetTokens: helperBudgetTokens,
                })
                let helperSid: string | undefined
                const abortHelperRun = () => {
                  if (helperSid) {
                    void harnessRef.killSession(helperSid, {
                      reason: 'owner_replied',
                      cascadeChildren: true,
                    }).catch(() => {})
                  }
                  void harnessRef.stopRun(run.runId, 'Pre-research helper aborted').catch(() => {})
                }
                ctx.signal.addEventListener('abort', abortHelperRun, { once: true })
                try {
                  if (!harnessRef.store.getAgentSpec('pre-research-worker')) {
                    harnessRef.defineAgent({
                      specId: 'pre-research-worker',
                      owner: ctx.owner,
                      name: 'Pre-Research Worker',
                      role: 'helper',
                      runtimeId: 'internal',
                      sandboxTier: 'seatbelt_ro',
                      memoryScope: 'work',
                      maxSensitivity: 'normal',
                      tools: [...READ_ONLY_PRE_RESEARCH_TOOLS],
                      systemPrompt: 'Read-only background pre-research worker. Gather verifiable evidence without modifying state.',
                    })
                  }
                  const rawWorkPlaybook = memoryRouter.isPaused(ownerForKnowledge) ? null : dualBrain?.memfs.readFile('work', 'system/style-playbook.md') ?? null
                  const stylePlaybook = sanitizeStylePlaybookSnippet(rawWorkPlaybook)
                  const spawned = await harnessRef.spawn({
                    runId: run.runId,
                    mode: 'single',
                    source: 'system',
                    agentSpecId: 'pre-research-worker',
                    runtimeId: 'internal',
                    role: 'helper',
                    sandboxTier: 'seatbelt_ro',
                    readOnly: true,
                    budgetTokens: helperBudgetTokens,
                    ...(activeWorkspaceCwd ? { cwd: activeWorkspaceCwd } : {}),
                    maxSensitivity: ctx.maxSensitivity === 'l4' ? 'normal' : ctx.maxSensitivity,
                    ...(stylePlaybook ? { stylePlaybook } : {}),
                    prompt: [
                      `Perform read-only background pre-research for conversation "${input.stream}": ${input.title}.`,
                      'Use only read-only tools (search_events, get_thread, query_kb, list_obligations, get_entity_status, read_skill, repo_search, file_read).',
                      'Never send external messages. Summarize key evidence with explicit citations and propose a brief reply draft.',
                    ].join('\n'),
                    maxTurns: helperMaxTurns,
                    timeoutMs: helperTimeoutMs,
                    autoStart: true,
                    postResultToBoard: true,
                  } as Parameters<typeof harnessRef.spawn>[0])
                  helperSid = spawned.sessions[0]?.sessionId
                  if (ctx.signal.aborted) {
                    abortHelperRun()
                    return { evidence: [input.sourceRef] }
                  }
                  if (helperSid) {
                    await harnessRef.waitForSessionIdle(helperSid, helperTimeoutMs)
                  }
                  if (ctx.signal.aborted) {
                    abortHelperRun()
                    return { evidence: [input.sourceRef] }
                  }
                  const boardMessages = harnessRef.store.readBoardMessages(run.runId, { limit: 10 })
                  const latestSummary = boardMessages
                    .map(m => m.body.trim())
                    .filter(Boolean)
                    .pop()
                  const discoveredRefs = latestSummary
                    ? [...latestSummary.matchAll(/\b(?:ref:[^\s)\],]+|(?:work|private):[a-z0-9/_-]+|kb:\/\/[^\s)\],]+)/giu)].map(m => m[0])
                    : []
                  const evidence = [...new Set([input.sourceRef, ...discoveredRefs])]
                  const synthesizedReply = input.preDraftText?.trim()
                    || (latestSummary
                      ? (stylePlaybook && !latestSummary.includes(stylePlaybook)
                          ? `${latestSummary.slice(0, 480)}\n\n[Style Playbook]\n${stylePlaybook}`
                          : latestSummary.slice(0, 480))
                      : undefined)
                  return {
                    evidence,
                    ...(latestSummary ? { summary: latestSummary } : {}),
                    ...(synthesizedReply ? { draftSuggestion: synthesizedReply } : {}),
                  }
                } finally {
                  ctx.signal.removeEventListener('abort', abortHelperRun)
                  void harnessRef.stopRun(run.runId, 'Pre-research helper finished').catch(() => {})
                }
              }
              const retrieved = await memoryRouter.retrieve({
                owner: ctx.owner,
                focus: { sessionId: streamSessionId(store, ctx.owner, input.stream) },
                query: input.title,
                caller: 'external',
                maxSensitivity: 'normal',
                brains: ['work'],
                limit: 3,
              }).catch(() => null)
              const evidence = (retrieved?.claims ?? [])
                .map(h => h.claim.sourceRef || h.claim.claimId)
                .filter((ref): ref is string => typeof ref === 'string' && ref.length > 0)
              for (const section of retrieved?.sections ?? []) {
                if (isScopedPage(section.slug) && section.sourceRef) evidence.push(section.sourceRef)
              }
              const firstClaim = retrieved?.claims[0]?.claim
              const summary = firstClaim
                ? (typeof firstClaim.value === 'string' ? firstClaim.value : firstClaim.valueJson)
                : undefined
              const fallbackDraft = input.preDraftText?.trim() || (summary ? summary.slice(0, 480) : undefined)
              return {
                evidence,
                ...(summary ? { summary } : {}),
                ...(fallbackDraft ? { draftSuggestion: fallbackDraft } : {}),
              }
            },
          }
        : {}),
    }).then((card) => {
      if (card && card.status !== 'cancelled') {
        perceptionBridge.onReleaseBoundary('agent_completed')
      }
    }).catch(err => config?.onError?.(err))
  }
  refs.maybeRunDeferredAgency = maybeRunDeferredAgency

  const handleAmbientEvaluationResult = async (
    res: AmbientBatchEvaluationResult,
    atMs: number,
    turnDispatchedDeferredKeys?: Set<string>,
  ): Promise<void> => {
    if (!res.engaged || !res.triggerEventId) return
    const replyKey = `${res.stream}\0${res.triggerEventId}`
    const replyText = latestAmbientReplies.get(replyKey)
    latestAmbientReplies.delete(replyKey)
    openLoops.upsertLoop({
      owner: ownerForKnowledge,
      stream: res.stream,
      dedupeKey: `ambient:${res.stream}`,
      state: 'pending_me',
      direction: 'i_owe',
      title: res.reason || 'Ambient room engagement',
      entityKeys: [res.triggerEventId],
      linkKind: 'ambient',
      nowMs: atMs,
    })
    const deferredKey = `${res.stream}\0${res.triggerEventId}`
    if (!turnDispatchedDeferredKeys?.has(deferredKey)) {
      turnDispatchedDeferredKeys?.add(deferredKey)
      maybeRunDeferredAgency({
        stream: res.stream,
        title: res.reason || 'Ambient room engagement',
        sourceRef: res.triggerEventId,
        ...(replyText ? { preDraftText: replyText } : {}),
        atMs,
      })
    }
    const outboundGate = getOutboundGate()
    if (replyText && outboundGate) {
      try {
        const grant = ambientEngagement.getObservation(ownerForKnowledge,res.stream,res.triggerEventId)?.grant
        const stream = streamSchema.safeParse(res.stream).data
        const member = participantRefSchema.safeParse(grant?.member).data
        const room = grant && stream && member && refs.chats?.scope(grant.connector, member, stream)
        outboundGate.createDraft({
          owner: ownerForKnowledge,
          initiatedBy: 'agent',
          project: config?.chief?.defaultProject ?? 'default',
          sourceRef: res.triggerEventId,
          target: res.stream as Ref,
          targetKind: 'group',
          op: { kind: 'send', text: replyText },
          knowledgeRevisions: [],
          audience: [],
          grantVersion: config?.outbound?.grantVersion ?? 'local-v1',
          provenance: [{ kind: 'conversation', ref: res.stream, sensitivity: room?.sensitivity ?? 'normal' }],
        })
      } catch {
        // Manual-only streams preserve the suggested reply in DeferredAgencyCard instead of throwing
      }
    }
    const decision = await judgeProactiveTrigger(store, {
      evidence: res.reason ?? '',
      owner: ownerForKnowledge,
      trigger: 'event',
      tier: 'L1',
      groupKey: res.stream,
      ref: res.triggerEventId,
      title: res.reason || 'Ambient room engagement',
      nowMs: atMs,
    }, resolveProactivityPolicy())
    if (decision.action !== 'silent') {
      refs.api?.inboxEvents.changed(ownerForKnowledge)
    }
    refs.api?.publishCustom('ambient.engaged', {
      ...res,
      ...(replyText ? { replyText } : {}),
    })
  }

  const inboundFor = (
    source: string, member: Ref, row: Change, at: number, grantVersion: string,
  ): Parameters<typeof handleInbound>[0] | undefined => {
    const connector = refs.activeConnectors[source]
    const service = refs.sourceService
    const gate = getOutboundGate()
    if (!connector || connector.projectPerception || !gate || !service?.managesInbound(source, member, connector)) return
    const scope = refs.chats?.scope(source, member, row.stream)
    return {
      store, policyGate, sourceService: service, gate, judge: perceptionJudge, model: ambientModel,
      owner: ownerForKnowledge, source, member, row, version: grantVersion, at, clock: options.clock,
      sensitivity: scope?.sensitivity ?? config?.chief?.streamSensitivity?.(row.stream) ?? 'unknown',
      changed: () => refs.api?.inboxEvents.changed(ownerForKnowledge),
      waiting: config?.proactivity?.alertDelivery ? id => {
        if (service.managesInbound(source, member, connector)) {
          void notifyReadOnlyRequest({ store, clock: options.clock, ownerForKnowledge, config, refs, attentionEngine }, id, row.id, options.clock.now().getTime())
            .catch(err => config?.onError?.(err))
        }
      } : undefined,
      verify: async () => {
        const grant = await connector.me()
        if (refs.activeConnectors[source] !== connector || grant.owner !== member || grant.grantVersion !== grantVersion) return false
        const current = store.archive.forProjection(row.id, { connector: source, sessionOwner: member })
        if (!current || current.stream !== row.stream || current.rev !== row.rev) return false
        return !connector.confirmMessages || (await connector.confirmMessages(member, [current])).has(row.id)
      },
    }
  }

  store.context.services.taskLedger = () => refs.api?.ledger
  store.context.services.readingDraft = async draft => {
    const { owner, connector: source, member, stream, event, version } = draft
    if (owner !== ownerForKnowledge) return
    const row = store.archive.forProjection(event, { connector: source, sessionOwner: member })
    if (!row || row.stream !== stream) return
    const inbound = inboundFor(source, member, row, options.clock.now().getTime(), version)
    if (!inbound) return
    const connector = refs.activeConnectors[source]
    const chats = refs.chats
    if (!connector || !chats) return
    return stageReadingDraft(inbound, draft, () => {
      if (chats !== refs.chats || refs.activeConnectors[source] !== connector ||
          refs.sourceService !== inbound.sourceService || getOutboundGate() !== inbound.gate ||
          !inbound.sourceService.hasReadingGrant(source, member, version)) return false
      const scope = chats.scope(source, member, stream)
      if (!scope || scope.owner !== owner || scope.muted || scope.observeOnly) return false
      const plan = chats.readingDepth(owner, scope.session ?? stream)
      return (!plan.pinned || plan.level === 'deep') && !store.context.services.usage?.limits.configuration().settings.paused &&
        scope.sensitivity === inbound.sensitivity && inbound.sourceService.managesInbound(source, member, connector)
    })
  }

  const processInboundChange = async (
    source: string,
    member: Ref,
    row: Change,
    at: number,
    grantVersion?: string,
    live = false,
  ) => {
    const rowText = row.content ? plainText(row.content) : ''
    if (source === 'workspace_branch' || source === 'git_hook') {
      perceptionBridge.onReleaseBoundary('git_commit')
    }

    const finalizeIngestedMailbox = (
      fallbackStatus: 'suppressed_silent' | 'notified' | 'noted',
      routeDecision: string,
    ) => {
      const mbx =
        store.mailbox.getByLogicalKey(ownerForKnowledge, source, row.id, member)
        ?? store.mailbox.getByLogicalKey(ownerForKnowledge, source, row.id, 'default')
      if (mbx && mbx.status === 'ingested') {
        store.mailbox.transitionStatus(mbx.mailboxId, {
          status: fallbackStatus,
          routeDecision,
          nowMs: options.clock.now().getTime(),
        })
      }
    }

    const connector = refs.activeConnectors[source]
    const semanticSource = Boolean(connector?.projectPerception)
    const mapped = connector?.projectPerception?.(row)
    if (semanticSource && !mapped) {
      if (connector?.readsConversation && row.kind === 'message.created' && !row.isSelf) {
        const sensitivity = refs.chats?.scope(source, member, row.stream)?.sensitivity
        await perceptionBridge.ingestInboundChange({ source, member, row, at, sensitivity })
      }
      finalizeIngestedMailbox('suppressed_silent', 'unmapped_semantic_change')
      return
    }
    const scope = refs.chats?.scope(source, member, row.stream)
    const service = refs.sourceService
    const sessionManaged = !!connector && service?.managesInbound(source, member, connector)
    const frame: SourceFrame = {
      sessionManaged,
      owner: ownerForKnowledge, row, receivedAt: at, cards: getCardRouter(), ambient: ambientEngagement,
      // A backfill can arrive after the live stream is active. Only the history lane may read it.
      listening: live ? scope?.listening : 'mentions_only',
      grant: grantVersion ? { connector: source, member, version: grantVersion } : undefined,
    }
    const selfReply = row.isSelf && row.kind === 'message.created'
    const bridgeRes = mapped
      ? await perceptionBridge.ingestInboundChange(projectSourceChange(mapped, ownerForKnowledge, row, config?.chief?.streamSensitivity?.(row.stream) === 'l4'))
      : selfReply ? null : await perceptionBridge.ingestInboundChange({ source, member, row, at, sensitivity:scope?.sensitivity }, frame)
    if (
      mapped?.kind === 'artifact'
      && ['merged', 'closed', 'resolved', 'completed', 'recovered'].includes(String(mapped.state ?? ''))
    ) {
      delegationCoordinator.resolveCrossSourceLoops({
        owner: ownerForKnowledge,
        artifactRef: mapped.artifactKey,
        receipt: { proofKind: `inbound_${source}_${mapped.state}`, externalId: row.id, artifactRef: mapped.artifactKey, verifiedAt: at },
        entityKeys: [mapped.artifactKey],
        nowMs: at,
      })
    }

    // Single-turn deduplication sets to prevent double DeferredAgency pre-research & double inbox notifications
    const turnDispatchedDeferredKeys = new Set<string>()
    let inboxNotifiedInTurn = false
    const notifyInboxOnce = (targetOwner: string) => {
      if (inboxNotifiedInTurn) return
      inboxNotifiedInTurn = true
      refs.api?.inboxEvents.changed(targetOwner)
    }

    const cardOutcome = frame.cardOutcome
    if (config && cardOutcome?.candidates.length) {
      const cardTitle = row.content?.blocks.find(block => block.type === 'card')?.title ?? ''
      void triageUnknownCards(store, cardOutcome.candidates, cardTitle, scope?.sensitivity ?? config.chief?.streamSensitivity?.(row.stream) ?? 'unknown',
        () => options.clock.now().getTime())
        .then(changed => { if (changed) refs.api?.inboxEvents.changed(config.owner) }).catch(err => config.onError?.(err))
      for (const cand of cardOutcome.candidates) {
        announceCard(store, config, cand, at, resolveProactivityPolicy(), {
          refresh: () => notifyInboxOnce(config.owner),
          research(sourceRef) {
            const deferredKey = `${cand.stream}\0${sourceRef}`
            if (turnDispatchedDeferredKeys.has(deferredKey)) return
            turnDispatchedDeferredKeys.add(deferredKey)
            maybeRunDeferredAgency({ stream: cand.stream, title: cand.title, sourceRef, atMs: at })
          },
        })
      }
    }

    if (!semanticSource && row.kind === 'message.created') {
      const audienceScope = chatAudienceScope(row)
      const msgTs = Date.parse(row.occurredAt)
      if (row.isSelf) {
        await perceptionBridge.onOutboundSelfReply({
          owner: ownerForKnowledge, stream: row.stream, conversationId: row.stream, msgTs,
          messageId: row.id, text: rowText, nowMs: at, replyToEventId: row.replyTo,
          audienceScope, accountId: member,
        })
      }
    }
    if (live && !semanticSource && sessionManaged && grantVersion &&
        service === refs.sourceService && connector === refs.activeConnectors[source]) {
      const inbound = inboundFor(source, member, row, at, grantVersion)
      if (inbound) await handleInbound(inbound).catch(err => config?.onError?.(err))
    }
    if (frame.ambientOutcome) await handleAmbientEvaluationResult(frame.ambientOutcome, at, turnDispatchedDeferredKeys)
    await routineScheduler.dispatchEvent(
      ownerForKnowledge,
      {
        kind: mapped?.kind ?? (cardOutcome?.candidates.length ? 'card_signal' : row.kind),
        eventId: row.id,
        source,
        stream: row.stream,
        sender: row.author,
        text: rowText,
      },
      at,
      {
        onTrigger: async (routine) => {
          try {
            if (options.appMarket?.isAppSpec(routine.agentSpecId)) return
            const outcome = await triggerRoutineExecution(routine, {
              nowMs: options.clock.now().getTime(),
              sourceEvent: {
                id: row.id,
                stream: row.stream,
                kind: mapped?.kind ?? row.kind,
                source,
                accountId: member,
                revision: row.rev,
                ...(bridgeRes?.projectedLoopIds.length ? { transientLoopIds: bridgeRes.projectedLoopIds } : {}),
              },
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

    if (inboxNotifiedInTurn) {
      finalizeIngestedMailbox('notified', 'inbox_notified')
    } else {
      finalizeIngestedMailbox('noted', 'assimilated_note')
    }
  }

  return {
    perceptionJudge,
    openLoops,
    deferredAgency,
    routineScheduler,
    attentionEngine,
    ambientEngagement,
    briefingService,
    perceptionBridge,
    proactiveArbitrator,
    delegationCoordinator,
    resolveProactivityPolicy,
    triggerRoutineExecution,
    maybeRunDeferredAgency,
    handleAmbientEvaluationResult,
    processInboundChange,
    startBackgroundTimers: () => {
      const service = refs.sourceService
      if (service) getOutboundGate()?.setSourceRecoveryCheck(channel => service.isRecovering(channel))
      startEngineBackgroundTimers({
        attentionEngine,
        options,
        config,
        store,
        ownerForKnowledge,
        dualBrain,
        memoryRouter,
        routineScheduler,
        ambientEngagement,
        refs,
        getOutboundGate,
        triggerRoutineExecution,
        handleAmbientEvaluationResult,
        dreamEngine,
      })
    },
  }
}
