import { alertInstruction } from '../../proactivity/alert-feedback.ts'
import { requestedBriefing, watchInstruction } from '../../reading/wake.ts'
import { HarnessAgentLoop } from '../../harness/agent-loop.ts'
import { sensitivityFromTaintTags } from '../../harness/schema.ts'
import type { ChatTurnUsage } from '../../ports.ts'
import { grantedSkills } from '../../harness/skill-access.ts'
import type { SkillLoader } from '../../skills/loader.ts'
import { executeChiefAcpTurn } from '../acp-turn.ts'
import {
  evaluateChiefBeforeToolCall,
  MUTATING_OR_HIGH_STAKES_CHIEF_TOOLS,
  shouldTriggerHardVerificationGate,
} from '../intent-router.ts'
import {
  buildChiefLoopTools,
  createChiefLoopModelPort,
  formatTailMeter,
  isEmptyToolResult,
  runConcurrentSubtasksWithSlowTailAbort,
  truncateToolOutput,
} from '../loop-helpers.ts'
import type {
  ActiveSessionEntry,
  AdaptivePlanResult,
  ChiefAskInput,
  ChiefMeterSnapshot,
  LoopExecutionOutput,
  SlowTailConvergenceResult,
  TurnContextState,
} from '../stage-types.ts'

export { isEmptyToolResult, runConcurrentSubtasksWithSlowTailAbort }

export interface FastPathEscalationCheckInput {
  intentMode: TurnContextState['intentClassification']['mode']
  consecutiveEmptyRounds: number
  heterogeneousSourceCount: number
  escalationsUsed: number
  maxEscalations?: number
  totalTokens: number
  maxTotalTokens: number
  elapsedMs: number
  timeoutMs: number
}

export interface FastPathEscalationDecision {
  escalate: boolean
  reason: 'consecutive_misses' | 'heterogeneous_sources' | 'not_fast_path' | 'escalation_cap_reached' | 'insufficient_token_budget' | 'insufficient_time_budget' | 'threshold_not_met'
}

export function shouldEscalateFastPath(input: FastPathEscalationCheckInput): FastPathEscalationDecision {
  if (input.intentMode !== 'fast_path') return { escalate: false, reason: 'not_fast_path' }
  if (input.escalationsUsed >= (input.maxEscalations ?? 1)) {
    return { escalate: false, reason: 'escalation_cap_reached' }
  }
  const triggerReason = input.consecutiveEmptyRounds >= 2
    ? 'consecutive_misses'
    : input.heterogeneousSourceCount >= 3
      ? 'heterogeneous_sources'
      : null
  if (!triggerReason) return { escalate: false, reason: 'threshold_not_met' }
  const remTokenRatio = input.maxTotalTokens > 0
    ? Math.max(0, input.maxTotalTokens - input.totalTokens) / input.maxTotalTokens
    : 0
  if (remTokenRatio < 0.5) return { escalate: false, reason: 'insufficient_token_budget' }
  const remTimeRatio = input.timeoutMs > 0
    ? Math.max(0, input.timeoutMs - input.elapsedMs) / input.timeoutMs
    : 0
  if (remTimeRatio < 0.5) return { escalate: false, reason: 'insufficient_time_budget' }
  return { escalate: true, reason: triggerReason }
}

export interface LoopExecutionStageInput {
  input: ChiefAskInput
  turn: TurnContextState
  plan: AdaptivePlanResult
  now: () => number
  activeSessions: Map<string, ActiveSessionEntry>
}

export function computeSwarmFanoutTimeoutBudget(remainingTurnMs: number): number {
  if (remainingTurnMs < 2_000) {
    return Math.max(100, remainingTurnMs)
  }
  // Anthropic Lead-Subagent Effort Scaling: reserve at least 30% (floor 1200ms) for Lead synthesis & Verdict validation.
  const leadSynthesisReserveMs = Math.max(1_200, Math.floor(remainingTurnMs * 0.30))
  return Math.max(500, remainingTurnMs - leadSynthesisReserveMs)
}

