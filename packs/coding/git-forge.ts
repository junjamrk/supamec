import {
  OutboundError,
  type OutboundGate,
  runSandboxedCommand,
  type SandboxBinaryResolver,
  type SandboxCommandRunner,
} from '../../core/sdk/index.ts'
import { runCommandInSanitizedSandbox } from './git-forge-sandbox.ts'
import {
  createDefaultCodebaseCliTransport,
  createDefaultGhCliTransport,
  createGitForgeChannelWriters,
  createLocalGitChannelWriter,
} from './git-forge-transports.ts'
import {
  buildWriteDraft,
  verifyPushSnapshot,
  type CiLogResult,
  type GitForgeProvider,
  type GitForgeTransport,
  type GitForgeWriteDraft,
  type PullRequestSummary,
  type PushSnapshotVerification,
  type SandboxTestResult,
  type SyncSandboxCommandRunner,
} from './git-forge-types.ts'

export {
  createDefaultCodebaseCliTransport,
  createGitForgeChannelWriters,
  createLocalGitChannelWriter,
  verifyPushSnapshot,
}
export type {
  CiLogResult,
  GitForgeProvider,
  GitForgeTransport,
  GitForgeWriteDraft,
  PullRequestSummary,
  PushSnapshotVerification,
  SandboxTestResult,
  SyncSandboxCommandRunner,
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

  runSandboxTests(input: {
    cwd: string
    command: string
    args?: readonly string[]
    timeoutMs?: number
    readOnly?: boolean
    allowNetwork?: boolean
    commandRunner?: SyncSandboxCommandRunner
    binaryResolver?: SandboxBinaryResolver
  }): SandboxTestResult {
    return runCommandInSanitizedSandbox(input)
  }

  async runSandboxTestsAsync(input: {
    cwd: string
    command: string
    args?: readonly string[]
    timeoutMs?: number
    readOnly?: boolean
    allowNetwork?: boolean
    commandRunner?: SandboxCommandRunner
    binaryResolver?: SandboxBinaryResolver
  }): Promise<SandboxTestResult> {
    const res = await runSandboxedCommand({
      cwd: input.cwd,
      command: input.command,
      args: input.args,
      timeoutMs: input.timeoutMs,
      readOnly: input.readOnly,
      allowNetwork: input.allowNetwork,
      runtimeId: 'coding-test-runner',
      commandRunner: input.commandRunner,
      binaryResolver: input.binaryResolver,
    })
    return {
      exitCode: res.exitCode ?? 1,
      passed: res.ok,
      stdout: res.stdout,
      stderr: res.stderr,
    }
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
  constructor(transport?: GitForgeTransport) {
    super({
      id: 'codebase',
      channel: 'codebase_mr',
      platform: 'bytedance',
      transport: transport ?? createDefaultCodebaseCliTransport(),
    })
  }
}
