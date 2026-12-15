import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'

export const REAL_FLOW_MAILBOX_DELEGATION_SQL = `
  CREATE TABLE IF NOT EXISTS event_mailbox (
    mailbox_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    source_id TEXT NOT NULL,
    account_id TEXT NOT NULL DEFAULT 'default',
    logical_event_key TEXT NOT NULL,
    stream_ref TEXT NOT NULL,
    trust_origin TEXT NOT NULL DEFAULT 'external_untrusted' CHECK (
      trust_origin IN ('owner_trusted', 'external_untrusted', 'system_timer')
    ),
    status TEXT NOT NULL CHECK (
      status IN (
        'ingested',
        'baseline_skipped',
        'suppressed_silent',
        'noted',
        'notified',
        'delegated',
        'completed',
        'failed'
      )
    ),
    route_decision TEXT,
    delegation_id TEXT,
    payload_hash TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    ingested_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(owner, source_id, account_id, logical_event_key)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS idx_event_mailbox_owner_status
    ON event_mailbox(owner, status, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_event_mailbox_delegation
    ON event_mailbox(delegation_id);

  CREATE TABLE IF NOT EXISTS delegation_records (
    delegation_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    trigger_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    logical_event_key TEXT NOT NULL,
    source_revision TEXT NOT NULL DEFAULT 'v1',
    agent_spec_id TEXT,
    agent_spec_revision INTEGER,
    run_id TEXT,
    session_id TEXT,
    lifecycle_state TEXT NOT NULL CHECK (
      lifecycle_state IN (
        'dispatched',
        'execution_finished',
        'receipt_verified',
        'outcome_unknown',
        'retryable_failed',
        'cancelled',
        'superseded'
      )
    ),
    lease_epoch INTEGER NOT NULL DEFAULT 1,
    artifact_ref TEXT,
    completion_criteria_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(completion_criteria_json)),
    receipt_json TEXT CHECK (receipt_json IS NULL OR json_valid(receipt_json)),
    attempt_count INTEGER NOT NULL DEFAULT 1,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(owner, trigger_id, logical_event_key, source_revision)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS idx_delegation_records_owner_state
    ON delegation_records(owner, lifecycle_state, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_delegation_records_run
    ON delegation_records(run_id);
  CREATE INDEX IF NOT EXISTS idx_delegation_records_artifact
    ON delegation_records(owner, artifact_ref);

  CREATE TABLE IF NOT EXISTS proactive_quota_ledger (
    entry_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    routine_id TEXT NOT NULL,
    action_tier TEXT NOT NULL CHECK (action_tier IN ('note', 'notify', 'wake')),
    logical_event_key TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    UNIQUE(owner, routine_id, logical_event_key)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS idx_proactive_quota_routine_window
    ON proactive_quota_ledger(owner, routine_id, recorded_at DESC);
  CREATE INDEX IF NOT EXISTS idx_proactive_quota_owner_window
    ON proactive_quota_ledger(owner, recorded_at DESC);
`

export function ensureRealFlowMailboxDelegationAndProvenanceSchema(db: DatabaseSync): void {
  db.exec(REAL_FLOW_MAILBOX_DELEGATION_SQL)

  const hasOutboundV3 = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='personal_outbound_intents'").get(),
  )
  if (hasOutboundV3) {
    const hasAppliedRulesCol = Boolean(
      db
        .prepare("SELECT 1 FROM pragma_table_info('personal_outbound_intents') WHERE name='applied_rules_json'")
        .get(),
    )
    if (!hasAppliedRulesCol) {
      db.exec(
        "ALTER TABLE personal_outbound_intents ADD COLUMN applied_rules_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(applied_rules_json));",
      )
    }
  }
}

export const realFlowMailboxDelegationAndProvenanceMigration: Migration = {
  id: '051-real-flow-mailbox-delegation-and-provenance',
  dependsOn: ['050-perception-convergence'],
  sql: '',
  run: ensureRealFlowMailboxDelegationAndProvenanceSchema,
}
