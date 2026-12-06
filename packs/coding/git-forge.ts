import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { actionIntentSchema, formatRef, type ActionIntent, type Ref } from '../../core/domain.ts'
import type { OutboundGate } from '../../core/outbound/gate.ts'
import { OutboundError, type OutboundIntentRecord } from '../../core/outbound/intents.ts'
import { sanitizeChildEnv } from '../../core/runtime/sandbox.ts'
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
  const worktreePath = resolve(input.worktreePath)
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

export interface GitForgeProvider {
  readonly id: string
  readonly channel: 'github_pr' | 'codebase_mr'
  getPullRequest(repo: string, number: number): Promise<PullRequestSummary>
  getPullRequestDiff(repo: string, number: number): Promise<string>
  getCiLogs(repo: string, runId: string): Promise<CiLogResult>
  runSandboxTests(input: { cwd: string; command: string; args?: readonly string[]; timeoutMs?: number }): SandboxTestResult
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

function forgeTargetStream(platform: string, repo: string): Ref {
  return formatRef({
    platform,
    tenant: 'forge',
    kind: 'conversation',
    nativeId: repo,
  })
}

function buildWriteDraft(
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
  const actionIntent = actionIntentSchema.parse({
    channel,
    kind: params.kind,
    target: params.repo,
    payload: {
      ...params.payload,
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
      targetKind: 'topic',
      op: { kind: 'send', text: params.summaryText },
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
      worktreePath: resolve(params.worktreePath),
      expectedHeadSha: params.expectedHeadSha,
      expectedBranch: params.expectedBranch,
    },
    ...(outboundIntent ? { outboundIntent } : {}),
  }
}

function runCommandInSanitizedSandbox(input: {
  cwd: string
  command: string
  args?: readonly string[]
  timeoutMs?: number
}): SandboxTestResult {
  const cwd = resolve(input.cwd)
  if (!existsSync(cwd)) {
    throw new Error(`Sandbox test cwd does not exist: ${cwd}`)
  }
  const env = sanitizeChildEnv({
    baseEnv: process.env,
    runtimeId: 'coding-test-runner',
    tier: 'seatbelt_rw',
  })
  const res = spawnSync(input.command, input.args ? [...input.args] : [], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: input.timeoutMs ?? 60_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const exitCode = res.status ?? (res.error ? 1 : 0)
  return {
    exitCode,
    passed: exitCode === 0 && !res.error,
    stdout: res.stdout ?? '',
    stderr: res.error ? `${res.stderr ?? ''}\n${res.error.message}`.trim() : (res.stderr ?? ''),
  }
}

export class BaseGitForgeProvider implements GitForgeProvider {
  readonly id: string
  readonly channel: 'github_pr' | 'codebase_mr'
  private readonly platform: string
  private readonly transport: GitForgeTransport

  constructor(opts: {
    id: string
    channel: 'github_pr' | 'codebase_mr'
    platform: string
    transport: GitForgeTransport
  }) {
    this.id = opts.id
    this.channel = opts.channel
    this.platform = opts.platform
    this.transport = opts.transport
  }

  getPullRequest(repo: string, number: number): Promise<PullRequestSummary> {
    return this.transport.getPullRequest(repo, number)
  }

  getPullRequestDiff(repo: string, number: number): Promise<string> {
    return this.transport.getPullRequestDiff(repo, number)
  }

  getCiLogs(repo: string, runId: string): Promise<CiLogResult> {
    return this.transport.getCiLogs(repo, runId)
  }

  runSandboxTests(input: { cwd: string; command: string; args?: readonly string[]; timeoutMs?: number }): SandboxTestResult {
    return runCommandInSanitizedSandbox(input)
  }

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
  }): GitForgeWriteDraft {
    return buildWriteDraft(this.channel, this.platform, {
      owner: input.owner,
      repo: input.repo,
      kind: 'git_push',
      summaryText: `[R3] git push ${input.repo} ${input.branch} @ ${input.expectedHeadSha.slice(0, 8)}`,
      payload: {
        remote: input.remote ?? 'origin',
        branch: input.branch,
      },
      worktreePath: input.worktreePath,
      expectedHeadSha: input.expectedHeadSha,
      expectedBranch: input.branch,
      gate: input.gate,
      project: input.project,
      sourceRef: input.sourceRef,
    })
  }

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
  }): GitForgeWriteDraft {
    return buildWriteDraft(this.channel, this.platform, {
      owner: input.owner,
      repo: input.repo,
      kind: this.channel === 'github_pr' ? 'open_pr' : 'open_mr',
      summaryText: `[R3] open PR/MR on ${input.repo}: ${input.title} (${input.headBranch} -> ${input.baseBranch})`,
      payload: {
        title: input.title,
        body: input.body,
        headBranch: input.headBranch,
        baseBranch: input.baseBranch,
      },
      worktreePath: input.worktreePath,
      expectedHeadSha: input.expectedHeadSha,
      expectedBranch: input.headBranch,
      gate: input.gate,
      project: input.project,
      sourceRef: input.sourceRef,
    })
  }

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
  }): GitForgeWriteDraft {
    return buildWriteDraft(this.channel, this.platform, {
      owner: input.owner,
      repo: input.repo,
      kind: 'pr_comment',
      summaryText: `[R3] comment on ${input.repo}#${input.number}: ${input.body.slice(0, 120)}`,
      payload: {
        number: input.number,
        body: input.body,
      },
      worktreePath: input.worktreePath,
      expectedHeadSha: input.expectedHeadSha,
      expectedBranch: input.expectedBranch ?? 'HEAD',
      gate: input.gate,
      project: input.project,
      sourceRef: input.sourceRef,
    })
  }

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
  }): GitForgeWriteDraft {
    return buildWriteDraft(this.channel, this.platform, {
      owner: input.owner,
      repo: input.repo,
      kind: 'pr_merge',
      summaryText: `[R3] merge ${input.repo}#${input.number} (${input.method ?? 'squash'})`,
      payload: {
        number: input.number,
        method: input.method ?? 'squash',
      },
      worktreePath: input.worktreePath,
      expectedHeadSha: input.expectedHeadSha,
      expectedBranch: input.expectedBranch ?? 'HEAD',
      gate: input.gate,
      project: input.project,
      sourceRef: input.sourceRef,
    })
  }

  async executeApprovedWrite(input: {
    draft: GitForgeWriteDraft
    approved: boolean
    requireClean?: boolean
  }): Promise<{ ok: true; executed: true; receipt: string; verification: PushSnapshotVerification }> {
    if (!input.approved) {
      throw new OutboundError(403, 'p1_manual_only', 'R3 hard redline: git_push_or_mr requires explicit owner approval')
    }
    if (!input.draft.actionIntent.redLines.includes('git_push_or_mr')) {
      throw new OutboundError(403, 'p1_manual_only', 'ActionIntent missing required R3 git_push_or_mr redline')
    }
    if (input.draft.outboundIntent && input.draft.outboundIntent.state !== 'approved') {
      throw new OutboundError(
        409,
        'invalid_state',
        `R3 OutboundIntent must be approved before execution (got '${input.draft.outboundIntent.state}')`,
      )
    }

    const verification = verifyPushSnapshot({
      worktreePath: input.draft.snapshot.worktreePath,
      expectedHeadSha: input.draft.snapshot.expectedHeadSha,
      ...(input.draft.snapshot.expectedBranch && input.draft.snapshot.expectedBranch !== 'HEAD'
        ? { expectedBranch: input.draft.snapshot.expectedBranch }
        : {}),
      requireClean: input.requireClean ?? true,
    })
    if (!verification.ok) {
      throw new OutboundError(
        409,
        'stale_approval',
        `Pre-send HEAD snapshot verification failed (${verification.reason}): ${verification.detail ?? ''}`,
      )
    }

    if (!this.transport.executeWrite) {
      throw new OutboundError(400, 'invalid_state', `No write transport configured on provider '${this.id}'`)
    }
    const res = await this.transport.executeWrite(input.draft.actionIntent)
    return {
      ok: true,
      executed: true,
      receipt: res.receipt,
      verification,
    }
  }
}

