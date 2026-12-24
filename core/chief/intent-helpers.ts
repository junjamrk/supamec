import { randomUUID } from 'node:crypto'
import type { HarnessFacade } from '../harness/facade.ts'
import { maxSensitivityLevel } from '../harness/schema.ts'
import type { HarnessStore } from '../harness/store.ts'
import { normalizeTrajectoryPatternSlug } from '../knowledge/ace-curator.ts'
import { detectL4OrSecretLeak } from '../knowledge/memfs.ts'
import {
  filterExplicitlyCitedTargets,
  type MemoryAttributionLedger,
} from '../knowledge/memory/attribution.ts'
import { learningSignalSchema, type LearningSignal } from '../knowledge/signals.ts'
import type { TrustTag } from '../knowledge/trust.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import type { ToolRegistry } from '../tools/registry.ts'
import type { RecommendedHarnessPlan } from './intent-router.ts'
import type { PostTurnEvolutionPayload } from './stage-types.ts'
import type { ChiefToolContext, McpShapeTool, SensitivityLevel } from './tools.ts'

export function dispatchAsyncPostTurnEvolution(params: {
  payload: PostTurnEvolutionPayload
  onAsyncEvolutionDispatch?: (payload: PostTurnEvolutionPayload) => void | Promise<void>
  hookBus?: import('../hooks/bus.ts').HookBus
  evolutionService?: import('../knowledge/evolution/service.ts').EvolutionService
}): void {
  setImmediate(() => {
    try { void params.onAsyncEvolutionDispatch?.(params.payload) } catch { /* ignore */ }
    if (params.hookBus) {
      try {
        void params.hookBus.emit('chief.post_turn_evolution', params.payload)
      } catch { /* ignore */ }
    } else {
      try {
        params.evolutionService?.enqueuePostTurnEvolution(params.payload)
      } catch { /* ignore */ }
    }
  })
}

export async function evaluateChiefBeforeToolCall(params: {
  toolName: string
  args: unknown
  owner: string
  sessionId: string
  runId: string
  turnTools: readonly McpShapeTool[]
  hasCanonicalQueryKb: boolean
  turnTaintTags: ReadonlySet<string>
  policyGate?: UnifiedPolicyGate
  hookBus?: import('../hooks/bus.ts').HookBus
  durableStore: HarnessStore
  now: () => number
  onApprovalBlocked: (reason: string) => void
  onAbortLoop: () => void
}): Promise<{ block: true; reason: string } | undefined> {
  const safeArgs = params.args && typeof params.args === 'object' && !Array.isArray(params.args)
    ? (params.args as Record<string, unknown>)
    : {}
  if (params.policyGate) {
    const matchedTool = params.turnTools.find(t => t.name === params.toolName)
    const hasExplicitAliasRule = params.toolName === 'query_knowledge_base' && params.hasCanonicalQueryKb
      && params.policyGate.listToolRules(params.owner, 'tool').some(r => r.targetPattern === 'query_knowledge_base')
    const evalToolName = params.toolName === 'query_knowledge_base' && params.hasCanonicalQueryKb && !hasExplicitAliasRule
      ? 'query_kb'
      : params.toolName
    const verdict = params.policyGate.evaluateToolCall({
      owner: params.owner,
      tool: evalToolName,
      args: safeArgs,
      ...(matchedTool ? { toolKind: matchedTool.readOnly ? 'read' : 'chief' } : {}),
      scopeChain: ['chief', 'owner'],
      taintTags: [...params.turnTaintTags],
    })
    if (verdict.decision !== 'always_allow') {
      if (verdict.decision === 'require_approval') {
        const atMs = params.now()
        // G5: Check if owner already approved a pending decision gate for this session & tool
        const consumed =
          params.durableStore.approvals.consumeGrant(params.sessionId, evalToolName, atMs)
          || (evalToolName !== params.toolName && params.durableStore.approvals.consumeGrant(params.sessionId, params.toolName, atMs))
        if (!consumed) {
          let approvalId: string
          const existingPending = params.durableStore.approvals
            .listPending({ runId: params.runId, sessionId: params.sessionId })
            .find(a => a.toolName === evalToolName || a.toolName === params.toolName)
          if (existingPending) {
            approvalId = existingPending.approvalId
          } else {
            try {
              const created = params.durableStore.approvals.create({
                approvalId: `appr_${randomUUID().replace(/-/g, '')}`,
                runId: params.runId,
                sessionId: params.sessionId,
                owner: params.owner,
                toolName: evalToolName,
                title: `${params.toolName}: ${verdict.reason}`,
                args: safeArgs,
                reason: verdict.reason,
                source: 'loop',
                createdAt: atMs,
              })
              approvalId = created.approvalId
            } catch (err) {
              const detail = err instanceof Error ? err.message : String(err)
              return { block: true, reason: `approval_gate_unavailable: ${detail}` }
            }
          }
          params.onApprovalBlocked('policy_approval_required')
          params.durableStore.updateSession(
            params.sessionId,
            { state: 'blocked', blockedReason: 'policy_approval_required', hasLiveExec: false },
            atMs,
          )
          params.durableStore.appendEvent({
            runId: params.runId,
            sessionId: params.sessionId,
            kind: 'approval.required',
            taintTags: [...params.turnTaintTags],
            payload: {
              approvalId,
              toolName: params.toolName,
              evalToolName,
              reason: verdict.reason,
              blockedReason: 'policy_approval_required',
            },
            nowMs: atMs,
          })
          queueMicrotask(() => params.onAbortLoop())
          return { block: true, reason: `policy_approval_required: ${verdict.reason}` }
        }
      } else {
        return { block: true, reason: verdict.reason }
      }
    }
  }
  if (params.hookBus) {
    const hookRes = await params.hookBus.emitBeforeToolCall({
      toolName: params.toolName,
      args: safeArgs,
      owner: params.owner,
      sessionId: params.sessionId,
      runId: params.runId,
      source: 'agent',
      role: 'chief',
    })
    if (hookRes.blocked) return { block: true, reason: hookRes.reason ?? 'Blocked by hook' }
  }
  return undefined
}

