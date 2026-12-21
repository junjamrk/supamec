// Adapted from Orca d337d7a, skill-install-providers.ts and skill-provider-destinations.ts.
// Copyright (c) 2026 Lovecast Inc. MIT, see third_party/orca/LICENSE.
// Canonical readers can still have private skills. Only providers with a separate
// installation destination need a link, and only if their config directory exists.
import { join } from 'node:path'

const destinations: readonly [id: string, global: string, workspace?: string][] = [
  ['claude', '.claude', '.claude'],
  ['cursor', '.cursor'],
  ['continue', '.continue', '.continue'],
  ['trae', '.trae-cn', '.trae'],
  ['grok', '.grok', '.grok'],
  ['aug', '.augment', '.augment'],
  ['zcode', '.zcode'],
  ['codebuddy', '.codebuddy', '.codebuddy'],
  ['kiro', '.kiro', '.kiro'],
  ['antigravity', '.gemini/config'],
  ['openclaude', '.openclaude', '.openclaude'],
]

const discoveryOnly: readonly [id: string, global: string][] = [
  ['codex', '.codex'],
  ['gemini', '.gemini'],
  ['droid', '.factory'],
  ['copilot', '.copilot'],
  ['opencode', '.config/opencode'],
  ['pi', '.pi/agent'],
  ['qwen-code', '.qwen'],
  ['openclaw', '.openclaw'],
  ['hermes', '.hermes'],
  ['dsh', '.dsh'],
]

export function globalSkillRoots(home: string) {
  return [
    { id: 'shared', dir: join(home, '.agents', 'skills'), place: true },
    ...destinations.map(([id, dir]) => ({ id, dir: join(home, dir, 'skills'), place: true })),
    ...discoveryOnly.map(([id, dir]) => ({ id, dir: join(home, dir, 'skills'), place: false })),
  ]
}

export function workspaceSkillRoots(workspace: string) {
  return [
    join(workspace, '.agents', 'skills'),
    join(workspace, '.mec', 'skills'),
    ...destinations.flatMap(([, , dir]) => dir ? [join(workspace, dir, 'skills')] : []),
  ]
}
