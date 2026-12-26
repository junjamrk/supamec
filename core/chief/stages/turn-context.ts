import { chiefTurnLimits } from '../../harness/turn-limits.ts'
import { carriedConversation, mainQuestion, mainRevision, mainThread } from '../main-conversation.ts'
import { localTimestamp } from '../../clock.ts'
import { chiefFocus } from '../../sessions/memory.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { ChiefObligationSummary } from '../../contract/degrade.ts'
import { HarnessFacade } from '../../harness/facade.ts'
import { isSensitivityPermitted, maxSensitivityLevel, sensitivityFromTaintTags, type HarnessSession } from '../../harness/schema.ts'
import type { HookBus } from '../../hooks/bus.ts'
import {
  buildChiefFixedTurnContextEnvelope,
  formatChiefFixedTurnContextPrompt,
} from '../../knowledge/fixed-context-data.ts'
import { extractMemoryTrustTags, isPrivateMemoryScope, type TrustTag } from '../../knowledge/trust.ts'
import type { UnifiedPolicyGate } from '../../policy/gate.ts'
import { ToolRegistry, type GroundingReceipt as ContractGroundingReceipt } from '../../tools/registry.ts'
import {
  ContextAssembler,
  DEFAULT_CHIEF_MEMORY_TOKEN_BUDGET,
  formatWorkspaceSensorContext,
  resolveChiefTurnToolsAndIndexes,
  retrieveChiefTurnMemory,
} from '../context-assembler.ts'
import { ChiefSpecError, chatNotice, chiefChatCeiling, memoryNotice, resolveChiefDispatch, scopeChiefContext } from '../dispatch.ts'
import type { ChiefAskInput, ChiefAskResult, ChiefToolTrace, TurnContextState } from '../stage-types.ts'
import {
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
  configuredOwner?: string
  baseTools: readonly McpShapeTool[]
  baseToolSpecs: ReturnType<typeof toModelToolSpecs>
  now: () => number
  policyGate?: UnifiedPolicyGate
  hookBus?: HookBus
  toolRegistry?: ToolRegistry
  harness?: HarnessFacade
  workspaceSensor?: { getLatest(owner: string): unknown }
}

export type TurnContextStageResult =
  | { earlyResult: ChiefAskResult }
  | { state: TurnContextState }

export class TurnContextStage {
  private readonly contextAssembler = new ContextAssembler()

