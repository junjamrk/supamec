import { limitNotice } from '../../harness/turn-limits.ts'
import { UNVERIFIED_BADGE } from '../../contract/validate.ts'
import type { VerdictViolation } from '../../contract/verdict.ts'
import { learningSignalSchema, type LearningSignal } from '../../knowledge/signals.ts'
import { dispatchAsyncPostTurnEvolution } from '../intent-helpers.ts'
import {
  collectChiefHostFacts,
  emitChiefPostTurnSignals,
  hasIndependentVerificationReceipt,
  shouldTriggerHardVerificationGate,
} from '../intent-router.ts'
import type {
  ChiefAskInput,
  ChiefAskResult,
  ChiefMeterSnapshot,
  ChiefVerificationBadge,
  LoopExecutionOutput,
  PostTurnEvolutionPayload,
  TurnContextState,
} from '../stage-types.ts'
import {
  rehydrateChiefStateFromPersistedTools,
  validateChiefFinalAnswer,
  type ChiefToolContext,
  type SensitivityLevel,
} from '../tools.ts'

export interface VerifyAndLearnStageInput {
  input: ChiefAskInput
  turn: TurnContextState
  exec: LoopExecutionOutput
  now: () => number
  onLearningSignal?: (signal: LearningSignal) => void | Promise<void>
  onAsyncEvolutionDispatch?: (payload: PostTurnEvolutionPayload) => void | Promise<void>
}

export class VerifyAndLearnStage {
  private emitLearningSignal(
    baseCtx: Omit<ChiefToolContext, 'onCitation' | 'onDraftCreated'>,
    rawSignal: unknown,
    onLearningSignal?: (signal: LearningSignal) => void | Promise<void>,
  ): void {
    const parsed = learningSignalSchema.safeParse(rawSignal)
    if (!parsed.success) return
    const sig = parsed.data
    try { void onLearningSignal?.(sig) } catch { /* ignore */ }
    const routerClaims = (baseCtx.memoryRouter as { claims?: { recordLearningSignal?: (s: LearningSignal) => unknown } } | undefined)?.claims
    const sink = baseCtx.claimsStore?.recordLearningSignal
      ? baseCtx.claimsStore
      : routerClaims?.recordLearningSignal ? routerClaims : undefined
    if (sink?.recordLearningSignal) {
      try { (sink.recordLearningSignal as (input: unknown) => unknown)(sig) } catch { /* ignore */ }
    }
  }

