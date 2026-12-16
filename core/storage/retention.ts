import type { DatabaseSync } from 'node:sqlite'
import { OutboundEchoRegistry } from '../outbound/echo.ts'

export const DEFAULT_NOISY_ROOM_RING_LIMIT = 200
export const DEFAULT_AMBIENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_OBSERVE_DECISIONS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

export interface RetentionPruneOptions {
  nowMs?: number
  noisyRooms?: readonly string[]
  ringBufferLimit?: number
  ambientRetentionMs?: number
  observeDecisionsRetentionMs?: number
  vacuum?: boolean
  walCheckpoint?: boolean
}

export interface RetentionPruneReport {
  noisyRoomEventsPruned: number
  ambientObservationsPruned: number
  observeDecisionsPruned: number
  echoRegistryPruned: number
  presenceRowsConsolidated: number
  vacuumed: boolean
  walCheckpointed: boolean
}

export interface PresenceCurrentRecord {
  owner: string
  frontApp: string
  focus: string
  inMeeting: boolean
  micActive: boolean
  charging: boolean | null
  locked: boolean
  idleSeconds: number
  canNotify: boolean
  source: string
  updatedAt: number
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name))
}

/**
 * Single-row UPSERT into `presence_current` (`037-superagent-v4`).
 */
export function upsertPresenceCurrent(
  db: DatabaseSync,
  snapshot: Partial<PresenceCurrentRecord> & { owner: string; updatedAt: number },
): boolean {
  if (!hasTable(db, 'presence_current')) return false
  db.prepare(`
    INSERT INTO presence_current (
      owner, front_app, focus, in_meeting, mic_active, charging,
      locked, idle_seconds, can_notify, source, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(owner) DO UPDATE SET
      front_app = excluded.front_app,
      focus = excluded.focus,
      in_meeting = excluded.in_meeting,
      mic_active = excluded.mic_active,
      charging = excluded.charging,
      locked = excluded.locked,
      idle_seconds = excluded.idle_seconds,
      can_notify = excluded.can_notify,
      source = excluded.source,
      updated_at = excluded.updated_at
  `).run(
    snapshot.owner,
    snapshot.frontApp ?? '',
    snapshot.focus ?? 'none',
    snapshot.inMeeting ? 1 : 0,
    snapshot.micActive ? 1 : 0,
    snapshot.charging == null ? null : (snapshot.charging ? 1 : 0),
    snapshot.locked ? 1 : 0,
    snapshot.idleSeconds ?? 0,
    snapshot.canNotify === false ? 0 : 1,
    snapshot.source ?? 'host',
    snapshot.updatedAt,
  )
  return true
}

/**
 * Executes bounded SQLite retention pruning & maintenance:
 * - 200-msg ring buffer for noisy rooms
 * - 7d `ambient_observations`
 * - 30d `observe_decisions`
 * - `outbound_echo_registry.pruneExpired()`
 * - `presence_current` single-row integrity
 * - optional `PRAGMA incremental_vacuum` & `PRAGMA wal_checkpoint(TRUNCATE)`
 */