export class GitHubForgeProvider extends BaseGitForgeProvider {
  constructor(transport?: GitForgeTransport) {
    super({
      id: 'github',
      channel: 'github_pr',
      platform: 'github',
      transport: transport ?? createDefaultGhCliTransport(),
    })
  }
}

export class CodebaseForgeProvider extends BaseGitForgeProvider {
  constructor(transport: GitForgeTransport) {
    super({
      id: 'codebase',
      channel: 'codebase_mr',
      platform: 'bytedance',
      transport,
    })
  }
}

function createDefaultGhCliTransport(): GitForgeTransport {
  const runGh = (args: readonly string[]): string => {
    const env = sanitizeChildEnv({ baseEnv: process.env, runtimeId: 'gh-cli' })
    const res = spawnSync('gh', [...args], {
      env,
      encoding: 'utf8',
      timeout: 15_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (res.error || res.status !== 0) {
      throw new Error(`gh CLI failed: ${res.error?.message ?? res.stderr ?? `exit ${res.status}`}`)
    }
    return res.stdout ?? ''
  }

  return {
    async getPullRequest(repo, number) {
      const json = JSON.parse(runGh([
        'pr', 'view', String(number), '--repo', repo,
        '--json', 'id,number,title,state,headRefName,baseRefName,headRefOid,url',
      ])) as Record<string, unknown>
      const rawState = String(json.state ?? 'OPEN').toLowerCase()
      return {
        id: String(json.id ?? number),
        number: Number(json.number ?? number),
        repo,
        title: String(json.title ?? ''),
        state: rawState === 'merged' ? 'merged' : rawState === 'closed' ? 'closed' : 'open',
        headBranch: String(json.headRefName ?? ''),
        baseBranch: String(json.baseRefName ?? ''),
        headSha: typeof json.headRefOid === 'string' ? json.headRefOid : undefined,
        url: typeof json.url === 'string' ? json.url : undefined,
      }
    },
    async getPullRequestDiff(repo, number) {
      return runGh(['pr', 'diff', String(number), '--repo', repo])
    },
    async getCiLogs(repo, runId) {
      const logs = runGh(['run', 'view', runId, '--repo', repo, '--log'])
      return { runId, status: 'completed', logs }
    },
  }
}
