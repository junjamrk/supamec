import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'

export const UNIFIED_INBOX_TIMERS_SOURCES_SQL = `
CREATE TABLE IF NOT EXISTS inbox_entries (
  inbox_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  source_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  revision TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK(kind IN (
    'chat_change','observation_v1','poll_item','webhook','timer_due','app_event'
  )),
  session_id TEXT,
  stream_ref TEXT,
  matter_id TEXT,
  trust_domain_id TEXT NOT NULL,
  trust_domain_json TEXT NOT NULL CHECK(json_valid(trust_domain_json)),
  batch_window_key TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 10,
  occurred_at_ms INTEGER NOT NULL,
  received_at_ms INTEGER NOT NULL,
  eligible_at_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK(status IN (
    'queued','leased','merged_next_window','processed','skipped_silent','failed'
  )),
  lease_id TEXT,
  lease_expires_at_ms INTEGER,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  last_error TEXT,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE(owner, source_id, external_id, revision)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_inbox_entries_queue
  ON inbox_entries(owner, status, priority, received_at_ms);
CREATE INDEX IF NOT EXISTS idx_inbox_entries_domain
  ON inbox_entries(owner, trust_domain_id, status, received_at_ms);
CREATE INDEX IF NOT EXISTS idx_inbox_entries_window
  ON inbox_entries(owner, batch_window_key, status);
CREATE INDEX IF NOT EXISTS idx_inbox_entries_lease
  ON inbox_entries(lease_id) WHERE lease_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS inbox_cursors (
  owner TEXT NOT NULL,
  source_id TEXT NOT NULL,
  stream_key TEXT NOT NULL DEFAULT '',
  cursor TEXT,
  watermark_ms INTEGER NOT NULL,
  cursor_generation INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (owner, source_id, stream_key)
) STRICT;

CREATE TABLE IF NOT EXISTS timers (
  timer_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN (
    'follow_up','periodic','reminder','proactive_opening','subscription_renewal'
  )),
  matter_id TEXT,
  source_id TEXT,
  session_id TEXT,
  schedule_expr TEXT,
  time_zone TEXT NOT NULL DEFAULT 'UTC',
  due_at_ms INTEGER NOT NULL,
  repeat_interval_ms INTEGER,
  last_fired_at_ms INTEGER,
  schedule_updated_at_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK(status IN (
    'scheduled','fired','cancelled','cancelled_with_matter'
  )),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_timers_due
  ON timers(owner, status, due_at_ms);
CREATE INDEX IF NOT EXISTS idx_timers_matter
  ON timers(owner, matter_id, status) WHERE matter_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS routine_schedule_meta (
  routine_id TEXT PRIMARY KEY,
  schedule_updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS outbox_schedule_queue (
  entry_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  recipient_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('outbound_intent','reminder','alert')),
  urgent INTEGER NOT NULL DEFAULT 0,
  coalesce_key TEXT,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  scheduled_for_ms INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  status TEXT NOT NULL CHECK(status IN (
    'pending','claiming','held_locked','held_dnd','throttled','dispatched','failed','cancelled'
  )),
  claim_token TEXT,
  claimed_at_ms INTEGER,
  generation INTEGER NOT NULL DEFAULT 0,
  hold_reason TEXT,
  last_error TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_outbox_schedule_due
  ON outbox_schedule_queue(owner, status, scheduled_for_ms);
CREATE INDEX IF NOT EXISTS idx_outbox_schedule_recipient
  ON outbox_schedule_queue(owner, recipient_key, updated_at_ms);

CREATE TABLE IF NOT EXISTS decision_logs (
  audit_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN (
    'wake','silence','interrupt','defer_to_briefing',
    'adoption','edit','rejection','undo','auto_sent',
    'shadow_draft_match','shadow_draft_mismatch','missed_reply'
  )),
  occurred_at_ms INTEGER NOT NULL,
  session_id TEXT,
  source_id TEXT,
  matter_id TEXT,
  inbox_id TEXT,
  outbound_intent_id TEXT,
  review_id TEXT,
  session_autonomy_level TEXT,
  rubric_spec_id TEXT,
  rubric_version TEXT,
  cited_ids_json TEXT,
  edit_detail_json TEXT,
  shadow_draft_detail_json TEXT,
  handled_by_owner_before_agent INTEGER,
  tokens_used INTEGER,
  cost_usd REAL,
  note TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_decision_logs_owner_time
  ON decision_logs(owner, occurred_at_ms);
CREATE INDEX IF NOT EXISTS idx_decision_logs_session
  ON decision_logs(owner, session_id, occurred_at_ms) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_decision_logs_kind
  ON decision_logs(owner, kind, occurred_at_ms);

CREATE TABLE IF NOT EXISTS declared_sources (
  owner TEXT NOT NULL,
  source_id TEXT NOT NULL,
  origin TEXT NOT NULL CHECK(origin IN ('builtin','mcp','generic','app')),
  transport TEXT NOT NULL CHECK(transport IN (
    'builtin_connector','mcp_readonly_tool','http_poll','webhook','local_file','cron_synthetic'
  )),
  declaration_json TEXT NOT NULL CHECK(json_valid(declaration_json)),
  mcp_mapping_json TEXT,
  config_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(config_json)),
  trusted INTEGER NOT NULL DEFAULT 0,
  local_only INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 0,
  proposed INTEGER NOT NULL DEFAULT 0,
  history_consent_status TEXT NOT NULL DEFAULT 'pending' CHECK(history_consent_status IN (
    'pending','approved','declined','completed'
  )),
  history_budget_json TEXT,
  history_remaining_items INTEGER,
  history_baseline_at_ms INTEGER,
  history_grant_version TEXT,
  sample_verification_json TEXT,
  schedule_updated_at_ms INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (owner, source_id)
) STRICT;

CREATE TABLE IF NOT EXISTS source_items (
  owner TEXT NOT NULL,
  source_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('new','progress','progressed','resolved')),
  ref TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  session_key TEXT NOT NULL,
  counterpart_ref TEXT,
  cross_refs_json TEXT,
  attributes_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(attributes_json)),
  matter_id TEXT,
  content_hash TEXT NOT NULL DEFAULT '',
  transition_seq INTEGER NOT NULL DEFAULT 0,
  occurred_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (owner, source_id, item_id)
) STRICT;

CREATE TABLE IF NOT EXISTS source_item_states (
  owner TEXT NOT NULL,
  source_id TEXT NOT NULL,
  grant_version TEXT NOT NULL,
  item_key TEXT NOT NULL,
  thread_key TEXT NOT NULL DEFAULT '',
  state_json TEXT NOT NULL CHECK(json_valid(state_json)),
  transition_seq INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (owner, source_id, grant_version, item_key)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_source_items_session
  ON source_items(owner, source_id, session_key, occurred_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_source_items_matter
  ON source_items(owner, matter_id) WHERE matter_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_source_item_states_thread
  ON source_item_states(owner, source_id, grant_version, thread_key);
`

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>
  return rows.some(r => r.name === column)
}

