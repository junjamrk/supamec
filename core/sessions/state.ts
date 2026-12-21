import type { DatabaseSync } from 'node:sqlite'
import { parseAutonomyLevel } from '../policy/autonomy.ts'
import type { SessionPatch, SessionRecord } from './model.ts'

type Preferences = Required<SessionPatch> & { updatedAt: number }

export class SessionPreferences {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) { this.db = db }

  list(owner: string): Map<string, Preferences> {
    const records = this.db.prepare('SELECT * FROM session_state WHERE owner = ?').all(owner)
    return new Map(records.map(row => [String(row.session_id), {
      level: parseAutonomyLevel(row.level),
      muted: row.muted === 1,
      pinned: row.pinned === 1,
      foregroundSpecId: typeof row.foreground_spec_id === 'string' ? row.foreground_spec_id : null,
      updatedAt: Number(row.updated_at),
    }]))
  }

  apply(record: SessionRecord, patch: SessionPatch, nowMs: number): void {
    // Update only supplied columns. Two tabs can change independent controls concurrently.
    const fixed = record.kind === 'brain' || record.kind === 'superagent'
    this.db.prepare(`
      INSERT INTO session_state (owner, session_id, level, muted, pinned, foreground_spec_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner, session_id) DO UPDATE SET
        level = CASE WHEN ? THEN excluded.level ELSE session_state.level END,
        muted = CASE WHEN ? THEN excluded.muted ELSE session_state.muted END,
        pinned = CASE WHEN ? THEN excluded.pinned ELSE session_state.pinned END,
        foreground_spec_id = CASE WHEN ? THEN excluded.foreground_spec_id ELSE session_state.foreground_spec_id END,
        updated_at = max(session_state.updated_at, excluded.updated_at)
    `).run(record.owner, record.id, patch.level ?? null, Number(patch.muted ?? false), Number(patch.pinned ?? fixed),
      patch.foregroundSpecId ?? null, nowMs, Number(patch.level !== undefined), Number(patch.muted !== undefined),
      Number(patch.pinned !== undefined), Number(patch.foregroundSpecId !== undefined))
  }
}
