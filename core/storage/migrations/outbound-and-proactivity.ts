import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'

export const outboundMigration: Migration = {
  id: '025-outbound-gate',
  dependsOn: ['005-intents'],
  sql: `
    CREATE TABLE personal_outbound_intents (
      owner TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      project TEXT NOT NULL,
      source_ref TEXT NOT NULL,
      draft_id TEXT,
      draft_revision INTEGER NOT NULL CHECK (draft_revision >= 1),
      target TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('draft','approved','submitted','confirmed','unknown','denied','unsupported')),
      approved_at INTEGER,
      submitted_at INTEGER,
      resolved_at INTEGER,
      updated_at INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY(owner, idempotency_key)
    );
    CREATE INDEX personal_outbound_intents_state ON personal_outbound_intents(owner, state, updated_at);
    CREATE INDEX personal_outbound_intents_resolved ON personal_outbound_intents(owner, resolved_at);
    CREATE TABLE outbound_settings (
      owner TEXT PRIMARY KEY,
      stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0, 1)),
      stopped_at INTEGER,
      reason TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE outbound_breaker (
      owner TEXT PRIMARY KEY,
      consecutive_auto INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_auto >= 0),
      tripped_at INTEGER,
      updated_at INTEGER NOT NULL
    );
  `,
}

export const outboundV2Migration: Migration = {
  id: '027-outbound-v2',
  dependsOn: ['025-outbound-gate'],
  sql: `
    CREATE TABLE outbound_breaker_v2 (
      owner TEXT NOT NULL,
      stream TEXT NOT NULL DEFAULT '_default',
      consecutive_auto_sends INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_auto_sends >= 0),
      window_started_at INTEGER NOT NULL,
      consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
      locked_until INTEGER,
      PRIMARY KEY (owner, stream)
    );
    INSERT OR IGNORE INTO outbound_breaker_v2 (
      owner, stream, consecutive_auto_sends, window_started_at, consecutive_failures, locked_until
    )
    SELECT owner, '_legacy_global', consecutive_auto, updated_at, 0, tripped_at
    FROM outbound_breaker;

    CREATE TABLE outbound_echo_registry (
      owner TEXT NOT NULL,
      message_id TEXT PRIMARY KEY,
      stream TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      reply_prefix_hash TEXT NOT NULL,
      source_intent_id TEXT,
      send_channel TEXT NOT NULL CHECK (send_channel IN ('lark_cli_auto','larkx_manual','larkx_auto_risk')),
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX outbound_echo_registry_lookup ON outbound_echo_registry(owner, stream, expires_at);

    CREATE TABLE outbound_send_modes (
      owner TEXT NOT NULL,
      contact_ref TEXT NOT NULL,
      category TEXT NOT NULL,
      initiative TEXT NOT NULL CHECK (initiative IN ('strict','normal','proactive')) DEFAULT 'normal',
      send_mode TEXT NOT NULL CHECK (send_mode IN ('strict','default','auto-60s','auto-silent')) DEFAULT 'default',
      unmodified_14d_count INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (owner, contact_ref, category)
    );

    CREATE TABLE send_mode_promotion_events (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      contact_ref TEXT NOT NULL,
      category TEXT NOT NULL,
      modified INTEGER NOT NULL CHECK (modified IN (0, 1)),
      at INTEGER NOT NULL
    );
    CREATE INDEX send_mode_promotion_window ON send_mode_promotion_events(owner, contact_ref, category, at);

    ALTER TABLE outbound_settings ADD COLUMN allow_larkx_auto_send INTEGER NOT NULL DEFAULT 0 CHECK (allow_larkx_auto_send IN (0, 1));
  `,
}

