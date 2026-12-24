import type {
  RuntimeAdapter,
  RuntimePermissionBridge,
  RuntimeSensitivity,
  RuntimeSessionHandle,
  SandboxTier,
  WorkspacePermission,
} from './adapter.ts'

export interface WarmCapableRuntimeAdapter extends RuntimeAdapter {
  isSessionWarm(sessionId: string): boolean
  parkWarm?(handle: RuntimeSessionHandle): boolean
  continueTurn(
    handle: RuntimeSessionHandle,
    input: { prompt: string; timeoutMs?: number; permissionBridge?: RuntimePermissionBridge },
  ): Promise<void>
  cancelTurnKeepingWarm?(handle: RuntimeSessionHandle, reason?: string): Promise<boolean>
  credentialFingerprint?(): string | undefined
  isLocalOnlyCompatible?(): boolean
}

export function isWarmCapableAdapter(adapter: RuntimeAdapter | undefined): adapter is WarmCapableRuntimeAdapter {
  if (!adapter) return false
  const candidate = adapter as Partial<WarmCapableRuntimeAdapter>
  return typeof candidate.isSessionWarm === 'function' && typeof candidate.continueTurn === 'function'
}

export interface ParkedWarmAcpEntry {
  readonly namespace: string
  readonly sessionId: string
  readonly owner: string
  readonly role: string
  readonly trustDomainId: string
  readonly runtimeId: string
  readonly cwd: string
  readonly worktreePath?: string
  readonly model: string
  readonly workspacePermission: WorkspacePermission
  readonly sandboxTier: SandboxTier
  readonly maxSensitivity?: RuntimeSensitivity
  readonly allowedToolsHash: string
  readonly systemPromptHash: string
  readonly credentialFingerprint?: string
  readonly tokenExpiresAtMs?: number
  readonly adapter: WarmCapableRuntimeAdapter
  readonly handle: RuntimeSessionHandle
  readonly revokeToken: () => void
  readonly parkedAtMs: number
  readonly lastTurnAtMs: number
  idleTimer?: NodeJS.Timeout
}

export interface WarmAcpMatchCriteria {
  readonly namespace?: string
  readonly owner: string
  readonly runtimeId: string
  readonly cwd: string
  readonly worktreePath?: string
  readonly model?: string
  readonly trustDomainId: string
  readonly workspacePermission: WorkspacePermission
  readonly sandboxTier: SandboxTier
  readonly maxSensitivity?: RuntimeSensitivity
  readonly allowedToolsHash: string
  readonly systemPromptHash: string
  readonly credentialFingerprint?: string
}

export interface WarmAcpSessionPoolOptions {
  /** Idle TTL before a parked warm ACP process is recycled (default: 30 minutes). */
  readonly idleTtlMs?: number
  readonly maxWarmSessions?: number
  readonly nowMs?: () => number
  readonly onDiagnostic?: (message: string) => void
}

const DEFAULT_WARM_IDLE_TTL_MS = 30 * 60_000
const DEFAULT_MAX_WARM_SESSIONS = 16
const TOKEN_EXPIRY_SAFETY_MARGIN_MS = 5 * 60_000

/**
 * Keeps Chief and trust-domain-isolated worker ACP processes warm across turns (A2),
 * eliminating per-turn process spawn overhead while preserving strict per-engine namespace
 * isolation, full authority/instruction/token-expiry matching, token revocation on teardown,
 * idle eviction, and crash recovery.
 */
export class WarmAcpSessionPool {
  private readonly idleTtlMs: number
  private readonly maxWarmSessions: number
  private readonly nowMs: () => number
  private readonly onDiagnostic: (message: string) => void
  private readonly parked = new Map<string, ParkedWarmAcpEntry>()
  private exitHookRegistered = false

