import type { DatabaseSync } from 'node:sqlite'
import type { EngineOptions } from '../bootstrap/types.ts'
import { parseRef, type Ref } from '../domain.ts'

/** Whether this conversation, item session or source id belongs to a source the owner keeps on this Mac. */
export function isLocalOnlyStream(db: DatabaseSync, owner: string, stream: string): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='declared_sources'").get()) return false
  const rows = db.prepare(`SELECT source_id, json_extract(declaration_json, '$.platform') AS platform
    FROM declared_sources WHERE owner = ? AND local_only = 1`).all(owner)
  if (!rows.length) return false
  let platform: string | undefined
  try { platform = parseRef(stream).platform } catch { platform = stream.split(':', 1)[0] }
  return rows.some(row => row.platform === platform || row.source_id === stream || stream.startsWith(`${String(row.source_id)}:`)) ||
    // A declared source picks its own session keys, so only its stored items say whose they are.
    Boolean(db.prepare(`SELECT 1 FROM source_items i JOIN declared_sources s ON s.owner = i.owner AND s.source_id = i.source_id
      WHERE i.owner = ? AND s.local_only = 1 AND (i.session_key = ? OR i.ref = ?) LIMIT 1`).get(owner, stream, stream))
}

/**
 * The per-source "this Mac only" switch is the one control over which models may see a source.
 * Every reader already asks `streamSensitivity`, so the switch is answered there, live, as `l4`.
 */
export function enforceLocalOnlySources(options: EngineOptions, db: DatabaseSync): EngineOptions {
  const { personalWorker } = options
  if (!personalWorker?.chief) return options
  const { chief, owner } = personalWorker
  return {
    ...options,
    personalWorker: {
      ...personalWorker,
      chief: {
        ...chief,
        streamSensitivity: (stream: Ref) => isLocalOnlyStream(db, owner, stream) ? 'l4' : chief.streamSensitivity?.(stream) ?? 'unknown',
      },
    },
  }
}
