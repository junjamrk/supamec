import { resolve } from 'node:path'
import {
  evidenceId,
  evidenceTier,
  judgeEvidence,
  outcomeEvidenceSchema,
  type OutcomeEvidence,
  type Verdict,
} from '../evidence/outcome.ts'
import { diffWorktree, type WorktreeDiffResult } from '../workspace/worktree-manager.ts'
import { branchStartSha, isWorktreeDirty, runHostTests, type HostTestResult } from './host-checks.ts'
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
  /** Why a repository's own check proved nothing, when it has one. */
  unusableCheck?: string
}

function listAllRunEvents(core: HarnessCoreState, runId: string, kind?: string) {
  const out: ReturnType<HarnessCoreState['store']['listEvents']> = []
  let afterSeq = 0
  for (;;) {
    const page = core.store.listEvents(runId, { ...(kind ? { kind } : {}), afterSeq, limit: 500 })
    if (page.length === 0) break
    out.push(...page)
    afterSeq = page[page.length - 1]!.seq
    if (page.length < 500) break
  }
  return out
}

/** Host test runs already recorded for a run, keyed by the commit they ran against. */
function recordedTestRuns(core: HarnessCoreState, runId: string): Map<string, TestRun> {
  const bySha = new Map<string, TestRun>()
  for (const event of listAllRunEvents(core, runId, 'evidence.recorded')) {
    const parsed = outcomeEvidenceSchema.safeParse((event.payload as { evidence?: unknown } | null)?.evidence)
    if (parsed.success && parsed.data.kind === 'test_run' && parsed.data.sha) bySha.set(parsed.data.sha, parsed.data)
  }
  return bySha
}

/** Checks already found to prove nothing, keyed by the commit they ran against. */
function recordedUnusableChecks(core: HarnessCoreState, runId: string): Map<string, HostTestResult> {
  const bySha = new Map<string, HostTestResult>()
  for (const event of listAllRunEvents(core, runId, 'evidence.check_unusable')) {
    const check = event.payload as HostTestResult
    if (check.sha) bySha.set(check.sha, check)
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
  const unusable = recordedUnusableChecks(core, runId)
  let unusableCheck: string | undefined
  const sessionEvents = listAllRunEvents(core, runId, 'evidence.recorded')
  const evidence: OutcomeEvidence[] = []
  const lines: string[] = []
  const hostRepoCwd = process.env.NODE_TEST_CONTEXT !== undefined ? resolve(process.cwd()) : null
  for (const session of core.store.listSessions({ runId })) {
    if (excludeSessionIds.includes(session.sessionId)) continue
    const isDefaultHostInheritInTest =
      !session.worktreePath
      && session.workspaceMode === 'inherit'
      && Boolean(session.cwd)
      && hostRepoCwd !== null
      && resolve(session.cwd!) === hostRepoCwd
    const workspacePath = session.worktreePath
      ?? (!isDefaultHostInheritInTest && session.workspaceMode === 'inherit' && session.cwd ? session.cwd : null)
    if (!workspacePath) {
      const directSessionEvidence: OutcomeEvidence[] = []
      for (const ev of sessionEvents) {
        if (ev.sessionId !== session.sessionId || ev.kind !== 'evidence.recorded') continue
        const parsed = outcomeEvidenceSchema.safeParse((ev.payload as { evidence?: unknown } | null)?.evidence)
        if (parsed.success) directSessionEvidence.push(parsed.data)
      }
      if (directSessionEvidence.length > 0) {
        evidence.push(...directSessionEvidence)
        lines.push(
          `- session ${session.sessionId} (${session.role}), inherit workspace ${session.cwd ?? 'host'}: ${directSessionEvidence.length} recorded host evidence receipt(s)`,
        )
      }
      continue
    }
    const subject = `harness:${runId}/${session.sessionId}`
    const now = core.nowMs()
    let diff: WorktreeDiffResult | null = null
    let dirty = false
    try {
      const startSha = session.worktreePath ? branchStartSha(session.worktreePath) : undefined
      diff = diffWorktree(workspacePath, startSha ? { baseSha: startSha } : {})
      dirty = isWorktreeDirty(workspacePath)
    } catch {
      diff = null
    }

    if (!diff || diff.files.length === 0) {
      const directSessionEvidence: OutcomeEvidence[] = []
      for (const ev of sessionEvents) {
        if (ev.sessionId !== session.sessionId || ev.kind !== 'evidence.recorded') continue
        const parsed = outcomeEvidenceSchema.safeParse((ev.payload as { evidence?: unknown } | null)?.evidence)
        if (parsed.success) directSessionEvidence.push(parsed.data)
      }
      if (directSessionEvidence.length > 0) {
        evidence.push(...directSessionEvidence)
        lines.push(
          `- session ${session.sessionId} (${session.role}), inherit workspace ${workspacePath}: ${directSessionEvidence.length} recorded host evidence receipt(s)`,
        )
      }
      continue
    }

    const worktreePath = workspacePath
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
    let checkNote = 'no host test command for this repository'
    if (!test) {
      const command = core.codingExecutor.testCommand?.(worktreePath, diff.baseSha)
      const known = dirty ? undefined : unusable.get(diff.headSha)
      const res = command ? known ?? await runHostTests(worktreePath, command, diff.baseSha) : undefined
      if (res?.kind === 'unusable') {
        unusableCheck = `${res.command}: ${res.reason}`
        checkNote = `not usable (${unusableCheck})`
        if (!known) {
          core.emitAndRecordEvent({
            runId, sessionId: session.sessionId, kind: 'evidence.check_unusable', payload: res, nowMs: core.nowMs(),
          })
        }
      } else if (res) {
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
      `- session ${session.sessionId} (${session.role}), workspace ${worktreePath} (${session.worktreePath ? 'worktree' : 'inherit'})`,
      `  HEAD ${diff.headSha.slice(0, 12)}${dirty ? ' + uncommitted changes' : ''} vs base ${diff.baseSha.slice(0, 12)}, diff ${diff.diffIdentity.slice(0, 16)}`,
      `  files: ${files.join('; ')}${diff.files.length > MAX_LISTED_FILES ? `; ... ${diff.files.length - MAX_LISTED_FILES} more` : ''}`,
      test ? `  host test re-run \`${test.command}\`${test.sha ? ` @${test.sha.slice(0, 12)}` : ''}: exit ${test.exitCode}` : `  host test re-run: ${checkNote}`,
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
    ...(unusableCheck ? { unusableCheck } : {}),
  }
}
