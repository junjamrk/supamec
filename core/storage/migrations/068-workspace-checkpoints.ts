import type { Migration } from './runner.ts'

export const workspaceCheckpointsMigration: Migration = {
  id: '068-workspace-checkpoints',
  dependsOn: ['065-remote-devices'],
  sql: `
    CREATE TABLE IF NOT EXISTS workspace_checkpoints (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      root TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      overlap INTEGER NOT NULL DEFAULT 0 CHECK(overlap IN (0,1)),
      phase TEXT NOT NULL CHECK(phase IN ('capturing','ready','reverting','reverted','unavailable')),
      changes TEXT CHECK(changes IS NULL OR json_valid(changes))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS checkpoint_sessions ON workspace_checkpoints(session_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS checkpoint_busy ON workspace_checkpoints(root) WHERE phase IN ('capturing','reverting');
  `,
}