export function ensureUnifiedInboxTimersSourcesSchema(db: DatabaseSync): void {
  db.exec(UNIFIED_INBOX_TIMERS_SOURCES_SQL)
  if (!hasColumn(db, 'inbox_entries', 'eligible_at_ms')) {
    db.exec('ALTER TABLE inbox_entries ADD COLUMN eligible_at_ms INTEGER NOT NULL DEFAULT 0')
  }
  if (!hasColumn(db, 'inbox_entries', 'failure_count')) {
    db.exec('ALTER TABLE inbox_entries ADD COLUMN failure_count INTEGER NOT NULL DEFAULT 0')
  }
  if (!hasColumn(db, 'inbox_cursors', 'cursor_generation')) {
    db.exec('ALTER TABLE inbox_cursors ADD COLUMN cursor_generation INTEGER NOT NULL DEFAULT 0')
  }
  if (!hasColumn(db, 'timers', 'schedule_updated_at_ms')) {
    db.exec('ALTER TABLE timers ADD COLUMN schedule_updated_at_ms INTEGER NOT NULL DEFAULT 0')
  }
  if (!hasColumn(db, 'outbox_schedule_queue', 'claim_token')) {
    db.exec('ALTER TABLE outbox_schedule_queue ADD COLUMN claim_token TEXT')
  }
  if (!hasColumn(db, 'outbox_schedule_queue', 'claimed_at_ms')) {
    db.exec('ALTER TABLE outbox_schedule_queue ADD COLUMN claimed_at_ms INTEGER')
  }
  if (!hasColumn(db, 'outbox_schedule_queue', 'generation')) {
    db.exec('ALTER TABLE outbox_schedule_queue ADD COLUMN generation INTEGER NOT NULL DEFAULT 0')
  }
  if (!hasColumn(db, 'declared_sources', 'schedule_updated_at_ms')) {
    db.exec('ALTER TABLE declared_sources ADD COLUMN schedule_updated_at_ms INTEGER NOT NULL DEFAULT 0')
  }
  if (!hasColumn(db, 'declared_sources', 'proposed')) {
    db.exec('ALTER TABLE declared_sources ADD COLUMN proposed INTEGER NOT NULL DEFAULT 0')
  }
  if (!hasColumn(db, 'declared_sources', 'history_remaining_items')) {
    db.exec('ALTER TABLE declared_sources ADD COLUMN history_remaining_items INTEGER')
  }
  if (!hasColumn(db, 'declared_sources', 'history_baseline_at_ms')) {
    db.exec('ALTER TABLE declared_sources ADD COLUMN history_baseline_at_ms INTEGER')
  }
  if (!hasColumn(db, 'declared_sources', 'history_grant_version')) {
    db.exec('ALTER TABLE declared_sources ADD COLUMN history_grant_version TEXT')
  }
  if (!hasColumn(db, 'source_items', 'content_hash')) {
    db.exec("ALTER TABLE source_items ADD COLUMN content_hash TEXT NOT NULL DEFAULT ''")
  }
  if (!hasColumn(db, 'source_items', 'transition_seq')) {
    db.exec('ALTER TABLE source_items ADD COLUMN transition_seq INTEGER NOT NULL DEFAULT 0')
  }
}

export const unifiedInboxTimersSourcesMigration: Migration = {
  id: '098-unified-inbox-timers-sources',
  dependsOn: ['097-reading-digest-tries'],
  sql: UNIFIED_INBOX_TIMERS_SOURCES_SQL,
  run(db) {
    ensureUnifiedInboxTimersSourcesSchema(db)
  },
}
