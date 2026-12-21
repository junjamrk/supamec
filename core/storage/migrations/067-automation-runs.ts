import type { DatabaseSync } from 'node:sqlite'
import { withStoreSavepoint } from '../savepoint.ts'
import type { Migration } from './runner.ts'

export function ensureAutomationRunsSchema(db: DatabaseSync): void {
  withStoreSavepoint(db, () => {
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_routines_owner_id ON routines(owner, routine_id);
      CREATE TABLE IF NOT EXISTS automation_runs (
        owner TEXT NOT NULL,
        routine_id TEXT NOT NULL,
        occurrence_key TEXT NOT NULL CHECK (length(occurrence_key) > 0),
        state TEXT NOT NULL CHECK (state IN ('running','completed','idle','failed','interrupted')),
        started_at INTEGER NOT NULL,
        finished_at INTEGER CHECK (finished_at >= started_at),
        result TEXT,
        reason TEXT,
        claim_id TEXT,
        heartbeat_at INTEGER,
        PRIMARY KEY (owner, routine_id, occurrence_key),
        FOREIGN KEY (owner, routine_id) REFERENCES routines(owner, routine_id) ON DELETE CASCADE,
        CHECK ((state = 'running') = (finished_at IS NULL)),
        CHECK ((state = 'running') = (claim_id IS NOT NULL)),
        CHECK ((state = 'running') = (heartbeat_at IS NOT NULL)),
        CHECK ((state IN ('completed','idle')) = (result IS NOT NULL)),
        CHECK ((state IN ('failed','interrupted')) = (reason IS NOT NULL))
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_automation_running
        ON automation_runs(owner, routine_id) WHERE state = 'running';
      CREATE INDEX IF NOT EXISTS idx_automation_history
        ON automation_runs(owner, routine_id, started_at DESC);
    `)
    if (!db.prepare("SELECT 1 FROM pragma_table_info('routines') WHERE name = 'plan_json'").get()) {
      // Carry over the only receipt available on installations predating the run ledger.
      db.exec(`
        ALTER TABLE routines ADD COLUMN plan_json TEXT CHECK (plan_json IS NULL OR json_valid(plan_json));
        INSERT INTO automation_runs (owner, routine_id, occurrence_key, state, started_at, finished_at, result)
          SELECT owner, routine_id, last_occurrence_key, 'completed', last_run_at, last_run_at, ''
          FROM routines WHERE length(last_occurrence_key) > 0 AND last_run_at IS NOT NULL
            AND last_failure_at IS NOT last_run_at;
      `)
    }
  })
}

export const automationRunsMigration: Migration = {
  id: '067-automation-runs',
  dependsOn: ['065-remote-devices'],
  sql: '',
  run: ensureAutomationRunsSchema,
}