  constructor(options: WarmAcpSessionPoolOptions = {}) {
    this.idleTtlMs = Math.max(1_000, Math.floor(options.idleTtlMs ?? DEFAULT_WARM_IDLE_TTL_MS))
    this.maxWarmSessions = Math.max(1, Math.floor(options.maxWarmSessions ?? DEFAULT_MAX_WARM_SESSIONS))
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.onDiagnostic = options.onDiagnostic ?? ((msg) => {
      process.stderr.write(`[supamec][warm-acp-pool] ${msg}\n`)
    })
  }

  private mapKey(namespace: string | undefined, sessionId: string): string {
    return `${namespace ?? ''}\0${sessionId}`
  }

  private ensureExitCleanup(): void {
    if (this.exitHookRegistered) return
    this.exitHookRegistered = true
    process.once('exit', () => {
      for (const entry of this.parked.values()) {
        clearTimeout(entry.idleTimer)
        const target = entry.handle.pgid ?? entry.handle.pid
        if (target && target > 0) {
          try { process.kill(-target, 'SIGTERM') } catch {
            try { process.kill(target, 'SIGTERM') } catch { /* already exited */ }
          }
        }
      }
      this.parked.clear()
    })
  }

  size(): number {
    return this.parked.size
  }

  hasWarm(sessionId: string, namespace?: string): boolean {
    if (namespace !== undefined) {
      const entry = this.parked.get(this.mapKey(namespace, sessionId))
      return Boolean(entry && entry.adapter.isSessionWarm(sessionId))
    }
    for (const entry of this.parked.values()) {
      if (entry.sessionId === sessionId && entry.adapter.isSessionWarm(sessionId)) return true
    }
    return false
  }

  listParked(owner?: string): readonly Omit<ParkedWarmAcpEntry, 'adapter' | 'revokeToken' | 'idleTimer'>[] {
    const out: Array<Omit<ParkedWarmAcpEntry, 'adapter' | 'revokeToken' | 'idleTimer'>> = []
    for (const entry of this.parked.values()) {
      if (owner && entry.owner !== owner) continue
      const { adapter: _a, revokeToken: _r, idleTimer: _t, ...view } = entry
      out.push(view)
    }
    return out
  }

  /**
   * Acquires a warm parked ACP session if it is still alive and matches the exact namespace,
   * owner, runtime, workspace, permission, sandbox tier, tool/instruction hashes, model,
   * trust domain, and non-expiring MCP token. Stale or dead entries are evicted cleanly.
   */
  async acquire(
    sessionId: string,
    match: WarmAcpMatchCriteria,
  ): Promise<{
    adapter: WarmCapableRuntimeAdapter
    handle: RuntimeSessionHandle
    revokeToken: () => void
    tokenExpiresAtMs?: number
  } | null> {
    const key = this.mapKey(match.namespace, sessionId)
    const entry = this.parked.get(key)
    if (!entry) return null
    clearTimeout(entry.idleTimer)
    this.parked.delete(key)

    const tokenExpired = entry.tokenExpiresAtMs !== undefined
      && this.nowMs() >= entry.tokenExpiresAtMs - TOKEN_EXPIRY_SAFETY_MARGIN_MS

    const compatible =
      !tokenExpired
      && entry.owner === match.owner
      && entry.runtimeId === match.runtimeId
      && entry.cwd === match.cwd
      && entry.worktreePath === match.worktreePath
      && entry.trustDomainId === match.trustDomainId
      && entry.workspacePermission === match.workspacePermission
      && entry.sandboxTier === match.sandboxTier
      && (entry.maxSensitivity ?? 'normal') === (match.maxSensitivity ?? 'normal')
      && entry.allowedToolsHash === match.allowedToolsHash
      && entry.systemPromptHash === match.systemPromptHash
      && entry.credentialFingerprint === match.credentialFingerprint
      && (!match.model || entry.model === match.model)
      && entry.adapter.isSessionWarm(sessionId)

    if (!compatible) {
      await this.disposeEntry(entry)
      return null
    }
    return {
      adapter: entry.adapter,
      handle: entry.handle,
      revokeToken: entry.revokeToken,
      ...(entry.tokenExpiresAtMs !== undefined ? { tokenExpiresAtMs: entry.tokenExpiresAtMs } : {}),
    }
  }

