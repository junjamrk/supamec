import { legacyRiskFlag } from '../storage/migrations/outbound-and-proactivity.ts'
import { ensureUnifiedMattersReviewerSchema } from '../storage/migrations/099-unified-matters-reviewer.ts'
import type { DatabaseSync } from 'node:sqlite'
import { sendChannelSchema, type ExtensibleSendChannel } from '../domain.ts'
import { requireText, validTime } from './intent-policy.ts'
import { OutboundError, type ChannelRecord, type StopState } from './intent-types.ts'

export function hasV3SchemaDb(db: DatabaseSync): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='channels'").get()
    && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='policy_dials'").get()
    && db.prepare("SELECT 1 FROM pragma_table_info('personal_outbound_intents') WHERE name='visible_at'").get(),
  )
}

export function listChannelsDb(db: DatabaseSync): ChannelRecord[] {
  if (!hasV3SchemaDb(db)) return []
  const rows = db.prepare('SELECT * FROM channels ORDER BY channel_id ASC').all()
  return rows.map(row => ({
    channelId: String(row.channel_id) as ExtensibleSendChannel,
    packId: String(row.pack_id),
    kind: String(row.kind),
    displayName: String(row.display_name),
    requiresRedlineCheck: Number(row.requires_redline_check) === 1,
    createdAt: String(row.created_at),
  }))
}

export function getChannelDb(db: DatabaseSync, channelId: string): ChannelRecord | null {
  if (!hasV3SchemaDb(db)) return null
  const row = db.prepare('SELECT * FROM channels WHERE channel_id = ?').get(channelId)
  if (!row) return null
  return {
    channelId: String(row.channel_id) as ExtensibleSendChannel,
    packId: String(row.pack_id),
    kind: String(row.kind),
    displayName: String(row.display_name),
    requiresRedlineCheck: Number(row.requires_redline_check) === 1,
    createdAt: String(row.created_at),
  }
}

export function registerChannelDb(
  db: DatabaseSync,
  input: {
    channelId: string
    packId: string
    kind: string
    displayName: string
    requiresRedlineCheck?: boolean
  },
): ChannelRecord {
  if (!hasV3SchemaDb(db)) {
    throw new OutboundError(409, 'invalid_state', 'Channel registry requires migration 035-policy-and-channels')
  }
  const parsedId = sendChannelSchema.safeParse(input.channelId)
  if (!parsedId.success) {
    throw new OutboundError(400, 'invalid_state', `Invalid channelId '${input.channelId}'`)
  }
  const channelId = parsedId.data
  const packId = requireText(input.packId, 'packId')
  const kind = requireText(input.kind, 'kind')
  const displayName = requireText(input.displayName, 'displayName')
  const reqRedline = input.requiresRedlineCheck !== false ? 1 : 0
  db.prepare(`
    INSERT INTO channels (channel_id, pack_id, kind, display_name, requires_redline_check, created_at)
    VALUES (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    ON CONFLICT(channel_id) DO UPDATE SET
      pack_id = excluded.pack_id,
      kind = excluded.kind,
      display_name = excluded.display_name,
      requires_redline_check = excluded.requires_redline_check
  `).run(channelId, packId, kind, displayName, reqRedline)
  return getChannelDb(db, channelId)!
}

export function assertChannelRegisteredDb(db: DatabaseSync, channelId: string): ChannelRecord {
  const parsed = sendChannelSchema.safeParse(channelId)
  if (!parsed.success) {
    throw new OutboundError(400, 'invalid_state', `Invalid send channel '${channelId}'`)
  }
  let found = getChannelDb(db, parsed.data)
  if (!found && (parsed.data === 'manual' || parsed.data === 'auto' || parsed.data === 'auto_risk')) {
    found = registerChannelDb(db, {
      channelId: parsed.data,
      packId: 'core',
      kind: 'im',
      displayName: parsed.data,
      requiresRedlineCheck: true,
    })
  }
  if (!found) {
    throw new OutboundError(400, 'invalid_state', `Unregistered send channel '${channelId}'`)
  }
  return found
}

export function readStopRowDb(db: DatabaseSync, owner: string): StopState {
  const row = db
    .prepare('SELECT stopped, stopped_at, reason, updated_at FROM outbound_settings WHERE owner = ?')
    .get(owner)
  if (!row) {
    return { owner, stopped: false, stoppedAt: null, reason: null, updatedAt: 0 }
  }
  return {
    owner,
    stopped: Number(row.stopped) === 1,
    stoppedAt: row.stopped_at == null ? null : Number(row.stopped_at),
    reason: row.reason == null ? null : String(row.reason),
    updatedAt: Number(row.updated_at),
  }
}

