import {
  RuntimeSandboxError,
  type RuntimeSandboxErrorCode,
  type RuntimeSandboxErrorOptions,
} from './sandbox-error.ts'
import {
  normalizeWorkspacePermission,
  type ComputerProviderKind,
  type LegacyWorkspacePermission,
  type RuntimeBudgetPolicy,
  type RuntimeCapabilities,
  type RuntimeEgressPolicy,
  type RuntimeForkResult,
  type RuntimePermissionBridge,
  type RuntimePermissionDecision,
  type RuntimePermissionRequest,
  type RuntimeSensitivity,
  type RuntimeStartInput,
  type SandboxBuildOptions,
  type SandboxTier,
  type WorkspaceMode,
  type WorkspacePermission,
  type WorkspacePermissionInput,
} from './types.ts'

export { normalizeWorkspacePermission }
export type {
  ComputerProviderKind,
  LegacyWorkspacePermission,
  RuntimeBudgetPolicy,
  RuntimeCapabilities,
  RuntimeEgressPolicy,
  RuntimeForkResult,
  RuntimePermissionBridge,
  RuntimePermissionDecision,
  RuntimePermissionRequest,
  RuntimeSensitivity,
  RuntimeStartInput,
  SandboxBuildOptions,
  SandboxTier,
  WorkspaceMode,
  WorkspacePermission,
  WorkspacePermissionInput,
}

export interface RuntimeSwitchModelResult {
  status: 'applied' | 'pending_on_idle' | 'requires_restart' | 'unsupported'
  desiredModel: string
  appliedModel?: string
  evidence?: string
}

export interface ComputerProvider {
  readonly kind: ComputerProviderKind
  readonly displayName: string
  readonly sandboxTiers: readonly SandboxTier[]
  readonly supportsUdsProxy: boolean
  readonly supportsWritableRoots: boolean
  resolveTier(opts?: { readOnly?: boolean; preferredTier?: SandboxTier }): SandboxTier
}

export const DEFAULT_RUNTIME_CAPABILITIES: RuntimeCapabilities = {
  supportsHotModelSwitch: false,
  supportsPendingOnIdleModelSwitch: false,
  supportsNativeFork: false,
  supportsLiveSteer: true,
  supportsSteer: true,
  supportsAskMode: false,
  supportsTokenUsage: false,
  supportedWorkspacePermissions: ['read_only', 'ask'],
  defaultSandboxTier: 'seatbelt_ro',
  supportedSandboxTiers: ['seatbelt_ro'],
  supportsStreaming: true,
}

export const COMPUTER_PROVIDERS: Readonly<Record<ComputerProviderKind, ComputerProvider>> = {
  local_seatbelt: {
    kind: 'local_seatbelt',
    displayName: 'macOS Seatbelt (sandbox-exec)',
    sandboxTiers: ['seatbelt_ro', 'seatbelt_egress', 'seatbelt_rw'],
    supportsUdsProxy: true,
    supportsWritableRoots: true,
    resolveTier: (opts) => {
      if (opts?.preferredTier === 'seatbelt_egress') return 'seatbelt_egress'
      if (opts?.readOnly) return 'seatbelt_ro'
      if (opts?.preferredTier === 'seatbelt_ro') return 'seatbelt_ro'
      return 'seatbelt_rw'
    },
  },
  local_srt: {
    kind: 'local_srt',
    displayName: 'Anthropic srt (Seatbelt / Linux bwrap)',
    sandboxTiers: ['srt'],
    supportsUdsProxy: true,
    supportsWritableRoots: true,
    resolveTier: () => 'srt',
  },
  apple_container: {
    kind: 'apple_container',
    displayName: 'Apple Container MicroVM',
    sandboxTiers: ['microvm'],
    supportsUdsProxy: true,
    supportsWritableRoots: true,
    resolveTier: () => 'microvm',
  },
  ssh_remote: {
    kind: 'ssh_remote',
    displayName: 'SSH Remote Host',
    sandboxTiers: ['ssh_remote'],
    supportsUdsProxy: false,
    supportsWritableRoots: true,
    resolveTier: () => 'ssh_remote',
  },
}

export function resolveComputerProviderForTier(tier: SandboxTier): ComputerProvider {
  switch (tier) {
    case 'seatbelt_ro':
    case 'seatbelt_egress':
    case 'seatbelt_rw':
      return COMPUTER_PROVIDERS.local_seatbelt
    case 'srt':
      return COMPUTER_PROVIDERS.local_srt
    case 'microvm':
      return COMPUTER_PROVIDERS.apple_container
    case 'ssh_remote':
      return COMPUTER_PROVIDERS.ssh_remote
  }
}