  async execute(params: VerifyAndLearnStageInput): Promise<ChiefAskResult> {
    const { input, turn, exec, now } = params
    const { loopRes, usage, aborted, approvalBlockedReason, failedCallsAndFixes, recentToolFailures, escalationsUsed, slowTailMeta } = exec
    const baseCtx = turn.resolvedCtx
    const onChunk = input.onChunk
    const makeMeter = (turns: number): ChiefMeterSnapshot => ({
      turns, maxTurns: turn.maxTurns, inputTokens: usage.inputTokens, cachedInputTokens: usage.cachedInputTokens,
      outputTokens: usage.outputTokens, totalTokens: usage.totalTokens, maxTotalTokens: turn.maxTotalTokens,
      elapsedMs: Math.max(0, now() - turn.startedAt), timeoutMs: turn.timeoutMs,
    })

    if (turn.shouldResume) {
      rehydrateChiefStateFromPersistedTools(
        turn.durableStore.loadTranscript(turn.sessionId),
        turn.durableStore.listToolCheckpoints(turn.sessionId),
        {
          includeGroundingAndDrafts: true, processedCallIds: turn.rehydratedCallIds, recordedCallIds: turn.recordedCallIds,
          baseCtx, citations: turn.citations, draftKeys: turn.draftKeys, citedTrustTags: turn.citedTrustTags,
          citedObligations: turn.citedObligations, citedEntityKeys: turn.citedEntityKeys, citedEventRefs: turn.citedEventRefs,
          citedKnowledgeRevisions: turn.citedKnowledgeRevisions, citedClaimRevisions: turn.citedClaimRevisions,
          citedKbPageShas: turn.citedKbPageShas, toolCalls: turn.toolCalls, recordTurnTaint: turn.recordTurnTaint,
        },
      )
    }

    const turns = loopRes.turns
    const lastText = loopRes.text.trim()
    if (loopRes.stoppedReason === 'error') {
      const msg = loopRes.errorMessage ?? 'Model error'
      if (turn.durableStore.getSession(turn.sessionId)?.state === 'running') {
        turn.durableStore.updateSession(turn.sessionId, { state: 'waiting', hasLiveExec: false }, now())
      }
      if (turn.requestId) {
        turn.durableStore.upsertDurableRequest({
          owner: baseCtx.owner, scope: 'chief_ask', requestId: turn.requestId,
          status: 'failed', bootEpoch: turn.bootEpoch, sessionId: turn.sessionId, errorMessage: msg, nowMs: now(),
        })
      }
      const errorResult: ChiefAskResult = {
        answer: lastText || `模型调用失败：${msg}`, citations: [...turn.citations], draftKeys: turn.draftKeys,
        toolCalls: turn.toolCalls, meter: makeMeter(Math.max(1, turns)), stoppedReason: 'model_error',
        model: turn.effectiveModel, sessionId: turn.sessionId, runId: turn.runId, intentMode: turn.intentClassification.mode,
        ...(turn.requestId ? { requestId: turn.requestId } : {}), ...(loopRes.resumed ? { resumed: true } : {}),
        ...(loopRes.replayedTools.length > 0 ? { replayedTools: loopRes.replayedTools } : {}),
        ...(loopRes.interruptedTools.length > 0 ? { interruptedTools: loopRes.interruptedTools } : {}),
      }
      await onChunk?.({
        type: 'done',
        response: { text: errorResult.answer, toolCalls: [], usage, model: turn.effectiveModel, latencyMs: errorResult.meter.elapsedMs },
        result: errorResult,
      })
      return errorResult
    }

    const stoppedReason: ChiefAskResult['stoppedReason'] =
      loopRes.stoppedReason === 'budget_exceeded' ? 'max_tokens'
        : loopRes.stoppedReason === 'aborted' ? 'timeout' : loopRes.stoppedReason

    const notice = limitNotice(loopRes.stoppedReason, turns)
    let rawAnswer = lastText || notice || (aborted ? '已中断本轮，可以继续。' : '本轮没有生成答复，可继续提问。')
    if (slowTailMeta?.timedOut && slowTailMeta.slowSourceLabel && !rawAnswer.includes(slowTailMeta.slowSourceLabel)) {
      rawAnswer = `${rawAnswer}\n[${slowTailMeta.slowSourceLabel}]`
    }

    const validated = lastText
      ? validateChiefFinalAnswer(
          rawAnswer, turn.citedObligations, turn.citedEntityKeys, turn.citedEventRefs, baseCtx, now(),
          turn.draftKeys, turn.toolCalls, turn.citedDecisionRefs, turn.groundingReceipts, [...turn.citations],
        )
      : { answer: rawAnswer, validation: { outcome: 'accepted' as const, violations: [] as VerdictViolation[] } }

    if (notice && lastText) validated.answer += '\n\n' + notice

    let verificationBadge: ChiefVerificationBadge | undefined
    let slowSourceLabel: string | undefined

    const hostFacts = collectChiefHostFacts({
      durableStore: turn.durableStore,
      runId: turn.runId,
      sessionId: turn.sessionId,
      toolCalls: turn.toolCalls,
      draftKeys: turn.draftKeys,
      enforceIndependentVerification: input.enforceIndependentVerification,
      hintMode: turn.intentClassification.mode,
    })

    if (shouldTriggerHardVerificationGate({
      classification: turn.intentClassification, durableStore: turn.durableStore, runId: turn.runId,
      sessionId: turn.sessionId, toolCalls: turn.toolCalls, draftKeys: turn.draftKeys,
      enforceIndependentVerification: input.enforceIndependentVerification,
    })) {
      turn.harness.dagScheduler.enforceIndependentVerificationLock({
        runId: turn.runId, owner: baseCtx.owner, outboundStore: baseCtx.store.outbound,
        draftKeys: turn.draftKeys, requireReceipt: true, reason: 'missing_independent_verification',
      })
      const violation: VerdictViolation = {
        code: 'missing_independent_verification', field: 'verificationReceipt',
        detail: 'HOST_FACTS detected high-stakes/mutating side effects without an independent passing VerificationReceipt; outbound locked to draft',
      }
      validated.answer = validated.answer.startsWith(UNVERIFIED_BADGE) ? validated.answer : `${UNVERIFIED_BADGE} ${validated.answer}`
      validated.validation = {
        outcome: 'degraded', badge: UNVERIFIED_BADGE,
        ...(validated.validation.verdict ? { verdict: validated.validation.verdict } : {}),
        violations: [...validated.validation.violations, violation],
      }
    } else if (hostFacts.independentVerificationPassed || hasIndependentVerificationReceipt(turn.durableStore, turn.runId)) {
      verificationBadge = 'verifier_independent'
    } else if (slowTailMeta?.timedOut && slowTailMeta.slowSourceLabel) {
      verificationBadge = 'slow_tail_converged'
      slowSourceLabel = slowTailMeta.slowSourceLabel
    }

    emitChiefPostTurnSignals({
      question: turn.question, rawAnswer, validatedAnswer: validated.answer, validationOutcome: validated.validation.outcome,
      violations: validated.validation.violations, turnSensitivity: turn.getTurnSensitivity() as SensitivityLevel,
      baseCtx, runId: turn.runId, sessionId: turn.sessionId, aborted, approvalBlockedReason, stoppedReason,
      toolCalls: turn.toolCalls, failedCallsAndFixes, recentToolFailures,
      retrievedAttributionTargets: turn.retrievedAttributionTargets,
      nowMs: now(), emitSignal: (s) => this.emitLearningSignal(baseCtx, s, params.onLearningSignal),
    })

    const doneNow = now()
    // Self-validation completes the turn. Rule adoption requires feedback about that rule.
    turn.durableStore.updateSession(
      turn.sessionId,
      { state: approvalBlockedReason ? 'blocked' : 'waiting', blockedReason: approvalBlockedReason ?? null, hasLiveExec: false, summary: validated.answer.slice(0, 600) },
      doneNow,
    )

    const finalResult: ChiefAskResult = {
      answer: validated.answer, citations: [...turn.citations], draftKeys: turn.draftKeys, toolCalls: turn.toolCalls,
      meter: makeMeter(turns), stoppedReason, model: turn.effectiveModel, validation: validated.validation,
      intentMode: hostFacts.observedExecutionMode, sessionId: turn.sessionId, runId: turn.runId,
      hostFacts,
      ...(approvalBlockedReason ? { blockedReason: approvalBlockedReason } : {}),
      ...(turn.requestId ? { requestId: turn.requestId } : {}), ...(loopRes.resumed ? { resumed: true } : {}),
      ...(loopRes.replayedTools.length > 0 ? { replayedTools: loopRes.replayedTools } : {}),
      ...(loopRes.interruptedTools.length > 0 ? { interruptedTools: loopRes.interruptedTools } : {}),
      ...(verificationBadge ? { verificationBadge } : {}), ...(slowSourceLabel ? { slowSourceLabel } : {}),
      ...(escalationsUsed > 0 ? { escalationsUsed } : {}),
    }

    if (turn.requestId) {
      turn.durableStore.upsertDurableRequest({
        owner: baseCtx.owner, scope: 'chief_ask', requestId: turn.requestId, status: 'completed',
        bootEpoch: turn.bootEpoch, sessionId: turn.sessionId, responseJson: JSON.stringify(finalResult), nowMs: doneNow,
      })
    }

    dispatchAsyncPostTurnEvolution({
      payload: {
        owner: baseCtx.owner, runId: turn.runId, sessionId: turn.sessionId,
        scopeKey: turn.evolutionScopeKey, appliedRuleIds: [...turn.appliedRuleIds],
        question: turn.question,
        rawAnswer, validatedAnswer: validated.answer, validationOutcome: validated.validation.outcome,
        violations: validated.validation.violations, turnSensitivity: turn.getTurnSensitivity(),
        toolCalls: [...turn.toolCalls], failedCallsAndFixes: [...failedCallsAndFixes],
        draftKeys: [...turn.draftKeys], stoppedReason,
        ...(verificationBadge ? { verificationBadge } : {}), ...(slowSourceLabel ? { slowSourceLabel } : {}),
        dispatchedAtMs: doneNow,
      },
      onAsyncEvolutionDispatch: params.onAsyncEvolutionDispatch,
      hookBus: turn.hookBus,
      evolutionService: baseCtx.evolutionService ?? baseCtx.store.context.services.evolutionService,
    })

    await onChunk?.({
      type: 'done',
      response: { text: finalResult.answer, toolCalls: [], usage, model: finalResult.model, latencyMs: finalResult.meter.elapsedMs },
      result: finalResult,
    })
    return finalResult
  }
}
