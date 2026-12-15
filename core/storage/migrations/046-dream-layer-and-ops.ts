import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'

function hasTable(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = ?")
    .get(tableName) as { ok?: number } | undefined
  return row?.ok === 1
}

function hasColumn(db: DatabaseSync, tableName: string, columnName: string): boolean {
  if (!hasTable(db, tableName)) return false
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: string }>
  return cols.some(c => c.name === columnName)
}

/**
 * Migration 046: Adds structured `layer` tracking on `kb_dream_runs` so weekly/nightly/session
 * Dream scheduling and catch-up checks use indexed typed columns instead of `diff_summary LIKE '%...'`.
 */
export function ensureDreamLayerAndOpsSchema(db: DatabaseSync): void {
  if (!hasTable(db, 'kb_dream_runs')) return

  if (!hasColumn(db, 'kb_dream_runs', 'layer')) {
    db.exec('ALTER TABLE kb_dream_runs ADD COLUMN layer TEXT;')
  }

  db.exec(`
    UPDATE kb_dream_runs
    SET layer = CASE
      WHEN diff_summary LIKE '%L3_weekly%' OR diff_summary LIKE '%weekly%' THEN 'L3_weekly'
      WHEN trigger_kind = 'session_end' OR diff_summary LIKE '%L1_session_end%' THEN 'L1_session_end'
      WHEN diff_summary LIKE '%L0_realtime%' THEN 'L0_realtime'
      ELSE 'L2_nightly'
    END
    WHERE layer IS NULL OR TRIM(layer) = '';

    CREATE INDEX IF NOT EXISTS idx_kb_dream_runs_owner_layer_created
      ON kb_dream_runs(owner, layer, created_at DESC);
  `)
}

export const dreamLayerAndOpsMigration: Migration = {
  id: '046-dream-layer-and-ops',
  dependsOn: ['045-v6-single-source-convergence'],
  sql: '',
  run(db) {
    ensureDreamLayerAndOpsSchema(db)
  },
}
