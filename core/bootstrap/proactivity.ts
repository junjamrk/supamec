import type { SourceFrame } from '../perception/pipeline.ts'
import { projectSourceChange } from '../perception/source-events.ts'
import { PerceptionJudge, ambientRequest } from '../perception/judge.ts'
import type { ScenarioPackRegistry } from '../pack-ports.ts'
import type { CardRouter } from '../derive/card-router.ts'
import { plainText, type Change, type Ref } from '../domain.ts'
import { isFirstPartyDreamModel, type DreamConsolidator, type DreamEngine, type DreamEvalRunner } from '../knowledge/dream.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import type { MemoryRouter } from '../knowledge/memory-router.ts'
import { UnifiedBriefingService } from '../notifications/briefings.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import { AmbientJudge, type AmbientBatchEvaluationResult } from '../proactivity/ambient-judge.ts'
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
import { DeferredAgencyCoordinator, evaluateProactiveTrigger, isDeepCodingApp, isWithinQuietHours, type ProactivityPolicy } from '../proactivity/engine.ts'
import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import { chatAudienceScope } from '../proactivity/perception-bridge-helpers.ts'
import { RoutineScheduler, type RoutineRecord } from '../proactivity/routines.ts'
import type { Store } from '../storage/store.ts'
import { createRoutineExecutor, startEngineBackgroundTimers, type RoutineTriggerExecOptions } from './timers-and-routines.ts'
import type { EngineOptions, MutableBootRefs, PersonalWorkerOptions } from './types.ts'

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
  ambientJudge: AmbientJudge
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
  processInboundChange: (source: string, member: Ref, row: Change, at: number, grantVersion?: string) => Promise<void>
  startBackgroundTimers: (params: {
    defaultDreamConsolidate: DreamConsolidator | undefined
    defaultDreamEvalRunner: DreamEvalRunner
    dreamEngine: DreamEngine
  }) => void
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
    suppressPerceptionInterrupt(owner, scope, ref, isP0, now) {
      const policy = config?.proactivity
      const breakthrough = isP0 && policy?.allowP0Breakthrough !== false
      if (!breakthrough && isWithinQuietHours(now, policy?.quietHours ?? '22:30-08:30', policy?.timeZone)) return 'quiet_hours'
      if (!breakthrough && isDeepCodingApp(policy?.getFrontApp?.() ?? policy?.frontApp)) return 'deep_coding'
      const windowMs = Math.max(1_000, Math.floor(policy?.burstCooldownMs ?? 600_000))
      return store.funnel.checkAndRecordCooldown(owner, scope, ref, now, windowMs).emit ? undefined : 'burst_cooldown'
    },
    urgentCategories: () => store.context.packRegistry.allUrgentCategories(),
    timeZone: config?.chief?.timeZone ?? config?.briefing?.timeZone ?? 'Asia/Shanghai',
    nowMs: () => options.clock.now().getTime(),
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
    ...(config?.triageModel ? { triageModel: config.triageModel } : {}),
    clockMs: () => options.clock.now().getTime(),
    onSseEvent: (event, data) => {
      refs.api?.publishCustom(event, data)
      if (event === 'perception.proposal_emitted' && config && data && typeof data === 'object'
        && 'proposal' in data && data.proposal && typeof data.proposal === 'object' && 'level' in data.proposal
        && data.proposal.level === 'L4_interrupt') refs.api?.inboxEvents.changed(config.owner)
    },
  })
  store.context.services.perceptionBridge = perceptionBridge

  const routineScheduler = new RoutineScheduler(store.rawDb, {
    nowMs: () => options.clock.now().getTime(),
  })
  const perceptionJudge = new PerceptionJudge(store.rawDb)
  const ambientModel = config?.triageModel
  const latestAmbientReplies = new Map<string, string>()
  const ambientJudge = new AmbientJudge(store.rawDb, {
    ...(ambientModel || config?.chatIntake?.model || config?.chatIntake?.triageModel ? {
      judge: async batch => {
        const first = batch[0]
        if (!first) return null
        const grant = first.grant
        const verify = async () => {
          if (!grant) return true
          const client = refs.activeConnectors[grant.connector]
          if (!client) return false
          const member = await client.me()
          if (member.owner !== grant.member || member.grantVersion !== grant.version) return false
          const rows = batch.map(m => store.archive.forProjection(m.eventId as Ref, {connector: grant.connector, sessionOwner: member.owner}))
          if (rows.some(row => !row || row.stream !== first.stream)) return false
          if (!client.confirmMessages) return true
          const allowed = await client.confirmMessages(member.owner, rows.filter(row => row != null))
          return batch.every(m => allowed.has(m.eventId as Ref))
        }
        let verdict = await refs.chats?.judgeAmbient(batch)
        if (verdict === undefined) {
          if (!ambientModel || !await verify()) return null
          const scope = JSON.stringify(['ambient',first.owner,first.stream,grant?.connector,grant?.member])
          const result = await perceptionJudge.evaluate(scope,grant?.version ?? 'local',batch.map(m => m.eventId),ambientModel,
            missing => ambientRequest(batch.filter(m => missing.includes(m.eventId))))
          if (!await verify()) return null
          verdict = result.ambient
        }
        if (verdict?.engage && verdict.triggerEventId && verdict.replyText?.trim()) {
          if (latestAmbientReplies.size >= 200) {
            const firstKey = latestAmbientReplies.keys().next().value
            if (firstKey !== undefined) latestAmbientReplies.delete(firstKey)
          }
          latestAmbientReplies.set(`${first.stream}\0${verdict.triggerEventId}`, verdict.replyText.trim())
        }
        return verdict
      },
    } : {}),
    nowMs: () => options.clock.now().getTime(),
  })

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
                  const rawWorkPlaybook = dualBrain?.memfs.readFile('work', 'system/style-playbook.md') ?? null
                  const rawPrivatePlaybook = (
                    !rawWorkPlaybook?.trim()
                    && dualBrain
                    && isFirstPartyDreamModel(config?.chief?.model, store.context.packRegistry.allFirstPartyModelPrefixes())
                  )
                    ? dualBrain.memfs.readFile('private', 'system/style-playbook.md')
                    : null
                  const stylePlaybook = sanitizeStylePlaybookSnippet(rawWorkPlaybook ?? rawPrivatePlaybook)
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
                query: input.title,
                caller: 'external',
                maxSensitivity: 'normal',
                brains: ['work'],
                limit: 3,
              }).catch(() => null)
              const evidence = (retrieved?.claims ?? [])
                .map(h => h.claim.sourceRef || h.claim.claimId)
                .filter((ref): ref is string => typeof ref === 'string' && ref.length > 0)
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
        perceptionBridge.onReleaseBoundary(
          'agent_completed',
          ownerForKnowledge,
          { stream: input.stream, cardId: card.cardId },
          options.clock.now().getTime(),
        )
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
        const grant = ambientJudge.getObservation(ownerForKnowledge,res.stream,res.triggerEventId)?.grant
        const room = config?.chatIntake?.scopes.find(s=>s.owner===ownerForKnowledge && s.stream===res.stream &&
          s.connector===grant?.connector && s.sessionOwner===grant.member)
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
    const decision = evaluateProactiveTrigger(store, {
      owner: ownerForKnowledge,
      trigger: 'event',
      tier: 'L1',
      groupKey: res.stream,
      ref: res.triggerEventId,
      title: res.reason || 'Ambient room engagement',
      nowMs: atMs,
    }, resolveProactivityPolicy())
    if (decision.action === 'notify_now') {
      refs.api?.inboxEvents.changed(ownerForKnowledge)
    }
    refs.api?.publishCustom('ambient.engaged', {
      ...res,
      ...(replyText ? { replyText } : {}),
    })
  }

  const processInboundChange = async (
    source: string,
    member: Ref,
    row: Change,
    at: number,
    grantVersion?: string,
  ) => {
    const rowText = row.content ? plainText(row.content) : ''
    if (source === 'workspace_branch' || source === 'git_hook') {
      perceptionBridge.onReleaseBoundary('git_commit', ownerForKnowledge, { source, stream: row.stream, text: rowText }, at)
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
      finalizeIngestedMailbox('suppressed_silent', 'unmapped_semantic_change')
      return
    }
    const scope = config?.chatIntake?.scopes.find(room =>
      room.connector === source && room.sessionOwner === member && room.stream === row.stream)
    const frame: SourceFrame = {
      owner: ownerForKnowledge, row, receivedAt: at, cards: getCardRouter(), ambient: ambientJudge,
      listening: scope?.listening,
      grant: grantVersion ? { connector: source, member, version: grantVersion } : undefined,
    }
    const selfReply = row.isSelf && row.kind === 'message.created'
    const bridgeRes = mapped
      ? await perceptionBridge.ingestInboundChange(projectSourceChange(mapped, ownerForKnowledge, row, connector?.archiveAccess === 'private'))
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
    const foldedPhatic = !row.isSelf && (bridgeRes?.disposition === 'phatic_folded' || bridgeRes?.disposition === 'noise_dropped')

    // Single-turn deduplication sets to prevent double DeferredAgency pre-research & double inbox notifications
    const turnDispatchedDeferredKeys = new Set<string>()
    const turnEvaluatedTriggerRefs = new Set<string>()
    let inboxNotifiedInTurn = false
    const notifyInboxOnce = (targetOwner: string) => {
      if (inboxNotifiedInTurn) return
      inboxNotifiedInTurn = true
      refs.api?.inboxEvents.changed(targetOwner)
    }

    const cardOutcome = frame.cardOutcome
    if (config && cardOutcome?.candidates.length) {
      for (const cand of cardOutcome.candidates) {
        const triggerRef = cand.anchor ?? cand.id
        turnEvaluatedTriggerRefs.add(`${cand.stream}\0${triggerRef}`)
        const decision = evaluateProactiveTrigger(store, {
          owner: config.owner,
          trigger: 'event',
          tier: cand.tier,
          groupKey: cand.entityKey ?? cand.stream,
          ref: triggerRef,
          title: cand.title,
          isP0: cand.urgency === 'immediate',
          nowMs: at,
        }, resolveProactivityPolicy())
        if (decision.action === 'notify_now') {
          notifyInboxOnce(config.owner)
        }
        if (decision.action !== 'silent' && decision.action !== 'blocked_auto_send') {
          const deferredKey = `${cand.stream}\0${triggerRef}`
          if (!turnDispatchedDeferredKeys.has(deferredKey)) {
            turnDispatchedDeferredKeys.add(deferredKey)
            maybeRunDeferredAgency({
              stream: cand.stream,
              title: cand.title,
              sourceRef: triggerRef,
              atMs: at,
            })
          }
        }
        config.onProactiveDecision?.(decision, {
          kind: 'candidate',
          ref: triggerRef,
          title: cand.title,
          tier: cand.tier,
        })
      }
    }

    // 3. Forward unbuffered PerceptionBridge situation proposals (not already covered by CardRouter) into Agent Inbox
    if (bridgeRes && bridgeRes.emittedProposals.length > 0) {
      const p0Set = new Set(bridgeRes.p0BreakthroughIds)
      const unbuffered = bridgeRes.bufferedForDeepFlow > 0
        ? bridgeRes.emittedProposals.filter(p => p0Set.has(p.proposalId))
        : bridgeRes.emittedProposals
      for (const prop of unbuffered) {
        const propRef = prop.evidenceRefs[0] ?? row.id
        const dedupeRefKey = `${row.stream}\0${propRef}`
        refs.api?.publishCustom('perception.proposal_emitted', { owner: ownerForKnowledge, proposal: prop, timestampMs: at })
        if (config && !turnEvaluatedTriggerRefs.has(dedupeRefKey)) {
          turnEvaluatedTriggerRefs.add(dedupeRefKey)
          if (prop.level === 'L4_interrupt') notifyInboxOnce(config.owner)
        }
      }
    }

    if (!semanticSource && row.kind === 'message.created') {
      const alreadyProjectedLoop = (bridgeRes?.projectedLoopIds.length ?? 0) > 0 && !row.isSelf
      const audienceScope = chatAudienceScope(row)
      const msgTs = Date.parse(row.occurredAt)
      if (row.isSelf) {
        await perceptionBridge.onOutboundSelfReply({
          owner: ownerForKnowledge, stream: row.stream, conversationId: row.stream, msgTs,
          messageId: row.id, text: rowText, nowMs: at, replyToEventId: row.replyTo,
          audienceScope, accountId: member,
        })
      } else if (!foldedPhatic && !alreadyProjectedLoop && row.replyTo) {
        await openLoops.applyThreadMessageAsync({
          owner: ownerForKnowledge, stream: row.stream, accountId: member, messageId: row.id, direction: 'in',
          text: rowText, msgTs, entityKeys: [row.replyTo],
        }, { sensitivity: audienceScope === 'local_private' ? 'l4' : scope?.sensitivity })
      }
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
            await triggerRoutineExecution(routine, {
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
            routineScheduler.recordSuccess(routine.routineId, options.clock.now().getTime())
          } catch (err) {
            routineScheduler.recordFailure(routine.routineId, options.clock.now().getTime())
            config?.onError?.(err)
          }
        },
      },
    ).catch(err => config?.onError?.(err))

    if (foldedPhatic || bridgeRes?.disposition === 'noise_dropped') {
      finalizeIngestedMailbox('suppressed_silent', bridgeRes?.disposition ?? 'phatic_or_noise')
    } else if (inboxNotifiedInTurn) {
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
    ambientJudge,
    briefingService,
    perceptionBridge,
    proactiveArbitrator,
    delegationCoordinator,
    resolveProactivityPolicy,
    triggerRoutineExecution,
    maybeRunDeferredAgency,
    handleAmbientEvaluationResult,
    processInboundChange,
    startBackgroundTimers: (timerParams) => startEngineBackgroundTimers({
      options,
      config,
      store,
      ownerForKnowledge,
      dualBrain,
      memoryRouter,
      routineScheduler,
      ambientJudge,
      refs,
      getOutboundGate,
      triggerRoutineExecution,
      handleAmbientEvaluationResult,
      ...timerParams,
    }),
  }
}