export function formatParameterizedTrajectorySteps(
  toolCalls: ReadonlyArray<{ name: string; args?: unknown; ok?: boolean; summary?: string }>,
): string[] {
  const steps: string[] = []
  const seen = new Set<string>()
  for (const tc of toolCalls) {
    if (tc.ok === false) continue
    let argHint = ''
    if (tc.args && typeof tc.args === 'object' && !Array.isArray(tc.args)) {
      const entries = Object.entries(tc.args as Record<string, unknown>)
        .filter(([k, v]) => v !== undefined && v !== null && !/(?:token|secret|password|key|body|content|patch)/iu.test(k))
        .slice(0, 3)
        .map(([k, v]) => {
          const rawVal = typeof v === 'string'
            ? (v.length > 42 ? `${v.slice(0, 39)}...` : v)
            : Array.isArray(v)
              ? `[${v.length} items]`
              : typeof v === 'object'
                ? '{...}'
                : String(v)
          const safeVal = detectL4OrSecretLeak(rawVal).leaked ? '<redacted>' : rawVal.replace(/[\r\n]+/gu, ' ')
          return `${k}=${JSON.stringify(safeVal)}`
        })
      if (entries.length > 0) argHint = `(${entries.join(', ')})`
    }
    const step = `Invoke \`${tc.name}${argHint}\`${tc.summary ? ` -> ${tc.summary.slice(0, 80)}` : ''}`
    if (!seen.has(step)) {
      seen.add(step)
      steps.push(step)
    }
  }
  return steps
}

