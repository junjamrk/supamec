import type { Migration } from './runner.ts'

export const automationResultsMigration: Migration = {
  id: '071-automation-results',
  dependsOn: ['070-source-installations'],
  sql: `
    CREATE TABLE IF NOT EXISTS automation_results (
      owner TEXT NOT NULL,
      id TEXT NOT NULL,
      routine_id TEXT NOT NULL,
      occurrence_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      in_session INTEGER NOT NULL CHECK (in_session IN (0, 1)),
      in_briefing INTEGER NOT NULL CHECK (in_briefing IN (0, 1)),
      included_in TEXT,
      at INTEGER NOT NULL,
      content TEXT NOT NULL CHECK (json_valid(content)),
      PRIMARY KEY (owner, id),
      UNIQUE (owner, routine_id, occurrence_key)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS automation_sessions ON automation_results (owner, session_id, at DESC) WHERE in_session = 1;
    CREATE INDEX IF NOT EXISTS automation_recent ON automation_results (owner, at DESC);
  `,
}