export function collectAcpSessionToolEvents(params: {
  durableStore: TurnContextState['durableStore']
  runId: string
  sessionId: string
  afterSeq: number
  recordedCallIds: Set<string>
  toolCalls: TurnContextState['toolCalls']
}): number {
  let maxSeq = params.afterSeq
  for (const ev of params.durableStore.listEvents(params.runId)) {
    if (ev.seq <= params.afterSeq) continue
    if (ev.seq > maxSeq) maxSeq = ev.seq
    if (ev.sessionId !== params.sessionId) continue
    if (ev.kind === 'mcp.tool_end' || ev.kind === 'loop.tool_end') {
      const p = ev.payload && typeof ev.payload === 'object' ? (ev.payload as Record<string, unknown>) : {}
      const toolCallId = typeof p.toolCallId === 'string' ? p.toolCallId : `acp_${ev.seq}`
      const toolName = typeof p.toolName === 'string' ? p.toolName : ''
      if (toolName && !params.recordedCallIds.has(toolCallId)) {
        params.recordedCallIds.add(toolCallId)
        params.toolCalls.push({
          turn: 1,
          name: toolName,
          args: (p.args && typeof p.args === 'object' && !Array.isArray(p.args) ? p.args : {}) as Record<string, unknown>,
          ok: p.isError !== true,
          elapsedMs: typeof p.elapsedMs === 'number' ? p.elapsedMs : 0,
          summary: p.isError === true ? 'tool_error' : 'ok',
        })
      }
    }
  }
  return maxSeq
}

export class LoopExecutionStage {
  async execute(params: LoopExecutionStageInput): Promise<LoopExecutionOutput> {
    const { input, turn, plan, now, activeSessions } = params
    const usage: ChatTurnUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 }
    const failedCallsAndFixes: Array<{ tool: string; error: string; fix?: string }> = []
    const recentToolFailures = new Map<string, { tool: string; error: string }>()
    const callArgsById = new Map<string, Record<string, unknown>>()
    let activeTurn = 1
    let approvalBlockedReason: string | undefined
    let escalationsUsed = 0
    let consecutiveEmptyRounds = 0
    let currentTurnToolCount = 0
    let currentTurnAllEmpty = true
    const heterogeneousSources = new Set<string>()
    let slowTailMeta: SlowTailConvergenceResult | undefined

    if (input.mainConversation && turn.resolvedCtx.origin === 'owner_local' && !turn.resolvedCtx.summarizingWakeup) {
      const { store, owner } = turn.resolvedCtx
      const room = requestedBriefing(turn.question)
      const text = room ? await store.context.services.briefGroup?.(owner, room)
        : alertInstruction(store.context.services.policyGate, owner, turn.question)
          ?? watchInstruction(store.rawDb, owner, turn.question)
      if (text) {
        turn.durableStore.runInTransaction(() => {
          turn.durableStore.appendTranscriptMessage(turn.sessionId, { role:'user', content:turn.question }, now())
          turn.durableStore.appendTranscriptMessage(turn.sessionId, { role:'assistant', content:text }, now())
        })
        return { loopRes: { text, turns:0, stoppedReason:'completed', resumed:turn.shouldResume,
          replayedTools:[], interruptedTools:[] }, usage, aborted:false, failedCallsAndFixes, recentToolFailures, escalationsUsed }
      }
    }
    let effectivePrompt = turn.question
    const hasExplicitSwarm = Boolean(input.swarmSubtasks && input.swarmSubtasks.length > 0)
    if (hasExplicitSwarm || (plan.mode === 'parallel_readonly_swarm' && Boolean(input.readonlyHelperRunner))) {
      const remForFanout = Math.max(100, turn.timeoutMs - Math.max(0, now() - turn.startedAt))
      const swarmRes = await plan.fanoutReadonlyHelpers({
        ...(hasExplicitSwarm ? { subtasks: input.swarmSubtasks } : {}),
        ...(input.readonlyHelperRunner ? { helperRunner: input.readonlyHelperRunner } : {}),
        reason: 'parallel_readonly_swarm',
        timeoutMs: computeSwarmFanoutTimeoutBudget(remForFanout),
        abortSignal: input.abortSignal,
      })
      for (const c of swarmRes.citations) turn.citations.add(c)
      if (swarmRes.timedOut) slowTailMeta = swarmRes
      if (swarmRes.evidenceSummaries.length > 0) {
        effectivePrompt = `${turn.question}\n\n[Read-Only Swarm Evidence]\n${swarmRes.evidenceSummaries.join('\n')}`
      }
    }

