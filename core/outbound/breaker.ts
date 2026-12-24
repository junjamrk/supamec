import type { DatabaseSync } from 'node:sqlite'

export const P1_INITIATIVE = 0 as const
export const P1_GATE = 'default' as const
export const DEFAULT_MAX_CONSECUTIVE_AUTO_SENDS = 2
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3
export const DEFAULT_BREAKER_COOLDOWN_MS = 1_800_000
export const DEFAULT_BREAKER_STREAM = '_default'
export const LEGACY_GLOBAL_STREAM = '_legacy_global'

export interface BreakerState {
  consecutiveAuto: number
  trippedAt: number | null
  updatedAt: number
}

export interface StreamBreakerDetails {
  owner: string
  stream: string
  consecutiveAutoSends: number
  windowStartedAt: number
  consecutiveFailures: number
  lockedUntil: number | null
}

export type AutoSendDecision =
  | { allowed: true, remaining: number }
  | { allowed: false, reason: 'p1_manual_only' | 'breaker_tripped', state: BreakerState }

export interface AutoSendBreakerOptions {
  maxConsecutiveAutoSends?: number
  autoSendEnabled?: boolean
  maxConsecutiveFailures?: number
  cooldownMs?: number
  nowMs?: () => number
}

function validTime(value: number): number {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError('Expected a valid host timestamp in milliseconds')
  }
  return value
}

function requireOwner(owner: string): string {
  if (typeof owner !== 'string' || owner.trim().length === 0) {
    throw new TypeError('Expected a non-empty owner')
  }
  return owner
}

function requireStream(stream: string | undefined): string {
  const value = stream ?? DEFAULT_BREAKER_STREAM
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError('Expected a non-empty stream')
  }
  return value
}

function validMax(value: number | undefined, fallback = DEFAULT_MAX_CONSECUTIVE_AUTO_SENDS): number {
  const max = value ?? fallback
  if (!Number.isSafeInteger(max) || max < 1) {
    throw new RangeError('maxConsecutiveAutoSends must be a positive safe integer')
  }
  return max
}

export function initialBreakerState(at = 0): BreakerState {
  return { consecutiveAuto: 0, trippedAt: null, updatedAt: validTime(at) }
}

export function evaluateAutoSend(
  state: BreakerState,
  options: AutoSendBreakerOptions = {},
): AutoSendDecision {
  const max = validMax(options.maxConsecutiveAutoSends)
  if (state.trippedAt !== null || state.consecutiveAuto >= max) {
    return { allowed: false, reason: 'breaker_tripped', state }
  }
  if (options.autoSendEnabled !== true) {
    return { allowed: false, reason: 'p1_manual_only', state }
  }
  return { allowed: true, remaining: max - state.consecutiveAuto }
}

export function applyAutoSend(
  state: BreakerState,
  at: number,
  maxConsecutiveAutoSends = DEFAULT_MAX_CONSECUTIVE_AUTO_SENDS,
): BreakerState {
  const timestamp = validTime(at)
  const max = validMax(maxConsecutiveAutoSends)
  const consecutiveAuto = state.consecutiveAuto + 1
  const trippedAt = state.trippedAt ?? (consecutiveAuto >= max ? timestamp : null)
  return { consecutiveAuto, trippedAt, updatedAt: timestamp }
}

export function applyHumanIntervention(_state: BreakerState, at: number): BreakerState {
  return { consecutiveAuto: 0, trippedAt: null, updatedAt: validTime(at) }
}

/** Stream-scoped `(owner, stream)` 2-consecutive-auto-send circuit breaker backed by `outbound_breaker_v2`. */
export class AutoSendBreaker {
  private readonly db: DatabaseSync
  private readonly maxConsecutiveAutoSends: number
  private readonly maxConsecutiveFailures: number
  private readonly autoSendEnabled: boolean
  private readonly cooldownMs: number
  private readonly nowMsFn: (() => number) | undefined

  constructor(db: DatabaseSync, options: AutoSendBreakerOptions = {}) {
    this.db = db
    this.maxConsecutiveAutoSends = validMax(options.maxConsecutiveAutoSends)
    this.maxConsecutiveFailures = validMax(options.maxConsecutiveFailures, DEFAULT_MAX_CONSECUTIVE_FAILURES)
    this.autoSendEnabled = options.autoSendEnabled === true
    const cooldown = options.cooldownMs ?? DEFAULT_BREAKER_COOLDOWN_MS
    if (!Number.isSafeInteger(cooldown) || cooldown < 1) {
      throw new RangeError('cooldownMs must be a positive safe integer')
    }
    this.cooldownMs = cooldown
    this.nowMsFn = options.nowMs
  }

