import { createHash, randomUUID } from 'node:crypto'
import type { ChiefObligationSummary } from '../../contract/validate.ts'
import { HarnessFacade } from '../../harness/facade.ts'
import { LcmContextManager } from '../../harness/lcm.ts'
import { maxSensitivityLevel, sensitivityFromTaintTags } from '../../harness/schema.ts'
import type { HookBus } from '../../hooks/bus.ts'
import { isFirstPartyDreamModel } from '../../knowledge/dream.ts'
import { extractMemoryTrustTags, isPrivateMemoryScope, type TrustTag } from '../../knowledge/trust.ts'
import type { ChatModelPort } from '../../model/aiu-gateway.ts'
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
import { buildChiefTurnContext, classifyChiefIntent, IntentRouter } from '../intent-router.ts'
import type { ChiefAskInput, ChiefAskResult, ChiefToolTrace, TurnContextState } from '../stage-types.ts'
import {
  registerChiefToolsInRegistry,
  rehydrateChiefStateFromPersistedTools,
  toModelToolSpecs,
  type ChiefToolContext,
  type McpShapeTool,
  type SensitivityLevel,
} from '../tools.ts'

const DEFAULT_MAX_TURNS = 8
const DEFAULT_TIMEOUT_MS = 45_000
const DEFAULT_MAX_TOTAL_TOKENS = 64_000
const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 8_000

export interface TurnContextStageInput {
  input: ChiefAskInput
  baseCtx: Omit<ChiefToolContext, 'onCitation' | 'onDraftCreated'>
  requestId: string | undefined
  bootEpoch: string
  model: ChatModelPort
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
    const { input, baseCtx, requestId, bootEpoch } = params
    const question = input.question.trim()
    const durableStore = baseCtx.store.harness
    let shouldResume = false
    let sessionId = input.sessionId?.trim() || ''

    if (requestId) {
      const prior = durableStore.getDurableRequest(baseCtx.owner, 'chief_ask', requestId)
      if (prior?.status === 'completed' && prior.responseJson) {
        try {
          return { earlyResult: { ...(JSON.parse(prior.responseJson) as ChiefAskResult), requestId, deduplicated: true } }
        } catch { /* fall through */ }
      }
      if (prior?.status === 'in_flight') {
        if (prior.bootEpoch === bootEpoch) {
          throw new Error(`Chief request '${requestId}' is already in_flight in boot epoch '${bootEpoch}'`)
        }
        if (prior.sessionId && durableStore.hasResumableTranscript(prior.sessionId)) {
          sessionId = prior.sessionId
          shouldResume = true
        }
      }
    }
    if (!sessionId) {
      sessionId = requestId
        ? `chief_req_${createHash('sha256').update(`${baseCtx.owner}\0${requestId}`).digest('hex').slice(0, 24)}`
        : `chief_${randomUUID()}`
    } else if (!shouldResume && input.sessionId?.trim() && !requestId && durableStore.hasIncompleteTranscript(sessionId)) {
      shouldResume = true
    }

    const maxTurns = Math.max(1, Math.min(20, Math.floor(input.limits?.maxTurns ?? DEFAULT_MAX_TURNS)))
    const timeoutMs = Math.max(1_000, Math.min(180_000, Math.floor(input.limits?.timeoutMs ?? DEFAULT_TIMEOUT_MS)))
    const maxTotalTokens = Math.max(1_000, Math.floor(input.limits?.maxTotalTokens ?? DEFAULT_MAX_TOTAL_TOKENS))
    const maxToolChars = Math.max(500, Math.floor(input.limits?.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS))
    const startedAt = params.now()
    if (requestId) {
      durableStore.upsertDurableRequest({
        owner: baseCtx.owner, scope: 'chief_ask', requestId, status: 'in_flight', bootEpoch, sessionId, nowMs: startedAt,
      })
    }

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
    const existingSession = durableStore.getSession(sessionId)
    let runId = input.runId?.trim() || ''
    if (existingSession) {
      runId = existingSession.runId
      const sessSens = maxSensitivityLevel(
        existingSession.maxSensitivity === 'l4' ? 'l4' : existingSession.maxSensitivity === 'unknown' ? 'unknown' : 'normal',
        sensitivityFromTaintTags(existingSession.taintTags, 'normal'),
      )
      recordTurnTaint(sessSens, existingSession.taintTags)
    }
    const priorTranscript = durableStore.loadTranscript(sessionId)
    const priorCheckpoints = priorTranscript.length > 0 ? durableStore.listToolCheckpoints(sessionId) : []
    const priorSummaries = durableStore.listSummaryNodes(sessionId)
    if (priorTranscript.length > 0 || priorCheckpoints.length > 0 || priorSummaries.length > 0) {
      rehydrateChiefStateFromPersistedTools(priorTranscript, priorCheckpoints, {
        includeGroundingAndDrafts: shouldResume, processedCallIds: rehydratedCallIds, recordedCallIds, baseCtx,
        citations, draftKeys, citedTrustTags, citedObligations, citedEntityKeys, citedEventRefs,
        citedKnowledgeRevisions, citedClaimRevisions, citedKbPageShas, toolCalls, recordTurnTaint, summaryNodes: priorSummaries,
      })
    }