export function resolveSandboxTierForProvider(
  providerKind: ComputerProviderKind,
  opts?: { readOnly?: boolean; preferredTier?: SandboxTier },
): SandboxTier {
  return COMPUTER_PROVIDERS[providerKind].resolveTier(opts)
}

export function resolveComputerProvider(opts: {
  runtimeId?: string
  preferredTier?: SandboxTier
  providerKind?: ComputerProviderKind
  readOnly?: boolean
  hasContainerCli?: boolean
  hasSrt?: boolean
  hasSeatbelt?: boolean
  hasSshHost?: boolean
} = {}): { provider: ComputerProvider; tier: SandboxTier; degraded: boolean; reason?: string } {
  const runtimeLower = (opts.runtimeId ?? '').trim().toLowerCase()
  const preferred = opts.preferredTier ?? (opts.providerKind ? resolveSandboxTierForProvider(opts.providerKind, opts) : undefined)

  if (preferred === 'ssh_remote' || opts.providerKind === 'ssh_remote') {
    if (opts.hasSshHost) {
      return {
        provider: COMPUTER_PROVIDERS.ssh_remote,
        tier: 'ssh_remote',
        degraded: false,
      }
    }
    const fallbackProvider = opts.hasSeatbelt === false && opts.hasSrt ? COMPUTER_PROVIDERS.local_srt : COMPUTER_PROVIDERS.local_seatbelt
    return {
      provider: fallbackProvider,
      tier: fallbackProvider.resolveTier({ readOnly: opts.readOnly }),
      degraded: true,
      reason: 'SSH remote host is not configured; falling back to local sandbox provider',
    }
  }

  if (preferred === 'microvm' || opts.providerKind === 'apple_container') {
    if (opts.hasContainerCli !== false) {
      return {
        provider: COMPUTER_PROVIDERS.apple_container,
        tier: 'microvm',
        degraded: false,
      }
    }
    if (runtimeLower === 'pty' || runtimeLower === 'opencode') {
      return {
        provider: COMPUTER_PROVIDERS.local_srt,
        tier: 'srt',
        degraded: true,
        reason: 'Apple container CLI unavailable; degrading to local_srt',
      }
    }
    const tier = COMPUTER_PROVIDERS.local_seatbelt.resolveTier({ readOnly: opts.readOnly })
    return {
      provider: COMPUTER_PROVIDERS.local_seatbelt,
      tier,
      degraded: true,
      reason: 'Apple container CLI unavailable; degrading to local_seatbelt',
    }
  }

  if (preferred === 'seatbelt_egress') {
    return {
      provider: COMPUTER_PROVIDERS.local_seatbelt,
      tier: 'seatbelt_egress',
      degraded: false,
    }
  }

  if ((runtimeLower === 'pty' || runtimeLower === 'opencode') && opts.hasSrt === false && opts.hasSeatbelt !== false && preferred !== 'srt') {
    return {
      provider: COMPUTER_PROVIDERS.local_seatbelt,
      tier: 'seatbelt_egress',
      degraded: false,
    }
  }

  if (preferred === 'srt' || opts.providerKind === 'local_srt' || runtimeLower === 'pty' || runtimeLower === 'opencode') {
    return {
      provider: COMPUTER_PROVIDERS.local_srt,
      tier: 'srt',
      degraded: false,
    }
  }

  const tier = COMPUTER_PROVIDERS.local_seatbelt.resolveTier({
    readOnly: opts.readOnly,
    preferredTier: preferred,
  })
  return {
    provider: COMPUTER_PROVIDERS.local_seatbelt,
    tier,
    degraded: false,
  }
}

export interface RuntimeProbeInput {
  cwd?: string
  sandboxTier?: SandboxTier
  workBrainDir?: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  skipCanary?: boolean
}

export interface RuntimeProbeResult {
  available: boolean
  version?: string
  missingDependencies?: string[]
  canaryPassed: boolean
  canaryDetail?: string
  supportedTiers: SandboxTier[]
}

