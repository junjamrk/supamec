import type { Migration } from './runner.ts'

export const sourceInstallationsMigration: Migration = {
  id: '070-source-installations',
  dependsOn: ['069-session-state'],
  sql: `
    CREATE TABLE IF NOT EXISTS source_installations (
      owner TEXT NOT NULL,
      source_id TEXT NOT NULL,
      installation TEXT NOT NULL,
      member TEXT NOT NULL,
      phase TEXT NOT NULL CHECK (phase IN ('active','retiring')),
      installed_at INTEGER NOT NULL,
      PRIMARY KEY (owner, source_id)
    ) STRICT;
  `,
}