    if (turn.dispatch.kind === 'acp') {
      const collectTurnEvents = (afterSeq: number): number => collectAcpSessionToolEvents({
        durableStore: turn.durableStore, runId: turn.runId, sessionId: turn.sessionId,
        afterSeq, recordedCallIds: turn.recordedCallIds, toolCalls: turn.toolCalls,
      })

      const preTurnSeq = turn.durableStore.listEvents(turn.runId).reduce((mx, e) => Math.max(mx, e.seq), 0)
      let acpOut = await executeChiefAcpTurn(params, effectivePrompt, slowTailMeta)
      let cursorSeq = collectTurnEvents(preTurnSeq)

      const needsHardGate = () => shouldTriggerHardVerificationGate({
        classification: turn.intentClassification,
        durableStore: turn.durableStore,
        runId: turn.runId,
        sessionId: turn.sessionId,
        toolCalls: turn.toolCalls,
        draftKeys: turn.draftKeys,
        enforceIndependentVerification: input.enforceIndependentVerification,
      })

      if (acpOut.loopRes.stoppedReason === 'completed' && !acpOut.aborted && needsHardGate()) {
        if (turn.hasLiveHarnessBackend) {
          await turn.harness.dagScheduler.runAutonomousVerification({
            runId: turn.runId,
            generatorSessionId: turn.sessionId,
            question: turn.question,
            candidateAnswer: acpOut.loopRes.text,
            toolCalls: turn.toolCalls,
            citations: [...turn.citations],
            draftKeys: turn.draftKeys,
            verifierRole: turn.intentClassification.verifierRole ?? 'verifier',
            taintTags: [...turn.turnTaintTags],
            maxSensitivity: turn.getTurnSensitivity(),
            timeoutMs: Math.max(500, turn.timeoutMs - Math.max(0, now() - turn.startedAt)),
          })
        }
        if (needsHardGate() && now() - turn.startedAt < turn.timeoutMs) {
          const repairPrompt = [
            '[Verification Gate · Auto-Repair] HOST_FACTS 检测到本轮 ACP 执行涉及变更或待核验任务，但尚无独立 Verifier 通过收据（VerificationReceipt）。',
            '请完成独立核验并拿到通过收据后再输出最终结论。',
          ].join('\n')
          const firstOut = acpOut
          const repairOut = await executeChiefAcpTurn(params, repairPrompt, slowTailMeta)
          cursorSeq = collectTurnEvents(cursorSeq)
          const combinedText = repairOut.loopRes.text.trim() ? repairOut.loopRes.text : firstOut.loopRes.text
          const combinedUsage = {
            inputTokens: firstOut.usage.inputTokens + repairOut.usage.inputTokens,
            cachedInputTokens: (firstOut.usage.cachedInputTokens ?? 0) + (repairOut.usage.cachedInputTokens ?? 0),
            outputTokens: firstOut.usage.outputTokens + repairOut.usage.outputTokens,
            totalTokens: firstOut.usage.totalTokens + repairOut.usage.totalTokens,
          }
          if (turn.hasLiveHarnessBackend && repairOut.loopRes.stoppedReason === 'completed' && !repairOut.aborted && needsHardGate()) {
            await turn.harness.dagScheduler.runAutonomousVerification({
              runId: turn.runId,
              generatorSessionId: turn.sessionId,
              question: turn.question,
              candidateAnswer: combinedText,
              toolCalls: turn.toolCalls,
              citations: [...turn.citations],
              draftKeys: turn.draftKeys,
              verifierRole: turn.intentClassification.verifierRole ?? 'verifier',
              taintTags: [...turn.turnTaintTags],
              maxSensitivity: turn.getTurnSensitivity(),
              timeoutMs: Math.max(500, turn.timeoutMs - Math.max(0, now() - turn.startedAt)),
            })
          }
          const stillUnverified = needsHardGate()
          acpOut = {
            ...repairOut,
            usage: combinedUsage,
            loopRes: {
              ...repairOut.loopRes,
              text: combinedText,
              turns: firstOut.loopRes.turns + repairOut.loopRes.turns,
              ...(stillUnverified && repairOut.loopRes.stoppedReason === 'completed'
                ? {
                    stoppedReason: 'error' as const,
                    errorMessage: 'verification_receipt_missing: independent HOST_FACTS verifier receipt was not satisfied',
                  }
                : {}),
            },
          }
        } else if (needsHardGate()) {
          acpOut = {
            ...acpOut,
            loopRes: {
              ...acpOut.loopRes,
              stoppedReason: 'error',
              errorMessage: 'verification_receipt_missing: independent HOST_FACTS verifier receipt was not satisfied',
            },
          }
        }
      }
      return acpOut
    }