export interface WarmTurnHandleMeta {
  readonly adapter?: RuntimeAdapter
  readonly warmReused?: boolean
  readonly allowedToolsHash?: string
  readonly systemPromptHash?: string
  readonly tokenExpiresAtMs?: number
  readonly namespace?: string
  /** Immutable security posture & workspace the live child process was launched with. */
  readonly launchedWorkspacePermission?: WorkspacePermission
  readonly launchedSandboxTier?: SandboxTier
  readonly launchedMaxSensitivity?: RuntimeSensitivity
  readonly launchedCwd?: string
  readonly launchedWorktreePath?: string
  readonly credentialFingerprint?: string
  /** Per-process cumulative costUsd baseline (resets to 0 on process eviction/respawn). */
  processReportedCostUsd?: number
}

export interface RuntimeSessionHandle {
  sessionId: string
  runId: string
  runtimeId: string
  pid?: number
  pgid?: number
  nativeSessionId?: string
  /** True iff this handle actually loaded/resumed a prior native session (false when opened via session/new). */
  resumedNativeSession?: boolean
  sandboxTier: SandboxTier
  desiredSandboxTier?: SandboxTier
  appliedSandboxTier?: SandboxTier
  desiredModel?: string
  appliedModel?: string
  appliedEvidence?: string
  usedTokens?: number
  worktreePath?: string
  warmMeta?: WarmTurnHandleMeta
}

export interface RuntimeSteerInput {
  message: string
  action?: 'steer' | 'conclude_now' | 'rethink'
}

export interface RuntimeToolLocation {
  path: string
  line?: number
}

/** A file change the agent reported for a tool call (full texts; `oldText` is null for a new file). */
export interface RuntimeToolDiff {
  path: string
  oldText: string | null
  newText: string
}

export interface RuntimePlanEntry {
  content: string
  priority: string
  status: string
}

export type RuntimeEvent =
  | {
      type: 'started'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      pid?: number
      pgid?: number
      nativeSessionId?: string
    }
  | {
      type: 'delta'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      text: string
      channel?: 'output' | 'reasoning'
    }
  | {
      type: 'tool_call'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      toolName: string
      callId?: string
      input?: unknown
      kind?: string
      locations?: readonly RuntimeToolLocation[]
      diffs?: readonly RuntimeToolDiff[]
    }
  | {
      type: 'tool_result'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      toolName: string
      callId?: string
      output?: unknown
      isError?: boolean
      kind?: string
      locations?: readonly RuntimeToolLocation[]
      diffs?: readonly RuntimeToolDiff[]
    }
  | {
      type: 'plan'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      entries: readonly RuntimePlanEntry[]
    }
  | {
      type: 'usage'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      /** Tokens currently in the agent's context window, out of `size`. */
      used: number
      size: number
      costUsd?: number
    }
  | {
      type: 'steered'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      message: string
    }
  | {
      type: 'completed'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      text?: string
      nativeSessionId?: string
      /** Why the agent ended the turn, when the protocol reports it (`end_turn`, `max_tokens`, ...). */
      stopReason?: string
      usage?: {
        inputTokens: number
        cachedInputTokens: number
        outputTokens: number
        totalTokens: number
        costUsd?: number
      }
      usedTokens?: number
    }
  | {
      type: 'aborted'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      reason: string
    }
  | {
      type: 'error'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      code?: string
      message: string
      fatal?: boolean
    }
  | {
      type: 'model_switched'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      model: string
      status: 'applied' | 'pending_on_idle'
      evidence?: string
    }
  | {
      type: 'exited'
      sessionId: string
      runId: string
      runtimeId: string
      ts: string
      exitCode: number | null
      signal?: string | null
    }

export interface RuntimeAdapter {
  readonly id: string
  capabilities?(): RuntimeCapabilities
  probe(input?: RuntimeProbeInput): Promise<RuntimeProbeResult>
  start(input: RuntimeStartInput): Promise<RuntimeSessionHandle>
  steer(handle: RuntimeSessionHandle, input: RuntimeSteerInput): Promise<void>
  events(handle: RuntimeSessionHandle): AsyncIterable<RuntimeEvent>
  switchModel?(handle: RuntimeSessionHandle, model: string): Promise<RuntimeSwitchModelResult>
  fork?(handle: RuntimeSessionHandle, opts?: { prompt?: string }): Promise<RuntimeForkResult>
  resize?(handle: RuntimeSessionHandle, cols: number, rows: number): Promise<void>
  abort(handle: RuntimeSessionHandle, reason?: string): Promise<void>
  dispose(handle: RuntimeSessionHandle): Promise<void>
}

