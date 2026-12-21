import type { Migration } from './runner.ts'

export const readingHistoryMigration: Migration = {
  id: '084-reading-history',
  dependsOn: ['083-reading-depth'],
  sql: '',
  run(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS reading_archives (
        owner TEXT NOT NULL, source TEXT NOT NULL, member TEXT NOT NULL,
        version TEXT NOT NULL, stream TEXT NOT NULL, scanned_at INTEGER NOT NULL,
        PRIMARY KEY(owner,source,member,version,stream)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS reading_history ON reading_items(owner,source,lane,occurred DESC);
      CREATE INDEX IF NOT EXISTS reading_recent ON reading_items(scope,version,lane,occurred DESC)
        WHERE rules IS NULL AND judged_at IS NULL AND judge_wait IS NULL;
      CREATE INDEX IF NOT EXISTS reading_last_stage ON reading_items(
        owner,source,MAX(COALESCE(judged_at,0),COALESCE(digest_at,0),COALESCE(deep_at,0))) WHERE rules IS NULL;
      CREATE INDEX IF NOT EXISTS reading_by_source ON model_usage(owner,origin,day,source,lane);
    `)
    if (!db.prepare("SELECT 1 FROM pragma_table_info('reading_items') WHERE name='resolved_at'").get()) {
      db.exec('ALTER TABLE reading_items ADD COLUMN resolved_at INTEGER')
    }
  },
}