export function emitChiefPostTurnSignals(params: {
  question: string
  rawAnswer: string
  validatedAnswer: string
  validationOutcome: 'accepted' | 'degraded'
  violations: ReadonlyArray<{ code: string }>
  turnSensitivity: SensitivityLevel
  baseCtx: Omit<ChiefToolContext, 'onCitation' | 'onDraftCreated'>
  runId: string
  sessionId: string
  aborted: boolean
  approvalBlockedReason?: string
  stoppedReason: string
  toolCalls: ReadonlyArray<{ name: string; args?: unknown; ok?: boolean; summary?: string }>
  failedCallsAndFixes: Array<{ tool: string; error: string; fix?: string }>
  recentToolFailures: Map<string, { tool: string; error: string }>
  retrievedAttributionTargets: ReadonlyArray<{ brain: 'work' | 'private'; sourceKind: 'claim' | 'page'; sourceId: string; evidenceSnippet?: string }>
  explicitCitations?: ReadonlyArray<string>
  nowMs: number
  emitSignal: (rawSignal: unknown) => void
}): void {
  const { question, rawAnswer, validatedAnswer, validationOutcome, violations, turnSensitivity, baseCtx, runId, sessionId, nowMs, emitSignal } = params
  const signalBrain = turnSensitivity === 'l4' ? 'private' : 'work'
  const signalSensitivity = turnSensitivity === 'l4' ? 'l4' : turnSensitivity === 'unknown' ? 'unknown' : 'normal'
  const DIRECTIVE_CORRECTION_RE =
    /^(?:[\s，,。.]*(?:请?记住|以后|下次|从现在起|\bremember\b|\bfrom now on\b))|(?:不要再|别再|\bnever again\b|\bdon't ever\b|\balways use\b)/iu
  const directiveMatch = baseCtx.origin === 'owner_local' ? DIRECTIVE_CORRECTION_RE.exec(question) : null
  if (directiveMatch) {
    emitSignal({
      kind: 'verbal_correction',
      owner: baseCtx.owner,
      scopeKey: sessionId,
      brain: signalBrain,
      sensitivity: signalSensitivity,
      createdAt: new Date(nowMs).toISOString(),
      payload: {
        message: question.slice(0, 600),
        target: 'general',
        sessionId,
        patternMatched: directiveMatch[0].trim(),
      },
    } satisfies Partial<LearningSignal>)
  }
  if (validationOutcome === 'degraded' && violations.length > 0) {
    emitSignal({
      kind: 'verdict_violation',
      owner: baseCtx.owner,
      scopeKey: sessionId,
      brain: signalBrain,
      sensitivity: signalSensitivity,
      createdAt: new Date(nowMs).toISOString(),
      payload: { codes: violations.map(v => v.code), conclusion: rawAnswer.slice(0, 240), degraded: true, sourceRef: `chief:${sessionId}` },
    })
  }
  const attrLedger = (baseCtx.memoryRouter as { attribution?: MemoryAttributionLedger } | undefined)?.attribution
  if (attrLedger && params.retrievedAttributionTargets.length > 0) {
    const effectiveAnswer = validatedAnswer || rawAnswer
    const attrOutcome = validationOutcome === 'degraded' ? 'rejected' : 'used_approved'
    const citedTargets = filterExplicitlyCitedTargets(params.retrievedAttributionTargets, {
      answerText: effectiveAnswer,
      explicitCitations: params.explicitCitations,
    })
    for (const t of citedTargets) {
      attrLedger.recordOutcome({
        owner: baseCtx.owner,
        brain: t.brain,
        sourceKind: t.sourceKind,
        sourceId: t.sourceId,
        conversationId: sessionId,
        outcome: attrOutcome,
        weight: 1.0,
        nowMs,
      })
    }
    // Similar text can come from another retrieved page. Only linked evidence receives credit here.
  }
  const outcomeValue: 'success' | 'failed' | 'stopped' =
    params.approvalBlockedReason || params.stoppedReason === 'model_error'
      ? 'failed'
      : params.aborted
        ? 'stopped'
        : 'success'
  for (const unresolved of params.recentToolFailures.values()) params.failedCallsAndFixes.push(unresolved)
  const toolsUsed = [...new Set(params.toolCalls.map(t => t.name))]
  const parameterizedSteps = formatParameterizedTrajectorySteps(params.toolCalls)
  const patternSlug = normalizeTrajectoryPatternSlug({ goal: question, toolsUsed, steps: parameterizedSteps, summary: validatedAnswer })
  emitSignal({
    kind: 'harness_trajectory',
    owner: baseCtx.owner,
    scopeKey: `pattern:${patternSlug}`,
    brain: signalBrain,
    sensitivity: signalSensitivity,
    createdAt: new Date(nowMs).toISOString(),
    payload: {
      runId,
      sessionId,
      role: 'chief',
      runtimeId: 'internal',
      goal: question.slice(0, 240),
      patternSlug,
      toolsUsed,
      ...(parameterizedSteps.length > 0 ? { steps: parameterizedSteps } : {}),
      ...(params.failedCallsAndFixes.length > 0 ? { failedCallsAndFixes: params.failedCallsAndFixes } : {}),
      outcome: outcomeValue,
      completed: outcomeValue === 'success',
      summary: validatedAnswer.slice(0, 300),
    },
  })
  void learningSignalSchema
}

export function buildChiefTurnContext(params: {
  baseCtx: Omit<ChiefToolContext, 'onCitation' | 'onDraftCreated'>
  runId: string
  sessionId: string
  harness: HarnessFacade
  policyGate?: UnifiedPolicyGate
  hookBus?: import('../hooks/bus.ts').HookBus
  toolRegistry: ToolRegistry
  workspaceSensor?: { getLatest(owner: string): unknown }
  intentPlan?: RecommendedHarnessPlan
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
  const { baseCtx, runId, sessionId, harness, policyGate, hookBus, toolRegistry, workspaceSensor, intentPlan } = params
  return {
    ...baseCtx,
    runId,
    sessionId,
    harness,
    policyGate,
    hookBus,
    toolRegistry,
    ...(workspaceSensor ? { workspaceSensor } : {}),
    ...(intentPlan ? { intentPlan } : {}),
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