export const CHANNELS_AND_POLICY_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS channels (
    channel_id TEXT PRIMARY KEY,
    pack_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    display_name TEXT NOT NULL,
    requires_redline_check INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  ) STRICT;

  INSERT OR IGNORE INTO channels(channel_id, pack_id, kind, display_name, requires_redline_check, created_at) VALUES
    ('manual', 'core', 'im', 'Manual Outbound', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    ('auto', 'core', 'im', 'Auto Outbound', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    ('auto_risk', 'core', 'im', 'Risk Auto Outbound', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    ('lark_cli_auto', 'feishu', 'im', 'Feishu CLI Auto', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    ('larkx_manual', 'feishu', 'im', 'Feishu Manual', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    ('larkx_auto_risk', 'feishu', 'im', 'Feishu Auto Risk', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    ('github_pr', 'coding', 'git_forge', 'GitHub PR/MR', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    ('codebase_mr', 'coding', 'git_forge', 'Codebase MR', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    ('research_digest', 'research', 'digest', 'Research Digest', 0, strftime('%Y-%m-%dT%H:%M:%fZ','now'));

  CREATE TABLE IF NOT EXISTS policy_dials (
    owner TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    field TEXT NOT NULL,
    value_json TEXT NOT NULL CHECK (json_valid(value_json)),
    revision INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner, scope_key, field)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS tool_rules (
    rule_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    scope_level TEXT NOT NULL CHECK (scope_level IN ('deny','site','tool','connector','category')),
    target_pattern TEXT NOT NULL,
    effect TEXT NOT NULL CHECK (effect IN ('deny','require_approval','always_allow')),
    priority INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_tool_rules_lookup ON tool_rules(owner, scope_level, priority DESC);

  CREATE TABLE IF NOT EXISTS learning_proposals (
    proposal_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN (
      'send_mode_promotion','initiative_demotion','dream_owner_locked',
      'person_merge','skill_promote','disclosure_rule'
    )),
    scope_key TEXT NOT NULL,
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','accepted','dismissed')),
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  ) STRICT;
`

const REBUILD_PERSONAL_OUTBOUND_INTENTS_V3_SQL = `
  CREATE TABLE personal_outbound_intents_v3 (
    owner TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    project TEXT NOT NULL,
    source_ref TEXT NOT NULL,
    draft_id TEXT,
    draft_revision INTEGER NOT NULL CHECK (draft_revision >= 1),
    target TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('draft','approved','submitted','confirmed','unknown','denied','unsupported')),
    approved_at INTEGER,
    submitted_at INTEGER,
    resolved_at INTEGER,
    updated_at INTEGER NOT NULL,
    data TEXT NOT NULL,
    run_id TEXT,
    visible_at INTEGER,
    expired INTEGER NOT NULL DEFAULT 0 CHECK (expired IN (0, 1)),
    rejected_explicit INTEGER NOT NULL DEFAULT 0 CHECK (rejected_explicit IN (0, 1)),
    original_body TEXT,
    kb_page_shas_json TEXT,
    claim_revisions_json TEXT,
    action_intent_json TEXT,
    PRIMARY KEY(owner, idempotency_key)
  );
  INSERT INTO personal_outbound_intents_v3 (
    owner, idempotency_key, project, source_ref, draft_id, draft_revision,
    target, state, approved_at, submitted_at, resolved_at, updated_at, data,
    run_id, visible_at, expired, rejected_explicit, original_body,
    kb_page_shas_json, claim_revisions_json, action_intent_json
  )
  SELECT
    owner, idempotency_key, project, source_ref, draft_id, draft_revision,
    target, state, approved_at, submitted_at, resolved_at, updated_at, data,
    NULL, NULL, 0, 0, NULL, NULL, NULL, NULL
  FROM personal_outbound_intents;
  DROP TABLE personal_outbound_intents;
  ALTER TABLE personal_outbound_intents_v3 RENAME TO personal_outbound_intents;
  CREATE INDEX personal_outbound_intents_state ON personal_outbound_intents(owner, state, updated_at);
  CREATE INDEX personal_outbound_intents_resolved ON personal_outbound_intents(owner, resolved_at);
  CREATE INDEX personal_outbound_intents_run ON personal_outbound_intents(run_id, state);
`

const REBUILD_ECHO_REGISTRY_V3_SQL = `
  CREATE TABLE outbound_echo_registry_v3 (
    owner TEXT NOT NULL,
    message_id TEXT PRIMARY KEY,
    stream TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    reply_prefix_hash TEXT NOT NULL,
    source_intent_id TEXT,
    send_channel TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  INSERT INTO outbound_echo_registry_v3 (
    owner, message_id, stream, content_hash, reply_prefix_hash,
    source_intent_id, send_channel, expires_at, created_at
  )
  SELECT
    owner, message_id, stream, content_hash, reply_prefix_hash,
    source_intent_id, send_channel, expires_at, created_at
  FROM outbound_echo_registry;
  DROP TABLE outbound_echo_registry;
  ALTER TABLE outbound_echo_registry_v3 RENAME TO outbound_echo_registry;
  CREATE INDEX outbound_echo_registry_lookup ON outbound_echo_registry(owner, stream, expires_at);
`

export const policyAndChannelsMigration: Migration = {
  id: '035-policy-and-channels',
  dependsOn: ['027-outbound-v2'],
  disableForeignKeys: true,
  sql: `
    ${CHANNELS_AND_POLICY_TABLES_SQL}
    ${REBUILD_PERSONAL_OUTBOUND_INTENTS_V3_SQL}
    ${REBUILD_ECHO_REGISTRY_V3_SQL}
  `,
}

export function ensurePolicyAndChannelsSchema(db: DatabaseSync): void {
  const hasIntents = Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='personal_outbound_intents'").get(),
  )
  const hasEcho = Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='outbound_echo_registry'").get(),
  )
  const intentCols = hasIntents
    ? new Set(db.prepare('PRAGMA table_info(personal_outbound_intents)').all().map(r => String(r.name)))
    : new Set<string>()
  const needsIntentRebuild = hasIntents && !intentCols.has('visible_at')
  const echoTableRow = hasEcho
    ? (db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='outbound_echo_registry'").get() as { sql?: string } | undefined)
    : undefined
  const needsEchoRebuild = Boolean(echoTableRow?.sql && /CHECK\s*\(\s*send_channel\s+IN\s*\(/iu.test(echoTableRow.sql))

  const fkWasOn = Number(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys) === 1
  const inTx = db.isTransaction
  const toggleFk = (needsIntentRebuild || needsEchoRebuild) && !inTx && fkWasOn
  if (toggleFk) {
    db.exec('PRAGMA foreign_keys=OFF')
  }
  try {
    if (!inTx) db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(CHANNELS_AND_POLICY_TABLES_SQL)
      if (needsIntentRebuild) {
        db.exec(REBUILD_PERSONAL_OUTBOUND_INTENTS_V3_SQL)
      }
      if (needsEchoRebuild) {
        db.exec(REBUILD_ECHO_REGISTRY_V3_SQL)
      }
      if (needsIntentRebuild || needsEchoRebuild) {
        const violations = db.prepare('PRAGMA foreign_key_check').all()
        if (violations.length > 0) {
          throw new Error(`Foreign key check failed during ensurePolicyAndChannelsSchema: ${JSON.stringify(violations[0])}`)
        }
      }
      if (!inTx) db.exec('COMMIT')
    } catch (error) {
      if (!inTx) db.exec('ROLLBACK')
      throw error
    }
  } finally {
    if (toggleFk) {
      db.exec('PRAGMA foreign_keys=ON')
    }
  }
}

export function ensureEchoRegistryFlexSchema(db: DatabaseSync): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='outbound_echo_registry'")
    .get() as { sql?: string } | undefined
  if (!row?.sql || !/CHECK\s*\(\s*send_channel\s+IN\s*\(/iu.test(row.sql)) return
  const nested = db.isTransaction
  db.exec(nested ? 'SAVEPOINT echo_registry_flex' : 'BEGIN IMMEDIATE')
  try {
    db.exec(REBUILD_ECHO_REGISTRY_V3_SQL)
    db.exec(nested ? 'RELEASE echo_registry_flex' : 'COMMIT')
  } catch (error) {
    db.exec(nested ? 'ROLLBACK TO echo_registry_flex; RELEASE echo_registry_flex' : 'ROLLBACK')
    throw error
  }
}

export const PROACTIVITY_DESK_SQL = `
  CREATE TABLE IF NOT EXISTS triage_checkpoints (
    owner TEXT NOT NULL,
    stream TEXT NOT NULL,
    last_cursor TEXT NOT NULL,
    last_run_at INTEGER NOT NULL,
    model_used TEXT,
    PRIMARY KEY (owner, stream)
  );
  CREATE TABLE IF NOT EXISTS send_mode_promotion_events (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    contact_ref TEXT NOT NULL,
    category TEXT NOT NULL,
    modified INTEGER NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS send_mode_promotion_window
    ON send_mode_promotion_events(owner, contact_ref, category, at);
`

export const proactivityDeskMigration: Migration = {
  id: '028-proactivity-and-desk',
  dependsOn: ['026-super-agent-core', '027-outbound-v2'],
  sql: PROACTIVITY_DESK_SQL,
}

export function ensureProactivitySchema(db: DatabaseSync): void {
  db.exec(PROACTIVITY_DESK_SQL)
}

export const ROUTINES_AND_ATTENTION_SQL = `
  CREATE TABLE IF NOT EXISTS routines (
    routine_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    agent_spec_id TEXT REFERENCES agent_specs(spec_id) ON DELETE SET NULL,
    kind TEXT NOT NULL CHECK (kind IN ('cron','event','watch_diff','sla_due','daily_checkin')),
    title TEXT NOT NULL,
    schedule_expr TEXT,
    match_json TEXT,
    state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','paused','parked')),
    calibration_started_at INTEGER,
    calibration_positive INTEGER NOT NULL DEFAULT 0,
    calibration_total INTEGER NOT NULL DEFAULT 0,
    last_run_at INTEGER,
    last_occurrence_key TEXT,
    last_baseline_hash TEXT,
    last_failure_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS attention_ledger (
    entry_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    day TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('interrupt','coalesced_digest','calibration_sample','presence_snapshot')),
    scope_key TEXT,
    channel TEXT CHECK (channel IN ('silent','digest','decide','interrupt')),
    delivery TEXT CHECK (delivery IN ('mac','remote')),
    score REAL,
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_attention_day_kind ON attention_ledger(owner, day, kind, created_at DESC);
`

export const routinesAndAttentionMigration: Migration = {
  id: '036-routines-and-attention',
  dependsOn: ['028-proactivity-and-desk', '033-harness-v3-fixes'],
  sql: ROUTINES_AND_ATTENTION_SQL,
}

export function ensureRoutinesAndAttentionSchema(db: DatabaseSync): void {
  db.exec(ROUTINES_AND_ATTENTION_SQL)
}

export const AMBIENT_JUDGE_SQL = `
  CREATE TABLE IF NOT EXISTS ambient_policies (
    owner TEXT NOT NULL,
    stream TEXT NOT NULL,
    group_policy TEXT NOT NULL DEFAULT 'inherit' CHECK (group_policy IN ('inherit','every_message','mentions_only')),
    bot_policy TEXT NOT NULL DEFAULT 'group_updates' CHECK (bot_policy IN ('ignore','group_updates','always_act','treat_like_person')),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner, stream)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS ambient_observations (
    owner TEXT NOT NULL,
    stream TEXT NOT NULL,
    event_id TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    author_kind TEXT NOT NULL CHECK (author_kind IN ('human','bot','agent')),
    text TEXT NOT NULL,
    mentions_json TEXT NOT NULL CHECK (json_valid(mentions_json)),
    reply_to TEXT,
    sor_evidence_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(sor_evidence_json)),
    status TEXT NOT NULL DEFAULT 'observed' CHECK (status IN ('observed','received','collapsed')),
    observed_at INTEGER NOT NULL,
    received_at INTEGER,
    reason TEXT,
    PRIMARY KEY (owner, stream, event_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_ambient_obs_pending ON ambient_observations(owner, stream, status, observed_at ASC);
`

export function ensureAmbientJudgeSchema(db: DatabaseSync): void {
  db.exec(AMBIENT_JUDGE_SQL)
  if (!db.prepare("SELECT 1 FROM pragma_table_info('ambient_observations') WHERE name='source_time'").get()) {
    db.exec('ALTER TABLE ambient_observations ADD COLUMN source_time INTEGER')
  }
}

export const ATTENTION_FEEDBACK_SQL = `
  CREATE TABLE IF NOT EXISTS attention_feedback (
    feedback_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    category TEXT NOT NULL,
    sender_id TEXT,
    app_context TEXT,
    action TEXT NOT NULL,
    positive INTEGER NOT NULL CHECK (positive IN (0,1)),
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_attention_feedback_owner ON attention_feedback(owner, category, created_at DESC);
`

export function ensureAttentionFeedbackSchema(db: DatabaseSync): void {
  db.exec(ATTENTION_FEEDBACK_SQL)
}

export const OPEN_LOOPS_SQL = `
  CREATE TABLE IF NOT EXISTS open_loops (
    loop_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    stream TEXT,
    dedupe_key TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK (state IN ('pending_me','waiting_other','snoozed','done','ignored')),
    direction TEXT NOT NULL CHECK (direction IN ('i_owe','owed_to_me','waiting_on')),
    title TEXT NOT NULL,
    trigger_msg_ts INTEGER,
    stable_card_id TEXT,
    superseded_by_id TEXT,
    source_quote TEXT,
    stale_after_ms INTEGER,
    opened_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_open_loops_owner_state ON open_loops(owner, state, updated_at DESC);

  CREATE TABLE IF NOT EXISTS entity_links (
    loop_id TEXT NOT NULL,
    entity_key TEXT NOT NULL,
    link_kind TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (loop_id, entity_key)
  ) STRICT;
`

export function ensureOpenLoopsSchema(db: DatabaseSync): void {
  db.exec(OPEN_LOOPS_SQL)
}

export const REVOKED_TOKENS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS revoked_tokens (
    jti TEXT PRIMARY KEY,
    session_id TEXT,
    run_id TEXT,
    revoked_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_revoked_tokens_expires ON revoked_tokens(expires_at);
`

export function ensureRevokedTokensSchema(db: DatabaseSync): void {
  db.exec(REVOKED_TOKENS_TABLE_SQL)
}
