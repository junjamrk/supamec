import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

/**
 * Devices paired for remote access. A device token is 32 random bytes shown once at pairing; only its
 * SHA-256 is stored, so a copied database cannot be used to sign in. Revocation is immediate: the
 * next request with that token is refused.
 */

export interface RemoteDevice {
  deviceId: string
  name: string
  createdAt: number
  lastSeenAt: number | null
  /** Tailscale login that last used this device token. Informational only; never used for auth. */
  lastSeenLogin: string | null
  revokedAt: number | null
}

export interface PairedDevice {
  device: RemoteDevice
  /** Shown once. Not recoverable afterwards. */
  token: string
}

const TOKEN_PREFIX = 'smd_'
const MAX_ACTIVE_DEVICES = 20
/** Coalesces last-seen writes so a stream of requests does not write on every call. */
const LAST_SEEN_RESOLUTION_MS = 60_000

export class RemoteDeviceLimitError extends Error {
  constructor() { super(`At most ${MAX_ACTIVE_DEVICES} devices can be paired; revoke one first`) }
}

export function hashDeviceToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

function toDevice(row: Record<string, unknown>): RemoteDevice {
  return {
    deviceId: String(row.device_id),
    name: String(row.name),
    createdAt: Number(row.created_at),
    lastSeenAt: row.last_seen_at == null ? null : Number(row.last_seen_at),
    lastSeenLogin: row.last_seen_login == null ? null : String(row.last_seen_login),
    revokedAt: row.revoked_at == null ? null : Number(row.revoked_at),
  }
}

export class RemoteDevices {
  private readonly db: DatabaseSync
  private readonly owner: string

  constructor(db: DatabaseSync, owner: string) {
    this.db = db
    this.owner = owner
  }

  pair(name: string, nowMs: number): PairedDevice {
    const active = Number((this.db.prepare('SELECT COUNT(*) AS n FROM remote_devices WHERE owner = ? AND revoked_at IS NULL')
      .get(this.owner) as { n: number }).n)
    if (active >= MAX_ACTIVE_DEVICES) throw new RemoteDeviceLimitError()
    const token = TOKEN_PREFIX + randomBytes(32).toString('base64url')
    const deviceId = 'dev_' + randomBytes(8).toString('hex')
    this.db.prepare(`
      INSERT INTO remote_devices (device_id, owner, name, token_hash, created_at, last_seen_at, last_seen_login, revoked_at)
      VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL)
    `).run(deviceId, this.owner, name.trim().slice(0, 80) || '未命名设备', hashDeviceToken(token), nowMs)
    return { device: this.get(deviceId)!, token }
  }

  list(opts: { includeRevoked?: boolean } = {}): RemoteDevice[] {
    return (this.db.prepare(`
      SELECT * FROM remote_devices WHERE owner = ? AND (? = 1 OR revoked_at IS NULL) ORDER BY created_at DESC
    `).all(this.owner, opts.includeRevoked ? 1 : 0) as Array<Record<string, unknown>>).map(toDevice)
  }

  get(deviceId: string): RemoteDevice | null {
    const row = this.db.prepare('SELECT * FROM remote_devices WHERE owner = ? AND device_id = ?').get(this.owner, deviceId) as
      Record<string, unknown> | undefined
    return row ? toDevice(row) : null
  }

  revoke(deviceId: string, nowMs: number): RemoteDevice | null {
    this.db.prepare('UPDATE remote_devices SET revoked_at = ? WHERE owner = ? AND device_id = ? AND revoked_at IS NULL')
      .run(nowMs, this.owner, deviceId)
    return this.get(deviceId)
  }

  /** The active device holding this token, recording that it was seen. Null for unknown or revoked tokens. */
  authenticate(token: string, nowMs: number, login: string | null): RemoteDevice | null {
    if (!token.startsWith(TOKEN_PREFIX) || token.length > 128) return null
    const row = this.db.prepare('SELECT * FROM remote_devices WHERE token_hash = ? AND owner = ? AND revoked_at IS NULL')
      .get(hashDeviceToken(token), this.owner) as Record<string, unknown> | undefined
    if (!row) return null
    const device = toDevice(row)
    const loginChanged = (login ?? null) !== device.lastSeenLogin && login !== null
    if (loginChanged || device.lastSeenAt === null || nowMs - device.lastSeenAt >= LAST_SEEN_RESOLUTION_MS) {
      this.db.prepare('UPDATE remote_devices SET last_seen_at = ?, last_seen_login = COALESCE(?, last_seen_login) WHERE device_id = ?')
        .run(nowMs, login, device.deviceId)
      return { ...device, lastSeenAt: nowMs, lastSeenLogin: login ?? device.lastSeenLogin }
    }
    return device
  }

  /** The owner's last on/off choice, or null if they never toggled it (the config default applies). */
  enabledChoice(): boolean | null {
    const row = this.db.prepare('SELECT enabled FROM remote_access_state WHERE owner = ?').get(this.owner) as { enabled: number } | undefined
    return row ? row.enabled === 1 : null
  }

  setEnabledChoice(enabled: boolean, nowMs: number): void {
    this.db.prepare(`
      INSERT INTO remote_access_state (owner, enabled, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(owner) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at
    `).run(this.owner, enabled ? 1 : 0, nowMs)
  }
}
