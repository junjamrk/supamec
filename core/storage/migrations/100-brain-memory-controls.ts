import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'

export const BRAIN_MEMORY_CONTROLS_SQL = `
  CREATE TABLE IF NOT EXISTS memory_forget_tombstones (
    tombstone_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    target_query TEXT NOT NULL,
    normalized_token TEXT NOT NULL,
    brains_json TEXT NOT NULL DEFAULT '["work","private"]',
    purged_claims INTEGER NOT NULL DEFAULT 0,
    purged_pages INTEGER NOT NULL DEFAULT 0,
    purged_chunks INTEGER NOT NULL DEFAULT 0,
    purged_summaries INTEGER NOT NULL DEFAULT 0,
    readd_blocked_until TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT 'owner_forget',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_memory_forget_owner_tok
    ON memory_forget_tombstones(owner, normalized_token, readd_blocked_until);

  CREATE TABLE IF NOT EXISTS memory_import_jobs (
    import_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    source_format TEXT NOT NULL CHECK (source_format IN ('markdown','claude','chatgpt')),
    target_brain TEXT NOT NULL CHECK (target_brain IN ('work','private','auto')),
    imported_pages INTEGER NOT NULL DEFAULT 0,
    imported_claims INTEGER NOT NULL DEFAULT 0,
    skipped_duplicates INTEGER NOT NULL DEFAULT 0,
    quarantined_l4 INTEGER NOT NULL DEFAULT 0,
    summary_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_memory_import_owner
    ON memory_import_jobs(owner, created_at DESC);

  CREATE TABLE IF NOT EXISTS speaking_styles (
    owner TEXT NOT NULL,
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('global','channel','session')),
    scope_id TEXT NOT NULL,
    brain TEXT NOT NULL DEFAULT 'work' CHECK (brain IN ('work','private')),
    style_text TEXT NOT NULL,
    rules_json TEXT NOT NULL DEFAULT '[]',
    sample_count INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner, scope_kind, scope_id, brain)
  );
  CREATE INDEX IF NOT EXISTS idx_speaking_styles_lookup
    ON speaking_styles(owner, scope_kind, updated_at DESC);

  CREATE TABLE IF NOT EXISTS people_projection_watermarks (
    owner TEXT PRIMARY KEY,
    last_event_rowid INTEGER NOT NULL DEFAULT 0,
    last_outbound_updated_at INTEGER NOT NULL DEFAULT 0,
    snapshot_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS harness_run_controls (
    run_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0,1)),
    pause_reason TEXT NOT NULL DEFAULT '',
    budget_ceiling_usd REAL,
    estimated_cost_usd REAL NOT NULL DEFAULT 0,
    actual_cost_usd REAL NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_harness_run_controls_owner
    ON harness_run_controls(owner, updated_at DESC);

  CREATE TABLE IF NOT EXISTS harness_pending_launches (
    session_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued','deferred')),
    op TEXT NOT NULL CHECK (op IN ('launch','resume')),
    launch_json TEXT NOT NULL,
    tools_deny_json TEXT NOT NULL DEFAULT '[]',
    reason TEXT NOT NULL,
    enqueued_at INTEGER NOT NULL
  );
`

export function ensureBrainMemoryControlsSchema(db: DatabaseSync): void {
  db.exec(BRAIN_MEMORY_CONTROLS_SQL)
  const hasClaims = Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'kb_claims'").get(),
  )
  if (hasClaims) {
    const cols = new Set(
      (db.prepare('PRAGMA table_info(kb_claims)').all() as Array<{ name?: string }>)
        .map(r => String(r.name ?? '')),
    )
    if (!cols.has('consolidation_scope')) {
      db.exec('ALTER TABLE kb_claims ADD COLUMN consolidation_scope TEXT;')
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_claims_owner_time
        ON kb_claims(owner, brain, t_valid_from DESC, t_recorded_at DESC);
    `)
  }
}

export const brainMemoryControlsMigration: Migration = {
  id: '100-brain-memory-controls',
  dependsOn: ['097-reading-digest-tries'],
  sql: BRAIN_MEMORY_CONTROLS_SQL,
  run(db) {
    ensureBrainMemoryControlsSchema(db)
  },
}
