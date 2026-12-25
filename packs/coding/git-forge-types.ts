import {
  type ActionIntent,
  formatRef,
  migratedWorktreePath,
  type Ref,
} from '../../core/sdk/index.ts'
import { resolve } from 'node:path'
import { runIsolatedGit } from '../../core/sdk/worktrees.ts'

export interface PullRequestSummary {
  id: string
  number: number
  repo: string
  title: string
  state: 'open' | 'closed' | 'merged'
  headBranch: string
  baseBranch: string
  headSha?: string
  url?: string
}

export interface CiLogResult {
  runId: string
  status: string
  conclusion?: string
  logs: string
}

export interface PushSnapshotVerification {
  ok: boolean
  worktreePath: string
  expectedHeadSha: string
  currentHeadSha: string
  expectedBranch?: string
  currentBranch: string
  isDirty: boolean
  dirtyFiles: string[]
  reason?: 'head_sha_drifted' | 'branch_drifted' | 'dirty_worktree' | 'git_error'
  detail?: string
}

export function verifyPushSnapshot(input: {
  worktreePath: string
  expectedHeadSha: string
  expectedBranch?: string
  requireClean?: boolean
}): PushSnapshotVerification {
  const worktreePath = resolve(migratedWorktreePath(input.worktreePath))
  let currentHeadSha = ''
  let currentBranch = ''
  let dirtyFiles: string[] = []

  try {
    currentHeadSha = runIsolatedGit(worktreePath, ['rev-parse', 'HEAD']).trim()
    currentBranch = runIsolatedGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()
    const porcelain = runIsolatedGit(worktreePath, ['status', '--porcelain=v1'])
    dirtyFiles = porcelain
      .split(/\r?\n/u)
      .map(l => l.trimEnd())
      .filter(Boolean)
  } catch (err) {
    return {
      ok: false,
      worktreePath,
      expectedHeadSha: input.expectedHeadSha,
      currentHeadSha,
      ...(input.expectedBranch ? { expectedBranch: input.expectedBranch } : {}),
      currentBranch,
      isDirty: false,
      dirtyFiles: [],
      reason: 'git_error',
      detail: err instanceof Error ? err.message : String(err),
    }
  }

  const isDirty = dirtyFiles.length > 0
  if (currentHeadSha !== input.expectedHeadSha) {
    return {
      ok: false,
      worktreePath,
      expectedHeadSha: input.expectedHeadSha,
      currentHeadSha,
      ...(input.expectedBranch ? { expectedBranch: input.expectedBranch } : {}),
      currentBranch,
      isDirty,
      dirtyFiles,
      reason: 'head_sha_drifted',
      detail: `HEAD drifted: expected ${input.expectedHeadSha}, got ${currentHeadSha}`,
    }
  }
  if (input.expectedBranch !== undefined && currentBranch !== input.expectedBranch) {
    return {
      ok: false,
      worktreePath,
      expectedHeadSha: input.expectedHeadSha,
      currentHeadSha,
      expectedBranch: input.expectedBranch,
      currentBranch,
      isDirty,
      dirtyFiles,
      reason: 'branch_drifted',
      detail: `Branch drifted: expected '${input.expectedBranch}', got '${currentBranch}'`,
    }
  }
  if (input.requireClean && isDirty) {
    return {
      ok: false,
      worktreePath,
      expectedHeadSha: input.expectedHeadSha,
      currentHeadSha,
      ...(input.expectedBranch ? { expectedBranch: input.expectedBranch } : {}),
      currentBranch,
      isDirty,
      dirtyFiles,
      reason: 'dirty_worktree',
      detail: `Worktree has ${dirtyFiles.length} uncommitted file(s)`,
    }
  }

  return {
    ok: true,
    worktreePath,
    expectedHeadSha: input.expectedHeadSha,
    currentHeadSha,
    ...(input.expectedBranch ? { expectedBranch: input.expectedBranch } : {}),
    currentBranch,
    isDirty,
    dirtyFiles,
  }
}

export interface GitForgeTransport {
  getPullRequest(repo: string, number: number): Promise<PullRequestSummary>
  getPullRequestDiff(repo: string, number: number): Promise<string>
  getCiLogs(repo: string, runId: string): Promise<CiLogResult>
  executeWrite?(intent: ActionIntent): Promise<{ receipt: string }>
}

export function forgeTargetStream(platform: string, repo: string): Ref {
  return formatRef({
    platform,
    tenant: 'forge',
    kind: 'entity',
    nativeId: repo,
  })
}

export function assertSafeForgeArg(value: string, label: string): string {
  const trimmed = value.trim()
  if (!trimmed || trimmed.startsWith('-') || /[\0\r\n]/u.test(trimmed)) {
    throw new Error(`Unsafe git forge ${label}: '${value}'`)
  }
  return trimmed
}
