import type { Migration } from './runner.ts'

export const sessionAttentionMigration: Migration = {
  id: '072-session-attention',
  dependsOn: ['071-automation-results'],
  sql: '',
  run(db) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('pending_inbound_projections') WHERE name = 'live'").get()) {
      db.exec('ALTER TABLE pending_inbound_projections ADD COLUMN live INTEGER NOT NULL DEFAULT 0 CHECK(live IN (0,1))')
    }
    db.exec(`CREATE TABLE IF NOT EXISTS session_undo_visibility (
      owner TEXT NOT NULL, intent_key TEXT NOT NULL, revision INTEGER NOT NULL, last_ms INTEGER NOT NULL,
      visible_ms INTEGER NOT NULL, PRIMARY KEY(owner,intent_key)
    ) STRICT`)
    db.exec(`CREATE TABLE IF NOT EXISTS session_suggestion_pauses (
      owner TEXT NOT NULL, session_id TEXT NOT NULL, until_ms INTEGER NOT NULL, PRIMARY KEY(owner, session_id)
    ) STRICT`)
  },
}
