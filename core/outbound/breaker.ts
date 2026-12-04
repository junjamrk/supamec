import type { DatabaseSync } from 'node:sqlite'

export const P1_INITIATIVE = 0 as const
export const P1_GATE = 'default' as const
export const DEFAULT_MAX_CONSECUTIVE_AUTO_SENDS = 2

export interface BreakerState {
  consecutiveAuto: number
  trippedAt: number | null
  updatedAt: number
}

export type AutoSendDecision =
  | { allowed: true, remaining: number }
  | { allowed: false, reason: 'p1_manual_only' | 'breaker_tripped', state: BreakerState }

export interface AutoSendBreakerOptions {
  maxConsecutiveAutoSends?: number
  autoSendEnabled?: boolean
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

function validMax(value: number | undefined): number {
  const max = value ?? DEFAULT_MAX_CONSECUTIVE_AUTO_SENDS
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

/** Dormant in P1 (initiative = 0, gate = 'default'); persists consecutive auto-sends for future autonomy tiers. */
export class AutoSendBreaker {
  private readonly db: DatabaseSync
  private readonly maxConsecutiveAutoSends: number
  private readonly autoSendEnabled: boolean

  constructor(db: DatabaseSync, options: AutoSendBreakerOptions = {}) {
    this.db = db
    this.maxConsecutiveAutoSends = validMax(options.maxConsecutiveAutoSends)
    this.autoSendEnabled = options.autoSendEnabled === true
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

  private readRow(owner: string): BreakerState {
    const row = this.db
      .prepare('SELECT consecutive_auto, tripped_at, updated_at FROM outbound_breaker WHERE owner = ?')
      .get(owner)
    if (!row) return initialBreakerState(0)
    return {
      consecutiveAuto: Number(row.consecutive_auto),
      trippedAt: row.tripped_at == null ? null : Number(row.tripped_at),
      updatedAt: Number(row.updated_at),
    }
  }

  private saveRow(owner: string, state: BreakerState): BreakerState {
    this.db
      .prepare(`
        INSERT INTO outbound_breaker(owner, consecutive_auto, tripped_at, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(owner) DO UPDATE SET
          consecutive_auto = excluded.consecutive_auto,
          tripped_at = excluded.tripped_at,
          updated_at = excluded.updated_at
      `)
      .run(owner, state.consecutiveAuto, state.trippedAt, state.updatedAt)
    return state
  }

  getState(owner: string): BreakerState {
    return this.readRow(requireOwner(owner))
  }

  canAutoSend(owner: string): AutoSendDecision {
    return evaluateAutoSend(this.getState(owner), {
      maxConsecutiveAutoSends: this.maxConsecutiveAutoSends,
      autoSendEnabled: this.autoSendEnabled,
    })
  }

  recordAutoSend(owner: string, at: number): BreakerState {
    const normalizedOwner = requireOwner(owner)
    const timestamp = validTime(at)
    return this.write(() => {
      const next = applyAutoSend(this.readRow(normalizedOwner), timestamp, this.maxConsecutiveAutoSends)
      return this.saveRow(normalizedOwner, next)
    })
  }

  recordHumanIntervention(owner: string, at: number): BreakerState {
    const normalizedOwner = requireOwner(owner)
    const timestamp = validTime(at)
    return this.write(() => {
      const next = applyHumanIntervention(this.readRow(normalizedOwner), timestamp)
      return this.saveRow(normalizedOwner, next)
    })
  }
}
