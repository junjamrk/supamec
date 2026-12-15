import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'

export const SELF_EVOLUTION_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS evolution_rules (
    rule_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('style_rule','skill_candidate','disclosure_rule','preference')),
    status TEXT NOT NULL CHECK (status IN ('probation','active','tombstoned','owner_locked')),
    rule_text TEXT NOT NULL,
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    occurrence_count INTEGER NOT NULL DEFAULT 1,
    adoption_count INTEGER NOT NULL DEFAULT 0,
    positive_count INTEGER NOT NULL DEFAULT 0,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    distinct_scopes_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(distinct_scopes_json)),
    tombstoned_until INTEGER,
    regression_checked_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE INDEX IF NOT EXISTS idx_evolution_rules_owner_status
    ON evolution_rules(owner, status, updated_at DESC);

  CREATE INDEX IF NOT EXISTS idx_evolution_rules_scope
    ON evolution_rules(owner, scope_key, source_kind);

  CREATE TABLE IF NOT EXISTS evolution_rule_events (
    event_id TEXT PRIMARY KEY,
    rule_id TEXT NOT NULL REFERENCES evolution_rules(rule_id) ON DELETE CASCADE,
    owner TEXT NOT NULL,
    event_kind TEXT NOT NULL CHECK (event_kind IN (
      'observed','probation_entered','promoted','adopted_positive','adopted_negative',
      'verdict_downgrade','tombstoned','explicit_applied','locked','blacklisted','undone',
      'scope_generalized','eval_rejected'
    )),
    scope_key TEXT NOT NULL,
    from_status TEXT,
    to_status TEXT,
    detail_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json)),
    created_at INTEGER NOT NULL
  ) STRICT;

  CREATE INDEX IF NOT EXISTS idx_evolution_rule_events_rule
    ON evolution_rule_events(rule_id, created_at DESC);

  CREATE INDEX IF NOT EXISTS idx_evolution_rule_events_owner
    ON evolution_rule_events(owner, created_at DESC);
`

export function ensureSelfEvolutionSchema(db: DatabaseSync): void {
  db.exec(SELF_EVOLUTION_SCHEMA_SQL)
}

export const selfEvolutionProbationMigration: Migration = {
  id: '043-self-evolution-probation',
  dependsOn: ['042-perception-fusion'],
  sql: SELF_EVOLUTION_SCHEMA_SQL,
}
