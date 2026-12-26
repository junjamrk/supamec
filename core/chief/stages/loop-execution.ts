import { requestedBriefing } from '../../reading/wake.ts'
import type { ChatTurnUsage } from '../../ports.ts'
import { executeChiefAcpTurn } from '../acp-turn.ts'
import { shouldTriggerHardVerificationGate } from '../intent-router.ts'
import type {
  ActiveSessionEntry,
  AdaptivePlanResult,
  ChiefAskInput,
  LoopExecutionOutput,
  TurnContextState,
} from '../stage-types.ts'

export interface LoopExecutionStageInput {
  input: ChiefAskInput
  turn: TurnContextState
  plan: AdaptivePlanResult
  now: () => number
  activeSessions: Map<string, ActiveSessionEntry>
}

export class LoopExecutionStage {
  async execute(params: LoopExecutionStageInput): Promise<LoopExecutionOutput> {
    const { input, turn, plan, now, activeSessions } = params
    const usage: ChatTurnUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 }
    const failedCallsAndFixes: Array<{ tool: string; error: string; fix?: string }> = []
    const recentToolFailures = new Map<string, { tool: string; error: string }>()

    if (input.mainConversation && turn.resolvedCtx.origin === 'owner_local' && !turn.resolvedCtx.summarizingWakeup) {
      const { store, owner } = turn.resolvedCtx
      const room = requestedBriefing(turn.question)
      const text = room && await store.context.services.briefGroup?.(owner, room)
      if (text) {
        turn.durableStore.runInTransaction(() => {
          turn.durableStore.appendTranscriptMessage(turn.sessionId, { role:'user', content:turn.question }, now())
          turn.durableStore.appendTranscriptMessage(turn.sessionId, { role:'assistant', content:text }, now())
        })
        return { loopRes: { text, turns:0, stoppedReason:'completed', resumed:turn.shouldResume,
          replayedTools:[], interruptedTools:[] }, usage, aborted:false, failedCallsAndFixes, recentToolFailures }
      }
    }

    let acpOut = await executeChiefAcpTurn(params, turn.question)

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
        const repairOut = await executeChiefAcpTurn(params, repairPrompt)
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
        acpOut = {
          ...repairOut,
          usage: combinedUsage,
          loopRes: {
            ...repairOut.loopRes,
            text: combinedText,
            turns: firstOut.loopRes.turns + repairOut.loopRes.turns,
          },
        }
      }
      // Still without a verdict, the next stage locks drafts and marks the answer as not verified.
    }
    return acpOut
  }
}
