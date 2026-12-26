import { spentTokens } from '../harness/run-controls.ts'
import { wrapUntrustedData } from './context-assembler.ts'
import type { ActiveSessionEntry, LoopExecutionOutput } from './stage-types.ts'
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
  for (const name of new Set(turn.dispatch.spec.skills)) {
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
): Promise<LoopExecutionOutput> {
  const { harness, sessionId, runId, durableStore } = turn
  const previous = durableStore.getSession(sessionId)
  if (!previous || activeSessions.has(sessionId)) throw new Error('Chief session unavailable')
  const active: ActiveSessionEntry = { harness, runId, aborted: false }
  activeSessions.set(sessionId, active)
  // Cancelling the agent can outlive its last event. Keep the request open until the
  // harness has also saved the interruption, before shutdown closes the store.
  let interruption: Promise<unknown> | undefined
  const abort = () => {
    active.aborted = true
    interruption ??= harness.interruptSession(sessionId).catch(err => {
      process.stderr.write(`[supamec][acp-turn] interruptSession failed (${sessionId}): ${err instanceof Error ? err.message : String(err)}\n`)
    })
  }
  const remaining = () => Math.max(1, turn.timeoutMs - (now() - turn.startedAt))
  const result: LoopExecutionOutput['loopRes'] = {
    text: '', turns: 1, stoppedReason: 'error', resumed: turn.shouldResume,
    replayedTools: [], interruptedTools: [],
  }
  const activeToolCalls = new Map<string, { name: string; args: unknown; startedAt: number; index: number }>()
  const recentToolFailures = new Map<string, { tool: string; error: string }>()
  const failedCallsAndFixes: Array<{ tool: string; error: string; fix?: string }> = []
  const recordedToolCalls = Array.isArray(turn.toolCalls) ? turn.toolCalls : null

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
        const ev = event as Record<string, unknown>
        const text = typeof ev.text === 'string' ? ev.text : ''
        if (ev.type === 'delta') {
          const reasoning = ev.channel === 'reasoning'
          if (!reasoning) result.text += text
          await input.onChunk?.({ type: reasoning ? 'reasoning_delta' : 'text_delta', delta: text })
        } else if (ev.type === 'tool_call') {
          const toolName = typeof ev.toolName === 'string' ? ev.toolName : 'tool'
          const callId = typeof ev.callId === 'string' && ev.callId ? ev.callId : `acp_tc_${activeToolCalls.size + 1}`
          const args = ev.input ?? {}
          const argsJson = typeof args === 'string' ? args : JSON.stringify(args)
          const idx = recordedToolCalls ? recordedToolCalls.length : -1
          if (recordedToolCalls) {
            recordedToolCalls.push({ turn: 1, name: toolName, args, ok: true, elapsedMs: 0, summary: 'running' })
          }
          activeToolCalls.set(callId, { name: toolName, args, startedAt: now(), index: idx })
          await input.onChunk?.({
            type: 'tool_call',
            call: { callId, name: toolName, argumentsJson: argsJson },
          })
        } else if (ev.type === 'tool_result') {
          const toolName = typeof ev.toolName === 'string' ? ev.toolName : 'tool'
          const callId = typeof ev.callId === 'string' ? ev.callId : ''
          const isError = ev.isError === true
          const output = typeof ev.output === 'string' ? ev.output : JSON.stringify(ev.output ?? {})
          const tracked = activeToolCalls.get(callId)
          const elapsedMs = tracked ? Math.max(0, now() - tracked.startedAt) : 0
          activeToolCalls.delete(callId)
          if (tracked && recordedToolCalls && recordedToolCalls[tracked.index]) {
            recordedToolCalls[tracked.index] = {
              turn: 1,
              name: tracked.name,
              args: tracked.args,
              ok: !isError,
              elapsedMs,
              summary: isError ? output.slice(0, 120) || 'tool_error' : 'ok',
            }
          }
          if (isError) {
            recentToolFailures.set(toolName, { tool: toolName, error: output.slice(0, 300) || `Tool '${toolName}' failed` })
          } else if (recentToolFailures.has(toolName)) {
            const priorErr = recentToolFailures.get(toolName)!
            failedCallsAndFixes.push({ tool: toolName, error: priorErr.error, fix: `Retried ${toolName} successfully` })
            recentToolFailures.delete(toolName)
          }
          await input.onChunk?.({
            type: 'tool_result',
            callId,
            name: toolName,
            output,
            isError,
          })
        } else if (ev.type === 'heartbeat') {
          const elapsedMs = typeof ev.elapsedMs === 'number' ? ev.elapsedMs : Math.max(0, now() - turn.startedAt)
          await (input.onChunk as ((chunk: unknown) => void | Promise<void>) | undefined)?.({
            type: 'heartbeat',
            elapsedMs,
          })
        } else if (ev.type === 'completed') {
          if (active.aborted || input.abortSignal?.aborted) {
            result.stoppedReason = 'aborted'
            return
          }
          result.text = text || result.text
          const reason = ev.stopReason
          result.stoppedReason = reason === 'max_tokens' ? 'budget_exceeded'
            : reason === 'max_turn_requests' ? 'max_turns' : 'completed'
          const completedUsage = ev.usage as {
            inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; totalTokens?: number; costUsd?: number
          } | undefined
          if (completedUsage && typeof completedUsage.inputTokens === 'number' && typeof completedUsage.outputTokens === 'number') {
            await input.onChunk?.({
              type: 'usage',
              usage: {
                inputTokens: completedUsage.inputTokens,
                cachedInputTokens: completedUsage.cachedInputTokens ?? 0,
                outputTokens: completedUsage.outputTokens,
                totalTokens: completedUsage.totalTokens ?? (completedUsage.inputTokens + completedUsage.outputTokens),
                ...(typeof completedUsage.costUsd === 'number' ? { costUsd: completedUsage.costUsd } : {}),
              },
            })
          }
        } else if (ev.type === 'error' && ev.code === 'timeout') {
          result.stoppedReason = 'timeout'
          result.errorMessage = typeof ev.message === 'string' ? ev.message : 'ACP turn timed out'
        } else if (ev.type === 'error' && ev.fatal !== false) {
          result.stoppedReason = 'error'
          result.errorMessage = typeof ev.message === 'string' ? ev.message : 'ACP turn failed'
        } else if (ev.type === 'aborted') {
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
    if (interruption) await interruption
    activeSessions.delete(sessionId)
    // Mark any tool calls still open when the turn ended abnormally as failed (never ok: true).
    if (recordedToolCalls && activeToolCalls.size > 0) {
      for (const [callId, tracked] of activeToolCalls.entries()) {
        if (recordedToolCalls[tracked.index]) {
          recordedToolCalls[tracked.index] = {
            turn: 1,
            name: tracked.name,
            args: tracked.args,
            ok: false,
            elapsedMs: Math.max(0, now() - tracked.startedAt),
            summary: result.stoppedReason || 'interrupted',
          }
        }
        result.interruptedTools.push(tracked.name || callId)
      }
      activeToolCalls.clear()
    }
  }
  const current = durableStore.getSession(sessionId) ?? previous
  if (current.appliedModel) turn.effectiveModel = current.appliedModel
  const wasAborted = current.state === 'stopped' || active.aborted || Boolean(input.abortSignal?.aborted)
  if (wasAborted) {
    result.stoppedReason = 'aborted'
  } else if (result.stoppedReason === 'error' || (current.state === 'blocked' && result.stoppedReason !== 'timeout')) {
    result.stoppedReason = 'error'
    result.errorMessage ??= current.blockedReason ?? 'ACP agent did not return an answer'
    // A2: Preserve the Chief conversation thread after a turn error instead of leaving it stuck
    // in `blocked` (which would force `mainThread` to reject or rotate away from the thread).
    if (current.state !== 'stopped') {
      durableStore.updateSession(sessionId, { state: 'waiting', hasLiveExec: false, blockedReason: null }, now())
    }
  } else if (result.stoppedReason === 'timeout') {
    if (current.state !== 'stopped') {
      durableStore.updateSession(sessionId, { state: 'waiting', hasLiveExec: false, blockedReason: null }, now())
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
  if (result.stoppedReason === 'completed' && spentTokens({ usedTokens: usage.totalTokens, cachedInputTokens: usage.cachedInputTokens }) >= turn.maxTotalTokens) {
    result.stoppedReason = 'budget_exceeded'
  }
  return {
    loopRes: result, usage, aborted: wasAborted, failedCallsAndFixes, recentToolFailures,
  }
}