export function resolveRiskAutoSendColumnDb(db: DatabaseSync): string | null {
  const cols = db
    .prepare("SELECT name FROM pragma_table_info('outbound_settings')")
    .all() as Array<{ name?: string }>
  return cols.find(c => c.name === 'allow_risk_auto_send')?.name
    ?? cols.find(c => c.name === legacyRiskFlag)?.name
    ?? null
}

export function getAllowRiskAutoSendDb(db: DatabaseSync, owner: string): boolean {
  const normalizedOwner = requireText(owner, 'owner')
  const col = resolveRiskAutoSendColumnDb(db)
  if (!col) return false
  const row = db
    .prepare(`SELECT ${col} AS allow_flag FROM outbound_settings WHERE owner = ?`)
    .get(normalizedOwner)
  return Number(row?.allow_flag ?? 0) === 1
}

export function setAllowRiskAutoSendDb(
  db: DatabaseSync,
  write: <T>(work: () => T) => T,
  owner: string,
  allow: boolean,
  at: number,
): { owner: string; allowRiskAutoSend: boolean; updatedAt: number } {
  const normalizedOwner = requireText(owner, 'owner')
  const timestamp = validTime(at)
  const allowFlag = allow ? 1 : 0
  const col = resolveRiskAutoSendColumnDb(db)
  return write(() => {
    if (col) {
      db.prepare(`
        INSERT INTO outbound_settings(owner, stopped, stopped_at, reason, updated_at, ${col})
        VALUES (?, 0, NULL, NULL, ?, ?)
        ON CONFLICT(owner) DO UPDATE SET
          ${col} = excluded.${col},
          updated_at = excluded.updated_at
      `).run(normalizedOwner, timestamp, allowFlag)
    }
    return {
      owner: normalizedOwner,
      allowRiskAutoSend: allow,
      updatedAt: timestamp,
    }
  })
}

export interface OutboundRuntimeConfigRecord {
  readonly owner: string
  readonly mode: 'observe' | 'live'
  readonly liveWrites: boolean
  readonly allowRiskAutoSend: boolean
  readonly maxConsecutiveAutoSends: number
  readonly maxConsecutiveFailures: number
  readonly breakerCooldownMs: number
  readonly updatedAt: number
}

export interface UpdateOutboundRuntimeConfigInput {
  readonly mode?: 'observe' | 'live'
  readonly liveWrites?: boolean
  readonly allowRiskAutoSend?: boolean
  readonly maxConsecutiveAutoSends?: number
  readonly maxConsecutiveFailures?: number
  readonly breakerCooldownMs?: number
}

export interface OutboundRuntimeDefaults {
  /** Used only while the owner has not chosen a mode. */
  readonly defaultLiveWrites?: boolean
  /** This process was started with an explicit `--observe-only`: no saved choice can turn sending on. */
  readonly observeLocked?: boolean
  readonly maxConsecutiveAutoSends?: number
  readonly maxConsecutiveFailures?: number
  readonly breakerCooldownMs?: number
}

function hasRuntimeConfigTable(db: DatabaseSync): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbound_runtime_config'").get())
}

export function getOutboundRuntimeConfigDb(
  db: DatabaseSync,
  owner: string,
  defaults: OutboundRuntimeDefaults = {},
): OutboundRuntimeConfigRecord {
  const saved = readSavedRuntimeConfig(db, owner, defaults)
  return defaults.observeLocked ? { ...saved, mode: 'observe', liveWrites: false } : saved
}

function readSavedRuntimeConfig(
  db: DatabaseSync,
  owner: string,
  defaults: OutboundRuntimeDefaults,
): OutboundRuntimeConfigRecord {
  const normalizedOwner = requireText(owner, 'owner')
  const legacyRisk = getAllowRiskAutoSendDb(db, normalizedOwner)
  const fallbackLive = defaults.defaultLiveWrites ?? true
  const fallbackAuto = defaults.maxConsecutiveAutoSends ?? 2
  const fallbackFail = defaults.maxConsecutiveFailures ?? 3
  const fallbackCool = defaults.breakerCooldownMs ?? 1_800_000

  if (!hasRuntimeConfigTable(db)) {
    return {
      owner: normalizedOwner,
      mode: fallbackLive ? 'live' : 'observe',
      liveWrites: fallbackLive,
      allowRiskAutoSend: legacyRisk,
      maxConsecutiveAutoSends: fallbackAuto,
      maxConsecutiveFailures: fallbackFail,
      breakerCooldownMs: fallbackCool,
      updatedAt: 0,
    }
  }
  const row = db.prepare(`
    SELECT live_writes, allow_risk_auto_send, max_consecutive_auto_sends,
           max_consecutive_failures, breaker_cooldown_ms, updated_at_ms
    FROM outbound_runtime_config
    WHERE owner = ?
  `).get(normalizedOwner) as Record<string, unknown> | undefined
  if (!row) {
    return {
      owner: normalizedOwner,
      mode: fallbackLive ? 'live' : 'observe',
      liveWrites: fallbackLive,
      allowRiskAutoSend: legacyRisk,
      maxConsecutiveAutoSends: fallbackAuto,
      maxConsecutiveFailures: fallbackFail,
      breakerCooldownMs: fallbackCool,
      updatedAt: 0,
    }
  }
  const liveWrites = Number(row.live_writes) === 1
  return {
    owner: normalizedOwner,
    mode: liveWrites ? 'live' : 'observe',
    liveWrites,
    allowRiskAutoSend: Number(row.allow_risk_auto_send) === 1 || legacyRisk,
    maxConsecutiveAutoSends: Math.max(1, Number(row.max_consecutive_auto_sends ?? fallbackAuto)),
    maxConsecutiveFailures: Math.max(1, Number(row.max_consecutive_failures ?? fallbackFail)),
    breakerCooldownMs: Math.max(1_000, Number(row.breaker_cooldown_ms ?? fallbackCool)),
    updatedAt: Number(row.updated_at_ms ?? 0),
  }
}

