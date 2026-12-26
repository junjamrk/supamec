import type { Migration } from './runner.ts'

export const readingPollReplayMigration: Migration = {
  id: '110-reading-poll-replay',
  dependsOn: ['103-inbox-failure-count'],
  sql: `
    CREATE TABLE IF NOT EXISTS reading_poll_replay (
      owner TEXT NOT NULL, source TEXT NOT NULL, member TEXT NOT NULL, version TEXT NOT NULL, stream TEXT NOT NULL,
      baseline_ms INTEGER NOT NULL, due_ms INTEGER NOT NULL, recent INTEGER NOT NULL, older_until_ms INTEGER,
      PRIMARY KEY(owner,source,member,version,stream)
    ) STRICT;
  `,
}
