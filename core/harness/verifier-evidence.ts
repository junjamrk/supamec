import {
  evidenceId,
  evidenceTier,
  judgeEvidence,
  outcomeEvidenceSchema,
  type OutcomeEvidence,
  type Verdict,
} from '../evidence/outcome.ts'
import { diffWorktree, type WorktreeDiffResult } from '../workspace/worktree-manager.ts'
import { isWorktreeDirty, runHostTests } from './coding-evidence.ts'
import type { HarnessCoreState } from './types.ts'

const DIFF_EXCERPT_CHARS = 4_000
const MAX_LISTED_FILES = 40

type TestRun = Extract<OutcomeEvidence, { kind: 'test_run' }>

export interface ChildWorkReview {
  /** Prompt section with the host-observed changes and test results of the run's worktrees. */
  promptSection: string
  evidence: OutcomeEvidence[]
  refs: string[]
  /** Verdict over the machine evidence, or null when no child changed a worktree. */
  verdict: Verdict['state'] | null
}

/** Host test runs already recorded for a run, keyed by the commit they ran against. */
function recordedTestRuns(core: HarnessCoreState, runId: string): Map<string, TestRun> {
  const bySha = new Map<string, TestRun>()
  for (const event of core.store.listEvents(runId, { kind: 'evidence.recorded' })) {
    const parsed = outcomeEvidenceSchema.safeParse((event.payload as { evidence?: unknown } | null)?.evidence)
    if (parsed.success && parsed.data.kind === 'test_run' && parsed.data.sha) bySha.set(parsed.data.sha, parsed.data)
  }
  return bySha
}

/**
 * Gathers what the run's child sessions actually changed, straight from their worktrees, and the
 * host's own test results for each change (re-running them when none was recorded for that commit).
 */
export async function reviewChildWork(
  core: HarnessCoreState,
  runId: string,
  excludeSessionIds: readonly string[] = [],
): Promise<ChildWorkReview> {
  const recorded = recordedTestRuns(core, runId)
  const evidence: OutcomeEvidence[] = []
  const lines: string[] = []
  for (const session of core.store.listSessions({ runId })) {
    const worktreePath = session.worktreePath
    if (!worktreePath || excludeSessionIds.includes(session.sessionId)) continue
    let diff: WorktreeDiffResult
    let dirty: boolean
    try {
      diff = diffWorktree(worktreePath)
      dirty = isWorktreeDirty(worktreePath)
    } catch {
      continue
    }
    if (diff.files.length === 0) continue
    const subject = `harness:${runId}/${session.sessionId}`
    const now = core.nowMs()
    const found: OutcomeEvidence[] = [{
      kind: 'diff', subject, observedAt: now, source: `diff:${diff.diffIdentity}`,
      diffIdentity: diff.diffIdentity, files: diff.files.map((f) => f.path),
    }]
    if (diff.headSha !== diff.baseSha) {
      found.push({
        kind: 'commit', subject, observedAt: now, source: `commit:${diff.headSha}`, sha: diff.headSha,
        ...(diff.branch && diff.branch !== 'HEAD' ? { branch: diff.branch } : {}),
        ...(dirty ? {} : { diffIdentity: diff.diffIdentity }),
      })
    }
    let test: TestRun | undefined = dirty ? undefined : recorded.get(diff.headSha)
    if (!test) {
      const command = core.codingExecutor.testCommand?.(worktreePath, diff.baseSha)
      if (command) {
        const res = await runHostTests(worktreePath, command)
        test = {
          kind: 'test_run', subject, observedAt: core.nowMs(), source: `test:${res.command}${res.sha ? `@${res.sha}` : ''}`,
          command: res.command, exitCode: res.exitCode, rerunByHost: true, ...(res.sha ? { sha: res.sha } : {}),
        }
        core.emitAndRecordEvent({
          runId, sessionId: session.sessionId, kind: 'evidence.recorded', taintTags: session.taintTags,
          payload: { evidenceId: evidenceId(test), tier: evidenceTier(test), evidence: test, chain: { runId, sessionId: session.sessionId } },
          nowMs: test.observedAt,
        })
      }
    }
    if (test) found.push(test)
    evidence.push(...found)

    const files = diff.files.slice(0, MAX_LISTED_FILES).map((f) => `${f.status} ${f.path} (+${f.additions}/-${f.deletions})`)
    lines.push(
      `- session ${session.sessionId} (${session.role}), worktree ${worktreePath}`,
      `  HEAD ${diff.headSha.slice(0, 12)}${dirty ? ' + uncommitted changes' : ''} vs base ${diff.baseSha.slice(0, 12)}, diff ${diff.diffIdentity.slice(0, 16)}`,
      `  files: ${files.join('; ')}${diff.files.length > MAX_LISTED_FILES ? `; ... ${diff.files.length - MAX_LISTED_FILES} more` : ''}`,
      test ? `  host test re-run \`${test.command}\`${test.sha ? ` @${test.sha.slice(0, 12)}` : ''}: exit ${test.exitCode}` : '  host test re-run: no host test command for this repository',
      '  diff excerpt:',
      diff.unifiedDiff.slice(0, DIFF_EXCERPT_CHARS),
    )
  }
  if (evidence.length === 0) return { promptSection: '', evidence, refs: [], verdict: null }
  return {
    promptSection: [
      'Host-observed child work (machine evidence gathered by the host; the generator\'s own claims are not evidence):',
      ...lines,
    ].join('\n'),
    evidence,
    refs: evidence.map((e) => e.source),
    verdict: judgeEvidence(evidence).state,
  }
}
