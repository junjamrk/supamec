import { shelveChiefTools } from '../../harness/chief-spec.ts'
import { chiefTurnLimits } from '../../harness/turn-limits.ts'
import { carriedConversation, mainQuestion, mainRevision, mainThread } from '../main-conversation.ts'
import { localTimestamp } from '../../clock.ts'
import { chiefFocus } from '../../sessions/memory.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { ChiefObligationSummary } from '../../contract/validate.ts'
import { HarnessFacade } from '../../harness/facade.ts'
import { LcmContextManager } from '../../harness/lcm.ts'
import { isSensitivityPermitted, maxSensitivityLevel, sensitivityFromTaintTags } from '../../harness/schema.ts'
import type { HookBus } from '../../hooks/bus.ts'
import {
  buildChiefFixedTurnContextEnvelope,
  formatChiefFixedTurnContextPrompt,
} from '../../knowledge/fixed-context-data.ts'
import { isAcpAdapterId } from '../../runtime/types.ts'
import { isFirstPartyDreamModel } from '../../knowledge/dream.ts'
import { extractMemoryTrustTags, isPrivateMemoryScope, type TrustTag } from '../../knowledge/trust.ts'
import type { ChatModelPort } from '../../ports.ts'
import type { ModelRouter } from '../../model/router.ts'
import type { ModelPort } from '../../ports.ts'
import type { UnifiedPolicyGate } from '../../policy/gate.ts'
import { ToolRegistry, type GroundingReceipt as ContractGroundingReceipt } from '../../tools/registry.ts'
import {
  ContextAssembler,
  DEFAULT_CHIEF_MEMORY_TOKEN_BUDGET,
  formatWorkspaceSensorContext,
  resolveChiefTurnToolsAndIndexes,
  retrieveChiefTurnMemory,
} from '../context-assembler.ts'
import { buildChiefTurnContext, classifyChiefIntent, IntentRouter, type ChiefIntentClassification } from '../intent-router.ts'
import { bindChiefModel, ChiefSpecError, chatNotice, chiefChatCeiling, memoryNotice, resolveChiefDispatch, scopeChiefContext } from '../dispatch.ts'
import type { ChiefAskInput, ChiefAskResult, ChiefToolTrace, TurnContextState } from '../stage-types.ts'
import {
  registerChiefToolsInRegistry,
  rehydrateChiefStateFromPersistedTools,
  toModelToolSpecs,
  type ChiefToolContext,
  type McpShapeTool,
  type SensitivityLevel,
} from '../tools.ts'

const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 8_000

export interface TurnContextStageInput {
  input: ChiefAskInput
  baseCtx: Omit<ChiefToolContext, 'onCitation' | 'onDraftCreated'>
  requestId: string | undefined
  bootEpoch: string
  model: ChatModelPort
  configuredOwner?: string
  modelRouter?: ModelRouter
  baseTools: readonly McpShapeTool[]
  baseToolSpecs: ReturnType<typeof toModelToolSpecs>
  now: () => number
  policyGate?: UnifiedPolicyGate
  hookBus?: HookBus
  toolRegistry?: ToolRegistry
  harness?: HarnessFacade
  workspaceSensor?: { getLatest(owner: string): unknown }
  triageModel?: ChatModelPort | ModelPort
}

export type TurnContextStageResult =
  | { earlyResult: ChiefAskResult }
  | { state: TurnContextState }

export class TurnContextStage {
  private readonly contextAssembler: ContextAssembler
  private readonly intentRouter: IntentRouter

  constructor(contextAssembler = new ContextAssembler(), intentRouter = new IntentRouter()) {
    this.contextAssembler = contextAssembler
    this.intentRouter = intentRouter
  }

