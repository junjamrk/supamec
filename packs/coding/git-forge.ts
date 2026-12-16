import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { actionIntentSchema, formatRef, type ActionIntent, type Ref } from '../../core/domain.ts'
import type { OutboundGate } from '../../core/outbound/gate.ts'
import { OutboundError, type OutboundIntentRecord } from '../../core/outbound/intents.ts'
import type { WriteResult } from '../../core/ports.ts'
import {
  buildSeatbeltProfile,
  defaultBinaryResolver,
  sanitizeChildEnv,
} from '../../core/runtime/sandbox.ts'
import type { ChannelWriter } from '../types.ts'
import { isolatedGitEnv, runIsolatedGit } from './worktree-manager.ts'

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

let cachedForgeSeatbeltUsable: boolean | null = null

function isForgeSeatbeltUsable(sandboxExecPath: string | null): sandboxExecPath is string {
  if (!sandboxExecPath) return false
  if (cachedForgeSeatbeltUsable !== null) return cachedForgeSeatbeltUsable
  const probe = spawnSync(sandboxExecPath, ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (probe.status === 71 && /sandbox_apply:\s*Operation not permitted/i.test(probe.stderr ?? '')) {
    cachedForgeSeatbeltUsable = false
    return false
  }
  cachedForgeSeatbeltUsable = probe.status === 0
  return cachedForgeSeatbeltUsable
}

function runCommandInSanitizedSandbox(input: {
  cwd: string
  command: string
  args?: readonly string[]
  timeoutMs?: number
  readOnly?: boolean
  allowNetwork?: boolean
}): SandboxTestResult {
  const cwd = resolve(input.cwd)
  if (!existsSync(cwd)) {
    throw new Error(`Sandbox test cwd does not exist: ${cwd}`)
  }
  const cwdReal = realpathSync(cwd)
  const sandboxTmp = mkdtempSync(joinTmpDir())
  try {
    const env = {
      ...sanitizeChildEnv({
        baseEnv: process.env,
        sessionTmpDir: sandboxTmp,
        runtimeId: 'coding-test-runner',
        tier: input.readOnly ? 'seatbelt_ro' : 'seatbelt_rw',
      }),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    }
    const sandboxExec = defaultBinaryResolver('/usr/bin/sandbox-exec')
    let execCmd = input.command
    let execArgs = input.args ? [...input.args] : []
    if (isForgeSeatbeltUsable(sandboxExec)) {
      const execRealDir = (() => {
        try {
          return dirname(realpathSync(process.execPath))
        } catch {
          return dirname(process.execPath)
        }
      })()
      const profile = buildSeatbeltProfile({
        extraAllowRead: [cwdReal, dirname(process.execPath), execRealDir],
        readOnly: input.readOnly ?? false,
        writableRoots: input.readOnly ? [] : [cwdReal],
        sessionTmpDir: sandboxTmp,
        allowNetwork: input.allowNetwork ?? false,
      })
      const profilePath = resolve(sandboxTmp, 'forge-test.sb')
      writeFileSync(profilePath, profile, 'utf8')
      execCmd = sandboxExec
      execArgs = ['-f', profilePath, input.command, ...execArgs]
    }
    const res = spawnSync(execCmd, execArgs, {
      cwd: cwdReal,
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
  } finally {
    rmSync(sandboxTmp, { recursive: true, force: true })
  }
}

function joinTmpDir(): string {
  return resolve(tmpdir(), 'smc-forge-sb-')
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
  constructor(transport?: GitForgeTransport) {
    super({
      id: 'codebase',
      channel: 'codebase_mr',
      platform: 'bytedance',
      transport: transport ?? createDefaultCodebaseCliTransport(),
    })
  }
}

function assertSafeForgeArg(value: string, label: string): string {
  const trimmed = value.trim()
  if (!trimmed || trimmed.startsWith('-') || /[\0\r\n]/u.test(trimmed)) {
    throw new Error(`Unsafe git forge ${label}: '${value}'`)
  }
  return trimmed
}

function createDefaultGhCliTransport(): GitForgeTransport {
  const runGh = (args: readonly string[], cwd?: string): string => {
    const env = {
      ...isolatedGitEnv(),
      ...(process.env.GH_TOKEN ? { GH_TOKEN: process.env.GH_TOKEN } : {}),
    }
    const res = spawnSync('gh', [...args], {
      cwd,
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
      const safeRepo = assertSafeForgeArg(repo, 'repo')
      const json = JSON.parse(runGh([
        'pr', 'view', String(number), '--repo', safeRepo,
        '--json', 'id,number,title,state,headRefName,baseRefName,headRefOid,url',
      ])) as Record<string, unknown>
      const rawState = String(json.state ?? 'OPEN').toLowerCase()
      return {
        id: String(json.id ?? number),
        number: Number(json.number ?? number),
        repo: safeRepo,
        title: String(json.title ?? ''),
        state: rawState === 'merged' ? 'merged' : rawState === 'closed' ? 'closed' : 'open',
        headBranch: String(json.headRefName ?? ''),
        baseBranch: String(json.baseRefName ?? ''),
        headSha: typeof json.headRefOid === 'string' ? json.headRefOid : undefined,
        url: typeof json.url === 'string' ? json.url : undefined,
      }
    },
    async getPullRequestDiff(repo, number) {
      return runGh(['pr', 'diff', String(number), '--repo', assertSafeForgeArg(repo, 'repo')])
    },
    async getCiLogs(repo, runId) {
      const logs = runGh([
        'run', 'view', assertSafeForgeArg(runId, 'runId'),
        '--repo', assertSafeForgeArg(repo, 'repo'), '--log',
      ])
      return { runId, status: 'completed', logs }
    },
    async executeWrite(intent) {
      const safeRepo = assertSafeForgeArg(intent.target, 'repo')
      const payload = intent.payload ?? {}
      if (intent.kind === 'git_push') {
        const worktreePath = typeof payload.worktreePath === 'string' ? resolve(payload.worktreePath) : process.cwd()
        const remote = assertSafeForgeArg(String(payload.remote ?? 'origin'), 'remote')
        const branch = assertSafeForgeArg(String(payload.branch ?? 'HEAD'), 'branch')
        runIsolatedGit(worktreePath, ['push', remote, '--', branch])
        return { receipt: `git_push:${safeRepo}:${branch}` }
      }
      if (intent.kind === 'open_pr') {
        const title = String(payload.title ?? '').trim()
        const body = String(payload.body ?? '')
        const headBranch = assertSafeForgeArg(String(payload.headBranch ?? ''), 'headBranch')
        const baseBranch = assertSafeForgeArg(String(payload.baseBranch ?? 'main'), 'baseBranch')
        const out = runGh([
          'pr', 'create', '--repo', safeRepo,
          '--title', title,
          '--body', body,
          '--head', headBranch,
          '--base', baseBranch,
        ]).trim()
        return { receipt: out || `gh_pr:${safeRepo}:${headBranch}` }
      }
      if (intent.kind === 'pr_comment') {
        const num = Number(payload.number)
        const body = String(payload.body ?? '')
        runGh(['pr', 'comment', String(num), '--repo', safeRepo, '--body', body])
        return { receipt: `gh_pr_comment:${safeRepo}#${num}` }
      }
      if (intent.kind === 'pr_merge') {
        const num = Number(payload.number)
        const method = payload.method === 'rebase' ? '--rebase' : payload.method === 'merge' ? '--merge' : '--squash'
        runGh(['pr', 'merge', String(num), '--repo', safeRepo, method])
        return { receipt: `gh_pr_merge:${safeRepo}#${num}` }
      }
      throw new Error(`Unsupported gh write intent kind: ${intent.kind}`)
    },
  }
}

export function createDefaultCodebaseCliTransport(): GitForgeTransport {
  const runByted = (args: readonly string[], cwd?: string): string => {
    const env = isolatedGitEnv()
    const res = spawnSync('bytedcli', ['--no-auto-upgrade', '--json', ...args], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 15_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (res.error || res.status !== 0) {
      throw new Error(`bytedcli failed: ${res.error?.message ?? res.stderr ?? `exit ${res.status}`}`)
    }
    return res.stdout ?? ''
  }

  return {
    async getPullRequest(repo, number) {
      const safeRepo = assertSafeForgeArg(repo, 'repo')
      const json = JSON.parse(runByted(['codebase', 'mr', 'get', '-R', safeRepo, String(number)])) as Record<string, unknown>
      const mr = (json.merge_request ?? json) as Record<string, unknown>
      const rawState = String(mr.Status ?? mr.state ?? 'open').toLowerCase()
      return {
        id: String(mr.Id ?? mr.id ?? number),
        number: Number(mr.Number ?? mr.number ?? number),
        repo: safeRepo,
        title: String(mr.Title ?? mr.title ?? ''),
        state: rawState === 'merged' ? 'merged' : rawState === 'closed' ? 'closed' : 'open',
        headBranch: String(mr.SourceBranch ?? mr.headBranch ?? ''),
        baseBranch: String(mr.TargetBranch ?? mr.baseBranch ?? 'main'),
        url: typeof mr.WebUrl === 'string' ? mr.WebUrl : undefined,
      }
    },
    async getPullRequestDiff(repo, number) {
      return runByted(['codebase', 'mr', 'diff', '-R', assertSafeForgeArg(repo, 'repo'), String(number)])
    },
    async getCiLogs(repo, runId) {
      const logs = runByted(['codebase', 'ci', 'logs', '-R', assertSafeForgeArg(repo, 'repo'), assertSafeForgeArg(runId, 'runId')])
      return { runId, status: 'completed', logs }
    },
    async executeWrite(intent) {
      const safeRepo = assertSafeForgeArg(intent.target, 'repo')
      const payload = intent.payload ?? {}
      if (intent.kind === 'git_push') {
        const worktreePath = typeof payload.worktreePath === 'string' ? resolve(payload.worktreePath) : process.cwd()
        const remote = assertSafeForgeArg(String(payload.remote ?? 'origin'), 'remote')
        const branch = assertSafeForgeArg(String(payload.branch ?? 'HEAD'), 'branch')
        runIsolatedGit(worktreePath, ['push', remote, '--', branch])
        return { receipt: `codebase_push:${safeRepo}:${branch}` }
      }
      if (intent.kind === 'open_mr') {
        const title = String(payload.title ?? '').trim()
        const body = String(payload.body ?? '')
        const headBranch = assertSafeForgeArg(String(payload.headBranch ?? ''), 'headBranch')
        const baseBranch = assertSafeForgeArg(String(payload.baseBranch ?? 'main'), 'baseBranch')
        const out = runByted([
          'codebase', 'mr', 'create', '-R', safeRepo,
          '--title', title, '--description', body,
          '--source-branch', headBranch, '--target-branch', baseBranch,
        ]).trim()
        return { receipt: out || `codebase_mr:${safeRepo}:${headBranch}` }
      }
      if (intent.kind === 'pr_comment') {
        const num = Number(payload.number)
        const body = String(payload.body ?? '')
        runByted(['codebase', 'mr', 'comment', '-R', safeRepo, String(num), '--body', body])
        return { receipt: `codebase_mr_comment:${safeRepo}#${num}` }
      }
      if (intent.kind === 'pr_merge') {
        const num = Number(payload.number)
        runByted(['codebase', 'mr', 'merge', '-R', safeRepo, String(num)])
        return { receipt: `codebase_mr_merge:${safeRepo}#${num}` }
      }
      throw new Error(`Unsupported codebase write intent kind: ${intent.kind}`)
    },
  }
}

function makeForgeChannelWriter(
  channelId: 'github_pr' | 'codebase_mr',
  displayName: string,
  platform: string,
  transport: GitForgeTransport,
): ChannelWriter {
  return {
    channelId,
    displayName,
    async write(intent, grant): Promise<WriteResult> {
      if (!grant || !grant.trim()) {
        return { state: 'denied' }
      }
      if (!intent.redLines.includes('git_push_or_mr')) {
        return { state: 'denied' }
      }
      const payload = intent.payload ?? {}
      if (typeof payload.worktreePath === 'string' && typeof payload.expectedHeadSha === 'string') {
        const check = verifyPushSnapshot({
          worktreePath: payload.worktreePath,
          expectedHeadSha: payload.expectedHeadSha,
          expectedBranch: typeof payload.expectedBranch === 'string' ? payload.expectedBranch : undefined,
          requireClean: true,
        })
        if (!check.ok) {
          return { state: 'denied' }
        }
      }
      if (!transport.executeWrite) {
        return { state: 'unsupported' }
      }
      try {
        const res = await transport.executeWrite(intent)
        return {
          state: 'confirmed',
          receipt: forgeTargetStream(platform, `${intent.target}:${res.receipt}`),
        }
      } catch {
        return { state: 'unknown' }
      }
    },
    async reconcile() {
      return { state: 'unknown' }
    },
  }
}

export function createLocalGitChannelWriter(): ChannelWriter {
  return {
    channelId: 'local_git',
    displayName: 'Local Git Worktree',
    async write(intent, grant): Promise<WriteResult> {
      if (!grant || !grant.trim()) {
        return { state: 'denied' }
      }
      const payload = intent.payload ?? {}
      const worktreePath = typeof payload.worktreePath === 'string' ? resolve(payload.worktreePath) : resolve(intent.target)
      if (!existsSync(worktreePath)) {
        return { state: 'unsupported' }
      }
      try {
        if (intent.kind === 'git_commit') {
          const message = String(payload.message ?? '').trim()
          if (!message) return { state: 'denied' }
          runIsolatedGit(worktreePath, ['add', '-A'])
          runIsolatedGit(worktreePath, ['-c', 'user.name=supamec', '-c', 'user.email=supamec@local', 'commit', '-m', message])
          const sha = runIsolatedGit(worktreePath, ['rev-parse', 'HEAD']).trim()
          return {
            state: 'confirmed',
            receipt: formatRef({ platform: 'local', tenant: 'git', kind: 'entity', nativeId: sha }),
          }
        }
        if (intent.kind === 'git_tag') {
          const tag = assertSafeForgeArg(String(payload.tag ?? ''), 'tag')
          runIsolatedGit(worktreePath, ['tag', '--', tag])
          return {
            state: 'confirmed',
            receipt: formatRef({ platform: 'local', tenant: 'git', kind: 'entity', nativeId: tag }),
          }
        }
        return { state: 'unsupported' }
      } catch {
        return { state: 'unknown' }
      }
    },
    async reconcile() {
      return { state: 'unknown' }
    },
  }
}

export function createGitForgeChannelWriters(opts?: {
  githubTransport?: GitForgeTransport
  codebaseTransport?: GitForgeTransport
}): ChannelWriter[] {
  return [
    makeForgeChannelWriter('github_pr', 'GitHub PR/MR', 'github', opts?.githubTransport ?? createDefaultGhCliTransport()),
    makeForgeChannelWriter('codebase_mr', 'Codebase MR', 'bytedance', opts?.codebaseTransport ?? createDefaultCodebaseCliTransport()),
    createLocalGitChannelWriter(),
  ]
}