    const effectiveModel = input.model?.trim() || params.model.model
    const isFirstPartyModel = isFirstPartyDreamModel({
      model: effectiveModel, turn: params.model.turn,
      firstParty: baseCtx.firstPartyModel ?? (params.model as { firstParty?: boolean }).firstParty,
    }, baseCtx.store.context.packRegistry.allFirstPartyModelPrefixes())
    const caller: 'owner' | 'external' =
      (baseCtx.origin === 'owner_local' || (baseCtx.origin === 'system_observation' && isFirstPartyModel)) ? 'owner' : 'external'
    const kbMaxSens: SensitivityLevel =
      caller === 'external' ? 'normal' : (effectiveMaxSens ?? (input.sensitivity === 'normal' ? 'normal' : 'l4'))

    const preliminaryIntent = classifyChiefIntent({ question, caller })
    const { memoryLines, rawMemoryContext, memoryConflicts, attributionTargets: retrievedAttributionTargets } = await retrieveChiefTurnMemory({
      question, caller, kbMaxSens, baseCtx, citations, citedTrustTags,
      citedKnowledgeRevisions, citedClaimRevisions, citedKbPageShas, recordTurnTaint,
      fastPath: preliminaryIntent.mode === 'fast_path',
    })

    const toolRegistry = baseCtx.toolRegistry ?? params.toolRegistry ?? new ToolRegistry()
    const resolvedTools = await resolveChiefTurnToolsAndIndexes({
      baseTools: params.baseTools, baseToolSpecs: params.baseToolSpecs, baseCtx, toolRegistry,
      getRunId: () => runId, turnTaintTags,
    })

    const { skillIndexBlock, subagentsIndexBlock } = resolvedTools
    const turnTools = baseCtx.summarizingWakeup ? [] : resolvedTools.turnTools
    const turnToolSpecs = baseCtx.summarizingWakeup ? [] : resolvedTools.turnToolSpecs
    const workspaceSensor = baseCtx.workspaceSensor ?? params.workspaceSensor ?? baseCtx.store.context.services.workspaceSensor
    const workspaceContextText = formatWorkspaceSensorContext(workspaceSensor, baseCtx.owner)
    const perceptionBridge = baseCtx.perceptionBridge ?? baseCtx.store.context.services.perceptionBridge
    const perceptionStats = perceptionBridge?.getPerceptionStats(baseCtx.owner)
    const untrustedBlocks: Array<{ source: string; content: string }> = []
    if (perceptionStats && (perceptionStats.totalIngestedCount > 0 || perceptionStats.deepFlowBufferedCount > 0)) {
      untrustedBlocks.push({
        source: 'perception_bridge',
        content: `workflowState=${perceptionStats.stateLabel} phaticCollapsed=${perceptionStats.phaticCollapsedCount} deepFlowBuffered=${perceptionStats.deepFlowBufferedCount}`,
      })
    }
    const explicitPrimaryScope = baseCtx.appliesTo?.find(s => Boolean(s?.trim()))?.trim()
    const evolutionScopeKey = explicitPrimaryScope
      ?? (baseCtx.defaultProject
        ? `project:${baseCtx.defaultProject}`
        : baseCtx.workspaceRoot ? `repo:${baseCtx.workspaceRoot}` : 'owner')
    const evolutionService = baseCtx.evolutionService ?? baseCtx.store.context.services.evolutionService
    const candidateScopes = [...new Set([evolutionScopeKey, 'owner', 'global', ...(baseCtx.appliesTo ?? [])].filter(Boolean))]
    const rawCandidateRules = candidateScopes.flatMap((scope) => [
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
          model: typeof (rawTriage as { model?: unknown }).model === 'string'
            ? (rawTriage as { model: string }).model
            : 'external/triage',
          turn: 'turn' in rawTriage ? rawTriage.turn : params.model.turn,
          firstParty: (rawTriage as { firstParty?: boolean }).firstParty,
        }, baseCtx.store.context.packRegistry.allFirstPartyModelPrefixes())
      : false
    const intentClassification = baseCtx.summarizingWakeup ? {
      mode: 'fast_path' as const, confidence: 1, reason: 'Summarize completed child work',
      signals: [], requiresVerification: false, suggestedSubagentCount: 0,
    } : await this.intentRouter.classifyAsync(
      { question, caller, toolNames: turnTools.map(t => t.name) },
      { triageModel: rawTriage, sensitivity: turnSensitivity, firstParty: isTriageFirstParty },
    )
    const harnessPlan = this.intentRouter.recommendHarnessPlan(intentClassification)

