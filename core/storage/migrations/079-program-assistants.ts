import type { Migration } from './runner.ts'

export const programAssistantsMigration: Migration = {
  id: '079-program-assistants',
  dependsOn: ['078-model-usage'],
  sql: `
    CREATE TABLE IF NOT EXISTS program_assistants (
      owner TEXT NOT NULL,
      program_id TEXT NOT NULL,
      spec_id TEXT NOT NULL UNIQUE REFERENCES agent_specs(spec_id) ON DELETE CASCADE,
      original_hash TEXT NOT NULL,
      hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
      last_enabled INTEGER NOT NULL DEFAULT 1 CHECK (last_enabled IN (0, 1)),
      PRIMARY KEY (owner, program_id)
    ) STRICT;
  `,
}
