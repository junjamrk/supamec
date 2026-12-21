import { checkpointSummary, type CheckpointSummary } from '../schema.ts'
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { workspaceCheckpointsMigration } from '../../storage/migrations/068-workspace-checkpoints.ts'
import { captureTree, compareTrees, revertTree, type TreeCapture } from '../checkpoint-tree.ts'

const tree = z.object({ root: z.string(), repository: z.string(), tree: z.string(), ref: z.string(), omitted: z.array(z.string()).optional() })
const changes = z.object({ before: tree, after: tree, files: z.array(z.string()) })

export type TurnCheckpoint = { id: string; before: TreeCapture }
export class CheckpointBusy extends Error {}

export class WorkspaceCheckpoints {
  private readonly db: DatabaseSync
  private readonly directory?: string

  constructor(db: DatabaseSync) {
    this.db = db
    const path = db.location()
    if (path) this.directory = dirname(path)
    db.exec(workspaceCheckpointsMigration.sql)
  }

  recover(): void {
    this.db.exec("UPDATE workspace_checkpoints SET phase='unavailable' WHERE phase IN ('capturing','reverting')")
  }

  latest(sessionId: string): CheckpointSummary | null {
    const row = this.db.prepare(`SELECT id,phase,started_at,changes FROM workspace_checkpoints
      WHERE session_id=? ORDER BY started_at DESC, rowid DESC LIMIT 1`).get(sessionId)
    if (!row) return null
    const files = row.changes ? changes.parse(JSON.parse(String(row.changes))).files : []
    return checkpointSummary.parse({ id: row.id, phase: row.phase, files, startedAt: row.started_at })
  }

  async begin(sessionId: string, cwd: string, now: number): Promise<TurnCheckpoint | undefined> {
    if (!this.directory || !existsSync(join(cwd, '.git'))) return
    const root = realpathSync(cwd)
    const id = randomUUID()
    const start = this.db.prepare(`INSERT INTO workspace_checkpoints (id,session_id,root,started_at,phase)
      SELECT ?,?,?,?,'capturing' WHERE NOT EXISTS (
        SELECT 1 FROM workspace_checkpoints WHERE root=? AND phase='reverting'
      )`).run(id, sessionId, root, now)
    if (!start.changes) throw new CheckpointBusy('Workspace rollback in progress')
    // Overlapping agents cannot claim each other's edits, even when one finishes first.
    this.db.prepare(`UPDATE workspace_checkpoints SET overlap=1 WHERE root=? AND phase='capturing'
      AND (SELECT count(*) FROM workspace_checkpoints WHERE root=? AND phase='capturing') > 1`).run(root, root)
    try {
      const before = await captureTree(root, this.directory, id, 'before')
      if (before) return { id, before }
    } catch {
      // The private store or Git may be unavailable. Surface this on the session.
    }
    this.unavailable(id)
  }

  private unavailable(id: string): void {
    if (this.db.isOpen) this.db.prepare("UPDATE workspace_checkpoints SET phase='unavailable' WHERE id=?").run(id)
  }

  async complete(input: TurnCheckpoint): Promise<void> {
    if (!this.directory || !this.db.isOpen) return
    const { id, before } = input
    try {
      const after = await captureTree(before.root, this.directory, id, 'after')
      if (after) {
        const delta = await compareTrees(before, after)
        if (!delta.files.length) {
          this.db.prepare("DELETE FROM workspace_checkpoints WHERE id=? AND phase='capturing'").run(id)
          return
        }
        const updated = this.db.prepare(`UPDATE workspace_checkpoints SET phase='ready',changes=?
          WHERE id=? AND phase='capturing' AND overlap=0`).run(JSON.stringify(delta), id)
        if (updated.changes) return
      }
    } catch {
      // Do not replace the agent's outcome with a snapshot failure.
    }
    this.unavailable(id)
  }

  async rollback(sessionId: string, id: string, cwd: string): Promise<CheckpointSummary> {
    const row = this.db.prepare(`SELECT root,changes FROM workspace_checkpoints
      WHERE session_id=? AND id=? AND phase='ready'`).get(sessionId, id)
    if (!this.directory || !row || this.latest(sessionId)?.id !== id || realpathSync(cwd) !== row.root) {
      throw new CheckpointBusy('Checkpoint is no longer available')
    }
    const delta = changes.parse(JSON.parse(String(row.changes)))
    if (delta.before.root !== row.root || delta.after.root !== row.root) throw new CheckpointBusy('Workspace changed')
    const lock = this.db.prepare(`UPDATE workspace_checkpoints SET phase='reverting'
      WHERE id=? AND phase='ready' AND NOT EXISTS (
        SELECT 1 FROM workspace_checkpoints WHERE root=? AND phase IN ('capturing','reverting')
      )`).run(id, row.root)
    if (!lock.changes) throw new CheckpointBusy('Workspace is in use')
    try {
      await revertTree(delta, this.directory)
    } catch (error) {
      this.db.prepare("UPDATE workspace_checkpoints SET phase='ready' WHERE id=? AND phase='reverting'").run(id)
      throw error
    }
    this.db.prepare("UPDATE workspace_checkpoints SET phase='reverted' WHERE id=? AND phase='reverting'").run(id)
    const result = this.latest(sessionId)
    if (!result) throw new CheckpointBusy('Checkpoint expired')
    return result
  }
}
