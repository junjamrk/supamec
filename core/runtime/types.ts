export const SANDBOX_TIERS = ['seatbelt_ro', 'seatbelt_egress', 'seatbelt_rw', 'srt', 'microvm', 'ssh_remote'] as const
export type SandboxTier = (typeof SANDBOX_TIERS)[number]

export const RUNTIME_SENSITIVITIES = ['normal', 'l4', 'unknown'] as const
export type RuntimeSensitivity = (typeof RUNTIME_SENSITIVITIES)[number]

export const WORKSPACE_PERMISSIONS = ['read_only', 'accept_edits', 'auto_review', 'ask'] as const
export type WorkspacePermission = (typeof WORKSPACE_PERMISSIONS)[number]

export const LEGACY_WORKSPACE_PERMISSIONS = ['workspace_write', 'full_auto'] as const
export type LegacyWorkspacePermission = (typeof LEGACY_WORKSPACE_PERMISSIONS)[number]
export type WorkspacePermissionInput = WorkspacePermission | LegacyWorkspacePermission

export function normalizeWorkspacePermission(raw?: string | null): WorkspacePermission | undefined {
  if (!raw) return undefined
  const clean = raw.trim().toLowerCase()
  if (clean === 'read_only' || clean === 'accept_edits' || clean === 'auto_review' || clean === 'ask') {
    return clean
  }
  if (clean === 'workspace_write') return 'accept_edits'
  if (clean === 'full_auto') return 'auto_review'
  return undefined
}

export const WORKSPACE_MODES = ['inherit', 'worktree', 'microvm', 'remote'] as const
export type WorkspaceMode = (typeof WORKSPACE_MODES)[number]

export type ComputerProviderKind =
  | 'local_seatbelt'
  | 'local_srt'
  | 'apple_container'
  | 'ssh_remote'

export interface RuntimeCapabilities {
  supportsHotModelSwitch: boolean
  supportsPendingOnIdleModelSwitch?: boolean
  supportsNativeFork: boolean
  supportsLiveSteer?: boolean
  supportsSteer?: boolean
  supportsAskMode?: boolean
  supportsTokenUsage?: boolean
  supportedWorkspacePermissions: readonly WorkspacePermission[]
  defaultSandboxTier: SandboxTier
  supportedSandboxTiers?: readonly SandboxTier[]
  supportsStreaming?: boolean
}

export interface RuntimeForkResult {
  nativeSessionId: string
  forkMode: 'native' | 'summary_snapshot'
}

export interface RuntimeEgressPolicy {
  allowedDomains: string[]
  secrets: string[]
}

export interface RuntimeBudgetPolicy {
  maxTokens?: number
  maxTurns?: number
  timeoutMs?: number
  maxCostUsd?: number
}

export interface RuntimeStartInput {
  sessionId: string
  runId: string
  cwd: string
  worktreePath?: string
  workBrainDir?: string
  model?: string
  prompt: string
  systemPrompt?: string
  sandboxTier: SandboxTier
  maxSensitivity?: RuntimeSensitivity
  nativeSessionId?: string
  envAllowlist?: Record<string, string>
  codexHomeDir?: string
  extraReadAllowlist?: string[]
  extraArgs?: string[]
  mcpServers?: readonly unknown[] | Record<string, unknown>
  command?: string
  args?: string[]
  commandArgs?: string[]
  homeDir?: string
  baseEnv?: NodeJS.ProcessEnv
  timeoutMs?: number
  skipCanary?: boolean
  udsProxySocketPath?: string
  loopbackProxyPort?: number
  caCertPath?: string
  wrapWithSeatbelt?: boolean
  egressSessionToken?: string
  isolatedHomeDir?: string
  sessionTmpDir?: string
  cpus?: number
  memoryMb?: number
  workspacePermission?: WorkspacePermissionInput
  egress?: RuntimeEgressPolicy
  budget?: RuntimeBudgetPolicy
}

export interface SandboxBuildOptions {
  homeDir?: string
  workBrainDir?: string
  readOnly?: boolean
  writableRoots?: readonly string[]
  extraReadAllowlist?: readonly string[]
  isolatedDomainExclusions?: readonly string[]
  allowedDomains?: readonly string[]
  udsProxySocketPath?: string
  loopbackProxyPort?: number
  caCertPath?: string
  allowLoopback?: boolean
  allowNetwork?: boolean
  workspacePermission?: WorkspacePermission
}
