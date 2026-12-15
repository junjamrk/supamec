import { DatabaseSync } from 'node:sqlite'
import { ensureSyncCursorsV2Schema } from './migrations/index.ts'

export interface SyncCursorStore {
  list(connectorId: string): Array<{ streamKey: string; cursorJson: string }>
  upsert(connectorId: string, streamKey: string, cursorJson: string, updatedAt: number): void
  deleteByConnector(connectorId: string): void
}

export function isSqliteDatabaseLike(value: unknown): value is DatabaseSync {
  return Boolean(value && typeof value === 'object' && typeof (value as DatabaseSync).prepare === 'function')
}

export function createSqliteSyncCursorStore(db: unknown): SyncCursorStore {
  if (!isSqliteDatabaseLike(db)) {
    throw new TypeError('Expected a SQLite database handle for SyncCursorStore')
  }
  ensureSyncCursorsV2Schema(db)
  return {
    list(connectorId) {
      const rows = db.prepare('SELECT stream_key, cursor_json FROM sync_cursors_v2 WHERE connector_id = ?')
        .all(connectorId) as Array<{ stream_key: string; cursor_json: string }>
      return rows.map(row => ({
        streamKey: String(row.stream_key),
        cursorJson: String(row.cursor_json),
      }))
    },
    upsert(connectorId, streamKey, cursorJson, updatedAt) {
      db.prepare(`
        INSERT OR REPLACE INTO sync_cursors_v2(connector_id, stream_key, cursor_json, updated_at)
        VALUES (?, ?, ?, ?)
      `).run(connectorId, streamKey, cursorJson, updatedAt)
    },
    deleteByConnector(connectorId) {
      db.prepare('DELETE FROM sync_cursors_v2 WHERE connector_id = ?').run(connectorId)
    },
  }
}

export function tryAcquireSqliteFileLock(dbPath: string): (() => void) | undefined {
  const db = new DatabaseSync(dbPath, { timeout: 0 })
  try {
    db.exec('BEGIN IMMEDIATE')
  } catch (error) {
    db.close()
    const code = (error as { errcode?: number }).errcode
    if (code === 5 || code === 6) return undefined // SQLITE_BUSY or SQLITE_LOCKED
    throw error
  }
  return () => db.close()
}

export function acquireSqliteFileLock(dbPath: string, busyErrorMessage = 'Advisory file lock is held by another process'): () => void {
  const release = tryAcquireSqliteFileLock(dbPath)
  if (!release) throw new Error(busyErrorMessage)
  return release
}

export interface ReadOnlyEventLookup {
  hasEvent(id: string): boolean
  hasGap(reason: string): boolean
  countGapsOverlapping(outageEnd: string, outageStart: string): number
  close(): void
}

export function openReadOnlyEventLookup(dbPath: string): ReadOnlyEventLookup {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  return {
    hasEvent(id: string): boolean {
      return Boolean(db.prepare('SELECT 1 FROM events WHERE id = ?').get(id))
    },
    hasGap(reason: string): boolean {
      return Boolean(db.prepare('SELECT 1 FROM gaps WHERE reason = ? LIMIT 1').get(reason))
    },
    countGapsOverlapping(outageEnd: string, outageStart: string): number {
      const row = db.prepare('SELECT count(*) AS n FROM gaps WHERE occurred_at <= ? AND until_at >= ?').get(outageEnd, outageStart) as { n?: number } | undefined
      return Number(row?.n ?? 0)
    },
    close(): void {
      db.close()
    },
  }
}
