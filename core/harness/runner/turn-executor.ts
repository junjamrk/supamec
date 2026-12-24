import { limitNotice } from '../turn-limits.ts'
import { HarnessAgentLoop } from '../agent-loop.ts'
import {
  createFinishContractLoopTool,
  formatFinishContractSystemInstruction,
  getSessionFinishContract,
} from '../finish-contract.ts'
import { LcmContextManager } from '../lcm.ts'
import type { MailboxRouter } from '../mailbox.ts'
import { computeRunCosts, sessionEffectiveCostUsd } from '../run-controls.ts'
import type { HarnessRun, HarnessSession } from '../schema.ts'
import { shouldAutoRetryAssistantTurn } from '../task-completion.ts'
import { HarnessPolicyError, type HarnessCoreState } from '../types.ts'
import {
  createBeforeToolCallGuard,
  deduplicateStylePlaybookBlocks,
  emitTrajectoryLearningSignal,
  enforcesTokenCap,
  isClosedSqliteError,
  projectInternalLoopTools,
  recordRunningSessionFailure,
  wrapSessionModelPort,
} from './shared.ts'

function sessionCachedRepeatSavings(
  s: Pick<HarnessSession, 'turns' | 'cachedInputTokens' | 'inputTokens' | 'usedTokens'>,
): number {
  const turns = Math.max(0, s.turns ?? 0)
  const cap = Math.max(s.inputTokens ?? 0, s.usedTokens ?? 0)
  const cached = Math.max(0, Math.min(s.cachedInputTokens ?? 0, cap))
  if (turns <= 1 || cached <= 0) return 0
  return Math.floor(cached * ((turns - 1) / turns) * 0.9)
}

export function prepareSessionBudget(
  core: HarnessCoreState,
  session: HarnessSession,
  run: HarnessRun,
  now: number,
  resumed: boolean,
  opts: { external?: boolean; prompt?: string } = {},
) {
  const activeSession = core.store.reallocateReturnedBudgetSlice(session.sessionId, now) ?? session
  const sessionSpec = core.store.executionSpec(activeSession)
  const specMaxCostUsd = sessionSpec?.budget?.maxCostUsd
  const latestRun = core.store.getRun(run.runId) ?? run
  const runCosts = computeRunCosts(core, latestRun)
  const selfEffectiveCost = sessionEffectiveCostUsd(activeSession)
  const otherSessionsCost = Math.max(0, runCosts.actualCostUsd - selfEffectiveCost)
  const runAllowedForSession = runCosts.budgetCeilingUsd !== null && runCosts.budgetCeilingUsd > 0
    ? Math.max(0, runCosts.budgetCeilingUsd - otherSessionsCost)
    : undefined
  const maxCostUsd = specMaxCostUsd !== undefined && specMaxCostUsd > 0
    ? (runAllowedForSession !== undefined ? Math.min(specMaxCostUsd, runAllowedForSession) : specMaxCostUsd)
    : runAllowedForSession
  const sliceSrc = core.store.getSessionBudgetSliceSource(activeSession.sessionId)
  const effectiveBudget = core.store.getEffectiveSessionBudgetTokens(activeSession.sessionId, activeSession)
  const childAllocated = core.store.getDirectParentSlicedChildrenBudget(activeSession.sessionId)
  const selfSavings = sessionCachedRepeatSavings(activeSession)
  const runSavings = core.store.listSessions({ runId: latestRun.runId }).reduce((acc, s) => acc + sessionCachedRepeatSavings(s), 0)
  const rawRunRem = (latestRun as { budgetTokensRemaining?: number }).budgetTokensRemaining
  const runRem = rawRunRem !== undefined && runSavings === 0
    ? rawRunRem
    : Math.max(0, latestRun.budgetTokens - Math.max(0, latestRun.usedTokens - runSavings))
  const effectiveUsedTokens = Math.max(0, activeSession.usedTokens - selfSavings)
  const effectiveSessionCap =
    activeSession.budgetTokens > 0
      ? sliceSrc === 'none'
        ? Math.min(effectiveBudget, effectiveUsedTokens + runRem)
        : Math.max(effectiveUsedTokens, effectiveBudget - childAllocated)
      : 0
  const tokenBudgetHit = enforcesTokenCap(sessionSpec, sliceSrc, opts.external)
    && activeSession.budgetTokens > 0 && effectiveUsedTokens >= effectiveSessionCap
  const costBudgetHit =
    (runCosts.budgetCeilingUsd !== null && runCosts.budgetExceeded)
    || (maxCostUsd !== undefined && maxCostUsd >= 0 && selfEffectiveCost >= maxCostUsd && (maxCostUsd === 0 || selfEffectiveCost > 0))
  if (tokenBudgetHit || costBudgetHit) {
    const note = limitNotice('budget_exceeded', 0, costBudgetHit)
    if (opts.prompt) core.store.appendTranscriptMessage(session.sessionId, { role: 'user', content: opts.prompt }, now)
    if (opts.prompt || activeSession.summary !== note) {
      core.store.appendTranscriptMessage(session.sessionId, { role: 'assistant', content: note }, now)
    }
    const blocked = core.store.updateSession(
      activeSession.sessionId,
      { state: 'blocked', blockedReason: 'budget_exceeded', summary: note },
      now,
    )!
    core.emitAndRecordEvent({
      runId: activeSession.runId,
      sessionId: activeSession.sessionId,
      kind: 'loop.finished',
      taintTags: blocked.taintTags,
      payload: {
        stoppedReason: 'budget_exceeded',
        resumed,
        replayedTools: [],
        interruptedTools: [],
        turns: 0,
        totalTokens: 0,
        chars: 0,
      },
      nowMs: now,
      canonicalSse: {
        event: 'session.state',
        payload: { state: 'blocked', blockedReason: 'budget_exceeded' },
      },
    })
    return { blocked }
  }

  return { activeSession, sessionSpec, specMaxCostUsd, maxCostUsd, effectiveSessionCap, effectiveUsedTokens }
}