  async execute(params: TurnContextStageInput): Promise<TurnContextStageResult> {
    const tPerf0 = performance.now()
    const { input, requestId, bootEpoch } = params
    const { owner, store } = params.baseCtx
    const question = input.question.trim()
    const durableStore = store.harness
    const { connections } = store.context.services
    const dispatchFor = (session: HarnessSession | null) =>
      resolveChiefDispatch({ store: durableStore, owner, session, configuredOwner: params.configuredOwner, connections })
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
        // What one thread was given may be more than the agent that answers now may read.
        sessionId = mainThread(store.rawDb, durableStore, owner, revision, requestId, prior, session => {
          const { runtimeId, spec } = dispatchFor(session)
          return !isSensitivityPermitted(session.maxSensitivity, chiefChatCeiling(params.baseCtx, runtimeId, spec))
        })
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
    const dispatch = dispatchFor(existingSession)
    const { spec, model: effectiveModel, onThisMac } = dispatch
    const { baseCtx, noBrain } = scopeChiefContext(params.baseCtx, spec, onThisMac)
    const { maxTurns, timeoutMs, maxTotalTokens } = chiefTurnLimits(spec.budget, input.limits)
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

    const chatCeiling = chiefChatCeiling(params.baseCtx, dispatch.runtimeId, spec)
    if (input.sensitivity === 'l4' || input.sensitivity === 'unknown') {
      recordTurnTaint(input.sensitivity)
    }
    const enforceCeiling = () => {
      if (!isSensitivityPermitted(turnSensitivity, chatCeiling)) {
        throw new ChiefSpecError(403, 'Chief cannot process this sensitivity with the selected provider and permissions')
      }
    }
    enforceCeiling()
    const caller: 'owner' | 'external' =
      (baseCtx.origin === 'owner_local' || (baseCtx.origin === 'system_observation' && onThisMac)) ? 'owner' : 'external'
    const kbMaxSens: SensitivityLevel =
      caller === 'external' ? 'normal' : (effectiveMaxSens ?? (input.sensitivity === 'normal' ? 'normal' : 'l4'))

    const { memoryLines, rawMemoryContext, memoryConflicts, attributionTargets: retrievedAttributionTargets } = await retrieveChiefTurnMemory({
      question, caller, kbMaxSens, baseCtx, focus: chiefFocus(spec), citations, citedTrustTags,
      ownerQuerySession: baseCtx.origin === 'owner_local' && baseCtx.summarizingWakeup === undefined ? sessionId : undefined,
      citedKnowledgeRevisions, citedClaimRevisions, citedKbPageShas, recordTurnTaint,
    })

    const toolRegistry = baseCtx.toolRegistry ?? params.toolRegistry ?? new ToolRegistry()
    const resolvedTools = await resolveChiefTurnToolsAndIndexes({
      baseTools: params.baseTools, baseToolSpecs: params.baseToolSpecs, baseCtx, toolRegistry,
      getRunId: () => runId, turnTaintTags,
    })

    const { skillIndexBlock, subagentsIndexBlock } = resolvedTools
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

    const policyGate = baseCtx.policyGate ?? params.policyGate
    const hookBus = baseCtx.hookBus ?? params.hookBus
    const explicitHarness = (baseCtx.harness as HarnessFacade | undefined) ?? params.harness
    const hasLiveHarnessBackend = Boolean(explicitHarness?.hasExecutionBackend())
    const harness = explicitHarness ?? new HarnessFacade({
      store: durableStore, bootEpoch, policyGate, hookBus, toolRegistry, nowMs: params.now,
    })
    if (harness.resolveRuntimeAdapter(dispatch.runtimeId)?.id !== dispatch.runtimeId) {
      throw new ChiefSpecError(409, 'Chief ACP agent is not registered on this host')
    }

    if (revision !== undefined && mainRevision(durableStore, owner) !== revision) {
      throw new ChiefSpecError(409, 'Chief settings changed. Retry the question')
    }
    if (existingSession) {
      if (existingSession.runtimeId !== dispatch.runtimeId) {
        // The thread began on an agent that is no longer the one meant. It goes on with its transcript.
        durableStore.bindSessionAgent(sessionId, { runtimeId: dispatch.runtimeId, model: effectiveModel, providerCeiling: chatCeiling }, startedAt)
      } else if (existingSession.providerCeiling !== chatCeiling) {
        durableStore.updateSession(sessionId, { providerCeiling: chatCeiling }, startedAt)
      }
      if (turnTaintTags.size > 0) durableStore.addSessionTaint(sessionId, [...turnTaintTags], startedAt)
      if (turnSensitivity === 'l4' && existingSession.maxSensitivity !== 'l4') {
        durableStore.updateSession(sessionId, { maxSensitivity: 'l4' }, startedAt)
      }
    } else {
      const carried = input.mainConversation
        ? carriedConversation(store.rawDb, durableStore, owner, chatCeiling) : undefined
      for (const { sensitivity, tags } of carried?.taints ?? []) recordTurnTaint(sensitivity, tags)
      // What Core asks on its own is written for the model. The owner sees this title in lists and on cards.
      const ownWords = baseCtx.origin === 'system_observation' ? '处理一条后台提醒' : question
      if (!durableStore.getRun(runId)) {
        durableStore.createRun({
          runId, owner: baseCtx.owner, title: `${spec.name ?? 'Mec'}：${ownWords.slice(0, 80) || 'ask'}`,
          goal: ownWords.slice(0, 240), state: 'running', maxDepth: 2, maxChildren: 16, budgetTokens: maxTotalTokens, nowMs: startedAt,
        })
      }
      durableStore.createSession({
        sessionId, runId, parentSessionId: null, depth: 0, kind: 'chief', agentSpecId: spec.specId,
        runtimeId: dispatch.runtimeId,
        model: effectiveModel, role: 'chief', workspaceMode: spec.workspaceMode ?? 'inherit',
        cwd: spec.defaultCwd ?? baseCtx.workspaceRoot ?? process.cwd(),
        sandboxTier: spec.sandboxTier ?? 'seatbelt_rw', autonomy: spec.autonomy,
        providerCeiling: chatCeiling, bootEpoch, taintTags: [...turnTaintTags],
        maxSensitivity: turnSensitivity, budgetTokens: maxTotalTokens, state: 'running', hasLiveExec: true, nowMs: startedAt,
      }, spec)
      for (const { at, ...message } of carried?.messages ?? []) durableStore.appendTranscriptMessage(sessionId, message, at)
    }

    const fixedFocus = (input as { chiefFocus?: import('../../harness/chief-spec.ts').ChiefSurfaceFocus }).chiefFocus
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
    if (turnTaintTags.size > 0) durableStore.addSessionTaint(sessionId, [...turnTaintTags], startedAt)
    if (caller === 'owner') {
      const notice = chatNotice(chatCeiling, resolvedOriginStream && baseCtx.streamSensitivity?.(resolvedOriginStream))
      fixedEnvelope.fixedText = [fixedEnvelope.fixedText, notice].filter(Boolean).join('\n\n')
    }
    enforceCeiling()

    const assembled = this.contextAssembler.assemble({
      question, nonce: durableStore.contextNonce(sessionId), assistantName: spec.name,
      toolNames: [], skillIndexBlock, subagentsIndexBlock,
      fixedContextText: fixedEnvelope.fixedText,
      rawMemoryContext, memoryLines,
      maxMemoryTokens: DEFAULT_CHIEF_MEMORY_TOKEN_BUDGET, conflicts: memoryConflicts,
      workspaceContextText, evolutionRules: safeEvoRules, untrustedBlocks, nowIso: localTimestamp(startedAt),
    })
    const instructions = [spec.systemPrompt?.trim(), assembled.stablePrefix].filter(Boolean).join('\n\n')
    const modelContext = {
      prefix: [`[本轮上下文]\n${assembled.dynamicTail}`, ...(!noBrain && caller === 'owner' ? [memoryNotice(isMemoryPaused)] : []), '[本轮提问]\n'].join('\n\n'),
      scope: JSON.stringify([owner, baseCtx.origin, caller, kbMaxSens, onThisMac, !noBrain && !!baseCtx.memoryRouter,
        baseCtx.appliesTo, baseCtx.defaultProject, baseCtx.workspaceRoot]),
    }
    const resolvedCtx = buildChiefTurnContext({
      baseCtx, runId, sessionId, harness, policyGate, hookBus, toolRegistry, workspaceSensor,
      citations, retrievedAttributionTargets, draftKeys, citedTrustTags, citedEntityKeys, citedEventRefs,
      citedDecisionRefs, citedKnowledgeRevisions, citedClaimRevisions, citedKbPageShas, turnTaintTags,
      getTurnSensitivity: () => turnSensitivity, recordTurnTaint,
    })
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
        maxTurns, timeoutMs, maxTotalTokens, maxToolChars, effectiveModel, dispatch, caller, onThisMac,
        hasLiveHarnessBackend,
        durableStore, harness, policyGate, hookBus, toolRegistry,
        ...(perceptionStats ? { perceptionStats } : {}),
        instructions, modelContext, contextNonce: assembled.nonce, resolvedCtx, citations, retrievedAttributionTargets,
        draftKeys, toolCalls, groundingReceipts, citedTrustTags, citedObligations, citedEntityKeys, citedEventRefs,
        citedDecisionRefs, citedKnowledgeRevisions, citedClaimRevisions, citedKbPageShas, recordedCallIds, rehydratedCallIds,
        turnTaintTags, evolutionScopeKey, appliedRuleIds, getTurnSensitivity: () => turnSensitivity, recordTurnTaint,
      },
    }
  }
}

