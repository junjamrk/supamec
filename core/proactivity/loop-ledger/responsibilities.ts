import type { DatabaseSync } from 'node:sqlite'
import {
  changedMs,
  responsibilityLoopColumns,
  responsibilityLoopId,
  responsibilityMetadata,
  type ResponsibilityLoopFacts,
} from '../../storage/migrations/064-responsibility-loops.ts'

export type { ResponsibilityLoopFacts } from '../../storage/migrations/064-responsibility-loops.ts'

/**
 * Responsibilities as loops. `Responsibilities` (core/storage/responsibilities.ts) decides what to keep
 * and in what order; this only stores it. Reads go through the `responsibility_loops` view.
 */
export class ResponsibilityLoops {
  private readonly db: DatabaseSync
  private readonly nowMs: () => number

  /** Rewrites the matter of a responsibility that was just stored, in the same transaction. */
  written?: (id: string) => void

  constructor(db: DatabaseSync, nowMs: () => number) {
    this.db = db
    this.nowMs = nowMs
  }

  /**
   * Inserts a responsibility, or updates phase, revision, ticket, observation time, read id and
   * obligation of an existing one. Owner, project, capability, entity and type stay as first recorded.
   */
  upsert(f: ResponsibilityLoopFacts): void {
    const at = changedMs(f.changed, this.nowMs())
    const c = responsibilityLoopColumns(f.phase, f.data, f.entity, at)
    this.db.prepare(`
      INSERT INTO open_loops (loop_id, owner, stream, dedupe_key, state, unified_state, kind, direction, title,
        due_at, sla_due_at, entity_key, project, opened_at, updated_at, closed_at, origin_source, origin_id, metadata_json)
      VALUES (?, ?, NULL, ?, ?, ?, 'responsibility', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'responsibility', ?, ?)
      ON CONFLICT(loop_id) DO UPDATE SET
        state = excluded.state, unified_state = excluded.unified_state, direction = excluded.direction, title = excluded.title,
        due_at = excluded.due_at, sla_due_at = excluded.sla_due_at, updated_at = excluded.updated_at,
        closed_at = CASE WHEN excluded.closed_at IS NULL THEN NULL ELSE COALESCE(open_loops.closed_at, excluded.closed_at) END,
        metadata_json = json_set(open_loops.metadata_json, '$.phase', ?, '$.revision', ?, '$.ticket', ?, '$.changed', ?,
          '$.readId', ?, '$.obligation', json(?))
    `).run(responsibilityLoopId(f.id), f.owner, 'responsibility:' + f.id, c.state, c.state, c.direction, c.title,
      c.dueAt, c.dueAt, f.entity, f.project, at, at, c.closedAt, f.id, responsibilityMetadata(f),
      f.phase, f.revision, f.ticket, f.changed, f.readId, f.data)
    this.written?.(f.id)
  }

  /** Updates phase, revision, ticket, read id and obligation; the observation time deliberately stays. */
  update(id: string, f: Pick<ResponsibilityLoopFacts, 'phase' | 'revision' | 'ticket' | 'readId' | 'data'>): void {
    const now = this.nowMs()
    const row = this.db.prepare("SELECT entity_key FROM open_loops WHERE loop_id = ? AND origin_source = 'responsibility'")
      .get(responsibilityLoopId(id)) as { entity_key?: string | null } | undefined
    if (!row) return
    const c = responsibilityLoopColumns(f.phase, f.data, String(row.entity_key ?? ''), now)
    this.db.prepare(`
      UPDATE open_loops SET state = ?, unified_state = ?, direction = ?, title = ?, due_at = ?, sla_due_at = ?, updated_at = ?,
        closed_at = CASE WHEN ? IS NULL THEN NULL ELSE COALESCE(closed_at, ?) END,
        metadata_json = json_set(metadata_json, '$.phase', ?, '$.revision', ?, '$.ticket', ?, '$.readId', ?, '$.obligation', json(?))
      WHERE loop_id = ? AND origin_source = 'responsibility'
    `).run(c.state, c.state, c.direction, c.title, c.dueAt, c.dueAt, now, c.closedAt, c.closedAt,
      f.phase, f.revision, f.ticket, f.readId, f.data, responsibilityLoopId(id))
    this.written?.(id)
  }
}
