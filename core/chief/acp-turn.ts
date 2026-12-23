import { wrapUntrustedData } from './context-assembler.ts'
import type { ActiveSessionEntry, LoopExecutionOutput, SlowTailConvergenceResult } from './stage-types.ts'
import type { LoopExecutionStageInput } from './stages/loop-execution.ts'

async function acpInstructions(turn: LoopExecutionStageInput['turn']): Promise<string> {
  const loader = turn.resolvedCtx.skillLoader
  const session = turn.durableStore.getSession(turn.sessionId)
  if (!session || !loader?.readSkill || !turn.harness.resolveSessionAllowedTools(session, ['read_skill']).has('read_skill')) {
    return turn.instructions
  }
  // ACP may have no MCP mount. Supply only the selected playbooks, without granting a skill tool.
  const blocks = [turn.instructions]
  let remaining = turn.maxToolChars
  for (const name of new Set(turn.dispatch.spec?.skills)) {
    if (remaining <= 0) break
    const skill = await loader.readSkill(name)
    const body = (typeof skill === 'string' ? skill : skill?.content)?.slice(0, remaining)
    if (!body) continue
    blocks.push(wrapUntrustedData(body, { nonce: turn.contextNonce, source: `skill:${name}` }).wrapped)
    remaining -= body.length
  }
  return blocks.join('\n\n')
}

export async function executeChiefAcpTurn(
  { input, turn, now, activeSessions }: LoopExecutionStageInput,
  prompt: string,
  slowTailMeta?: SlowTailConvergenceResult,
): Promise<LoopExecutionOutput> {
  const { harness, sessionId, runId, durableStore } = turn
  const previous = durableStore.getSession(sessionId)
  if (!previous || activeSessions.has(sessionId)) throw new Error('Chief session unavailable')
  const active: ActiveSessionEntry = { harness, runId, aborted: false }
  activeSessions.set(sessionId, active)
  const abort = () => {
    active.aborted = true
    void harness.interruptSession(sessionId).catch(() => {})
  }
  const remaining = () => Math.max(1, turn.timeoutMs - (now() - turn.startedAt))
  const result: LoopExecutionOutput['loopRes'] = {
    text: '', turns: 1, stoppedReason: 'error', resumed: turn.shouldResume,
    replayedTools: [], interruptedTools: [],
  }
  try {
    input.abortSignal?.throwIfAborted()
    // 不保存原生会话的代理只接续当前执行线程，不能拼入其他代理或旧配置的记录。
    const prior = previous.nativeSessionId ? [] : input.history ?? (input.mainConversation
      ? durableStore.loadTranscript(sessionId).filter(row => row.role === 'user' || row.role === 'assistant')
        .slice(-20).map(row => ({ role: row.role, content: row.content.slice(0, 4000) }))
      : [])
    const history = prior.length
      ? wrapUntrustedData(JSON.stringify(prior), { nonce: turn.contextNonce, source: 'conversation_history' }).wrapped : ''
    const systemPrompt = await acpInstructions(turn)
    input.abortSignal?.throwIfAborted()
    await harness.launchSession(sessionId, {
      prompt: [history, turn.modelContext.prefix + prompt].filter(Boolean).join('\n\n'),
      systemPrompt, timeoutMs: remaining(), postResultToBoard: false,
      async onEvent(event) {
        if (!event || typeof event !== 'object' || !('type' in event)) return
        const text = 'text' in event && typeof event.text === 'string' ? event.text : ''
        if (event.type === 'delta') {
          const reasoning = 'channel' in event && event.channel === 'reasoning'
          if (!reasoning) result.text += text
          await input.onChunk?.({ type: reasoning ? 'reasoning_delta' : 'text_delta', delta: text })
        } else if (event.type === 'completed') {
          result.text = text || result.text
          const reason = 'stopReason' in event ? event.stopReason : undefined
          result.stoppedReason = reason === 'max_tokens' ? 'budget_exceeded'
            : reason === 'max_turn_requests' ? 'max_turns' : 'completed'
        } else if (event.type === 'error' && 'code' in event && event.code === 'timeout') {
          result.stoppedReason = 'timeout'
        } else if (event.type === 'aborted') {
          result.stoppedReason = 'aborted'
        }
      },
    })
    if (input.abortSignal?.aborted || active.aborted) abort()
    else input.abortSignal?.addEventListener('abort', abort, { once: true })
    if (!(await harness.waitForSessionIdle(sessionId, remaining()))) {
      await harness.interruptSession(sessionId, 'Chief timeout')
      result.stoppedReason = 'timeout'
    }
  } catch (error) {
    result.stoppedReason = input.abortSignal?.aborted ? 'aborted' : 'error'
    result.errorMessage = error instanceof Error ? error.message : String(error)
  } finally {
    input.abortSignal?.removeEventListener('abort', abort)
    activeSessions.delete(sessionId)
  }
  const current = durableStore.getSession(sessionId) ?? previous
  if (current.appliedModel) turn.effectiveModel = current.appliedModel
  if (result.stoppedReason === 'error' || (current.state === 'blocked' && result.stoppedReason !== 'timeout')) {
    result.stoppedReason = 'error'
    result.errorMessage ??= current.blockedReason ?? 'ACP agent did not return an answer'
    if (current.state === 'running') {
      durableStore.updateSession(sessionId, { state: 'blocked', hasLiveExec: false, blockedReason: result.errorMessage }, now())
    }
  } else if (result.stoppedReason !== 'aborted') {
    durableStore.runInTransaction(() => {
      durableStore.appendTranscriptMessage(sessionId, { role: 'user', content: turn.question }, now())
      if (result.text) durableStore.appendTranscriptMessage(sessionId, { role: 'assistant', content: result.text }, now())
    })
  }
  const usage = {
    inputTokens: (current.inputTokens ?? 0) - (previous.inputTokens ?? 0),
    cachedInputTokens: (current.cachedInputTokens ?? 0) - (previous.cachedInputTokens ?? 0),
    outputTokens: (current.outputTokens ?? 0) - (previous.outputTokens ?? 0),
    totalTokens: current.usedTokens - previous.usedTokens,
  }
  if (result.stoppedReason === 'completed' && usage.totalTokens >= turn.maxTotalTokens) {
    result.stoppedReason = 'budget_exceeded'
  }
  return {
    loopRes: result, usage, aborted: active.aborted, failedCallsAndFixes: [], recentToolFailures: new Map(),
    escalationsUsed: 0, slowTailMeta,
  }
}
