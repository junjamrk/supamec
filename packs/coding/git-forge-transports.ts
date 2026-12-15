import { formatRef, migratedWorktreePath, type WriteResult } from '../../core/sdk/index.ts'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ChannelWriter } from '../types.ts'
import {
  assertSafeForgeArg,
  forgeTargetStream,
  verifyPushSnapshot,
  type GitForgeTransport,
} from './git-forge-types.ts'
import { isolatedGitEnv, runIsolatedGit } from './worktree-manager.ts'

export function createDefaultGhCliTransport(): GitForgeTransport {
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
      const worktreePath = typeof payload.worktreePath === 'string' ? resolve(migratedWorktreePath(payload.worktreePath)) : undefined
      if (intent.kind === 'git_push') {
        const remote = assertSafeForgeArg(String(payload.remote ?? 'origin'), 'remote')
        const branch = assertSafeForgeArg(String(payload.branch ?? 'HEAD'), 'branch')
        runIsolatedGit(worktreePath ?? process.cwd(), ['push', remote, '--', branch])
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
        ], worktreePath).trim()
        return { receipt: out || `gh_pr:${safeRepo}:${headBranch}` }
      }
      if (intent.kind === 'pr_comment') {
        const num = Number(payload.number)
        const body = String(payload.body ?? '')
        runGh(['pr', 'comment', String(num), '--repo', safeRepo, '--body', body], worktreePath)
        return { receipt: `gh_pr_comment:${safeRepo}#${num}` }
      }
      if (intent.kind === 'pr_merge') {
        const num = Number(payload.number)
        const method = payload.method === 'rebase' ? '--rebase' : payload.method === 'merge' ? '--merge' : '--squash'
        runGh(['pr', 'merge', String(num), '--repo', safeRepo, method], worktreePath)
        return { receipt: `gh_pr_merge:${safeRepo}#${num}` }
      }
      throw new Error(`Unsupported gh write intent kind: ${intent.kind}`)
    },
  }
}

export function createDefaultCodebaseCliTransport(opts?: {
  runByted?: (args: readonly string[], cwd?: string) => string
}): GitForgeTransport {
  const runByted = opts?.runByted ?? ((args: readonly string[], cwd?: string): string => {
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
  })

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
      const logs = runByted(['codebase', 'mr', 'checks', 'log', '-R', assertSafeForgeArg(repo, 'repo'), assertSafeForgeArg(runId, 'runId')])
      return { runId, status: 'completed', logs }
    },
    async executeWrite(intent) {
      const safeRepo = assertSafeForgeArg(intent.target, 'repo')
      const payload = intent.payload ?? {}
      const worktreePath = typeof payload.worktreePath === 'string' ? resolve(migratedWorktreePath(payload.worktreePath)) : undefined
      if (intent.kind === 'git_push') {
        const remote = assertSafeForgeArg(String(payload.remote ?? 'origin'), 'remote')
        const branch = assertSafeForgeArg(String(payload.branch ?? 'HEAD'), 'branch')
        runIsolatedGit(worktreePath ?? process.cwd(), ['push', remote, '--', branch])
        return { receipt: `codebase_push:${safeRepo}:${branch}` }
      }
      if (intent.kind === 'open_mr') {
        const title = String(payload.title ?? '').trim()
        const body = String(payload.body ?? '')
        const headBranch = assertSafeForgeArg(String(payload.headBranch ?? ''), 'headBranch')
        const baseBranch = assertSafeForgeArg(String(payload.baseBranch ?? 'main'), 'baseBranch')
        const out = runByted([
          'codebase', 'mr', 'create', '-R', safeRepo,
          '--title', title, '--body', body,
          '--head', headBranch, '--base', baseBranch,
        ], worktreePath).trim()
        return { receipt: out || `codebase_mr:${safeRepo}:${headBranch}` }
      }
      if (intent.kind === 'pr_comment') {
        const num = Number(payload.number)
        const body = String(payload.body ?? '')
        runByted(['codebase', 'mr', 'comment', 'create', String(num), '-R', safeRepo, '--body', body], worktreePath)
        return { receipt: `codebase_mr_comment:${safeRepo}#${num}` }
      }
      if (intent.kind === 'pr_merge') {
        const num = Number(payload.number)
        runByted(['codebase', 'mr', 'merge', '-R', safeRepo, String(num)], worktreePath)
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
      } catch (err) {
        if (err && typeof err === 'object' && (err as { deterministicFailure?: boolean }).deterministicFailure === true) {
          throw err
        }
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
      const worktreePath = typeof payload.worktreePath === 'string' ? resolve(migratedWorktreePath(payload.worktreePath)) : resolve(migratedWorktreePath(intent.target))
      if (!existsSync(worktreePath)) {
        return { state: 'unsupported' }
      }
      try {
        if (intent.kind === 'git_commit') {
          const message = String(payload.message ?? '').trim()
          if (!message) return { state: 'denied' }
          runIsolatedGit(worktreePath, ['add', '-A'])
          runIsolatedGit(worktreePath, ['-c', 'user.name=supamec', '-c', 'user.email=mec@local', 'commit', '-m', message])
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
  githubPlatform?: 'github' | 'gitea'
  codebaseTransport?: GitForgeTransport
}): ChannelWriter[] {
  return [
    makeForgeChannelWriter('github_pr', opts?.githubPlatform === 'gitea' ? 'Gitea PR' : 'GitHub PR/MR', opts?.githubPlatform ?? 'github', opts?.githubTransport ?? createDefaultGhCliTransport()),
    makeForgeChannelWriter('codebase_mr', 'Codebase MR', 'bytedance', opts?.codebaseTransport ?? createDefaultCodebaseCliTransport()),
    createLocalGitChannelWriter(),
  ]
}