    const makeMeter = (turns: number): ChiefMeterSnapshot => ({
      turns, maxTurns: turn.maxTurns, inputTokens: usage.inputTokens, cachedInputTokens: usage.cachedInputTokens,
      outputTokens: usage.outputTokens, totalTokens: usage.totalTokens, maxTotalTokens: turn.maxTotalTokens,
      elapsedMs: Math.max(0, now() - turn.startedAt), timeoutMs: turn.timeoutMs,
    })

    const hasCanonicalQueryKb = turn.turnTools.some((t) => t.name === 'query_kb')
    const loopTools = buildChiefLoopTools({
      turn, now, hasCanonicalQueryKb, getActiveTurn: () => activeTurn, recentToolFailures, failedCallsAndFixes,
      onToolObserved: (toolName, nonEmpty) => {
        currentTurnToolCount += 1
        if (nonEmpty) currentTurnAllEmpty = false
        heterogeneousSources.add(toolName)
      },
    })

    const onChunk = input.onChunk
    const modelPortForLoop = createChiefLoopModelPort(turn.dispatch.port, turn.effectiveModel, onChunk)
    const persistedSess = turn.durableStore.getSession(turn.sessionId)
    let chiefBudgetCostUsd: number | undefined
    try {
      const cockpit = turn.harness.getRunCockpit(turn.runId)
      if (cockpit.cost.budgetCeilingUsd !== null && cockpit.cost.budgetCeilingUsd > 0) {
        const selfCost = Number(persistedSess?.costUsd ?? 0)
        const othersCost = Math.max(0, (cockpit.cost.actualCostUsd ?? 0) - selfCost)
        chiefBudgetCostUsd = Math.max(0, cockpit.cost.budgetCeilingUsd - othersCost)
      }
    } catch { /* run may be ephemeral in unit mock */ }
    const loop = new HarnessAgentLoop({
      usagePurpose: 'chief', modelContext: turn.modelContext,
      sessionId: turn.sessionId, runId: turn.runId, model: turn.effectiveModel, systemPrompt: turn.instructions,
      sensitivity: turn.resolvedCtx.maxSensitivity === 'normal'
        ? 'normal' : (turn.getTurnSensitivity() === 'l4' ? 'l4' : (input.sensitivity ?? 'unknown')),
      modelPort: modelPortForLoop, tools: loopTools, initialMessages: input.history, durableStore: turn.durableStore,
      lcm: turn.lcm, compactionThreshold70: 0.70,
      initialCounters: persistedSess ? {
        turns: persistedSess.turns ?? 0, inputTokens: persistedSess.inputTokens ?? 0,
        cachedInputTokens: persistedSess.cachedInputTokens ?? 0, outputTokens: persistedSess.outputTokens ?? 0,
        totalTokens: persistedSess.usedTokens ?? 0, costUsd: persistedSess.costUsd ?? 0,
      } : undefined,
      maxTurns: turn.maxTurns, budgetTokens: turn.maxTotalTokens,
      ...(chiefBudgetCostUsd !== undefined ? { budgetCostUsd: chiefBudgetCostUsd, priorCostUsd: persistedSess?.costUsd ?? 0 } : {}),
      timeoutMs: turn.timeoutMs, nowMs: now,
      formatToolOutput: (raw, meta) => `${truncateToolOutput(raw, turn.maxToolChars)}\n${formatTailMeter(makeMeter(meta.turn))}`,
      onSafetyMetadataExtracted: (meta) => {
        if (meta.taintTags.length > 0) {
          turn.recordTurnTaint(sensitivityFromTaintTags(meta.taintTags, 'normal'), meta.taintTags)
          turn.durableStore.addSessionTaint(turn.sessionId, meta.taintTags, now())
        }
        for (const dk of meta.draftKeys) if (!turn.draftKeys.includes(dk)) turn.draftKeys.push(dk)
        for (const c of meta.citations) {
          if (typeof c === 'string') turn.citations.add(c)
          else if (c.claimId) turn.citations.add(`claim:${c.claimId}`)
        }
      },
      beforeToolCall: async (toolName, args) => {
        const spec = turn.dispatch.spec
        if (spec) {
          const session = turn.durableStore.getSession(turn.sessionId)
          if (!session || !turn.durableStore.getAgentSpec(spec.specId)?.enabled
            || !turn.harness.resolveSessionAllowedTools(session, [toolName]).has(toolName)) {
            return { block: true, reason: 'Tool is not permitted by the Chief spec' }
          }
          if (['read_skill', 'read_skill_reference', 'run_skill_script'].includes(toolName)
            && args && typeof args === 'object' && 'name' in args && typeof args.name === 'string'
            && !(toolName === 'run_skill_script' || !turn.resolvedCtx.skillLoader ? spec.skills ?? []
              : grantedSkills(turn.durableStore, turn.resolvedCtx.skillLoader as SkillLoader, turn.sessionId, spec.owner)).includes(args.name.trim())) {
            return { block: true, reason: 'Skill is not enabled for the Chief' }
          }
        }
        if (MUTATING_OR_HIGH_STAKES_CHIEF_TOOLS.has(toolName)) {
          plan.ensureMutatingDag()
        }
        return evaluateChiefBeforeToolCall({
          toolName, args, owner: turn.resolvedCtx.owner, sessionId: turn.sessionId, runId: turn.runId,
          turnTools: turn.turnTools, hasCanonicalQueryKb, turnTaintTags: turn.turnTaintTags,
          policyGate: turn.policyGate, hookBus: turn.hookBus, durableStore: turn.durableStore, now,
          onApprovalBlocked: (reason) => { approvalBlockedReason = reason },
          onAbortLoop: () => loop.abort(),
        })
      },
      onEvent: async (ev) => {
        if (ev.type === 'turn_start') {
          activeTurn = ev.turn
          currentTurnToolCount = 0
          currentTurnAllEmpty = true
        } else if (ev.type === 'text_delta') {
          await onChunk?.({ type: 'text_delta', delta: ev.delta })
        } else if (ev.type === 'reasoning_delta') {
          await onChunk?.({ type: 'reasoning_delta', delta: ev.delta })
        } else if (ev.type === 'tool_start') {
          const safeStartArgs = ev.args && typeof ev.args === 'object' && !Array.isArray(ev.args)
            ? (ev.args as Record<string, unknown>)
            : {}
          callArgsById.set(ev.toolCallId, safeStartArgs)
          await onChunk?.({
            type: 'tool_call',
            call: { callId: ev.toolCallId, name: ev.toolName, argumentsJson: JSON.stringify(ev.args ?? {}) },
          })
        } else if (ev.type === 'turn_end') {
          usage.inputTokens += ev.usage.input; usage.cachedInputTokens += ev.usage.cachedInput
          usage.outputTokens += ev.usage.output; usage.totalTokens += ev.usage.total
          turn.durableStore.recordSessionTurnUsage(turn.sessionId, {
            turnsDelta: 1, inputTokens: ev.usage.input, cachedInputTokens: ev.usage.cachedInput,
            outputTokens: ev.usage.output, totalTokens: ev.usage.total,
            ...(ev.usage.costUsd !== undefined ? { costUsd: ev.usage.costUsd } : {}),
          }, now())
          await onChunk?.({
            type: 'usage',
            usage: { inputTokens: ev.usage.input, cachedInputTokens: ev.usage.cachedInput, outputTokens: ev.usage.output, totalTokens: ev.usage.total },
          })
          if (currentTurnToolCount > 0) consecutiveEmptyRounds = currentTurnAllEmpty ? consecutiveEmptyRounds + 1 : 0
          const escDecision = shouldEscalateFastPath({
            intentMode: plan.mode, consecutiveEmptyRounds, heterogeneousSourceCount: heterogeneousSources.size,
            escalationsUsed, maxEscalations: plan.escalationPolicy.maxEscalations, totalTokens: usage.totalTokens,
            maxTotalTokens: turn.maxTotalTokens, elapsedMs: Math.max(0, now() - turn.startedAt), timeoutMs: turn.timeoutMs,
          })
          if (escDecision.escalate && (input.readonlyHelperRunner || turn.harness.hasExecutionBackend())) {
            escalationsUsed += 1
            const remMs = Math.max(100, turn.timeoutMs - Math.max(0, now() - turn.startedAt))
            const helperRes = await plan.fanoutReadonlyHelpers({
              helperRunner: input.readonlyHelperRunner, reason: escDecision.reason,
              sources: [...heterogeneousSources], timeoutMs: computeSwarmFanoutTimeoutBudget(remMs), abortSignal: input.abortSignal,
            })
            for (const c of helperRes.citations) turn.citations.add(c)
            if (helperRes.timedOut) slowTailMeta = helperRes
            if (helperRes.evidenceSummaries.length > 0) {
              loop.steer(`[seatbelt_ro Escalation Evidence (${escDecision.reason})]\n${helperRes.evidenceSummaries.join('\n')}`)
            }
          }
        } else if (ev.type === 'tool_end') {
          const recordedArgs = callArgsById.get(ev.toolCallId) ?? {}
          callArgsById.delete(ev.toolCallId)
          if (turn.hookBus) {
            void turn.hookBus.emit('afterToolCall', {
              toolName: ev.toolName, args: recordedArgs, result: ev.result, error: ev.isError ? 'tool_error' : undefined,
              durationMs: ev.elapsedMs, owner: turn.resolvedCtx.owner, sessionId: turn.sessionId, runId: turn.runId,
            })
          }
          if (!turn.recordedCallIds.has(ev.toolCallId)) {
            turn.recordedCallIds.add(ev.toolCallId); turn.rehydratedCallIds.add(ev.toolCallId)
            const errDetail = ev.isError && ev.result && typeof ev.result === 'object' && 'error' in (ev.result as Record<string, unknown>)
              ? String((ev.result as Record<string, unknown>).error).slice(0, 120)
              : (ev.isError ? 'tool_error' : 'ok')
            turn.toolCalls.push({
              turn: activeTurn, name: ev.toolName, args: recordedArgs, ok: !ev.isError,
              elapsedMs: ev.elapsedMs, summary: errDetail,
            })
          }
          await onChunk?.({
            type: 'tool_result', callId: ev.toolCallId, name: ev.toolName,
            output: typeof ev.result === 'string' ? ev.result : JSON.stringify(ev.result ?? {}), isError: ev.isError,
          })
        }
      },
    })