function buildChiefTurnContext(params: {
  baseCtx: Omit<ChiefToolContext, 'onCitation' | 'onDraftCreated'>
  runId: string
  sessionId: string
  harness: HarnessFacade
  policyGate?: UnifiedPolicyGate
  hookBus?: HookBus
  toolRegistry: ToolRegistry
  workspaceSensor?: { getLatest(owner: string): unknown }
  citations: Set<string>
  retrievedAttributionTargets?: Array<{ brain: 'work' | 'private'; sourceKind: 'claim' | 'page'; sourceId: string; evidenceSnippet?: string }>
  draftKeys: string[]
  citedTrustTags: Set<TrustTag>
  citedEntityKeys: Set<string>
  citedEventRefs: Set<string>
  citedDecisionRefs: Set<string>
  citedKnowledgeRevisions: Set<string>
  citedClaimRevisions: Set<string>
  citedKbPageShas: Set<string>
  turnTaintTags: ReadonlySet<string>
  getTurnSensitivity: () => SensitivityLevel
  recordTurnTaint: (level: SensitivityLevel, tags?: readonly string[]) => void
}): ChiefToolContext {
  const { baseCtx, runId, sessionId, harness, policyGate, hookBus, toolRegistry, workspaceSensor } = params
  return {
    ...baseCtx,
    runId,
    sessionId,
    harness,
    policyGate,
    hookBus,
    toolRegistry,
    ...(workspaceSensor ? { workspaceSensor } : {}),
    onMemoryCitation: citation => {
      params.citedTrustTags.add(citation.trustTag)
      const brain: 'work' | 'private' = citation.brain === 'private' ? 'private' : 'work'
      if (citation.sourceRef?.startsWith('claim:') && citation.slug) {
        params.retrievedAttributionTargets?.push({ brain, sourceKind: 'claim', sourceId: citation.slug })
      } else if (citation.brain && citation.slug) {
        params.citedKnowledgeRevisions.add(`${citation.brain}:${citation.slug}`)
        params.retrievedAttributionTargets?.push({ brain, sourceKind: 'page', sourceId: `${citation.brain}:${citation.slug}` })
      }
      if (citation.brain === 'private' || citation.sensitivity === 'l4') {
        params.recordTurnTaint('l4', [citation.brain ? `kb:${citation.brain}` : 'memory:l4'])
      } else if (citation.sensitivity === 'unknown') {
        params.recordTurnTaint('unknown')
      }
      baseCtx.onMemoryCitation?.(citation)
    },
    onKnowledgeRef: ref => {
      if (ref.knowledgeRevision) params.citedKnowledgeRevisions.add(ref.knowledgeRevision)
      if (ref.claimRevision) params.citedClaimRevisions.add(ref.claimRevision)
      if (ref.kbPageSha) params.citedKbPageShas.add(ref.kbPageSha)
      baseCtx.onKnowledgeRef?.(ref)
    },
    getCitedKnowledgeRefs: () => {
      const parent = baseCtx.getCitedKnowledgeRefs?.()
      return {
        knowledgeRevisions: [...new Set([...params.citedKnowledgeRevisions, ...(parent?.knowledgeRevisions ?? [])])].sort(),
        claimRevisions: [...new Set([...params.citedClaimRevisions, ...(parent?.claimRevisions ?? [])])].sort(),
        kbPageShas: [...new Set([...params.citedKbPageShas, ...(parent?.kbPageShas ?? [])])].sort(),
      }
    },
    onTaintObserved: (level, tags) => {
      params.recordTurnTaint(level, tags)
      baseCtx.onTaintObserved?.(level, tags)
    },
    getTurnTaint: () => {
      const parentTaint = baseCtx.getTurnTaint?.()
      const ts = params.getTurnSensitivity()
      return {
        maxSensitivity: parentTaint ? maxSensitivityLevel(ts, parentTaint.maxSensitivity) : ts,
        taintTags: [...new Set([...params.turnTaintTags, ...(parentTaint?.taintTags ?? [])])].sort(),
      }
    },
    getCitedMemoryTrustTags: () => [...new Set([...params.citedTrustTags, ...(baseCtx.getCitedMemoryTrustTags?.() ?? [])])],
    citedEventRefs: params.citedEventRefs,
    onCitation: ref => {
      if (!ref) return
      params.citations.add(ref)
      if (baseCtx.store.entity(ref)) params.citedEntityKeys.add(ref)
      else if (ref.startsWith('ref:')) params.citedEventRefs.add(ref)
      else if (ref.startsWith('decision:')) params.citedDecisionRefs.add(ref)
    },
    onDraftCreated: key => {
      if (key && !params.draftKeys.includes(key)) params.draftKeys.push(key)
    },
  }
}