  /**
   * Parks an alive warm ACP session after a completed turn so the next turn skips process
   * spawn, `initialize`, and `session/new`.
   */
  park(entry: Omit<ParkedWarmAcpEntry, 'parkedAtMs' | 'idleTimer' | 'namespace'> & { readonly namespace?: string }): boolean {
    if (!entry.adapter.isSessionWarm(entry.sessionId)) return false
    const ns = entry.namespace ?? ''
    const key = this.mapKey(ns, entry.sessionId)
    const existing = this.parked.get(key)
    if (existing && existing.handle !== entry.handle) {
      void this.evictKey(key)
    }
    if (this.parked.size >= this.maxWarmSessions) {
      const oldest = [...this.parked.entries()].sort((a, b) => a[1].parkedAtMs - b[1].parkedAtMs)[0]
      if (oldest) void this.evictKey(oldest[0])
    }
    if (entry.adapter.parkWarm && !entry.adapter.parkWarm(entry.handle)) {
      return false
    }
    this.ensureExitCleanup()
    const full: ParkedWarmAcpEntry = { ...entry, namespace: ns, parkedAtMs: this.nowMs() }
    const remainingTokenMs = entry.tokenExpiresAtMs !== undefined
      ? Math.max(1_000, entry.tokenExpiresAtMs - TOKEN_EXPIRY_SAFETY_MARGIN_MS - full.parkedAtMs)
      : this.idleTtlMs
    const ttl = Math.min(this.idleTtlMs, remainingTokenMs)
    full.idleTimer = setTimeout(() => {
      void this.evictKey(key)
    }, ttl)
    full.idleTimer.unref?.()
    this.parked.set(key, full)
    return true
  }

  private async evictKey(key: string): Promise<boolean> {
    const entry = this.parked.get(key)
    if (!entry) return false
    clearTimeout(entry.idleTimer)
    this.parked.delete(key)
    await this.disposeEntry(entry)
    return true
  }

  async evict(sessionId: string, namespace?: string): Promise<boolean> {
    if (namespace !== undefined) return this.evictKey(this.mapKey(namespace, sessionId))
    const keys = [...this.parked.entries()].filter(([, e]) => e.sessionId === sessionId).map(([k]) => k)
    if (keys.length === 0) return false
    await Promise.all(keys.map(k => this.evictKey(k)))
    return true
  }

  async evictRuntime(runtimeId: string): Promise<number> {
    const keys = [...this.parked.entries()].filter(([, e]) => e.runtimeId === runtimeId).map(([k]) => k)
    await Promise.all(keys.map(k => this.evictKey(k)))
    return keys.length
  }

  async disposeNamespace(namespace: string): Promise<number> {
    const keys = [...this.parked.entries()].filter(([, e]) => e.namespace === namespace).map(([k]) => k)
    await Promise.all(keys.map(k => this.evictKey(k)))
    return keys.length
  }

  async disposeOwner(owner: string): Promise<number> {
    const keys = [...this.parked.entries()].filter(([, e]) => e.owner === owner).map(([k]) => k)
    await Promise.all(keys.map(k => this.evictKey(k)))
    return keys.length
  }

  async disposeAll(): Promise<void> {
    const keys = [...this.parked.keys()]
    await Promise.all(keys.map(k => this.evictKey(k)))
  }

  private async disposeEntry(entry: ParkedWarmAcpEntry): Promise<void> {
    try {
      entry.revokeToken()
    } catch (err) {
      this.onDiagnostic(`token revocation failed for ${entry.sessionId}: ${err instanceof Error ? err.message : String(err)}`)
    }
    try {
      await entry.adapter.dispose(entry.handle)
    } catch (err) {
      this.onDiagnostic(`adapter dispose failed for ${entry.sessionId}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

export const defaultWarmAcpPool = new WarmAcpSessionPool()
export { WarmAgentSessionManager, type WarmAgentSessionManagerOptions } from './warm-acp-manager.ts'