export function startInternalLoopExecution(
  core: HarnessCoreState,
  mailbox: MailboxRouter,
  session: HarnessSession,
  run: HarnessRun,
  cfg: {
    mode: 'run' | 'resume'
    prompt: string
    systemPrompt: string
    maxTurns: number
    postToBoard: boolean
    timeoutMs?: number
    abortSignal?: AbortSignal
    onLoopEvent?: (event: unknown) => void | Promise<void>
  },
): HarnessSession {
  if (!core.modelPort) {
    throw new HarnessPolicyError(
      'invalid_state',
      'I1',
      `No runtime adapter or modelPort configured to launch session '${session.sessionId}' (runtime '${session.runtimeId}')`,
    )
  }

  const now = core.nowMs()
  const budget = prepareSessionBudget(core, session, run, now, cfg.mode === 'resume', { prompt: cfg.prompt })
  if (budget.blocked) return budget.blocked
  const { activeSession, sessionSpec, specMaxCostUsd, effectiveSessionCap, effectiveUsedTokens } = budget
  const remainingBudget =
    activeSession.budgetTokens > 0 ? Math.max(1, effectiveSessionCap - effectiveUsedTokens) : 0

  const { loopTools, allowedToolNames } = projectInternalLoopTools(core, activeSession, run, sessionSpec)
  const finishContract = getSessionFinishContract(core, session.sessionId)
  let finishSerializedOutput: string | undefined
  if (finishContract) {
    const finishTool = createFinishContractLoopTool({
      core,
      session: activeSession,
      contract: finishContract,
      onSatisfied: (_validated, serialized) => {
        finishSerializedOutput = serialized
      },
    })
    const existingIdx = loopTools.findIndex((t) => t.name === 'finish')
    if (existingIdx >= 0) loopTools.splice(existingIdx, 1, finishTool)
    else loopTools.push(finishTool)
    allowedToolNames.add('finish')
  }
  const effectiveModel = activeSession.desiredModel?.trim() || activeSession.model || core.modelPort.model
  const rawSystemPrompt = finishContract
    ? `${cfg.systemPrompt}\n\n${formatFinishContractSystemInstruction(finishContract)}`
    : cfg.systemPrompt
  const normalizedSystemPrompt = deduplicateStylePlaybookBlocks(rawSystemPrompt)

  const sessionModelPort = wrapSessionModelPort(core.modelPort, cfg.abortSignal)
  let lcm = core.lcmManagers.get(session.sessionId)
  if (!lcm) {
    lcm = new LcmContextManager({
      store: core.store,
      sessionId: session.sessionId,
      keepRecentMessages: 10,
      modelPort: wrapSessionModelPort(core.triageModel ?? core.modelPort, cfg.abortSignal),
      now: core.nowMs,
      onCompacted: (ev) => {
        if (core.closed) return
        try {
          core.emitAndRecordEvent({
            runId: session.runId,
            sessionId: session.sessionId,
            kind: 'lcm.compacted',
            taintTags: session.taintTags,
            payload: {
              nodeId: ev.node.nodeId,
              level: ev.level,
              startSeq: ev.node.startSeq,
              endSeq: ev.node.endSeq,
              rollupNodesCreated: ev.rollupNodesCreated,
            },
            nowMs: core.nowMs(),
          })
        } catch (err) {
          if (!isClosedSqliteError(err)) throw err
        }
      },
    })
    core.lcmManagers.set(session.sessionId, lcm)
  }

  let sessionApprovalBlocked = false
  const internalToolsUsed: string[] = []
  const internalSteps: string[] = []
  const internalFailedByTool = new Map<string, string>()
  const internalFailedCallsAndFixes: Array<{ tool?: string; error?: string; fix?: string }> = []

  const loop = new HarnessAgentLoop({
    sessionId: session.sessionId,
    runId: session.runId,
    model: effectiveModel,
    ...(sessionSpec?.effort ? { effort: sessionSpec.effort } : {}),
    systemPrompt: normalizedSystemPrompt,
    sensitivity: activeSession.maxSensitivity,
    modelPort: sessionModelPort,
    durableStore: core.store,
    lcm,
    initialCounters: {
      turns: activeSession.turns ?? 0,
      inputTokens: activeSession.inputTokens ?? 0,
      cachedInputTokens: activeSession.cachedInputTokens ?? 0,
      outputTokens: activeSession.outputTokens ?? 0,
      totalTokens: activeSession.usedTokens ?? 0,
      costUsd: activeSession.costUsd ?? 0,
    },
    tools: loopTools,
    maxTurns: cfg.maxTurns,
    budgetTokens: cfg.mode === 'resume' ? effectiveSessionCap : remainingBudget,
    ...(specMaxCostUsd !== undefined && specMaxCostUsd > 0 ? { budgetCostUsd: specMaxCostUsd } : {}),
    isExternalCostBudgetExceeded: () => {
      const liveRun = core.store.getRun(run.runId)
      if (!liveRun) return false
      const liveCosts = computeRunCosts(core, liveRun)
      return liveCosts.budgetCeilingUsd !== null && liveCosts.budgetExceeded
    },
    priorCostUsd: activeSession.costUsd ?? 0,
    timeoutMs: cfg.timeoutMs,
    nowMs: core.nowMs,
    onSafetyMetadataExtracted: (meta) => {
      if (meta.taintTags.length > 0 && !core.closed) {
        try {
          core.store.addSessionTaint(session.sessionId, meta.taintTags, core.nowMs())
        } catch (err) {
          if (!isClosedSqliteError(err)) throw err
        }
      }
    },
    beforeToolCall: createBeforeToolCallGuard({
      core,
      mailbox,
      session,
      run,
      allowedToolNames,
      onApprovalRequired: () => {
        sessionApprovalBlocked = true
        // Signal abort on active loop after returning block so remaining turn steps halt cleanly
        queueMicrotask(() => loop.abort())
      },
    }),
    ...(finishContract
      ? {
          onTurnCompleteCheck: ({ turn, maxTurns, hasToolResults }: { turn: number; maxTurns: number; hasToolResults: boolean }) => {
            if (finishContract.satisfied) {
              return {
                action: 'end' as const,
                finalText: finishSerializedOutput ?? JSON.stringify(finishContract.validatedOutput),
              }
            }
            if (!hasToolResults && finishContract.strict && finishContract.steerRemindersSent < 1 && turn < maxTurns) {
              finishContract.steerRemindersSent += 1
              return {
                action: 'steer' as const,
                prompt:
                  'Contract incomplete: you MUST call the `finish` tool with a JSON object matching the required outputSchema before concluding.',
              }
            }
            return undefined
          },
        }
      : {}),
    onEvent: (ev) => {
      if (cfg.onLoopEvent) {
        void cfg.onLoopEvent(ev)
      }
      if (core.closed) return
      try {
      const evNow = core.nowMs()
      const current = core.store.getSession(session.sessionId)
      if (!current) return
      if (ev.type === 'turn_start') {
        core.recordProgress(session.sessionId, `turn_start:${ev.turn}`)
        if (core.hookBus) {
          void core.hookBus.emit('onTurnStart', {
            owner: run.owner,
            runId: run.runId,
            sessionId: session.sessionId,
            turn: ev.turn,
          })
        }
      } else if (ev.type === 'text_delta' || ev.type === 'reasoning_delta') {
        core.emitTransientDelta(
          session.runId,
          session.sessionId,
          ev.type === 'reasoning_delta' ? 'reasoning' : 'text',
          ev.delta,
        )
      } else if (ev.type === 'tool_start') {
        internalToolsUsed.push(ev.toolName)
        internalSteps.push(ev.toolName)
        core.activeToolCalls.set(session.sessionId, evNow)
        core.recordProgress(session.sessionId, `tool:${ev.toolName}:${ev.toolCallId}`)
        core.emitAndRecordEvent({
          runId: session.runId,
          sessionId: session.sessionId,
          kind: 'loop.tool_start',
          taintTags: current.taintTags,
          payload: { toolName: ev.toolName, toolCallId: ev.toolCallId },
          nowMs: evNow,
          canonicalSse: {
            event: 'tool.start',
            payload: { toolName: ev.toolName, toolCallId: ev.toolCallId },
          },
        })
      } else if (ev.type === 'tool_end') {
        core.activeToolCalls.delete(session.sessionId)
        if (ev.isError) {
          const errStr =
            typeof ev.result === 'string'
              ? ev.result.slice(0, 300)
              : JSON.stringify(ev.result ?? 'tool_error').slice(0, 300)
          internalFailedByTool.set(ev.toolName, errStr)
        } else if (internalFailedByTool.has(ev.toolName)) {
          internalFailedCallsAndFixes.push({
            tool: ev.toolName,
            error: internalFailedByTool.get(ev.toolName)!,
            fix: `Retried ${ev.toolName} successfully`,
          })
          internalFailedByTool.delete(ev.toolName)
        }
        core.recordProgress(session.sessionId, `tool_end:${ev.toolName}:${ev.toolCallId}`)
        core.emitAndRecordEvent({
          runId: session.runId,
          sessionId: session.sessionId,
          kind: 'loop.tool_end',
          taintTags: current.taintTags,
          payload: { toolName: ev.toolName, toolCallId: ev.toolCallId, isError: ev.isError },
          nowMs: evNow,
          canonicalSse: {
            event: 'tool.end',
            payload: { toolName: ev.toolName, toolCallId: ev.toolCallId, isError: ev.isError },
          },
        })
        if (core.hookBus) {
          void core.hookBus.emit('afterToolCall', {
            toolName: ev.toolName,
            args: {},
            result: ev.result,
            error: ev.isError ? 'tool_error' : undefined,
            durationMs: ev.elapsedMs,
            owner: run.owner,
            sessionId: session.sessionId,
            runId: run.runId,
          })
        }
      } else if (ev.type === 'tool_replayed') {
        core.emitAndRecordEvent({
          runId: session.runId,
          sessionId: session.sessionId,
          kind: 'loop.tool_replayed',
          taintTags: current.taintTags,
          payload: { toolName: ev.toolName, toolCallId: ev.toolCallId },
          nowMs: evNow,
        })
      } else if (ev.type === 'tool_interrupted') {
        core.emitAndRecordEvent({
          runId: session.runId,
          sessionId: session.sessionId,
          kind: 'loop.tool_interrupted',
          taintTags: current.taintTags,
          payload: { toolName: ev.toolName, toolCallId: ev.toolCallId, replayPolicy: 'unsafe' },
          nowMs: evNow,
        })
      } else if (ev.type === 'turn_end') {
        const updatedSess = core.store.recordSessionTurnUsage(
          session.sessionId,
          {
            turnsDelta: 1,
            inputTokens: ev.usage.input,
            cachedInputTokens: ev.usage.cachedInput,
            outputTokens: ev.usage.output,
            totalTokens: ev.usage.total,
            ...(ev.usage.costUsd !== undefined ? { costUsd: ev.usage.costUsd } : {}),
          },
          evNow,
        )
        const nextUsed = updatedSess?.usedTokens ?? (current.usedTokens + ev.usage.total)
        core.recordProgress(session.sessionId, `turn_end:${ev.turn}:${nextUsed}`)
        if (core.hookBus) {
          void core.hookBus.emit('onTurnEnd', {
            owner: run.owner,
            runId: run.runId,
            sessionId: session.sessionId,
            turn: ev.turn,
            model: effectiveModel,
          })
        }
      }
      } catch (err) {
        if (!isClosedSqliteError(err)) throw err
      }
    },
  })

  core.loops.set(session.sessionId, loop)
  if (run.state !== 'running') {
    core.store.updateRunState(run.runId, 'running', { nowMs: now })
    core.emitSseEvent({
      event: 'run.state',
      runId: run.runId,
      sessionId: null,
      ts: now,
      payload: { state: 'running' },
    })
  }
  const running = core.store.updateSession(
    session.sessionId,
    {
      state: 'running',
      hasLiveExec: true,
      abortIntent: null,
      model: effectiveModel,
      appliedModel: effectiveModel,
      appliedEvidence: 'loop_start',
      blockedReason: null,
    },
    now,
  )!
  core.emitAndRecordEvent({
    runId: session.runId,
    sessionId: session.sessionId,
    kind: cfg.mode === 'resume' ? 'loop.resumed' : 'loop.launched',
    taintTags: running.taintTags,
    payload: { runtimeId: session.runtimeId, model: effectiveModel },
    nowMs: now,
    canonicalSse: {
      event: 'session.state',
      payload: { state: 'running', model: effectiveModel, hasLiveExec: true },
    },
  })

  const execPromise = (async () => {
    const retryOnceFromTranscript = async () =>
      core.store.loadTranscript(session.sessionId).length > 0
        ? loop.resume()
        : loop.run(cfg.prompt)

    try {
      let result
      try {
        result = cfg.mode === 'resume' ? await loop.resume() : await loop.run(cfg.prompt)
      } catch (firstErr) {
        const errMsg = firstErr instanceof Error ? firstErr.message : String(firstErr)
        const snap = core.store.getSession(session.sessionId) ?? session
        if (!shouldAutoRetryAssistantTurn({ core, session: snap, stoppedReason: 'error', errorMessage: errMsg })) {
          throw firstErr
        }
        const retryAt = core.nowMs()
        core.sessionRetryCounts.set(session.sessionId, (core.sessionRetryCounts.get(session.sessionId) ?? 0) + 1)
        core.emitAndRecordEvent({
          runId: session.runId,
          sessionId: session.sessionId,
          kind: 'session.retried',
          taintTags: snap.taintTags,
          payload: { attempt: 1, worktreePath: snap.worktreePath ?? snap.cwd, error: errMsg.slice(0, 300) },
          nowMs: retryAt,
        })
        result = await retryOnceFromTranscript()
      }
      if (
        (result.stoppedReason === 'error' || result.stoppedReason === 'timeout')
        && !sessionApprovalBlocked
      ) {
        const snap = core.store.getSession(session.sessionId) ?? session
        if (shouldAutoRetryAssistantTurn({ core, session: snap, stoppedReason: result.stoppedReason, errorMessage: result.errorMessage })) {
          const retryAt = core.nowMs()
          core.sessionRetryCounts.set(session.sessionId, (core.sessionRetryCounts.get(session.sessionId) ?? 0) + 1)
          core.emitAndRecordEvent({
            runId: session.runId,
            sessionId: session.sessionId,
            kind: 'session.retried',
            taintTags: snap.taintTags,
            payload: { attempt: 1, worktreePath: snap.worktreePath ?? snap.cwd, error: (result.errorMessage ?? result.stoppedReason).slice(0, 300) },
            nowMs: retryAt,
          })
          result = await retryOnceFromTranscript()
        }
      }
      core.flushDeltaBuffer(session.sessionId)
      const doneAt = core.nowMs()
      const current = core.store.getSession(session.sessionId)
      if (!current) return

      const isCostExceeded = Boolean(
        (specMaxCostUsd && (result.costUsd ?? 0) >= specMaxCostUsd)
        || (() => { const lr = core.store.getRun(run.runId); return lr ? computeRunCosts(core, lr).budgetExceeded : false })(),
      )
      const notice = !sessionApprovalBlocked && current.state !== 'stopped'
        ? limitNotice(result.stoppedReason, result.turns, isCostExceeded) : ''
      let nextState = current.state
      core.store.runInTransaction(() => {
        if (notice) core.store.appendTranscriptMessage(session.sessionId, { role: 'assistant', content: notice }, doneAt)
        if (sessionApprovalBlocked && current.state !== 'stopped') {
          core.store.updateSession(
            session.sessionId,
            {
              state: 'blocked',
              hasLiveExec: false,
              abortIntent: null,
              blockedReason: 'policy_approval_required',
            },
            doneAt,
          )
          nextState = 'blocked'
        } else if (result.stoppedReason === 'aborted') {
          const shouldStop =
            current.abortIntent === 'kill' ||
            current.abortIntent === 'stop_run' ||
            current.state === 'stopped'
          if (shouldStop) {
            core.store.updateSession(
              session.sessionId,
              {
                state: 'stopped',
                hasLiveExec: false,
                abortIntent: null,
                ...(current.blockedReason ? {} : result.errorMessage ? { blockedReason: result.errorMessage.slice(0, 400) } : {}),
                summary: current.summary ?? result.errorMessage?.slice(0, 400) ?? 'Aborted',
              },
              doneAt,
            )
            nextState = 'stopped'
          } else {
            core.store.updateSession(
              session.sessionId,
              {
                state: 'waiting',
                hasLiveExec: false,
                abortIntent: null,
                blockedReason: null,
                summary: result.text.trim().slice(0, 600) || current.summary,
              },
              doneAt,
            )
            nextState = 'waiting'
          }
        } else if (
          result.stoppedReason === 'error' ||
          result.stoppedReason === 'budget_exceeded' ||
          result.stoppedReason === 'timeout'
        ) {
          if (current.state !== 'stopped') {
            core.store.updateSession(
              session.sessionId,
              {
                state: 'blocked',
                hasLiveExec: false,
                abortIntent: null,
                blockedReason: (result.errorMessage ?? result.stoppedReason).slice(0, 400),
                summary: notice || result.text.trim().slice(0, 600) || current.summary,
              },
              doneAt,
            )
            nextState = 'blocked'
          }
        } else if (finishContract && finishContract.strict && !finishContract.satisfied && current.state !== 'stopped') {
          const unmetReason = finishContract.lastValidationError
            ? `finish_contract_unmet: ${finishContract.lastValidationError}`
            : 'finish_contract_unmet: session ended without calling finish(schema)'
          core.store.updateSession(
            session.sessionId,
            {
              state: 'blocked',
              hasLiveExec: false,
              abortIntent: null,
              blockedReason: unmetReason.slice(0, 400),
              summary: notice || result.text.trim().slice(0, 600) || current.summary,
            },
            doneAt,
          )
          nextState = 'blocked'
        } else if (current.state !== 'stopped') {
          const finalText = (finishSerializedOutput ?? result.text).trim()
          core.store.updateSession(
            session.sessionId,
            {
              state: 'waiting',
              hasLiveExec: false,
              abortIntent: null,
              blockedReason: null,
              summary: notice || finalText.slice(0, 600) || current.summary,
            },
            doneAt,
          )
          nextState = 'waiting'
        }
      })

      // Run HOST_FACTS verification & run-budget check BEFORE posting board result, child_completed wakeup, or trajectory!
      if (!sessionApprovalBlocked) {
        if (nextState === 'waiting' && result.stoppedReason === 'completed') {
          core.sessionRetryCounts.delete(session.sessionId)
          await core.onSessionTurnSettled?.(session.sessionId, (finishSerializedOutput ?? result.text).trim(), 'completed')
        } else if (result.stoppedReason === 'budget_exceeded') {
          await core.onSessionTurnSettled?.(session.sessionId, '', 'budget_exceeded')
        }
      }

      const updatedAfter = core.store.getSession(session.sessionId)
      const finalEffectiveState = updatedAfter?.state ?? nextState
      const finalText = (finishSerializedOutput ?? result.text).trim()

      if (
        !sessionApprovalBlocked
        && finalEffectiveState === 'waiting'
        && result.stoppedReason === 'completed'
        && cfg.postToBoard
        && finalText
      ) {
        mailbox.postBoard({
          runId: session.runId,
          fromSessionId: session.sessionId,
          topic: 'result',
          body: finalText.slice(0, 4_000),
          trustTag: 'agent_dreamed',
        })
      }

      if (
        !sessionApprovalBlocked
        && !(current.kind === 'helper' && result.stoppedReason === 'aborted')
        && current.parentSessionId
        && (finalEffectiveState === 'waiting' || finalEffectiveState === 'blocked')
      ) {
        mailbox.enqueueWakeup({
          targetSessionId: current.parentSessionId,
          sourceSessionId: session.sessionId,
          priority: finalEffectiveState === 'blocked' ? 8 : 3,
          kind: finalEffectiveState === 'blocked' ? 'child_blocked' : 'child_completed',
          payload: {
            childSessionId: session.sessionId,
            role: current.role,
            state: finalEffectiveState,
            blockedReason: updatedAfter?.blockedReason ?? null,
            summary: (updatedAfter?.summary ?? '').slice(0, 300),
          },
          dedupeKey: `child_${finalEffectiveState}:${session.sessionId}:${doneAt}`,
        })
      }

      core.emitAndRecordEvent({
        runId: session.runId,
        sessionId: session.sessionId,
        kind: 'loop.finished',
        taintTags: updatedAfter?.taintTags ?? current.taintTags,
        payload: {
          stoppedReason: sessionApprovalBlocked ? 'policy_approval_required' : result.stoppedReason,
          resumed: result.resumed,
          replayedTools: result.replayedTools,
          interruptedTools: result.interruptedTools,
          turns: result.turns,
          totalTokens: result.totalTokens,
          chars: result.text.length,
        },
        nowMs: doneAt,
        canonicalSse: {
          event: 'session.state',
          payload: {
            state: finalEffectiveState,
            blockedReason: updatedAfter?.blockedReason ?? null,
            hasLiveExec: false,
          },
        },
      })

      const trajectoryOutcome: 'success' | 'failed' | 'stopped' =
        sessionApprovalBlocked || finalEffectiveState === 'blocked'
          ? result.stoppedReason === 'budget_exceeded' || result.stoppedReason === 'timeout'
            ? 'stopped'
            : 'failed'
          : finalEffectiveState === 'stopped' || result.stoppedReason === 'aborted' || result.stoppedReason === 'timeout' || result.stoppedReason === 'budget_exceeded'
            ? 'stopped'
            : 'success'
      emitTrajectoryLearningSignal(core, {
        session,
        run,
        spec: sessionSpec,
        goal: cfg.prompt ?? updatedAfter?.summary ?? session.role,
        summaryText: updatedAfter?.summary ?? result.text ?? '',
        steps: internalSteps,
        toolsUsed: internalToolsUsed,
        stepCount: Math.max(internalSteps.length, result.turns),
        failedByTool: internalFailedByTool,
        failedCallsAndFixes: internalFailedCallsAndFixes,
        outcome: trajectoryOutcome,
      })

      if (!sessionApprovalBlocked && (finalEffectiveState === 'waiting' || finalEffectiveState === 'blocked')) {
        core.store.returnSessionUnusedBudget(session.sessionId, doneAt)
      }


      if (core.hookBus) {
        void core.hookBus.emit('onSessionEnd', {
          owner: run.owner,
          runId: session.runId,
          sessionId: session.sessionId,
          runtimeId: session.runtimeId,
          role: session.role,
          state: updatedAfter?.state ?? current.state,
          summary: updatedAfter?.summary ?? current.summary,
        })
      }
    } catch (error) {
      core.flushDeltaBuffer(session.sessionId)
      if (!isClosedSqliteError(error)) {
        const msg = error instanceof Error ? error.message : String(error)
        recordRunningSessionFailure(core, mailbox, session.sessionId, msg)
      }
    } finally {
      core.flushDeltaBuffer(session.sessionId)
      core.activeToolCalls.delete(session.sessionId)
      core.loops.delete(session.sessionId)
      core.executions.delete(session.sessionId)
      if (!core.closed) {
        try {
          const latestSess = core.store.getSession(session.sessionId)
          if (latestSess && (latestSess.state === 'stopped' || latestSess.state === 'blocked')) {
            core.store.returnSessionUnusedBudget(session.sessionId, core.nowMs())
          }
          core.onSessionSlotFreed?.()
          core.maybeTransitionRunToWaiting(session.runId)
        } catch (err) {
          if (!isClosedSqliteError(err)) throw err
        }
      }
    }
  })()

  core.executions.set(session.sessionId, execPromise)
  return running
}
