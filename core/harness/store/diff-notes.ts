import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { DiffNote, DiffNoteStatus } from '../schema.ts'
import { withSavepoint, type CreateDiffNoteInput } from './types.ts'

export class DiffNoteStore {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) { this.db = db }

  createDiffNote(input: CreateDiffNoteInput): DiffNote {
    const now = input.nowMs ?? Date.now()
    const noteId = input.noteId?.trim() || `note_${randomUUID()}`
    this.db.prepare(`
      INSERT INTO diff_notes (
        note_id, run_id, session_id, worktree_id, file_path,
        start_line, end_line, body, diff_identity, status, created_at, sent_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)
    `).run(
      noteId,
      input.runId,
      input.sessionId,
      input.worktreeId,
      input.filePath,
      input.startLine,
      input.endLine,
      input.body,
      input.diffIdentity,
      now,
    )
    return this.getDiffNote(noteId)!
  }

  getDiffNote(noteId: string): DiffNote | null {
    const row = this.db.prepare('SELECT * FROM diff_notes WHERE note_id = ?').get(noteId)
    return row ? this.mapDiffNote(row) : null
  }

  listDiffNotes(sessionId: string, opts: { status?: DiffNoteStatus } = {}): DiffNote[] {
    const rows = this.db.prepare(`
      SELECT * FROM diff_notes
      WHERE session_id = ?
        AND (? IS NULL OR status = ?)
      ORDER BY created_at ASC, note_id ASC
    `).all(sessionId, opts.status ?? null, opts.status ?? null)
    return rows.map((r) => this.mapDiffNote(r))
  }

  markDiffNotesSent(noteIds: readonly string[], nowMs = Date.now()): number {
    if (noteIds.length === 0) return 0
    return withSavepoint(this.db, () => {
      const stmt = this.db.prepare(`
        UPDATE diff_notes
        SET status = 'sent', sent_at = ?
        WHERE note_id = ? AND status = 'pending'
      `)
      let count = 0
      for (const id of noteIds) {
        count += Number(stmt.run(nowMs, id).changes)
      }
      return count
    })
  }

  resolveDiffNote(noteId: string): DiffNote | null {
    this.db.prepare("UPDATE diff_notes SET status = 'resolved' WHERE note_id = ?").run(noteId)
    return this.getDiffNote(noteId)
  }

  private mapDiffNote(row: Record<string, unknown>): DiffNote {
    return {
      noteId: String(row.note_id),
      runId: String(row.run_id),
      sessionId: String(row.session_id),
      worktreeId: String(row.worktree_id),
      filePath: String(row.file_path),
      startLine: Number(row.start_line),
      endLine: Number(row.end_line),
      body: String(row.body),
      diffIdentity: String(row.diff_identity),
      status: String(row.status) as DiffNoteStatus,
      createdAt: Number(row.created_at),
      sentAt: row.sent_at == null ? null : Number(row.sent_at),
    }
  }
}
