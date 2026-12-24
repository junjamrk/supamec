export const SANDBOX_TIERS = ['seatbelt_ro', 'seatbelt_egress', 'seatbelt_rw', 'srt', 'microvm', 'ssh_remote'] as const
export type SandboxTier = (typeof SANDBOX_TIERS)[number]

/** Tiers are bookkeeping here: the agent's own sandbox and the session worktree are the boundary. */
export const ACP_TIERS: readonly SandboxTier[] = Object.freeze(['seatbelt_ro', 'seatbelt_egress', 'seatbelt_rw'])

// 旧规格中的程序名及 API-key 注入代理（acp:provider:<id>）均经 RuntimeRegistry 解析为原生 ACP 运行时。
export function isAcpAdapterId(id: string): boolean {
  return id === 'acp' || id.startsWith('acp:')
}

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

/** A tool call the agent wants to run, as surfaced by its own permission prompt. */
export interface RuntimePermissionRequest {
  nativeSessionId: string
  toolCallId: string
  title: string
  /** Agent's tool category: read, edit, delete, move, search, execute, think, fetch, switch_mode, other. */
  kind: string
  name?: string
  rawInput?: unknown
  locations: readonly { path: string; line?: number }[]
}

export type RuntimePermissionDecision = 'allow' | 'reject'

/** Host-side decision for one agent permission prompt; `signal` aborts when the turn is cancelled. */
export type RuntimePermissionBridge = (
  request: RuntimePermissionRequest,
  signal: AbortSignal,
) => Promise<RuntimePermissionDecision>

export interface RuntimeStartInput {
  sessionId: string
  usagePurpose?: 'chief' | 'assistant'
  runId: string
  cwd: string
  worktreePath?: string
  workBrainDir?: string
  model?: string
  prompt: string
  /** Bounded prior transcript prepended ONLY when the adapter falls back to `session/new` instead of resuming/loading. */
  fallbackHistoryPrefix?: string
  /** When true, falls back cleanly to `session/new` + `fallbackHistoryPrefix` if `session/load`/`resume` rejects a stale ID. */
  fallbackToNewOnLoadFailure?: boolean
  systemPrompt?: string
  sandboxTier: SandboxTier
  maxSensitivity?: RuntimeSensitivity
  nativeSessionId?: string
  envAllowlist?: Record<string, string>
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
  /**
   * The agent may write only inside its workspace and `sessionTmpDir`, and cannot read Core's state folder
   * outside them. macOS enforces it on the process. Codex enforces it with its own read-only sandbox.
   */
  confineToWorkspace?: boolean
  cpus?: number
  memoryMb?: number
  workspacePermission?: WorkspacePermissionInput
  egress?: RuntimeEgressPolicy
  budget?: RuntimeBudgetPolicy
  /** Answers the agent's permission prompts; without it every prompt is rejected. */
  permissionBridge?: RuntimePermissionBridge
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
