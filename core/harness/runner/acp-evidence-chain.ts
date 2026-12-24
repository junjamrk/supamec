import { evidenceId, evidenceTier, judgeEvidence, outcomeEvidenceSchema, type OutcomeEvidence, type Verdict } from '../../evidence/outcome.ts'
import { collectWorktreeEvidence } from '../coding-evidence.ts'
import { branchStartSha } from '../host-checks.ts'
import type { HarnessSession } from '../schema.ts'
import type { HarnessCoreState } from '../types.ts'

export interface AgentTurn {
  session: HarnessSession
  nativeSessionId: string | null
  /** The agent's own account of the turn; recorded only as a claim. */
  finalText: string
  stopReason: string | null
  /** Worktree HEAD when the turn started; absent when the session has no git worktree. */
  baseSha?: string
  toolCallIds: readonly string[]
  startedAt: number
}

export interface TurnEvidenceSummary {
  verdict: Verdict['state']
  diffIdentity: string | null
  commitSha: string | null
  testExitCode: number | null
  testCommand: string | null
}

/**
 * Records the evidence chain of one agent turn: run -> agent session -> tool calls -> owner
 * approvals -> diff identity -> commit SHA -> host test re-run. The agent's "done" is only a claim;
 * everything else is observed by the host.
 */
export async function recordAgentTurnEvidence(core: HarnessCoreState, turn: AgentTurn): Promise<TurnEvidenceSummary> {
  const { session } = turn
  const subject = `harness:${session.runId}/${session.sessionId}`
  const now = core.nowMs()
  const claim = turn.finalText.trim() || `turn ended: ${turn.stopReason ?? 'unknown'}`
  const evidence: OutcomeEvidence[] = [{
    kind: 'agent_claim',
    subject,
    observedAt: now,
    source: turn.nativeSessionId ? `acp:${turn.nativeSessionId}` : `session:${session.sessionId}`,
    claim: claim.slice(0, 2048),
  }]
  if (session.worktreePath && turn.baseSha) {
    core.codingExecutor.cleanWorkspace?.(session.worktreePath, core.store.getRun(session.runId)?.owner ?? '')
    evidence.push(...await collectWorktreeEvidence({
      worktreePath: session.worktreePath,
      baseSha: turn.baseSha,
      subject,
      commitMessage: `supamec: ${session.role} turn in ${session.runId}/${session.sessionId}`,
      testCommand: () => core.codingExecutor.testCommand?.(session.worktreePath!, branchStartSha(session.worktreePath!) ?? turn.baseSha!) ?? null,
      nowMs: core.nowMs,
      onUnusableCheck: check => core.emitAndRecordEvent({
        runId: session.runId, sessionId: session.sessionId, kind: 'evidence.check_unusable',
        payload: check, nowMs: core.nowMs(),
      }),
      onProbeError: (probe, error) => core.emitAndRecordEvent({
        runId: session.runId,
        sessionId: session.sessionId,
        kind: 'evidence.probe_failed',
        payload: { probe, message: error instanceof Error ? error.message : String(error) },
        nowMs: core.nowMs(),
      }),
    }))
  }

  const approvalIds = core.store.approvals.listForRun(session.runId)
    .filter((a) => a.sessionId === session.sessionId && a.createdAt >= turn.startedAt)
    .map((a) => a.approvalId)
  const chain = {
    runId: session.runId,
    sessionId: session.sessionId,
    nativeSessionId: turn.nativeSessionId,
    toolCallIds: turn.toolCallIds,
    approvalIds,
    stopReason: turn.stopReason,
  }
  const valid = evidence.filter((e) => outcomeEvidenceSchema.safeParse(e).success)
  for (const item of valid) {
    core.emitAndRecordEvent({
      runId: session.runId,
      sessionId: session.sessionId,
      kind: 'evidence.recorded',
      taintTags: session.taintTags,
      payload: { evidenceId: evidenceId(item), tier: evidenceTier(item), evidence: item, chain },
      nowMs: now,
    })
  }
  try {
    const owner = core.store.getRun(session.runId)?.owner
    if (owner) core.codingExecutor.onTurnEvidence?.({ runId: session.runId, sessionId: session.sessionId, owner }, valid)
  } catch (error) {
    core.emitAndRecordEvent({
      runId: session.runId, sessionId: session.sessionId, kind: 'evidence.probe_failed',
      payload: { probe: 'learning', message: error instanceof Error ? error.message : String(error) }, nowMs: core.nowMs(),
    })
  }
  const find = <K extends OutcomeEvidence['kind']>(kind: K) => valid.find((e): e is Extract<OutcomeEvidence, { kind: K }> => e.kind === kind)
  return {
    verdict: judgeEvidence(valid).state,
    diffIdentity: find('diff')?.diffIdentity ?? null,
    commitSha: find('commit')?.sha ?? null,
    testExitCode: find('test_run')?.exitCode ?? null,
    testCommand: find('test_run')?.command ?? null,
  }
}
