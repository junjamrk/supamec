import type { Migration } from './runner.ts'

export const readingWakeMigration: Migration = {
  id: '092-reading-wake',
  dependsOn: ['091-session-ai-label'],
  sql: '',
  run(db) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('reading_items') WHERE name='wake_reason'").get()) {
      db.exec('ALTER TABLE reading_items ADD COLUMN wake_reason TEXT')
    }
    db.exec(`CREATE TABLE IF NOT EXISTS reading_watches(
      owner TEXT NOT NULL, term TEXT NOT NULL, PRIMARY KEY(owner,term)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS reading_unread_group ON reading_items(scope,version,next_digest)
      WHERE digest_at IS NULL AND rules IS NULL AND lane='live'`)
  },
}