    turn.harness.attachLoop(turn.sessionId, loop)
    const sessionEntry: ActiveSessionEntry = { loop, harness: turn.harness, runId: turn.runId, aborted: false }
    activeSessions.set(turn.sessionId, sessionEntry)
    const onClientAbort = () => { sessionEntry.aborted = true; loop.abort() }
    if (input.abortSignal?.aborted) onClientAbort()
    else input.abortSignal?.addEventListener('abort', onClientAbort, { once: true })

    let loopRes
    try {
      loopRes = turn.shouldResume ? await loop.resume() : await loop.run(effectivePrompt)
      if (
        loopRes.stoppedReason === 'completed'
        && !sessionEntry.aborted
        && !approvalBlockedReason
        && shouldTriggerHardVerificationGate({
          classification: turn.intentClassification, durableStore: turn.durableStore,
          runId: turn.runId, sessionId: turn.sessionId, toolCalls: turn.toolCalls,
          draftKeys: turn.draftKeys, enforceIndependentVerification: input.enforceIndependentVerification,
        })
      ) {
        if (turn.hasLiveHarnessBackend) {
          await turn.harness.dagScheduler.runAutonomousVerification({
            runId: turn.runId,
            generatorSessionId: turn.sessionId,
            question: turn.question,
            candidateAnswer: loopRes.text,
            toolCalls: turn.toolCalls,
            citations: [...turn.citations],
            draftKeys: turn.draftKeys,
            verifierRole: turn.intentClassification.verifierRole ?? 'verifier',
            taintTags: [...turn.turnTaintTags],
            maxSensitivity: turn.getTurnSensitivity(),
            timeoutMs: Math.max(500, turn.timeoutMs - Math.max(0, now() - turn.startedAt)),
          })
        }
        if (
          loopRes.turns < turn.maxTurns
          && shouldTriggerHardVerificationGate({
            classification: turn.intentClassification, durableStore: turn.durableStore,
            runId: turn.runId, sessionId: turn.sessionId, toolCalls: turn.toolCalls,
            draftKeys: turn.draftKeys, enforceIndependentVerification: input.enforceIndependentVerification,
          })
        ) {
          const repairPrompt = [
            '[Verification Gate · Auto-Repair] HOST_FACTS 宿主事实门禁检测到本轮已实际执行高风险变更或存在待验证任务，但尚未获得独立 Verifier 的通过收据（VerificationReceipt: verifierSessionId !== claimedBySessionId）。',
            '请立即派发/完成独立 verifier 验证并获取通过收据后再输出最终结论。',
          ].join('\n')
          if (now() - turn.startedAt >= turn.timeoutMs) {
            loopRes.stoppedReason = 'timeout'
          } else {
            const repairRes = await loop.run(repairPrompt, { sameTurn: true })
            loopRes = { ...repairRes, text: repairRes.text.trim() || loopRes.text }
          }
        }
      }
    } finally {
      turn.harness.detachLoop(turn.sessionId)
      input.abortSignal?.removeEventListener('abort', onClientAbort)
      if (activeSessions.get(turn.sessionId) === sessionEntry) activeSessions.delete(turn.sessionId)
    }

    return {
      loopRes, usage, aborted: sessionEntry.aborted, approvalBlockedReason, failedCallsAndFixes, recentToolFailures, escalationsUsed,
      ...(slowTailMeta ? { slowTailMeta } : {}),
    }
  }
}
