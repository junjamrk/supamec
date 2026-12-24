import type { OutcomeEvidence } from '../evidence/outcome.ts'
import { createVerifierRegistry } from '../learning/verifiers.ts'
import { commitWorktree, diffWorktree } from '../workspace/worktree-manager.ts'
import { branchStartSha, isWorktreeDirty, runHostTests, type HostTestCommand, type HostTestResult } from './host-checks.ts'

export interface CodingTask {
  runId: string
  sessionId: string
  owner: string
  role: string
  prompt: string
}

/** Host hooks around coding agents that run in a session worktree. */
export interface CodingExecutorHooks {
  /** Runs before an agent session opens in the worktree, e.g. to compile a context pack into it. */
  prepareWorkspace?(worktreePath: string, task: CodingTask): Promise<void> | void
  /** Runs when the turn is over and before its change is recorded, to take the host's own files out again. */
  cleanWorkspace?(worktreePath: string, owner: string): void
  /** Host-owned test command for the worktree; `baseSha` is the revision the turn started from. */
  testCommand?(worktreePath: string, baseSha: string): HostTestCommand | null
  /** Receives the host-observed evidence of a finished agent turn, e.g. for the learning ledger. */
  onTurnEvidence?(task: Pick<CodingTask, 'runId' | 'sessionId' | 'owner'>, evidence: readonly OutcomeEvidence[]): void
}

/**
 * Turns the worktree into machine evidence: commits whatever the turn left uncommitted, records the
 * diff from the turn's base, and re-runs the host test command against the committed tree.
 */
export async function collectWorktreeEvidence(input: {
  worktreePath: string
  baseSha: string
  subject: string
  commitMessage: string
  /** Resolved after the commit, so it sees exactly the tree it tests. */
  testCommand: () => HostTestCommand | null
  nowMs: () => number
  onProbeError?: (probe: string, error: unknown) => void
  /** The repository's command ran but proves nothing about the change. No test evidence is recorded. */
  onUnusableCheck?: (check: Extract<HostTestResult, { kind: 'unusable' }>) => void
}): Promise<OutcomeEvidence[]> {
  const { worktreePath, baseSha, testCommand } = input
  const diffFromBase = () => diffWorktree(worktreePath, { baseSha })
  const registry = createVerifierRegistry({
    nowMs: input.nowMs,
    ...(input.onProbeError ? { onProbeError: input.onProbeError } : {}),
    probes: {
      async commit() {
        if (isWorktreeDirty(worktreePath)) commitWorktree({ worktreePath, message: input.commitMessage })
        const diff = diffFromBase()
        if (diff.headSha === baseSha) return null
        return { sha: diff.headSha, branch: diff.branch, diffIdentity: diff.diffIdentity }
      },
      async diff() {
        const diff = diffFromBase()
        return diff.files.length ? { diffIdentity: diff.diffIdentity, files: diff.files.map((f) => f.path) } : null
      },
      async rerunTests() {
        const test = testCommand()
        const result = test && await runHostTests(worktreePath, test, branchStartSha(worktreePath) ?? baseSha)
        if (result?.kind === 'unusable') input.onUnusableCheck?.(result)
        return result?.kind === 'ran' ? result : null
      },
    },
  })
  return registry.verify({ kind: 'code_change', subject: input.subject, reference: worktreePath, workDir: worktreePath })
}