    const policyGate = baseCtx.policyGate ?? params.policyGate
    const hookBus = baseCtx.hookBus ?? params.hookBus
    const explicitHarness = (baseCtx.harness as HarnessFacade | undefined) ?? params.harness
    const hasLiveHarnessBackend = Boolean(explicitHarness?.hasExecutionBackend())
    const harness = explicitHarness ?? new HarnessFacade({
      store: durableStore, bootEpoch, modelPort: params.model, policyGate, hookBus, toolRegistry, nowMs: params.now,
    })

    if (existingSession) {
      if (turnTaintTags.size > 0) durableStore.addSessionTaint(sessionId, [...turnTaintTags], startedAt)
      if (turnSensitivity === 'l4' && existingSession.maxSensitivity !== 'l4') {
        durableStore.updateSession(sessionId, { maxSensitivity: 'l4' }, startedAt)
      }
    } else {
      if (!runId) runId = `chief_run_${sessionId}`
      if (!durableStore.getRun(runId)) {
        durableStore.createRun({
          runId, owner: baseCtx.owner, title: `Chief: ${question.slice(0, 80) || 'ask'}`,
          goal: question.slice(0, 240), state: 'running', maxDepth: 2, maxChildren: 6, budgetTokens: maxTotalTokens, nowMs: startedAt,
        })
      }
      durableStore.createSession({
        sessionId, runId, parentSessionId: null, depth: 0, kind: 'chief', runtimeId: 'internal',
        model: effectiveModel, role: 'chief', workspaceMode: 'inherit', cwd: process.cwd(),
        sandboxTier: 'seatbelt_rw', bootEpoch, taintTags: [...turnTaintTags],
        maxSensitivity: turnSensitivity, budgetTokens: maxTotalTokens, state: 'running', hasLiveExec: true, nowMs: startedAt,
      })
    }

    const instructions = this.contextAssembler.assemble({
      question,
      toolNames: turnTools.map(t => t.name), skillIndexBlock, subagentsIndexBlock, rawMemoryContext, memoryLines,
      maxMemoryTokens: DEFAULT_CHIEF_MEMORY_TOKEN_BUDGET, conflicts: memoryConflicts, intentClassification,
      workspaceContextText, evolutionRules: safeEvoRules, untrustedBlocks, nowIso: new Date(startedAt).toISOString(),
    }).fullInstructions
    const lcmModelPort: ChatModelPort | undefined = rawTriage && 'turn' in rawTriage ? rawTriage : undefined
    const lcm = new LcmContextManager({ store: durableStore, sessionId, modelPort: lcmModelPort ?? params.model, threshold70: 0.70, now: params.now })

    const resolvedCtx = buildChiefTurnContext({
      baseCtx: baseCtx.injectedEvolutionRules !== undefined ? baseCtx : { ...baseCtx, injectedEvolutionRules },
      runId, sessionId, harness, policyGate, hookBus, toolRegistry, workspaceSensor, intentPlan: harnessPlan,
      citations, retrievedAttributionTargets, draftKeys, citedTrustTags, citedEntityKeys, citedEventRefs,
      citedDecisionRefs, citedKnowledgeRevisions, citedClaimRevisions, citedKbPageShas, turnTaintTags,
      getTurnSensitivity: () => turnSensitivity, recordTurnTaint,
    })
    registerChiefToolsInRegistry(toolRegistry, turnTools, () => resolvedCtx)

    return {
      state: {
        question, requestId, bootEpoch, sessionId, runId, shouldResume, startedAt,
        stageTimingMs: Number((performance.now() - tPerf0).toFixed(3)),
        maxTurns, timeoutMs, maxTotalTokens, maxToolChars, effectiveModel, caller, isFirstPartyModel,
        ...(rawTriage ? { triageModel: rawTriage } : {}),
        isTriageFirstParty,
        hasLiveHarnessBackend,
        durableStore, harness, policyGate, hookBus, toolRegistry, lcm, intentClassification, harnessPlan,
        ...(perceptionStats ? { perceptionStats } : {}),
        instructions, turnTools, turnToolSpecs, resolvedCtx, citations, retrievedAttributionTargets,
        draftKeys, toolCalls, groundingReceipts, citedTrustTags, citedObligations, citedEntityKeys, citedEventRefs,
        citedDecisionRefs, citedKnowledgeRevisions, citedClaimRevisions, citedKbPageShas, recordedCallIds, rehydratedCallIds,
        turnTaintTags, evolutionScopeKey, appliedRuleIds, getTurnSensitivity: () => turnSensitivity, recordTurnTaint,
      },
    }
  }
}
