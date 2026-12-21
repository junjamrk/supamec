import type { Migration } from './runner.ts'

export const usageMigration: Migration = {
  id: '078-model-usage',
  dependsOn: ['077-reply-receipts'],
  sql: `
    CREATE TABLE IF NOT EXISTS model_usage (
      seq INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      owner TEXT NOT NULL,
      at INTEGER NOT NULL,
      day TEXT NOT NULL,
      origin TEXT NOT NULL CHECK (origin IN ('owner','reading')),
      stage TEXT, lane TEXT, role TEXT, purpose TEXT NOT NULL,
      sourceKind TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, program TEXT,
      source TEXT, session TEXT,
      outcome TEXT NOT NULL DEFAULT 'pending',
      measurement TEXT NOT NULL DEFAULT 'unreported',
      input INTEGER NOT NULL DEFAULT 0 CHECK (input >= 0),
      output INTEGER NOT NULL DEFAULT 0 CHECK (output >= 0),
      cached INTEGER NOT NULL DEFAULT 0 CHECK (cached BETWEEN 0 AND input),
      costUsd REAL CHECK (costUsd IS NULL OR costUsd >= 0),
      reserved INTEGER NOT NULL DEFAULT 0,
      charged INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE INDEX IF NOT EXISTS model_usage_by_owner ON model_usage(owner, day, seq);
    CREATE INDEX IF NOT EXISTS model_usage_by_pool ON model_usage(owner, origin, sourceKind, at);
  `,
}