export function getRuntimeCapabilities(adapter: RuntimeAdapter): RuntimeCapabilities {
  return adapter.capabilities?.() ?? DEFAULT_RUNTIME_CAPABILITIES
}

export { RuntimeSandboxError }
export type { RuntimeSandboxErrorCode, RuntimeSandboxErrorOptions }

export class RuntimeRegistry {
  private readonly adapters = new Map<string, RuntimeAdapter>()

  register(adapter: RuntimeAdapter): void {
    const id = adapter.id.trim()
    if (!id) {
      throw new Error('RuntimeAdapter id must be non-empty')
    }
    this.adapters.set(id, adapter)
  }

  unregister(id: string): boolean {
    return this.adapters.delete(id)
  }

  /**
   * A bare name (`codex`, `claude`: the retired built-in runtimes) resolves to the owner's ACP
   * agent of that name, so existing specs keep working once the agent is installed.
   */
  get(id: string): RuntimeAdapter | undefined {
    return this.adapters.get(id) ?? (id.includes(':') ? undefined : this.adapters.get(`acp:${id}`))
  }

  require(id: string): RuntimeAdapter {
    const found = this.get(id)
    if (!found) {
      throw new Error(`RuntimeAdapter not registered: ${id}`)
    }
    return found
  }

  has(id: string): boolean {
    return this.get(id) !== undefined
  }

  list(): RuntimeAdapter[] {
    return [...this.adapters.values()]
  }

  async probeAll(input?: RuntimeProbeInput): Promise<Record<string, RuntimeProbeResult>> {
    const out: Record<string, RuntimeProbeResult> = {}
    await Promise.all(
      [...this.adapters.entries()].map(async ([id, adapter]) => {
        out[id] = await adapter.probe(input)
      }),
    )
    return out
  }
}

export class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly history: T[] = []
  private readonly maxHistory: number
  private droppedCount = 0
  private readonly waiters: Array<{
    resolve: (result: IteratorResult<T>) => void
    reject: (err: unknown) => void
  }> = []
  private closed = false
  private failure: unknown = undefined

  constructor(maxHistory = 10_000) {
    this.maxHistory = Math.max(1, maxHistory)
  }

  push(item: T): void {
    if (this.closed) return
    if (this.history.length >= this.maxHistory) {
      this.history.shift()
      this.droppedCount++
    }
    this.history.push(item)
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!
      waiter.resolve({ value: item, done: false })
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!
      waiter.resolve({ value: undefined as unknown as T, done: true })
    }
  }

  fail(err: unknown): void {
    if (this.closed) return
    this.closed = true
    this.failure = err
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!
      waiter.reject(err)
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    let cursor = 0
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (cursor < this.droppedCount) {
          cursor = this.droppedCount
        }
        const localIdx = cursor - this.droppedCount
        if (localIdx < this.history.length) {
          const value = this.history[localIdx]!
          cursor++
          return Promise.resolve({ value, done: false })
        }
        if (this.failure !== undefined) {
          return Promise.reject(this.failure)
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true })
        }
        return new Promise<IteratorResult<T>>((resolve, reject) => {
          this.waiters.push({
            resolve: (res) => {
              if (!res.done) {
                cursor = this.droppedCount + this.history.length
              }
              resolve(res)
            },
            reject,
          })
        })
      },
    }
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'EPERM'
  }
}

export async function terminateProcessGroup(
  pid?: number,
  pgid?: number,
  opts: { graceMs?: number } = {},
): Promise<void> {
  const targetGroup = pgid && pgid > 0 ? pgid : pid && pid > 0 ? pid : undefined
  if (!targetGroup) return

  const sendSignal = (sig: NodeJS.Signals): boolean => {
    try {
      process.kill(-targetGroup, sig)
      return true
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ESRCH') {
        if (pid && pid > 0) {
          try {
            process.kill(pid, sig)
            return true
          } catch {
            return false
          }
        }
        return false
      }
      if (pid && pid > 0) {
        try {
          process.kill(pid, sig)
          return true
        } catch {
          return false
        }
      }
      return false
    }
  }

  if (!sendSignal('SIGTERM')) {
    return
  }

  const graceMs = opts.graceMs ?? 300
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline) {
    if (!isProcessAlive(targetGroup) && (!pid || !isProcessAlive(pid))) {
      return
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 10)
      t.unref?.()
    })
  }

  sendSignal('SIGKILL')
}
