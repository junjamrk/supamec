import type { Migration } from './runner.ts'

/**
 * Preference view: a rebuildable projection over behaviour signals. Rows are derived (and replaced on
 * every rebuild); retractions are the owner's own state and survive rebuilds.
 */
export const preferencesMigration: Migration = {
  id: '063-preferences',
  dependsOn: ['059-event-erasure'],
  sql: `
    CREATE TABLE IF NOT EXISTS preference_view (
      owner TEXT NOT NULL,
      preference_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('style', 'drafting', 'attention')),
      subject_kind TEXT NOT NULL CHECK (subject_kind IN ('global', 'contact', 'sender', 'stream')),
      subject_ref TEXT NOT NULL,
      statement TEXT NOT NULL,
      polarity TEXT NOT NULL CHECK (polarity IN ('prefer', 'avoid')),
      weight REAL NOT NULL CHECK (weight >= -1 AND weight <= 1),
      support INTEGER NOT NULL CHECK (support >= 0),
      against INTEGER NOT NULL CHECK (against >= 0),
      brain TEXT NOT NULL CHECK (brain IN ('private', 'work')),
      evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      derivation TEXT NOT NULL,
      PRIMARY KEY (owner, preference_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_preference_view_subject ON preference_view(owner, kind, subject_kind, subject_ref);

    CREATE TABLE IF NOT EXISTS preference_retractions (
      owner TEXT NOT NULL,
      preference_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('style', 'drafting', 'attention')),
      rule_key TEXT NOT NULL,
      statement TEXT NOT NULL,
      retracted_at INTEGER NOT NULL,
      PRIMARY KEY (owner, preference_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS preference_rebuilds (
      owner TEXT PRIMARY KEY,
      derivation TEXT NOT NULL,
      rebuilt_at INTEGER NOT NULL,
      signals_seen INTEGER NOT NULL
    ) STRICT;
  `,
}
