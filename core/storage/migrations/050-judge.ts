import type { DatabaseSync } from 'node:sqlite'

export function migrateJudgeReceipts(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS perception_judgments (
    scope TEXT NOT NULL, grant_version TEXT NOT NULL, event_id TEXT NOT NULL, verdict TEXT NOT NULL CHECK(json_valid(verdict)),
    PRIMARY KEY(scope,grant_version,event_id)
  ) STRICT`)
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='ambient_observations'").get() &&
      !db.prepare("SELECT 1 FROM pragma_table_info('ambient_observations') WHERE name='grant_json'").get()) {
    db.exec('ALTER TABLE ambient_observations ADD COLUMN grant_json TEXT CHECK(grant_json IS NULL OR json_valid(grant_json))')
  }
}
