import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'
import { ensureAgentSpecsSchema, ensureHarnessV4Schema } from './harness.ts'
import { ensureKbClaimsV4Columns, ensureMemoryV3Schema } from './knowledge-v3.ts'
import { ensurePolicyAndChannelsSchema } from './outbound-and-proactivity.ts'

export const SUPERAGENT_V4_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS summary_nodes (
    node_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    level INTEGER NOT NULL,
    parent_id TEXT,
    child_ids_json TEXT NOT NULL,
    summary_text TEXT NOT NULL,
    token_count INTEGER NOT NULL,
    metadata_json TEXT NOT NULL,
    start_seq INTEGER NOT NULL,
    end_seq INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_summary_nodes_session ON summary_nodes(session_id, level, start_seq);

  CREATE TABLE IF NOT EXISTS wakeup_queue (
    id TEXT PRIMARY KEY,
    target_session_id TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0,
    source_session_id TEXT,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    dedupe_key TEXT,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_wakeup_queue_target ON wakeup_queue(target_session_id, delivered_at, priority DESC, created_at ASC);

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

  CREATE TABLE IF NOT EXISTS presence_current (
    owner TEXT PRIMARY KEY,
    front_app TEXT NOT NULL,
    focus TEXT NOT NULL,
    in_meeting INTEGER NOT NULL,
    mic_active INTEGER NOT NULL,
    charging INTEGER,
    locked INTEGER NOT NULL,
    idle_seconds REAL NOT NULL,
    can_notify INTEGER NOT NULL,
    source TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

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

  CREATE TABLE IF NOT EXISTS watched_research_sources (
    id TEXT PRIMARY KEY,
    source_ref TEXT NOT NULL,
    slug TEXT NOT NULL,
    title TEXT,
    tags_json TEXT NOT NULL DEFAULT '[]',
    last_hash TEXT,
    last_checked_at INTEGER,
    created_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS sync_cursors_v2 (
    connector_id TEXT NOT NULL,
    stream_key TEXT NOT NULL,
    cursor_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (connector_id, stream_key)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS kb_claim_sources (
    id TEXT PRIMARY KEY,
    claim_id TEXT NOT NULL,
    source_ref TEXT NOT NULL,
    quote TEXT,
    trust_tag TEXT NOT NULL,
    observed_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_kb_claim_sources_claim ON kb_claim_sources(claim_id, observed_at DESC);

  CREATE TABLE IF NOT EXISTS dream_watermarks (
    owner TEXT NOT NULL,
    brain TEXT NOT NULL,
    last_signal_created_at TEXT,
    last_dream_id TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner, brain)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS dream_undo_regressions (
    regression_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    brain TEXT NOT NULL,
    dream_id TEXT NOT NULL,
    question_json TEXT NOT NULL,
    tombstone_text TEXT NOT NULL,
    blocked_until TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS revoked_tokens (
    jti TEXT PRIMARY KEY,
    session_id TEXT,
    run_id TEXT,
    revoked_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_revoked_tokens_expires ON revoked_tokens(expires_at);
`

export function ensureLegacyKnowledgeFkRemoved(db: DatabaseSync): void {
  const editionsRow = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'document_editions'").get() as { sql?: string } | undefined
  if (editionsRow?.sql && editionsRow.sql.includes('knowledge_claims')) {
    db.exec(`
      CREATE TABLE document_editions_v4(
        id INTEGER PRIMARY KEY,
        binding TEXT NOT NULL REFERENCES project_documents(claim_id),
        source_version TEXT NOT NULL,
        authority TEXT NOT NULL,
        recorded_at INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        claim_id TEXT,
        revision INTEGER,
        excerpt TEXT,
        UNIQUE(claim_id, revision)
      );
      INSERT INTO document_editions_v4 (id, binding, source_version, authority, recorded_at, outcome, claim_id, revision, excerpt)
      SELECT id, binding, source_version, authority, recorded_at, outcome, claim_id, revision, excerpt
      FROM document_editions;
      DROP TABLE document_editions;
      ALTER TABLE document_editions_v4 RENAME TO document_editions;
    `)
  }

  const correctionsRow = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'owner_corrections'").get() as { sql?: string } | undefined
  if (correctionsRow?.sql && correctionsRow.sql.includes('knowledge_claims')) {
    db.exec(`
      CREATE TABLE owner_corrections_v4(
        owner TEXT NOT NULL,
        request_id TEXT NOT NULL,
        claim_id TEXT NOT NULL,
        base_revision INTEGER NOT NULL,
        value TEXT NOT NULL,
        revision INTEGER NOT NULL,
        impact TEXT NOT NULL,
        PRIMARY KEY(owner, request_id)
      );
      INSERT INTO owner_corrections_v4 (owner, request_id, claim_id, base_revision, value, revision, impact)
      SELECT owner, request_id, claim_id, base_revision, value, revision, impact
      FROM owner_corrections;
      DROP TABLE owner_corrections;
      ALTER TABLE owner_corrections_v4 RENAME TO owner_corrections;
    `)
  }
}

export function ensureLearningProposalsV4(db: DatabaseSync): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'learning_proposals'")
    .get() as { sql?: string } | undefined
  if (!row) {
    db.exec(`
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
    `)
  } else {
    const sqlText = String(row.sql ?? '')
    if (!sqlText.includes('person_merge') || !sqlText.includes('skill_promote') || !sqlText.includes('disclosure_rule')) {
      db.exec(`
        CREATE TABLE learning_proposals_v4 (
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
        INSERT INTO learning_proposals_v4 (
          proposal_id, owner, kind, scope_key, payload_json, status, created_at, resolved_at
        )
        SELECT proposal_id, owner, kind, scope_key, payload_json, status, created_at, resolved_at
        FROM learning_proposals;
        DROP TABLE learning_proposals;
        ALTER TABLE learning_proposals_v4 RENAME TO learning_proposals;
      `)
    }
  }
  db.exec('CREATE VIEW IF NOT EXISTS proposals AS SELECT * FROM learning_proposals;')
}

export const superAgentV4Migration: Migration = {
  id: '037-superagent-v4',
  dependsOn: ['035-policy-and-channels', '036-routines-and-attention'],
  disableForeignKeys: true,
  sql: SUPERAGENT_V4_TABLES_SQL,
  run(db) {
    ensureHarnessV4Schema(db)
    ensureKbClaimsV4Columns(db)
    ensureLearningProposalsV4(db)
    ensureLegacyKnowledgeFkRemoved(db)
  },
}

export const superAgentV5Migration: Migration = {
  id: '038-superagent-v5',
  dependsOn: ['037-superagent-v4'],
  disableForeignKeys: true,
  sql: '',
  run(db) {
    ensureMemoryV3Schema(db)
    ensureKbClaimsV4Columns(db)
    ensureAgentSpecsSchema(db)
    ensurePolicyAndChannelsSchema(db)
    ensureLearningProposalsV4(db)
  },
}
