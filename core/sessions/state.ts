import type { DatabaseSync } from 'node:sqlite'
import { parseAutonomyLevel } from '../policy/autonomy.ts'
import type { SessionPatch, SessionRecord } from './model.ts'

type Preferences = Required<Omit<SessionPatch, 'listed'>> & { listed: boolean | null } & { updatedAt: number; autonomyAt: number }

/** 旧库和独立通道默认显示。只按本人、会话读取，不接受出站请求自行覆盖。 */
export function showAiLabel(db: DatabaseSync, owner: string, project: string) {
  if (!project.startsWith('session/') ||
      !db.prepare("SELECT 1 FROM pragma_table_info('session_state') WHERE name='ai_label'").get()) return true
  return db.prepare('SELECT ai_label FROM session_state WHERE owner=? AND session_id=?')
    .get(owner, project.slice('session/'.length))?.ai_label !== 0
}

export class SessionPreferences {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) { this.db = db }

  list(owner: string): Map<string, Preferences> {
    const records = this.db.prepare('SELECT * FROM session_state WHERE owner = ?').all(owner)
    return new Map(records.map(row => [String(row.session_id), {
      level: parseAutonomyLevel(row.level),
      aiLabel: row.ai_label !== 0,
      muted: row.muted === 1,
      pinned: row.pinned === 1,
      listed: row.listed == null ? null : row.listed === 1,
      foregroundSpecId: typeof row.foreground_spec_id === 'string' ? row.foreground_spec_id : null,
      updatedAt: Number(row.updated_at),
      autonomyAt: Number(row.autonomy_at ?? row.updated_at),
    }]))
  }

  apply(record: SessionRecord, patch: SessionPatch, nowMs: number): void {
    // Update only supplied columns. Two tabs can change independent controls concurrently.
    const fixed = record.kind === 'brain' || record.kind === 'superagent'
    this.db.prepare(`
      INSERT INTO session_state (owner, session_id, level, muted, pinned, foreground_spec_id, updated_at, ai_label, listed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner, session_id) DO UPDATE SET
        ai_label = CASE WHEN ? THEN excluded.ai_label ELSE session_state.ai_label END,
        listed = coalesce(excluded.listed, session_state.listed),
        level = CASE WHEN ? THEN excluded.level ELSE session_state.level END,
        muted = CASE WHEN ? THEN excluded.muted ELSE session_state.muted END,
        pinned = CASE WHEN ? THEN excluded.pinned ELSE session_state.pinned END,
        foreground_spec_id = CASE WHEN ? THEN excluded.foreground_spec_id ELSE session_state.foreground_spec_id END,
        autonomy_at = CASE WHEN (? AND session_state.level IS NOT excluded.level)
                             OR (? AND session_state.muted != excluded.muted)
          THEN max(session_state.updated_at, excluded.updated_at)
          ELSE coalesce(session_state.autonomy_at, session_state.updated_at) END,
        updated_at = max(session_state.updated_at, excluded.updated_at)
    `).run(record.owner, record.id, patch.level ?? null, Number(patch.muted ?? false), Number(patch.pinned ?? fixed),
      patch.foregroundSpecId ?? null, nowMs, Number(patch.aiLabel ?? true),
      patch.listed === undefined ? null : Number(patch.listed), Number(patch.aiLabel !== undefined),
      Number(patch.level !== undefined), Number(patch.muted !== undefined),
      Number(patch.pinned !== undefined), Number(patch.foregroundSpecId !== undefined),
      Number(patch.level !== undefined), Number(patch.muted !== undefined))
  }
}