  private hasV2Table(): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbound_breaker_v2'").get(),
    )
  }

  /** Constructor default thresholds, preserved when updating unrelated runtime mode fields (E6). */
  get defaultThresholds(): {
    readonly maxConsecutiveAutoSends: number
    readonly maxConsecutiveFailures: number
    readonly breakerCooldownMs: number
  } {
    return {
      maxConsecutiveAutoSends: this.maxConsecutiveAutoSends,
      maxConsecutiveFailures: this.maxConsecutiveFailures,
      breakerCooldownMs: this.cooldownMs,
    }
  }

  /** E6: Read persisted per-owner configurable circuit-breaker thresholds (falling back to constructor defaults). */
  getThresholds(owner: string): {
    readonly maxConsecutiveAutoSends: number
    readonly maxConsecutiveFailures: number
    readonly cooldownMs: number
  } {
    const normalizedOwner = requireOwner(owner)
    const hasConfig = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbound_runtime_config'").get(),
    )
    if (!hasConfig) {
      return {
        maxConsecutiveAutoSends: this.maxConsecutiveAutoSends,
        maxConsecutiveFailures: this.maxConsecutiveFailures,
        cooldownMs: this.cooldownMs,
      }
    }
    const row = this.db.prepare(`
      SELECT max_consecutive_auto_sends, max_consecutive_failures, breaker_cooldown_ms
      FROM outbound_runtime_config
      WHERE owner = ?
    `).get(normalizedOwner) as Record<string, unknown> | undefined
    if (!row) {
      return {
        maxConsecutiveAutoSends: this.maxConsecutiveAutoSends,
        maxConsecutiveFailures: this.maxConsecutiveFailures,
        cooldownMs: this.cooldownMs,
      }
    }
    return {
      maxConsecutiveAutoSends: Math.max(1, Number(row.max_consecutive_auto_sends ?? this.maxConsecutiveAutoSends)),
      maxConsecutiveFailures: Math.max(1, Number(row.max_consecutive_failures ?? this.maxConsecutiveFailures)),
      cooldownMs: Math.max(1_000, Number(row.breaker_cooldown_ms ?? this.cooldownMs)),
    }
  }

  private write<T>(work: () => T): T {
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT outbound_breaker_write' : 'BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec(nested ? 'RELEASE outbound_breaker_write' : 'COMMIT')
      return result
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO outbound_breaker_write; RELEASE outbound_breaker_write' : 'ROLLBACK')
      throw error
    }
  }

  private readDetails(owner: string, stream: string): StreamBreakerDetails {
    if (!this.hasV2Table()) {
      const row = this.db
        .prepare('SELECT consecutive_auto, tripped_at, updated_at FROM outbound_breaker WHERE owner = ?')
        .get(owner)
      if (!row) {
        return {
          owner,
          stream,
          consecutiveAutoSends: 0,
          windowStartedAt: 0,
          consecutiveFailures: 0,
          lockedUntil: null,
        }
      }
      return {
        owner,
        stream,
        consecutiveAutoSends: Number(row.consecutive_auto),
        windowStartedAt: Number(row.updated_at),
        consecutiveFailures: 0,
        lockedUntil: row.tripped_at == null ? null : Number(row.tripped_at),
      }
    }
    const row = this.db
      .prepare(`
        SELECT consecutive_auto_sends, window_started_at, consecutive_failures, locked_until
        FROM outbound_breaker_v2
        WHERE owner = ? AND stream = ?
      `)
      .get(owner, stream)
    if (!row) {
      return {
        owner,
        stream,
        consecutiveAutoSends: 0,
        windowStartedAt: 0,
        consecutiveFailures: 0,
        lockedUntil: null,
      }
    }
    return {
      owner,
      stream,
      consecutiveAutoSends: Number(row.consecutive_auto_sends),
      windowStartedAt: Number(row.window_started_at),
      consecutiveFailures: Number(row.consecutive_failures),
      lockedUntil: row.locked_until == null ? null : Number(row.locked_until),
    }
  }

  private saveDetails(details: StreamBreakerDetails): StreamBreakerDetails {
    if (!this.hasV2Table()) {
      this.db
        .prepare(`
          INSERT INTO outbound_breaker(owner, consecutive_auto, tripped_at, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(owner) DO UPDATE SET
            consecutive_auto = excluded.consecutive_auto,
            tripped_at = excluded.tripped_at,
            updated_at = excluded.updated_at
        `)
        .run(details.owner, details.consecutiveAutoSends, details.lockedUntil, details.windowStartedAt)
      return details
    }
    this.db
      .prepare(`
        INSERT INTO outbound_breaker_v2(
          owner, stream, consecutive_auto_sends, window_started_at, consecutive_failures, locked_until
        )
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner, stream) DO UPDATE SET
          consecutive_auto_sends = excluded.consecutive_auto_sends,
          window_started_at = excluded.window_started_at,
          consecutive_failures = excluded.consecutive_failures,
          locked_until = excluded.locked_until
      `)
      .run(
        details.owner,
        details.stream,
        details.consecutiveAutoSends,
        details.windowStartedAt,
        details.consecutiveFailures,
        details.lockedUntil,
      )
    return details
  }

  private toState(details: StreamBreakerDetails): BreakerState {
    return {
      consecutiveAuto: details.consecutiveAutoSends,
      trippedAt: details.lockedUntil,
      updatedAt: details.windowStartedAt,
    }
  }

  private resetExpiredIfNeeded(details: StreamBreakerDetails, at?: number): StreamBreakerDetails {
    const effectiveNow = at !== undefined ? validTime(at) : this.nowMsFn?.()
    if (effectiveNow === undefined || details.lockedUntil === null) return details
    if (details.lockedUntil > effectiveNow) return details
    return this.write(() => {
      const fresh = this.readDetails(details.owner, details.stream)
      if (fresh.lockedUntil === null || fresh.lockedUntil > effectiveNow) return fresh
      return this.saveDetails({
        owner: details.owner,
        stream: details.stream,
        consecutiveAutoSends: 0,
        windowStartedAt: effectiveNow,
        consecutiveFailures: 0,
        lockedUntil: null,
      })
    })
  }

  getStreamDetails(owner: string, stream = DEFAULT_BREAKER_STREAM, at?: number): StreamBreakerDetails {
    const details = this.readDetails(requireOwner(owner), requireStream(stream))
    return this.resetExpiredIfNeeded(details, at)
  }

  getState(owner: string, stream = DEFAULT_BREAKER_STREAM, at?: number): BreakerState {
    return this.toState(this.getStreamDetails(owner, stream, at))
  }

  canAutoSend(owner: string, stream = DEFAULT_BREAKER_STREAM, at?: number): AutoSendDecision {
    const { maxConsecutiveAutoSends } = this.getThresholds(owner)
    return evaluateAutoSend(this.getState(owner, stream, at), {
      maxConsecutiveAutoSends,
      autoSendEnabled: this.autoSendEnabled,
    })
  }

  recordAutoSend(owner: string, at: number, stream = DEFAULT_BREAKER_STREAM): BreakerState {
    const normalizedOwner = requireOwner(owner)
    const normalizedStream = requireStream(stream)
    const timestamp = validTime(at)
    const { maxConsecutiveAutoSends, cooldownMs } = this.getThresholds(normalizedOwner)
    return this.write(() => {
      const rawPrev = this.readDetails(normalizedOwner, normalizedStream)
      const prev = rawPrev.lockedUntil !== null && rawPrev.lockedUntil <= timestamp
        ? { ...rawPrev, consecutiveAutoSends: 0, consecutiveFailures: 0, lockedUntil: null }
        : rawPrev
      const activeLock = prev.lockedUntil !== null && prev.lockedUntil > timestamp ? prev.lockedUntil : null
      const next = applyAutoSend(this.toState(prev), timestamp, maxConsecutiveAutoSends)
      const lockedUntil = activeLock ?? (next.trippedAt !== null ? timestamp + cooldownMs : null)
      const saved = this.saveDetails({
        owner: normalizedOwner,
        stream: normalizedStream,
        consecutiveAutoSends: next.consecutiveAuto,
        windowStartedAt: next.updatedAt,
        consecutiveFailures: 0,
        lockedUntil,
      })
      return this.toState(saved)
    })
  }

  recordFailure(owner: string, at: number, stream = DEFAULT_BREAKER_STREAM): StreamBreakerDetails {
    const normalizedOwner = requireOwner(owner)
    const normalizedStream = requireStream(stream)
    const timestamp = validTime(at)
    const { maxConsecutiveFailures, cooldownMs } = this.getThresholds(normalizedOwner)
    return this.write(() => {
      const rawPrev = this.readDetails(normalizedOwner, normalizedStream)
      const prev = rawPrev.lockedUntil !== null && rawPrev.lockedUntil <= timestamp
        ? { ...rawPrev, consecutiveAutoSends: 0, consecutiveFailures: 0, lockedUntil: null }
        : rawPrev
      const activeLock = prev.lockedUntil !== null && prev.lockedUntil > timestamp ? prev.lockedUntil : null
      const consecutiveFailures = prev.consecutiveFailures + 1
      const lockedUntil = activeLock ?? (consecutiveFailures >= maxConsecutiveFailures ? timestamp + cooldownMs : null)
      return this.saveDetails({
        owner: normalizedOwner,
        stream: normalizedStream,
        consecutiveAutoSends: prev.consecutiveAutoSends,
        windowStartedAt: prev.windowStartedAt || timestamp,
        consecutiveFailures,
        lockedUntil,
      })
    })
  }

  recordHumanIntervention(owner: string, at: number, stream = DEFAULT_BREAKER_STREAM): BreakerState {
    const normalizedOwner = requireOwner(owner)
    const normalizedStream = requireStream(stream)
    const timestamp = validTime(at)
    return this.write(() => {
      const prev = this.readDetails(normalizedOwner, normalizedStream)
      const next = applyHumanIntervention(this.toState(prev), timestamp)
      const saved = this.saveDetails({
        owner: normalizedOwner,
        stream: normalizedStream,
        consecutiveAutoSends: next.consecutiveAuto,
        windowStartedAt: next.updatedAt,
        consecutiveFailures: 0,
        lockedUntil: next.trippedAt,
      })
      return this.toState(saved)
    })
  }
}
