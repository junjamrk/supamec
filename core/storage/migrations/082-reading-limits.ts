import type { Migration } from './runner.ts'

export const readingLimitsMigration: Migration = {
  id: '082-reading-limits',
  dependsOn: ['081-reading-promotion'],
  sql: '',
  run(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS reading_limits (
        owner TEXT PRIMARY KEY, settings TEXT NOT NULL CHECK(json_valid(settings)),
        revision INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS reading_transitions (
        seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, at INTEGER NOT NULL, pool TEXT NOT NULL,
        lane TEXT NOT NULL, mode TEXT NOT NULL, reason TEXT NOT NULL, used INTEGER NOT NULL,
        ceiling INTEGER, renews INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS reading_transition_pool ON reading_transitions(owner,pool,lane,seq);
      CREATE TABLE IF NOT EXISTS reading_maintenance (
        owner TEXT NOT NULL, job TEXT NOT NULL, fingerprint TEXT NOT NULL, reason TEXT, updated_at INTEGER NOT NULL,
        PRIMARY KEY(owner,job)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS subscription_windows (
        owner TEXT NOT NULL, program TEXT NOT NULL, period TEXT NOT NULL, reported INTEGER NOT NULL,
        percent REAL NOT NULL, until_at INTEGER NOT NULL, window_ms INTEGER NOT NULL,
        PRIMARY KEY(owner,program,period)
      ) STRICT;
    `)
    if (!db.prepare("SELECT 1 FROM pragma_table_info('automation_runs') WHERE name='usage_key'").get()) {
      db.exec('ALTER TABLE automation_runs ADD COLUMN usage_key TEXT')
    }
    for (const name of ['routineRun','runKey']) {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('model_usage') WHERE name=?").get(name)) {
        db.exec(`ALTER TABLE model_usage ADD COLUMN ${name} TEXT`)
      }
    }
    db.exec(`CREATE INDEX IF NOT EXISTS reading_routine_usage ON model_usage(owner,routineRun);
      CREATE INDEX IF NOT EXISTS router_run_usage ON model_usage(owner,origin,runKey);`)
  },
}