export function setOutboundRuntimeConfigDb(
  db: DatabaseSync,
  write: <T>(work: () => T) => T,
  owner: string,
  patch: UpdateOutboundRuntimeConfigInput,
  at: number,
  defaults: OutboundRuntimeDefaults = {},
): OutboundRuntimeConfigRecord {
  const normalizedOwner = requireText(owner, 'owner')
  const timestamp = validTime(at)
  return write(() => {
    ensureUnifiedMattersReviewerSchema(db)
    const prev = readSavedRuntimeConfig(db, normalizedOwner, defaults)
    const liveWrites = patch.liveWrites !== undefined
      ? patch.liveWrites
      : patch.mode !== undefined
        ? patch.mode === 'live'
        : prev.liveWrites
    if (defaults.observeLocked && (patch.liveWrites === true || patch.mode === 'live')) {
      throw new OutboundError(409, 'invalid_state', 'Core was started with --observe-only; restart it without that flag to turn sending on')
    }
    const allowRiskAutoSend = patch.allowRiskAutoSend ?? prev.allowRiskAutoSend
    const maxConsecutiveAutoSends = patch.maxConsecutiveAutoSends ?? prev.maxConsecutiveAutoSends
    const maxConsecutiveFailures = patch.maxConsecutiveFailures ?? prev.maxConsecutiveFailures
    const breakerCooldownMs = patch.breakerCooldownMs ?? prev.breakerCooldownMs

    if (!Number.isSafeInteger(maxConsecutiveAutoSends) || maxConsecutiveAutoSends < 1) {
      throw new OutboundError(400, 'invalid_state', 'maxConsecutiveAutoSends must be >= 1')
    }
    if (!Number.isSafeInteger(maxConsecutiveFailures) || maxConsecutiveFailures < 1) {
      throw new OutboundError(400, 'invalid_state', 'maxConsecutiveFailures must be >= 1')
    }
    if (!Number.isSafeInteger(breakerCooldownMs) || breakerCooldownMs < 1_000) {
      throw new OutboundError(400, 'invalid_state', 'breakerCooldownMs must be >= 1000')
    }

    db.prepare(`
      INSERT INTO outbound_runtime_config (
        owner, live_writes, allow_risk_auto_send, max_consecutive_auto_sends,
        max_consecutive_failures, breaker_cooldown_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner) DO UPDATE SET
        live_writes = excluded.live_writes,
        allow_risk_auto_send = excluded.allow_risk_auto_send,
        max_consecutive_auto_sends = excluded.max_consecutive_auto_sends,
        max_consecutive_failures = excluded.max_consecutive_failures,
        breaker_cooldown_ms = excluded.breaker_cooldown_ms,
        updated_at_ms = excluded.updated_at_ms
    `).run(
      normalizedOwner,
      liveWrites ? 1 : 0,
      allowRiskAutoSend ? 1 : 0,
      maxConsecutiveAutoSends,
      maxConsecutiveFailures,
      breakerCooldownMs,
      timestamp,
    )

    // Keep legacy `outbound_settings` risk flag synchronized for existing readers.
    const col = resolveRiskAutoSendColumnDb(db)
    if (col) {
      db.prepare(`
        INSERT INTO outbound_settings(owner, stopped, stopped_at, reason, updated_at, ${col})
        VALUES (?, 0, NULL, NULL, ?, ?)
        ON CONFLICT(owner) DO UPDATE SET
          ${col} = excluded.${col},
          updated_at = excluded.updated_at
      `).run(normalizedOwner, timestamp, allowRiskAutoSend ? 1 : 0)
    }

    return getOutboundRuntimeConfigDb(db, normalizedOwner, defaults)
  })
}
