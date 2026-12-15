import {
  type ActionIntent,
  actionIntentSchema,
  formatRef,
  migratedWorktreePath,
  type OutboundGate,
  type OutboundIntentRecord,
  type Ref,
  type SandboxBinaryResolver,
} from '../../core/sdk/index.ts'
import { resolve } from 'node:path'
import { runIsolatedGit } from './worktree-manager.ts'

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

export interface SandboxTestResult {
  exitCode: number
  passed: boolean
  stdout: string
  stderr: string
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

export interface GitForgeWriteDraft {
  actionIntent: ActionIntent
  requiresApproval: true
  redLine: 'git_push_or_mr'
  snapshot: {
    worktreePath: string
    expectedHeadSha: string
    expectedBranch: string
  }
  outboundIntent?: OutboundIntentRecord
}

export type SyncSandboxCommandRunner = (
  command: string,
  args: readonly string[],
  opts: { cwd: string; env: Record<string, string | undefined>; timeoutMs?: number },
) => { exitCode: number | null; stdout: string; stderr: string; error?: Error }

export interface GitForgeProvider {
  readonly id: string
  readonly channel: 'github_pr' | 'codebase_mr'
  getPullRequest(repo: string, number: number): Promise<PullRequestSummary>
  getPullRequestDiff(repo: string, number: number): Promise<string>
  getCiLogs(repo: string, runId: string): Promise<CiLogResult>
  runSandboxTests(input: {
    cwd: string
    command: string
    args?: readonly string[]
    timeoutMs?: number
    readOnly?: boolean
    allowNetwork?: boolean
    commandRunner?: SyncSandboxCommandRunner
    binaryResolver?: SandboxBinaryResolver
  }): SandboxTestResult
  createPushIntent(input: {
    owner: string
    repo: string
    remote?: string
    branch: string
    worktreePath: string
    expectedHeadSha: string
    gate?: OutboundGate
    project?: string
    sourceRef?: string
  }): GitForgeWriteDraft
  createPullRequestIntent(input: {
    owner: string
    repo: string
    title: string
    body: string
    headBranch: string
    baseBranch: string
    worktreePath: string
    expectedHeadSha: string
    gate?: OutboundGate
    project?: string
    sourceRef?: string
  }): GitForgeWriteDraft
  createCommentIntent(input: {
    owner: string
    repo: string
    number: number
    body: string
    worktreePath: string
    expectedHeadSha: string
    expectedBranch?: string
    gate?: OutboundGate
    project?: string
    sourceRef?: string
  }): GitForgeWriteDraft
  createMergeIntent(input: {
    owner: string
    repo: string
    number: number
    method?: 'merge' | 'squash' | 'rebase'
    worktreePath: string
    expectedHeadSha: string
    expectedBranch?: string
    gate?: OutboundGate
    project?: string
    sourceRef?: string
  }): GitForgeWriteDraft
  executeApprovedWrite(input: {
    draft: GitForgeWriteDraft
    approved: boolean
    requireClean?: boolean
  }): Promise<{ ok: true; executed: true; receipt: string; verification: PushSnapshotVerification }>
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

export function buildWriteDraft(
  channel: 'github_pr' | 'codebase_mr',
  platform: string,
  params: {
    owner: string
    repo: string
    kind: string
    summaryText: string
    payload: Record<string, unknown>
    worktreePath: string
    expectedHeadSha: string
    expectedBranch: string
    gate?: OutboundGate
    project?: string
    sourceRef?: string
  },
): GitForgeWriteDraft {
  const resolvedWorktreePath = resolve(migratedWorktreePath(params.worktreePath))
  const actionIntent = actionIntentSchema.parse({
    channel,
    kind: params.kind,
    target: params.repo,
    payload: {
      ...params.payload,
      summary: params.summaryText,
      worktreePath: resolvedWorktreePath,
      headSha: params.expectedHeadSha,
      expectedHeadSha: params.expectedHeadSha,
      expectedBranch: params.expectedBranch,
    },
    redLines: ['git_push_or_mr'],
  })

  let outboundIntent: OutboundIntentRecord | undefined
  if (params.gate) {
    outboundIntent = params.gate.createDraft({
      owner: params.owner,
      initiatedBy: 'owner',
      project: params.project ?? 'coding',
      sourceRef: params.sourceRef ?? `forge:${params.repo}`,
      target: forgeTargetStream(platform, params.repo),
      knowledgeRevisions: [],
      audience: [],
      grantVersion: 'coding-r3-v1',
      actionKind: 'git_push_or_mr',
      sendChannel: channel,
      actionIntent,
      isChildSession: true,
      requestedSendMode: 'strict',
    })
  }

  return {
    actionIntent,
    requiresApproval: true,
    redLine: 'git_push_or_mr',
    snapshot: {
      worktreePath: resolve(migratedWorktreePath(params.worktreePath)),
      expectedHeadSha: params.expectedHeadSha,
      expectedBranch: params.expectedBranch,
    },
    ...(outboundIntent ? { outboundIntent } : {}),
  }
}

export function assertSafeForgeArg(value: string, label: string): string {
  const trimmed = value.trim()
  if (!trimmed || trimmed.startsWith('-') || /[\0\r\n]/u.test(trimmed)) {
    throw new Error(`Unsafe git forge ${label}: '${value}'`)
  }
  return trimmed
}
