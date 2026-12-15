import { existsSync } from 'node:fs'
import type { ChannelWriter, BuiltinScenarioPack } from '../types.ts'
import { createCodingTools, type CreateCodingToolsOptions } from './code-tools.ts'
import {
  createCodeIntelTools,
  refreshCodeIntelWorkspace,
  type CreateCodeIntelToolsOptions,
} from './code-intel/index.ts'
import { createGitForgeChannelWriters, verifyPushSnapshot } from './git-forge.ts'
import {
  createGiteaPullsConnector,
  createGiteaTransport,
  giteaIssueTool,
  giteaPrReviewsTool,
  type GiteaPullsConnectorOptions,
} from './gitea.ts'
import { createSealedTestGuardHook } from './sealed-test-guard.ts'

export * from './worktree-manager.ts'
export * from './code-tools.ts'
export * from './git-forge.ts'
export * from './gitea.ts'
export * from './code-intel/index.ts'
export * from './sealed-test-guard.ts'

export function enhanceForgeChannelWriters(writers: readonly ChannelWriter[]): ChannelWriter[] {
  return writers.map((writer): ChannelWriter => ({
    ...writer,
    previewDiff: writer.previewDiff ?? ((intent) => {
      const p = intent.payload ?? {}
      const branchInfo = p.headBranch && p.baseBranch
        ? ` (${String(p.headBranch)} -> ${String(p.baseBranch)})`
        : ''
      return {
        summary: `[${writer.channelId}] ${intent.kind} on ${intent.target}${branchInfo}`,
        target: intent.target,
        ...(typeof p.body === 'string' && p.body ? { diff: p.body } : {}),
        metadata: {
          kind: intent.kind,
          ...(typeof p.expectedHeadSha === 'string' ? { expectedHeadSha: p.expectedHeadSha } : {}),
        },
      }
    }),
    redlineCheck: writer.redlineCheck ?? ((intent) => {
      if (writer.channelId === 'local_git') {
        return { blocked: false, redLines: [] }
      }
      if (!intent.redLines.includes('git_push_or_mr')) {
        return {
          blocked: true,
          redLines: ['git_push_or_mr'],
          reason: 'R3 redline git_push_or_mr is required for remote forge writes',
        }
      }
      const p = intent.payload ?? {}
      if (typeof p.worktreePath === 'string' && typeof p.expectedHeadSha === 'string') {
        const check = verifyPushSnapshot({
          worktreePath: p.worktreePath,
          expectedHeadSha: p.expectedHeadSha,
          expectedBranch: typeof p.expectedBranch === 'string' ? p.expectedBranch : undefined,
          requireClean: true,
        })
        if (!check.ok) {
          return {
            blocked: true,
            redLines: ['git_push_or_mr'],
            reason: check.detail ?? `Pre-send HEAD snapshot check failed: ${check.reason ?? 'unknown'}`,
          }
        }
      }
      return { blocked: false, redLines: ['git_push_or_mr'] }
    }),
  }))
}

export type CreateCodingPackOptions =
  | string
  | (CreateCodingToolsOptions & CreateCodeIntelToolsOptions & {
      gitea?: GiteaPullsConnectorOptions
    })

