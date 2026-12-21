import type { Migration } from './runner.ts'

export const computerAccessMigration: Migration = {
  id: '073-computer-access',
  dependsOn: ['072-session-attention'],
  sql: `
    CREATE TABLE IF NOT EXISTS computer_settings (
      owner TEXT PRIMARY KEY,
      provider TEXT NOT NULL CHECK (provider IN ('mac','freefall')),
      apps TEXT NOT NULL CHECK (json_valid(apps) AND json_type(apps) = 'array')
    ) STRICT;
    CREATE TABLE IF NOT EXISTS desktop_submissions (
      owner TEXT NOT NULL, id TEXT NOT NULL, sealed BLOB NOT NULL, PRIMARY KEY(owner, id)
    ) STRICT;
  `,
}
