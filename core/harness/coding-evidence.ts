import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { OutcomeEvidence } from '../evidence/outcome.ts'
import { createVerifierRegistry } from '../learning/verifiers.ts'
import { runSandboxedCommand } from '../runtime/sandbox.ts'
import { commitWorktree, diffWorktree, runIsolatedGit } from '../workspace/worktree-manager.ts'

export interface CodingTask {
  runId: string
  sessionId: string
  owner: string
  role: string
  prompt: string
}

export interface HostTestCommand {
  command: string
  args: readonly string[]
}

/** Host hooks around coding agents that run in a session worktree. */
export interface CodingExecutorHooks {
  /** Runs before an agent session opens in the worktree, e.g. to compile a context pack into it. */
  prepareWorkspace?(worktreePath: string, task: CodingTask): Promise<void> | void
  /** Host-owned test command for the worktree; `baseSha` is the revision the turn started from. */
  testCommand?(worktreePath: string, baseSha: string): HostTestCommand | null
  /** Receives the host-observed evidence of a finished agent turn, e.g. for the learning ledger. */
  onTurnEvidence?(task: Pick<CodingTask, 'runId' | 'sessionId' | 'owner'>, evidence: readonly OutcomeEvidence[]): void
}

const HOST_TEST_TIMEOUT_MS = 600_000

export function worktreeHead(worktreePath: string): string | undefined {
  try {
    return runIsolatedGit(worktreePath, ['rev-parse', 'HEAD']).trim() || undefined
  } catch {
    return undefined
  }
}

function packageTestScript(worktreePath: string, revision: string): string | null {
  try {
    const raw = runIsolatedGit(worktreePath, ['show', `${revision}:package.json`])
    const script = (JSON.parse(raw) as { scripts?: { test?: unknown } }).scripts?.test
    return typeof script === 'string' && script.trim() ? script.trim() : null
  } catch {
    return null
  }
}

/**
 * `npm test`, but only when the turn left the base revision's test script untouched: a test
 * definition the agent rewrote is not the host's test anymore.
 */
export function packageTestCommand(worktreePath: string, baseSha: string): HostTestCommand | null {
  const base = packageTestScript(worktreePath, baseSha)
  if (!base || packageTestScript(worktreePath, 'HEAD') !== base) return null
  const siblingNpm = join(dirname(process.execPath), 'npm')
  return { command: existsSync(siblingNpm) ? siblingNpm : 'npm', args: ['test'] }
}

export function isWorktreeDirty(worktreePath: string): boolean {
  return runIsolatedGit(worktreePath, ['status', '--porcelain']).trim().length > 0
}

/** Runs the host test command in the worktree, sandboxed and offline; `sha` only when the tree is clean. */
export async function runHostTests(
  worktreePath: string,
  test: HostTestCommand,
): Promise<{ command: string; exitCode: number; sha?: string }> {
  const res = await runSandboxedCommand({
    cwd: worktreePath,
    command: test.command,
    args: test.args,
    timeoutMs: HOST_TEST_TIMEOUT_MS,
    writableRoots: [worktreePath],
    allowNetwork: false,
    runtimeId: 'host-test-rerun',
  })
  const sha = isWorktreeDirty(worktreePath) ? undefined : worktreeHead(worktreePath)
  return { command: [test.command, ...test.args].join(' '), exitCode: res.exitCode ?? -1, ...(sha ? { sha } : {}) }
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
        return test ? runHostTests(worktreePath, test) : null
      },
    },
  })
  return registry.verify({ kind: 'code_change', subject: input.subject, reference: worktreePath, workDir: worktreePath })
}
