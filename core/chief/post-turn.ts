import { normalizeTrajectoryPatternSlug } from '../knowledge/curator/pattern-slug.ts'
import { detectL4OrSecretLeak } from '../knowledge/memfs.ts'
import {
  filterExplicitlyCitedTargets,
  type MemoryAttributionLedger,
} from '../knowledge/memory/attribution.ts'
import type { PostTurnEvolutionPayload } from './stage-types.ts'
import type { ChiefToolContext, SensitivityLevel } from './tools.ts'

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

function formatParameterizedTrajectorySteps(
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
  runtimeId: string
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
      runtimeId: params.runtimeId,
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
}