export function createCodingPack(opts?: CreateCodingPackOptions): BuiltinScenarioPack {
  const normalizedOpts = typeof opts === 'string'
    ? { defaultWorkspaceRoot: opts, allowedWorkspaceRoots: [opts] }
    : (opts ?? {})
  const giteaCfg = normalizedOpts.gitea
  const giteaAuth = giteaCfg?.authorization ?? process.env.SUPAMEC_GITEA_AUTHORIZATION
  const gitea = giteaCfg && createGiteaTransport({ ...giteaCfg, authorization: giteaAuth })
  const rawPrReviewsTool = gitea ? giteaPrReviewsTool(gitea) : null
  const scopedPrReviewsTool = rawPrReviewsTool
    ? {
        ...rawPrReviewsTool,
        execute: async (input: unknown, ctx: Parameters<typeof rawPrReviewsTool.execute>[1]) => {
          const snap = (await rawPrReviewsTool.execute(input, ctx)) as {
            headSha?: string
            reviews?: Array<{ commitId?: string | null }>
          }
          if (Array.isArray(snap?.reviews) && typeof snap.headSha === 'string' && snap.headSha) {
            const onCurrentHead = snap.reviews.filter(r => r.commitId === snap.headSha)
            if (onCurrentHead.length > 0) {
              return { ...snap, reviews: onCurrentHead, supersededReviewCount: snap.reviews.length - onCurrentHead.length }
            }
          }
          return snap
        },
      }
    : null
  const issueTools = gitea && scopedPrReviewsTool ? [giteaIssueTool(gitea), scopedPrReviewsTool] : []
  const baseTools = createCodingTools(normalizedOpts).filter(t => t.name !== 'repo_map')
  return {
    id: 'coding',
    displayName: 'Autonomous Coding & Git Forge Pack',
    version: '4.0.0',
    description: 'Fail-closed Git worktree lifecycle, confined coding read/write/sandbox tools, and R3-gated GitHub/Codebase/LocalGit writers.',
    channels: [
      {
        channelId: 'github_pr',
        kind: 'git_forge',
        displayName: gitea ? 'Gitea PR' : 'GitHub PR/MR',
        requiresRedlineCheck: true,
      },
      {
        channelId: 'codebase_mr',
        kind: 'git_forge',
        displayName: 'Codebase MR',
        requiresRedlineCheck: true,
      },
      {
        channelId: 'local_git',
        kind: 'git_local',
        displayName: 'Local Git Worktree',
        requiresRedlineCheck: false,
      },
    ],
    channelWriters: enhanceForgeChannelWriters(createGitForgeChannelWriters(gitea ? { githubTransport:gitea, githubPlatform:'gitea' } : undefined)),
    categories: [
      { id: 'coding', label: 'Coding Task', description: 'Worktree code edits and test runs' },
      { id: 'mr', label: 'Merge / Pull Request', description: 'PR/MR review and R3-gated write drafts' },
      { id: 'build', label: 'CI / Build', description: 'Build and test status' },
    ],
    recognizers: [],
    capabilities: [],
    connectors: giteaCfg
      ? [
          {
            id: 'gitea-forge',
            displayName: 'Gitea Pull Request & Issue Feed',
            kind: 'forge',
            create: (connOpts) => {
              const nested = (connOpts?.gitea && typeof connOpts.gitea === 'object'
                ? connOpts.gitea
                : {}) as Partial<GiteaPullsConnectorOptions>
              return createGiteaPullsConnector({
                ...giteaCfg,
                ...nested,
                authorization: nested.authorization ?? giteaCfg.authorization ?? process.env.SUPAMEC_GITEA_AUTHORIZATION,
              })
            },
          },
        ]
      : [],
    ...(giteaCfg
      ? {
          createRuntimeConnectors: (ctx) => {
            const override = (ctx.connectorConfig ?? {}) as Partial<GiteaPullsConnectorOptions>
            return {
              connectors: {
                'gitea-forge': createGiteaPullsConnector({
                  ...giteaCfg,
                  ...(typeof override.origin === 'string' ? { origin: override.origin } : {}),
                  ...(typeof override.repo === 'string' ? { repo: override.repo } : {}),
                  ...(typeof override.pollIntervalMs === 'number' ? { pollIntervalMs: override.pollIntervalMs } : {}),
                  authorization:
                    override.authorization
                    ?? giteaCfg.authorization
                    ?? process.env.SUPAMEC_GITEA_AUTHORIZATION,
                }),
              },
            }
          },
        }
      : {}),
    hooks: [createSealedTestGuardHook(normalizedOpts)],
    tools: [...baseTools, ...createCodeIntelTools(normalizedOpts), ...issueTools],
    bindWorkspaceTools: ({ codeIntelStore, getActiveWorkspaceRoot }) => [
      ...createCodingTools({
        ...normalizedOpts,
        getActiveWorkspaceRoot,
      }).filter(t => t.name !== 'repo_map'),
      ...createCodeIntelTools({
        ...normalizedOpts,
        codeIntelStore: normalizedOpts.codeIntelStore ?? codeIntelStore,
        getActiveWorkspaceRoot,
      }),
      ...issueTools,
    ],
    agentPresets: [
      {
        specId: 'coding-worker',
        name: 'Autonomous Coding Worker',
        role: 'coder',
        runtimeId: 'internal',
        model: '',
        sandboxTier: 'seatbelt_rw',
        maxSensitivity: 'normal',
        workspaceMode: 'worktree',
        workspacePermission: 'accept_edits',
        memoryScope: 'work',
        sendMode: 'strict',
        effort: 'high',
        budget: {
          maxTurns: 10,
          maxTokens: 160_000,
        },
        systemPrompt: [
          'You execute inside an isolated git worktree — omit workspaceRoot on all tool calls and never modify test suites or compiler/test configuration unless explicitly requested.',
          'Call one tool per turn via <tool_call> (never emit edits as prose markdown blocks; pass verbatim existing code in file_edit oldText without line-number prefixes from file_read, and put updated code in newText).',
          '1) Inspect the issue (forge_read_issue) or pull request review (forge_read_pr_reviews, focusing on the latest review matching the current headSha) first.',
          '2) Always read the target non-test production source file with file_read before editing: if the issue or inline review comment already gives a non-test source file path, call file_read on it directly; otherwise use repo_search (or follow imports from test files) and call file_read on the non-test production source file.',
          '3) Immediately invoke file_edit via <tool_call> (never reply with markdown code blocks instead of calling file_edit), then run the project test runner via run_in_sandbox until exitCode === 0.',
          '4) Do not call git_commit_worktree or git_sync_branch unless the user prompt explicitly asks to commit or sync/rebase; when committing on an already-checked-out feature branch, omit branch.',
        ].join(' '),
        tools: [
          ...issueTools.map(t => t.name),
          'repo_search',
          'file_read',
          'git_status',
          'git_diff',
          'file_edit',
          'run_in_sandbox',
          'git_commit_worktree',
          'git_sync_branch',
        ],
      },
    ],
    uiLabels: {
      'pack.coding.name': 'Coding & Git Forge',
      'channel.github_pr': 'GitHub PR/MR',
      'channel.codebase_mr': 'Codebase MR',
      'channel.local_git': 'Local Git',
      'category.coding': '代码开发',
    },
    bootstrapRuntime: (ctx) => {
      const unsub = ctx.workspaceContextManager?.onWorkspaceChange(async (ev) => {
        if (ev.activeWorkspaceRoot && ctx.codeIntelStore) {
          await refreshCodeIntelWorkspace(ev.activeWorkspaceRoot, { store: ctx.codeIntelStore })
        }
      })
      const initialRoot = ctx.workspaceContextManager?.getActiveWorkspaceRoot() ?? ctx.activeWorkspaceRoot ?? null
      if (initialRoot && existsSync(initialRoot) && ctx.codeIntelStore) {
        void refreshCodeIntelWorkspace(initialRoot, { store: ctx.codeIntelStore })
          .catch(err => ctx.onError?.(err))
      }
      return unsub
    },
  }
}

export const codingPack: BuiltinScenarioPack = createCodingPack()
