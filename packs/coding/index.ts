import type { ScenarioPack } from '../types.ts'
import { createCodingTools, type CreateCodingToolsOptions } from './code-tools.ts'
import { createGitForgeChannelWriters } from './git-forge.ts'

export * from './worktree-manager.ts'
export * from './code-tools.ts'
export * from './git-forge.ts'

export function createCodingPack(opts?: string | CreateCodingToolsOptions): ScenarioPack {
  return {
    id: 'coding',
    displayName: 'Autonomous Coding & Git Forge Pack',
    version: '4.0.0',
    description: 'Fail-closed Git worktree lifecycle, confined coding read/write/sandbox tools, and R3-gated GitHub/Codebase/LocalGit writers.',
    channels: [
      {
        channelId: 'github_pr',
        kind: 'git_forge',
        displayName: 'GitHub PR/MR',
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
    channelWriters: createGitForgeChannelWriters(),
    categories: [
      { id: 'coding', label: 'Coding Task', description: 'Worktree code edits and test runs' },
      { id: 'mr', label: 'Merge / Pull Request', description: 'PR/MR review and R3-gated write drafts' },
      { id: 'build', label: 'CI / Build', description: 'Build and test status' },
    ],
    commands: [
      { id: 'repo_search', description: 'Search repository files with ripgrep or JS fallback', readOnly: true },
      { id: 'file_read', description: 'Read line-sliced file contents', readOnly: true },
      { id: 'git_status', description: 'Isolated git status', readOnly: true },
      { id: 'git_diff', description: 'Isolated git diff', readOnly: true },
      { id: 'git_log', description: 'Isolated git log', readOnly: true },
      { id: 'repo_map', description: 'Repository symbol and import map', readOnly: true },
      { id: 'file_edit', description: 'Controlled file edit inside allowedWorkspaceRoots', readOnly: false },
      { id: 'apply_patch', description: 'Atomic unified diff patch application inside allowedWorkspaceRoots', readOnly: false },
      { id: 'run_in_sandbox', description: 'Execute build/test commands inside Seatbelt/sanitized sandbox', readOnly: false },
    ],
    recognizers: [],
    capabilities: [],
    connectors: [],
    tools: createCodingTools(opts),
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
        systemPrompt: 'Work inside an isolated git worktree, verify edits with run_in_sandbox, and keep all pushes/PRs behind R3 owner approval.',
        tools: [
          'repo_search',
          'file_read',
          'git_status',
          'git_diff',
          'git_log',
          'repo_map',
          'file_edit',
          'apply_patch',
          'run_in_sandbox',
        ],
      },
    ],
    uiPanels: [
      { id: 'coding.worktrees', title: 'Worktrees & Diffs', route: '/coding/worktrees', order: 20 },
    ],
    uiLabels: {
      'pack.coding.name': 'Coding & Git Forge',
      'channel.github_pr': 'GitHub PR/MR',
      'channel.codebase_mr': 'Codebase MR',
      'channel.local_git': 'Local Git',
      'category.coding': '代码开发',
    },
  }
}

export const codingPack: ScenarioPack = createCodingPack()
