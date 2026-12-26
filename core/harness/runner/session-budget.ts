import { limitNotice } from '../turn-limits.ts'
import { computeRunCosts } from '../run-controls.ts'
import type { HarnessRun, HarnessSession } from '../schema.ts'
import type { HarnessCoreState } from '../types.ts'
import { enforcesTokenCap } from './shared.ts'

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
  prompt?: string,
) {
  const activeSession = core.store.reallocateReturnedBudgetSlice(session.sessionId, now) ?? session
  const sessionSpec = core.store.executionSpec(activeSession)
  const specMaxCostUsd = sessionSpec?.budget?.maxCostUsd
  const latestRun = core.store.getRun(run.runId) ?? run
  const runCosts = computeRunCosts(core, latestRun)
  const otherSessionsCost = Math.max(0, (runCosts.actualCostUsd ?? 0) - (activeSession.costUsd ?? 0))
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
  const tokenBudgetHit = enforcesTokenCap(sessionSpec, sliceSrc)
    && activeSession.budgetTokens > 0 && effectiveUsedTokens >= effectiveSessionCap
  const costBudgetHit =
    (runCosts.budgetCeilingUsd !== null && runCosts.budgetExceeded)
    || (maxCostUsd !== undefined && (maxCostUsd === 0 || (activeSession.costUsd ?? 0) >= maxCostUsd))
  if (tokenBudgetHit || costBudgetHit) {
    const note = limitNotice('budget_exceeded', 0, costBudgetHit)
    if (prompt) core.store.appendTranscriptMessage(session.sessionId, { role: 'user', content: prompt }, now)
    if (prompt || activeSession.summary !== note) {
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
        resumed: false,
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

  return { activeSession }
}
