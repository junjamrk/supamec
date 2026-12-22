import type { Migration } from './runner.ts'

export const missedRepliesMigration: Migration = {
  id: '090-session-missed-replies',
  dependsOn: ['089-cache-counter'],
  sql: `
    CREATE TABLE IF NOT EXISTS session_missed_replies (
      owner TEXT NOT NULL, session_id TEXT NOT NULL, source TEXT NOT NULL, member TEXT NOT NULL,
      version TEXT NOT NULL, event TEXT NOT NULL, reply TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(owner, session_id, event), UNIQUE(owner, session_id, reply),
      FOREIGN KEY(event, source, member) REFERENCES message_receipts(event, connector, session_owner) ON DELETE CASCADE,
      FOREIGN KEY(reply, source, member) REFERENCES message_receipts(event, connector, session_owner) ON DELETE CASCADE
    ) STRICT;
  `,
}