  async execute(params: TurnContextStageInput): Promise<TurnContextStageResult> {
    const tPerf0 = performance.now()
    const { input, requestId, bootEpoch } = params
    const { owner, store } = params.baseCtx
    const question = input.question.trim()
    const durableStore = store.harness
    let shouldResume = false
    let sessionId = input.sessionId?.trim() || ''

    const visibleQuestion = mainQuestion(input, params.baseCtx.summarizingWakeup)
    const revision = input.mainConversation ? mainRevision(durableStore, owner) : undefined
    const prior = requestId ? durableStore.getDurableRequest(owner, 'chief_ask', requestId) : null
    if (requestId) {
      if (prior && prior.mainQuestion !== visibleQuestion) {
        throw new ChiefSpecError(409, 'Chief request ID already used')
      }
      if (prior?.status === 'completed' && prior.responseJson) {
        try {
          return { earlyResult: { ...(JSON.parse(prior.responseJson) as ChiefAskResult), requestId, deduplicated: true } }
        } catch { /* fall through */ }
      }
      if (revision !== undefined) {
        sessionId = mainThread(store.rawDb, durableStore, owner, revision, requestId, prior, session =>
          isAcpAdapterId(session.runtimeId) && !isSensitivityPermitted(session.maxSensitivity, chiefChatCeiling(params.baseCtx, session.runtimeId)))
      }
      if (prior?.status === 'in_flight') {
        if (prior.bootEpoch === bootEpoch) {
          throw new Error(`Chief request '${requestId}' is already in_flight in boot epoch '${bootEpoch}'`)
        }
        if (!input.mainConversation && prior.sessionId && durableStore.hasResumableTranscript(prior.sessionId)) {
          sessionId = prior.sessionId
          shouldResume = true
        }
      }
    }
    if (!sessionId) {
      sessionId = requestId
        ? `chief_req_${createHash('sha256').update(`${owner}\0${requestId}`).digest('hex').slice(0, 24)}`
        : `chief_${randomUUID()}`
    } else if (!shouldResume && input.sessionId?.trim() && !requestId && durableStore.hasIncompleteTranscript(sessionId)) {
      shouldResume = true
    }

    const existingSession = durableStore.getSession(sessionId)
    const runId = existingSession?.runId || input.runId?.trim() || `chief_run_${sessionId}`
    const run = durableStore.getRun(runId)
    if (run && (run.owner !== owner || run.state === 'stopped' || run.outboxFrozen)) {
      throw new ChiefSpecError(404, 'Chief run unavailable')
    }
    const selected = resolveChiefDispatch({
      store: durableStore, owner, session: existingSession, port: params.model, requestedModel: input.model,
      configuredOwner: params.configuredOwner, router: params.modelRouter,
    })
    const { spec, model: effectiveModel } = selected
    const isFirstPartyModel = isFirstPartyDreamModel({
      model: effectiveModel, turn: params.model.turn,
      firstParty: spec ? selected.firstParty : params.baseCtx.firstPartyModel ?? selected.firstParty,
    }, store.context.packRegistry.allFirstPartyModelPrefixes())
    const { baseCtx, noBrain } = scopeChiefContext(params.baseCtx, spec, isFirstPartyModel)
    const { maxTurns, timeoutMs, maxTotalTokens } = chiefTurnLimits(spec?.budget, input.limits, selected.kind)
    const maxToolChars = Math.max(500, Math.floor(input.limits?.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS))
    const startedAt = params.now()

    const citations = new Set<string>()
    const draftKeys: string[] = []
    const toolCalls: ChiefToolTrace[] = []
    const groundingReceipts: ContractGroundingReceipt[] = []
    let turnSensitivity: SensitivityLevel = input.sensitivity === 'l4' && baseCtx.maxSensitivity !== 'normal' ? 'l4' : 'normal'
    const turnTaintTags = new Set<string>(turnSensitivity === 'l4' ? ['l4', 'input:l4'] : [])
    const recordTurnTaint = (level: SensitivityLevel, tags: readonly string[] = []) => {
      turnSensitivity = maxSensitivityLevel(turnSensitivity, level)
      for (const tag of tags) if (tag.trim()) turnTaintTags.add(tag.trim())
      if (level === 'l4') turnTaintTags.add('l4')
      else if (level === 'unknown') turnTaintTags.add('unknown')
    }

    const effectiveMaxSens = baseCtx.maxSensitivity ?? (input.sensitivity === 'normal' ? 'normal' : undefined)
    const citedTrustTags = new Set<TrustTag>(extractMemoryTrustTags(baseCtx.memoryCitations ?? []))
    const citedObligations: ChiefObligationSummary[] = []
    const citedEntityKeys = new Set<string>()
    const citedEventRefs = new Set<string>()
    const citedDecisionRefs = new Set<string>()
    const citedKnowledgeRevisions = new Set<string>()
    const citedClaimRevisions = new Set<string>()
    const citedKbPageShas = new Set<string>()
    const recordedCallIds = new Set<string>()
    const rehydratedCallIds = new Set<string>()

    // Merge existing session taint & persisted transcript/checkpoint taint BEFORE memory & intent routing
    if (existingSession) {
      const sessSens = maxSensitivityLevel(
        existingSession.maxSensitivity === 'l4' ? 'l4' : existingSession.maxSensitivity === 'unknown' ? 'unknown' : 'normal',
        sensitivityFromTaintTags(existingSession.taintTags, 'normal'),
      )
      recordTurnTaint(sessSens, existingSession.taintTags)
    }
    const priorTranscript = durableStore.loadTranscript(sessionId)
    if (input.mainConversation && prior?.status === 'in_flight') {
      // The request is durable before its prompt reaches the shared thread; resume only once the prompt is there.
      shouldResume = priorTranscript.some(row => row.role === 'user' && row.createdAt >= prior.createdAt
        && (row.content === question || row.content.startsWith(question + '\n\n[Read-Only Swarm Evidence]\n')))
    }
    const priorCheckpoints = priorTranscript.length > 0 ? durableStore.listToolCheckpoints(sessionId) : []
    const priorSummaries = durableStore.listSummaryNodes(sessionId)
    if (priorTranscript.length > 0 || priorCheckpoints.length > 0 || priorSummaries.length > 0) {
      rehydrateChiefStateFromPersistedTools(priorTranscript, priorCheckpoints, {
        includeGroundingAndDrafts: shouldResume, processedCallIds: rehydratedCallIds, recordedCallIds, baseCtx,
        citations, draftKeys, citedTrustTags, citedObligations, citedEntityKeys, citedEventRefs,
        citedKnowledgeRevisions, citedClaimRevisions, citedKbPageShas, toolCalls, recordTurnTaint, summaryNodes: priorSummaries,
      })
    }

    const chatCeiling = selected.kind === 'acp' ? chiefChatCeiling(params.baseCtx, selected.spec.runtimeId) : undefined
    const providerCeiling = chatCeiling
      ?? (isFirstPartyModel && baseCtx.maxSensitivity !== 'normal' ? spec?.maxSensitivity : 'normal')
    if (spec && (input.sensitivity === 'l4' || input.sensitivity === 'unknown')) {
      recordTurnTaint(input.sensitivity)
    }
    const enforceCeiling = () => {
      if (spec && providerCeiling && !isSensitivityPermitted(turnSensitivity, providerCeiling)) {
        throw new ChiefSpecError(403, 'Chief cannot process this sensitivity with the selected provider and permissions')
      }
    }
    enforceCeiling()
    const dispatch = bindChiefModel(selected, () => {
      enforceCeiling()
      const session = durableStore.getSession(sessionId)
      if (!session || session.state === 'stopped' || !spec || !durableStore.getAgentSpec(spec.specId)?.enabled) {
        throw new ChiefSpecError(409, 'Chief session is no longer available')
      }
      durableStore.executionSpec(session)
      return turnSensitivity
    })
    const modelPort = dispatch.kind === 'model' ? dispatch.port : undefined
    const caller: 'owner' | 'external' =
      (baseCtx.origin === 'owner_local' || (baseCtx.origin === 'system_observation' && isFirstPartyModel)) ? 'owner' : 'external'
    const kbMaxSens: SensitivityLevel =
      caller === 'external' ? 'normal' : (effectiveMaxSens ?? (input.sensitivity === 'normal' ? 'normal' : 'l4'))

    const preliminaryIntent = classifyChiefIntent({ question, caller })
    const originalSensitivity = maxSensitivityLevel(turnSensitivity, input.sensitivity ?? 'normal')
    const { memoryLines, rawMemoryContext, memoryConflicts, attributionTargets: retrievedAttributionTargets } = await retrieveChiefTurnMemory({
      question, caller, kbMaxSens, baseCtx, focus: chiefFocus(spec), citations, citedTrustTags,
      ownerQuerySession: baseCtx.origin === 'owner_local' && baseCtx.summarizingWakeup === undefined ? sessionId : undefined,
      citedKnowledgeRevisions, citedClaimRevisions, citedKbPageShas, recordTurnTaint,
      fastPath: preliminaryIntent.mode === 'fast_path' || !isSensitivityPermitted(originalSensitivity, kbMaxSens),
    })

    const toolRegistry = baseCtx.toolRegistry ?? params.toolRegistry ?? new ToolRegistry()
    const resolvedTools = await resolveChiefTurnToolsAndIndexes({
      baseTools: params.baseTools, baseToolSpecs: params.baseToolSpecs, baseCtx, toolRegistry,
      getRunId: () => runId, turnTaintTags,
    })

    const { skillIndexBlock, subagentsIndexBlock } = resolvedTools
    const candidateTools = baseCtx.summarizingWakeup || dispatch.kind === 'acp' ? [] : resolvedTools.turnTools
    const workspaceSensor = baseCtx.workspaceSensor ?? params.workspaceSensor ?? baseCtx.store.context.services.workspaceSensor
    const workspaceContextText = formatWorkspaceSensorContext(workspaceSensor, baseCtx.owner)
    const perceptionBridge = baseCtx.perceptionBridge ?? baseCtx.store.context.services.perceptionBridge
    const perceptionStats = perceptionBridge?.getPerceptionStats(baseCtx.owner)
    const untrustedBlocks: Array<{ source: string; content: string }> = []
    if (perceptionStats && perceptionStats.totalIngestedCount > 0) {
      untrustedBlocks.push({
        source: 'perception_bridge',
        content: `workflowState=${perceptionStats.stateLabel} phaticCollapsed=${perceptionStats.phaticCollapsedCount}`,
      })
    }
    const explicitPrimaryScope = baseCtx.appliesTo?.find(s => Boolean(s?.trim()))?.trim()
    const evolutionScopeKey = explicitPrimaryScope
      ?? (baseCtx.defaultProject
        ? `project:${baseCtx.defaultProject}`
        : baseCtx.workspaceRoot ? `repo:${baseCtx.workspaceRoot}` : 'owner')
    const evolutionService = baseCtx.evolutionService ?? baseCtx.store.context.services.evolutionService
    const isMemoryPaused = baseCtx.store.knowledgeJournal.isMemoryPaused(baseCtx.owner).paused
    const candidateScopes = [...new Set([evolutionScopeKey, 'owner', 'global', ...(baseCtx.appliesTo ?? [])].filter(Boolean))]
    const rawCandidateRules = (noBrain || isMemoryPaused) ? [] : candidateScopes.flatMap((scope) => [
      ...(evolutionService?.listApplicableRules(baseCtx.owner, scope) ?? []),
      ...(evolutionService?.listApplicableContextRules(baseCtx.owner, scope) ?? []),
    ])
    const seenRuleIds = new Set<string>()
    const evoRules = rawCandidateRules.filter((r) => {
      if (seenRuleIds.has(r.ruleId)) return false
      seenRuleIds.add(r.ruleId)
      return true
    })
    const safeEvoRules = evoRules.filter(rule => {
      if (isPrivateMemoryScope(rule.scopeKey)) return caller === 'owner' && kbMaxSens === 'l4'
      return caller !== 'external' || rule.sourceKind !== 'disclosure_rule'
    })
    if (safeEvoRules.some(rule => isPrivateMemoryScope(rule.scopeKey))) recordTurnTaint('l4', ['memory:private'])
    enforceCeiling()
    const appliedRuleIds = safeEvoRules.map(r => r.ruleId)
    const injectedEvolutionRules = safeEvoRules
      .filter(r => r.status === 'active' || r.status === 'probation')
      .map(r => ({
        ruleId: r.ruleId,
        ruleText: r.ruleText,
        scopeKey: r.scopeKey,
        sourceKind: r.sourceKind,
        statusAtGeneration: r.status,
        ruleRevision: r.updatedAt,
        provenance: 'explicit_generation' as const,
      }))

    const rawTriage = baseCtx.triageModel ?? params.triageModel
    const isTriageFirstParty = rawTriage
      ? isFirstPartyDreamModel({
          model: rawTriage.model,
          turn: 'turn' in rawTriage ? rawTriage.turn : params.model.turn,
          firstParty: 'firstParty' in rawTriage && typeof rawTriage.firstParty === 'boolean'
            ? rawTriage.firstParty : undefined,
        }, baseCtx.store.context.packRegistry.allFirstPartyModelPrefixes())
      : false
    // A tool ceiling limits what the Chief may retrieve. It must never lower
    // the sensitivity of the owner's original text sent to a planning model.
    const decisionSensitivity = maxSensitivityLevel(turnSensitivity, input.sensitivity ?? 'normal')
    const permittedTriage = isTriageFirstParty || decisionSensitivity === 'normal' ? rawTriage : undefined
    const intentClassification: ChiefIntentClassification = baseCtx.summarizingWakeup ? {
      status: 'planned', mode: 'fast_path', confidence: 1, reason: 'Summarize completed child work',
      signals: [], requiresVerification: false, suggestedSubagentCount: 0,
    } : await this.intentRouter.classifyAsync(
      {
        question,
        caller,
        hasCodeEditIntent: input.hasCodeEditIntent,
        hasOutboundIntent: input.hasOutboundIntent,
        hasMultiSourceResearch: input.hasMultiSourceResearch,
        toolNames: candidateTools.map(t => t.name),
      },
      { triageModel: rawTriage, sensitivity: decisionSensitivity, firstParty: isTriageFirstParty, session: sessionId, signal: input.abortSignal },
    )
    const harnessPlan = this.intentRouter.recommendHarnessPlan(intentClassification)

    const policyGate = baseCtx.policyGate ?? params.policyGate
    const hookBus = baseCtx.hookBus ?? params.hookBus
    const explicitHarness = (baseCtx.harness as HarnessFacade | undefined) ?? params.harness
    const hasLiveHarnessBackend = Boolean(explicitHarness?.hasExecutionBackend())
    const harness = explicitHarness ?? new HarnessFacade({
      store: durableStore, bootEpoch, modelPort, policyGate, hookBus, toolRegistry, nowMs: params.now,
    })
    if (dispatch.kind === 'acp' && harness.resolveRuntimeAdapter(dispatch.spec.runtimeId)?.id !== dispatch.spec.runtimeId) {
      throw new ChiefSpecError(409, 'Chief ACP agent is not registered on this host')
    }

    if (revision !== undefined && mainRevision(durableStore, owner) !== revision) {
      throw new ChiefSpecError(409, 'Chief settings changed. Retry the question')
    }
    if (existingSession) {
      if (chatCeiling && existingSession.providerCeiling !== chatCeiling) {
        durableStore.updateSession(sessionId, { providerCeiling: chatCeiling }, startedAt)
      }
      if (turnTaintTags.size > 0) durableStore.addSessionTaint(sessionId, [...turnTaintTags], startedAt)
      if (turnSensitivity === 'l4' && existingSession.maxSensitivity !== 'l4') {
        durableStore.updateSession(sessionId, { maxSensitivity: 'l4' }, startedAt)
      }
    } else {
      const carried = input.mainConversation
        ? carriedConversation(store.rawDb, durableStore, owner, providerCeiling ?? 'normal') : undefined
      for (const { sensitivity, tags } of carried?.taints ?? []) recordTurnTaint(sensitivity, tags)
      // What Core asks on its own is written for the model. The owner sees this title in lists and on cards.
      const ownWords = baseCtx.origin === 'system_observation' ? '处理一条后台提醒' : question
      if (!durableStore.getRun(runId)) {
        durableStore.createRun({
          runId, owner: baseCtx.owner, title: `${spec?.name ?? 'Mec'}：${ownWords.slice(0, 80) || 'ask'}`,
          goal: ownWords.slice(0, 240), state: 'running', maxDepth: 2, maxChildren: 16, budgetTokens: maxTotalTokens, nowMs: startedAt,
        })
      }
      durableStore.createSession({
        sessionId, runId, parentSessionId: null, depth: 0, kind: 'chief', agentSpecId: spec?.specId,
        runtimeId: dispatch.kind === 'acp' ? dispatch.spec.runtimeId : 'internal',
        model: effectiveModel, role: 'chief', workspaceMode: spec?.workspaceMode ?? 'inherit',
        cwd: spec?.defaultCwd ?? baseCtx.workspaceRoot ?? process.cwd(),
        sandboxTier: spec?.sandboxTier ?? 'seatbelt_rw', autonomy: spec?.autonomy,
        providerCeiling: spec ? providerCeiling : undefined, bootEpoch, taintTags: [...turnTaintTags],
        maxSensitivity: turnSensitivity, budgetTokens: maxTotalTokens, state: 'running', hasLiveExec: true, nowMs: startedAt,
      }, spec)
      for (const { at, ...message } of carried?.messages ?? []) durableStore.appendTranscriptMessage(sessionId, message, at)
    }

    const fixedFocus = (input as { chiefFocus?: import('../../contracts/plan-to-nine.ts').ChiefSurfaceFocus }).chiefFocus
    const resolvedOriginStream = (baseCtx as { originStream?: import('../../domain.ts').Ref }).originStream
    const resolvedCounterpartRef =
      (input as { counterpartRef?: import('../../domain.ts').Ref | string }).counterpartRef
      ?? (baseCtx as { counterpartRef?: import('../../domain.ts').Ref | string }).counterpartRef
      ?? resolvedOriginStream
    const fixedEnvelope = noBrain
      ? { fixedText: '' }
      : (() => {
          const built = buildChiefFixedTurnContextEnvelope({
            owner: baseCtx.owner,
            store: baseCtx.store,
            dualBrain: baseCtx.dualBrain,
            memoryRouter: baseCtx.memoryRouter,
            activeSessionId: chiefFocus(spec)?.sessionId ?? sessionId,
            activeStream: resolvedOriginStream,
            counterpartRef: resolvedCounterpartRef,
            chiefFocus: fixedFocus,
            access: {
              caller,
              maxSensitivity: kbMaxSens,
              streamSensitivity: baseCtx.streamSensitivity,
              entitySensitivity: baseCtx.entitySensitivity,
              excludedStreams: baseCtx.excludedStreams,
              onTaintObserved: recordTurnTaint,
            },
            chatCeiling,
            now: new Date(startedAt),
          })
          return { fixedText: formatChiefFixedTurnContextPrompt(built.envelope, built.attachedDocsPrompt) }
        })()
    // The agent's own session keeps what it was given, so the text counts from here on, not only in this turn.
    if (chatCeiling && turnTaintTags.size > 0) durableStore.addSessionTaint(sessionId, [...turnTaintTags], startedAt)
    if (chatCeiling && caller === 'owner') {
      const notice = chatNotice(chatCeiling, resolvedOriginStream && baseCtx.streamSensitivity?.(resolvedOriginStream))
      fixedEnvelope.fixedText = [fixedEnvelope.fixedText, notice].filter(Boolean).join('\n\n')
    }
    enforceCeiling()

    const session = durableStore.getSession(sessionId)
    const allowed = harness.resolveSessionAllowedTools(session, candidateTools.map(t => t.name))
    const turnTools = candidateTools.filter(t => allowed.has(t.name))
    const turnToolSpecs = resolvedTools.turnToolSpecs.filter(t => allowed.has(t.name))
    const assembled = this.contextAssembler.assemble({
      question, nonce: durableStore.contextNonce(sessionId), assistantName: spec?.name,
      toolNames: shelveChiefTools(spec, turnTools).carried.map(t => t.name), skillIndexBlock, subagentsIndexBlock,
      fixedContextText: fixedEnvelope.fixedText,
      rawMemoryContext, memoryLines,
      maxMemoryTokens: DEFAULT_CHIEF_MEMORY_TOKEN_BUDGET, conflicts: memoryConflicts, intentClassification,
      workspaceContextText, evolutionRules: safeEvoRules, untrustedBlocks, nowIso: localTimestamp(startedAt),
    })
    const instructions = [spec?.systemPrompt?.trim(), assembled.stablePrefix].filter(Boolean).join('\n\n')
    const modelContext = {
      prefix: [`[本轮上下文]\n${assembled.dynamicTail}`, ...(!noBrain && caller === 'owner' ? [memoryNotice(isMemoryPaused)] : []), '[本轮提问]\n'].join('\n\n'),
      scope: JSON.stringify([owner, baseCtx.origin, caller, kbMaxSens, isFirstPartyModel, !noBrain && !!baseCtx.memoryRouter,
        baseCtx.appliesTo, baseCtx.defaultProject, baseCtx.workspaceRoot]),
    }
    const lcmModelPort: ChatModelPort | undefined = rawTriage && 'turn' in rawTriage ? rawTriage : undefined
    const lcm = new LcmContextManager({ store: durableStore, sessionId, modelPort: lcmModelPort ?? modelPort, threshold70: 0.70, now: params.now })

    const resolvedCtx = buildChiefTurnContext({
      baseCtx: baseCtx.injectedEvolutionRules !== undefined ? baseCtx : { ...baseCtx, injectedEvolutionRules },
      runId, sessionId, harness, policyGate, hookBus, toolRegistry, workspaceSensor, intentPlan: harnessPlan,
      citations, retrievedAttributionTargets, draftKeys, citedTrustTags, citedEntityKeys, citedEventRefs,
      citedDecisionRefs, citedKnowledgeRevisions, citedClaimRevisions, citedKbPageShas, turnTaintTags,
      getTurnSensitivity: () => turnSensitivity, recordTurnTaint,
    })
    registerChiefToolsInRegistry(toolRegistry, turnTools, () => resolvedCtx)
    if (requestId) {
      durableStore.upsertDurableRequest({
        owner, scope: 'chief_ask', requestId, status: 'in_flight', bootEpoch, sessionId, nowMs: startedAt,
        ...(visibleQuestion !== null && { mainQuestion: visibleQuestion }),
      })
    }

    return {
      state: {
        question, requestId, bootEpoch, sessionId, runId, shouldResume, startedAt,
        stageTimingMs: Number((performance.now() - tPerf0).toFixed(3)),
        maxTurns, timeoutMs, maxTotalTokens, maxToolChars, effectiveModel, dispatch, caller, isFirstPartyModel,
        ...(permittedTriage ? { triageModel: permittedTriage } : {}),
        isTriageFirstParty,
        hasLiveHarnessBackend,
        durableStore, harness, policyGate, hookBus, toolRegistry, lcm, intentClassification, harnessPlan,
        ...(perceptionStats ? { perceptionStats } : {}),
        instructions, modelContext, contextNonce: assembled.nonce, turnTools, turnToolSpecs, resolvedCtx, citations, retrievedAttributionTargets,
        draftKeys, toolCalls, groundingReceipts, citedTrustTags, citedObligations, citedEntityKeys, citedEventRefs,
        citedDecisionRefs, citedKnowledgeRevisions, citedClaimRevisions, citedKbPageShas, recordedCallIds, rehydratedCallIds,
        turnTaintTags, evolutionScopeKey, appliedRuleIds, getTurnSensitivity: () => turnSensitivity, recordTurnTaint,
      },
    }
  }
}
