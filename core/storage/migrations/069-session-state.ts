import type { Migration } from './runner.ts'

export const sessionStateMigration: Migration = {
  id: '069-session-state',
  dependsOn: ['068-workspace-checkpoints'],
  sql: `
    CREATE TABLE IF NOT EXISTS session_state (
      owner TEXT NOT NULL,
      session_id TEXT NOT NULL,
      level TEXT CHECK(level IN ('observe', 'draft', 'ask', 'auto_undo', 'silent_auto')),
      muted INTEGER NOT NULL DEFAULT 0 CHECK(muted IN (0, 1)),
      pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1)),
      foreground_spec_id TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (owner, session_id)
    ) STRICT;
  `,
}
