import type { Migration } from './runner.ts'

export const readingDepthMigration: Migration = {
  id: '083-reading-depth',
  dependsOn: ['082-reading-limits'],
  sql: `
    CREATE TABLE IF NOT EXISTS reading_depth (
      owner TEXT NOT NULL, session TEXT NOT NULL,
      level TEXT NOT NULL CHECK(level IN ('rules','judge','digest','deep')),
      pinned INTEGER NOT NULL CHECK(pinned IN (0,1)), interval_ms INTEGER NOT NULL,
      reason TEXT NOT NULL, windows INTEGER NOT NULL, productive INTEGER NOT NULL,
      at INTEGER NOT NULL, PRIMARY KEY(owner,session)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS reading_depth_changes (
      seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, session TEXT NOT NULL, at INTEGER NOT NULL,
      level TEXT NOT NULL CHECK(level IN ('rules','judge','digest','deep')),
      pinned INTEGER NOT NULL CHECK(pinned IN (0,1)), interval_ms INTEGER NOT NULL, reason TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS reading_depth_owner ON reading_depth_changes(owner,at,session);
    CREATE INDEX IF NOT EXISTS reading_depth_windows ON reading_items(owner,session,digest_at DESC,digest_call)
      WHERE lane='live' AND rules IS NULL;
  `,
}
