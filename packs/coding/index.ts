import type { ScenarioPack } from '../types.ts'
import { createCodingTools } from './code-tools.ts'

export * from './worktree-manager.ts'
export * from './code-tools.ts'
export * from './git-forge.ts'

export function createCodingPack(defaultWorkspaceRoot?: string): ScenarioPack {
  return {
    id: 'coding',
    displayName: 'Autonomous Coding & Git Forge Pack',
    version: '3.0.0',
    description: 'Fail-closed Git worktree lifecycle, read-only code navigation tools, sandbox test runner, and R3-gated GitHub/Codebase PR/MR forge providers.',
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
    ],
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
    ],
    recognizers: [],
    capabilities: [],
    connectors: [],
    tools: createCodingTools(defaultWorkspaceRoot),
    uiLabels: {
      'pack.coding.name': 'Coding & Git Forge',
      'channel.github_pr': 'GitHub PR/MR',
      'channel.codebase_mr': 'Codebase MR',
      'category.coding': '代码开发',
    },
  }
}

export const codingPack: ScenarioPack = createCodingPack()