export function runRetentionPrune(
  db: DatabaseSync,
  opts: RetentionPruneOptions = {},
): RetentionPruneReport {
  const nowMs = opts.nowMs ?? Date.now()
  const ringLimit = Math.max(1, Math.floor(opts.ringBufferLimit ?? DEFAULT_NOISY_ROOM_RING_LIMIT))
  const ambientCutoff = nowMs - Math.max(1, opts.ambientRetentionMs ?? DEFAULT_AMBIENT_RETENTION_MS)
  const observeCutoff = nowMs - Math.max(1, opts.observeDecisionsRetentionMs ?? DEFAULT_OBSERVE_DECISIONS_RETENTION_MS)

  let noisyRoomEventsPruned = 0
  let ambientObservationsPruned = 0
  let observeDecisionsPruned = 0
  let echoRegistryPruned = 0
  let presenceRowsConsolidated = 0

  const nested = db.isTransaction
  db.exec(nested ? 'SAVEPOINT retention_prune' : 'BEGIN IMMEDIATE')
  try {
    // 1. 200-msg ring buffer for noisy rooms
    if (hasTable(db, 'events') && opts.noisyRooms && opts.noisyRooms.length > 0) {
      const hasReceipts = hasTable(db, 'message_receipts')
      const hasSignalEvents = hasTable(db, 'signal_events')
      const hasChatWork = hasTable(db, 'chat_work')
      const hasChatSignals = hasTable(db, 'chat_signals')
      const hasChatLinks = hasTable(db, 'chat_linked_signals')

      for (const stream of opts.noisyRooms) {
        const excessRows = db
          .prepare(
            `SELECT e.id FROM events e
             WHERE e.stream = ?
               AND e.id NOT IN (
                 SELECT id FROM events WHERE stream = ? ORDER BY occurred_at DESC, id DESC LIMIT ?
               )`,
          )
          .all(stream, stream, ringLimit) as Array<{ id: string }>

        for (const r of excessRows) {
          const eventId = String(r.id)
          // Preserve rows with hard FK references in chat_signals/signal_events/chat_linked_signals
          if (hasSignalEvents && db.prepare('SELECT 1 FROM signal_events WHERE event = ? LIMIT 1').get(eventId)) {
            continue
          }
          if (hasChatSignals && db.prepare('SELECT 1 FROM chat_signals WHERE anchor = ? OR root = ? LIMIT 1').get(eventId, eventId)) {
            continue
          }
          if (hasChatLinks && db.prepare('SELECT 1 FROM chat_linked_signals WHERE bridge = ? OR event = ? LIMIT 1').get(eventId, eventId)) {
            continue
          }
          if (hasChatWork) {
            db.prepare('DELETE FROM chat_work WHERE event = ?').run(eventId)
          }
          if (hasReceipts) {
            db.prepare('DELETE FROM message_receipts WHERE event = ?').run(eventId)
          }
          const del = db.prepare('DELETE FROM events WHERE id = ?').run(eventId)
          noisyRoomEventsPruned += Number(del.changes ?? 0)
        }
      }
    }

    // 2. 7d ambient_observations
    if (hasTable(db, 'ambient_observations')) {
      const res = db
        .prepare('DELETE FROM ambient_observations WHERE observed_at < ?')
        .run(ambientCutoff)
      ambientObservationsPruned = Number(res.changes ?? 0)
    }

    // 3. 30d observe_decisions
    if (hasTable(db, 'observe_decisions')) {
      const res = db
        .prepare('DELETE FROM observe_decisions WHERE recorded_at < ?')
        .run(observeCutoff)
      observeDecisionsPruned = Number(res.changes ?? 0)
    }

    // 4. outbound_echo_registry.pruneExpired()
    if (hasTable(db, 'outbound_echo_registry')) {
      echoRegistryPruned = new OutboundEchoRegistry(db).pruneExpired(nowMs)
    }

    // 5. presence_current single-row check / consolidation from attention_ledger if empty
    if (hasTable(db, 'presence_current') && hasTable(db, 'attention_ledger')) {
      const owners = db
        .prepare(
          `SELECT DISTINCT owner FROM attention_ledger
           WHERE kind = 'presence_snapshot'
             AND owner NOT IN (SELECT owner FROM presence_current)`,
        )
        .all() as Array<{ owner: string }>
      for (const o of owners) {
        const latest = db
          .prepare(
            `SELECT payload_json FROM attention_ledger
             WHERE owner = ? AND kind = 'presence_snapshot'
             ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          )
          .get(o.owner) as { payload_json?: string } | undefined
        if (latest?.payload_json) {
          try {
            const p = JSON.parse(latest.payload_json) as Record<string, unknown>
            upsertPresenceCurrent(db, {
              owner: String(o.owner),
              frontApp: String(p.frontApp ?? ''),
              focus: String(p.focus ?? ''),
              inMeeting: Boolean(p.inMeeting),
              micActive: Boolean(p.micActive),
              charging: p.charging == null ? null : Boolean(p.charging),
              locked: Boolean(p.locked),
              idleSeconds: Number(p.idleSeconds ?? 0),
              canNotify: p.canNotify !== false,
              source: String(p.source ?? 'state_probe'),
              updatedAt: Number(p.updatedAt ?? nowMs),
            })
            presenceRowsConsolidated += 1
          } catch {
            // ignore malformed payload
          }
        }
      }
    }

    db.exec(nested ? 'RELEASE retention_prune' : 'COMMIT')
  } catch (err) {
    db.exec(nested ? 'ROLLBACK TO retention_prune; RELEASE retention_prune' : 'ROLLBACK')
    throw err
  }

  let vacuumed = false
  let walCheckpointed = false
  if (opts.vacuum && !db.isTransaction) {
    try {
      db.exec('PRAGMA incremental_vacuum')
      vacuumed = true
    } catch {
      // ignore if auto_vacuum mode is NONE or unsupported
    }
  }
  if (opts.walCheckpoint && !db.isTransaction) {
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      walCheckpointed = true
    } catch {
      // ignore for :memory: DBs
    }
  }

  return {
    noisyRoomEventsPruned,
    ambientObservationsPruned,
    observeDecisionsPruned,
    echoRegistryPruned,
    presenceRowsConsolidated,
    vacuumed,
    walCheckpointed,
  }
}

export class RetentionManager {
  private readonly db: DatabaseSync
  private readonly defaultOpts: Omit<RetentionPruneOptions, 'nowMs'>

  constructor(db: DatabaseSync, opts: Omit<RetentionPruneOptions, 'nowMs'> = {}) {
    this.db = db
    this.defaultOpts = opts
  }

  prune(nowMs = Date.now(), overrides: Omit<RetentionPruneOptions, 'nowMs'> = {}): RetentionPruneReport {
    return runRetentionPrune(this.db, {
      ...this.defaultOpts,
      ...overrides,
      nowMs,
    })
  }
}
