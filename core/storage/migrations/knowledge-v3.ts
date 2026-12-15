import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'

export function ensureQuickMutesSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS quick_mutes (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('stream','sender','template')),
      target TEXT NOT NULL,
      label TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
      created_at INTEGER NOT NULL,
      undone_at INTEGER,
      UNIQUE(owner, kind, target)
    );
    CREATE INDEX IF NOT EXISTS quick_mutes_active ON quick_mutes(owner, active, kind);
  `)
}

export const superAgentMigration: Migration = {
  id: '026-super-agent-core',
  dependsOn: ['020-chat-intake', '025-outbound-gate'],
  sql: `
    CREATE TABLE observe_decisions (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      project TEXT NOT NULL,
      stream TEXT NOT NULL,
      anchor TEXT NOT NULL,
      kind TEXT NOT NULL,
      tier TEXT NOT NULL CHECK (tier IN ('L0','L1','L2','L3')),
      confidence TEXT NOT NULL CHECK (confidence IN ('high','medium','low')),
      urgency TEXT NOT NULL CHECK (urgency IN ('immediate','today','soon','fyi')),
      would_notify INTEGER NOT NULL DEFAULT 0 CHECK (would_notify IN (0,1)),
      sensitivity TEXT NOT NULL DEFAULT 'unknown',
      sensitivity_blocked INTEGER NOT NULL DEFAULT 0 CHECK (sensitivity_blocked IN (0,1)),
      passthrough INTEGER NOT NULL DEFAULT 0 CHECK (passthrough IN (0,1)),
      summary TEXT NOT NULL DEFAULT '',
      quote TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      due_at TEXT,
      entity_key TEXT,
      model TEXT NOT NULL DEFAULT '',
      prompt_version TEXT NOT NULL DEFAULT '',
      feedback TEXT CHECK (feedback IS NULL OR feedback IN ('promote','dismiss','mute_stream','mute_sender','mute_template')),
      occurred_at TEXT NOT NULL,
      recorded_at INTEGER NOT NULL
    );
    CREATE INDEX observe_owner_time ON observe_decisions(owner, recorded_at DESC);
    CREATE INDEX observe_owner_tier ON observe_decisions(owner, tier, sensitivity_blocked);

    CREATE TABLE funnel_candidates (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      project TEXT NOT NULL,
      tier TEXT NOT NULL CHECK (tier IN ('L1','L2','L3')),
      source_kind TEXT NOT NULL,
      stream TEXT NOT NULL,
      anchor TEXT,
      entity_key TEXT,
      sender TEXT,
      template TEXT,
      title TEXT NOT NULL,
      quote TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      confidence TEXT NOT NULL CHECK (confidence IN ('high','medium','low')),
      urgency TEXT NOT NULL CHECK (urgency IN ('immediate','today','soon','fyi')),
      due_at TEXT,
      state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','promoted','dismissed','muted','done')),
      evidence_json TEXT NOT NULL DEFAULT '[]',
      occurred_at TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX funnel_candidates_owner_state ON funnel_candidates(owner, state, tier, updated_at DESC);
    CREATE INDEX funnel_candidates_entity ON funnel_candidates(owner, entity_key);

    CREATE TABLE quick_mutes (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('stream','sender','template')),
      target TEXT NOT NULL,
      label TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
      created_at INTEGER NOT NULL,
      undone_at INTEGER,
      UNIQUE(owner, kind, target)
    );
    CREATE INDEX quick_mutes_active ON quick_mutes(owner, active, kind);

    CREATE TABLE entity_context_rev (
      owner TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      rev INTEGER NOT NULL DEFAULT 1,
      last_event_ref TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(owner, scope_key)
    );

    CREATE TABLE dead_letter_batches (
      id INTEGER PRIMARY KEY,
      scope TEXT NOT NULL,
      version TEXT NOT NULL,
      batch_key TEXT NOT NULL,
      events_json TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 1,
      last_error TEXT NOT NULL,
      dead INTEGER NOT NULL DEFAULT 0 CHECK (dead IN (0,1)),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(scope, version, batch_key)
    );
    CREATE INDEX dead_letter_status ON dead_letter_batches(scope, dead, updated_at DESC);

    CREATE TABLE owner_memory (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      section TEXT NOT NULL CHECK (section IN ('user','soul','memory','fact')),
      project TEXT NOT NULL DEFAULT 'global',
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','reverted')),
      source_ref TEXT NOT NULL DEFAULT 'owner:local',
      updated_at INTEGER NOT NULL,
      UNIQUE(owner, section, project, key)
    );
    CREATE INDEX owner_memory_lookup ON owner_memory(owner, status, section, project);

    CREATE TABLE owner_memory_revisions (
      memory_id TEXT NOT NULL REFERENCES owner_memory(id),
      revision INTEGER NOT NULL,
      value TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active','reverted')),
      reason TEXT NOT NULL DEFAULT '',
      source_ref TEXT NOT NULL DEFAULT 'owner:local',
      recorded_at INTEGER NOT NULL,
      PRIMARY KEY(memory_id, revision)
    );

    CREATE TABLE review_learnings (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      section TEXT NOT NULL CHECK (section IN ('user','soul','memory','fact')),
      project TEXT NOT NULL DEFAULT 'global',
      key TEXT NOT NULL,
      proposed_value TEXT NOT NULL,
      reason TEXT NOT NULL,
      source_ref TEXT NOT NULL,
      origin TEXT NOT NULL CHECK (origin IN ('owner_local','im_inferred','agent_inferred','system_observation')),
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','note_only','dismissed')),
      created_at INTEGER NOT NULL,
      decided_at INTEGER
    );
    CREATE INDEX review_learnings_owner ON review_learnings(owner, status, created_at DESC);

    CREATE TABLE proactive_cooldowns (
      owner TEXT NOT NULL,
      group_key TEXT NOT NULL,
      last_sent_at INTEGER NOT NULL,
      burst_count INTEGER NOT NULL DEFAULT 1,
      merged_refs_json TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY(owner, group_key)
    );

    CREATE TABLE chat_signal_extras (
      scope TEXT NOT NULL,
      version TEXT NOT NULL,
      signal_id TEXT NOT NULL,
      item TEXT NOT NULL,
      anchor TEXT NOT NULL REFERENCES events(id),
      root TEXT NOT NULL REFERENCES events(id),
      data TEXT NOT NULL,
      PRIMARY KEY(scope, version, signal_id)
    );
    CREATE INDEX chat_signal_extras_item ON chat_signal_extras(scope, version, item);
  `,
}

export const LIVING_KB_SQL = `
  CREATE TABLE IF NOT EXISTS kb_people_aliases (
    alias_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    open_id TEXT NOT NULL,
    canonical_name TEXT NOT NULL,
    alias TEXT NOT NULL,
    source_ref TEXT NOT NULL,
    confidence REAL NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (owner, open_id, alias)
  );
  CREATE INDEX IF NOT EXISTS kb_people_aliases_lookup ON kb_people_aliases(owner, open_id);
  CREATE INDEX IF NOT EXISTS kb_people_aliases_alias ON kb_people_aliases(owner, alias);

  CREATE TABLE IF NOT EXISTS kb_anchors (
    anchor_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    brain TEXT NOT NULL CHECK (brain IN ('private','work')),
    page_slug TEXT NOT NULL,
    code_anchor TEXT,
    line_hash TEXT,
    discourse_ref TEXT,
    status TEXT NOT NULL CHECK (status IN ('verified','drifted','healed','stale')),
    last_checked_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS kb_anchors_lookup ON kb_anchors(owner, brain, page_slug);
  CREATE INDEX IF NOT EXISTS kb_anchors_discourse ON kb_anchors(owner, discourse_ref);

  CREATE TABLE IF NOT EXISTS kb_dream_runs (
    dream_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('idle','session_end','nightly','manual')),
    branch_name TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    head_sha TEXT,
    worktree_path TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running','committed','auto_reverted','manual_reverted','failed')),
    pages_updated INTEGER NOT NULL DEFAULT 0,
    diff_summary TEXT NOT NULL,
    files_changed_json TEXT NOT NULL,
    eval_score_before REAL,
    eval_score_after REAL,
    regression_sample_path TEXT,
    created_at INTEGER NOT NULL,
    reverted_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS kb_dream_runs_owner ON kb_dream_runs(owner, created_at DESC);

  CREATE TABLE IF NOT EXISTS kb_settings (
    owner TEXT PRIMARY KEY,
    paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0,1)),
    reason TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS kb_session_commits (
    pointer_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    session_id TEXT NOT NULL,
    cli_kind TEXT NOT NULL,
    brain TEXT NOT NULL CHECK (brain IN ('private','work')),
    commit_sha TEXT NOT NULL,
    branch_name TEXT,
    summary TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS kb_session_commits_lookup ON kb_session_commits(owner, session_id, created_at DESC);
`

export const livingKbMigration: Migration = {
  id: '030-living-knowledge-base',
  dependsOn: ['008-knowledge', '026-super-agent-core'],
  sql: LIVING_KB_SQL,
}

export function ensureReviewLearningsOriginSupport(db: DatabaseSync): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='review_learnings'").get() as { sql?: string } | undefined
  if (!row?.sql || row.sql.includes("'agent_inferred'")) return
  const nested = db.isTransaction
  db.exec(nested ? 'SAVEPOINT upgrade_review_learnings' : 'BEGIN IMMEDIATE')
  try {
    db.exec(`
      CREATE TABLE review_learnings_v2 (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        section TEXT NOT NULL CHECK (section IN ('user','soul','memory','fact')),
        project TEXT NOT NULL DEFAULT 'global',
        key TEXT NOT NULL,
        proposed_value TEXT NOT NULL,
        reason TEXT NOT NULL,
        source_ref TEXT NOT NULL,
        origin TEXT NOT NULL CHECK (origin IN ('owner_local','im_inferred','agent_inferred','system_observation')),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','note_only','dismissed')),
        created_at INTEGER NOT NULL,
        decided_at INTEGER
      );
      INSERT INTO review_learnings_v2 SELECT * FROM review_learnings;
      DROP TABLE review_learnings;
      ALTER TABLE review_learnings_v2 RENAME TO review_learnings;
      CREATE INDEX IF NOT EXISTS review_learnings_owner ON review_learnings(owner, status, created_at DESC);
    `)
    db.exec(nested ? 'RELEASE upgrade_review_learnings' : 'COMMIT')
  } catch (error) {
    db.exec(nested ? 'ROLLBACK TO upgrade_review_learnings; RELEASE upgrade_review_learnings' : 'ROLLBACK')
    throw error
  }
}

export function ensureLivingKbSchema(db: DatabaseSync): void {
  db.exec(LIVING_KB_SQL)
  ensureReviewLearningsOriginSupport(db)
}

const KB_CLAIMS_SQL = `
  CREATE TABLE IF NOT EXISTS kb_claims (
    claim_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    brain TEXT NOT NULL CHECK (brain IN ('private','work')),
    subject_id TEXT NOT NULL,
    predicate TEXT NOT NULL CHECK (length(trim(predicate)) > 0),
    qualifier TEXT NOT NULL DEFAULT '',
    value_json TEXT NOT NULL CHECK (json_valid(value_json)),
    cardinality TEXT NOT NULL CHECK (cardinality IN ('single','multi')),
    decay_tier TEXT NOT NULL CHECK (decay_tier IN ('event_1w','commitment_3m','durable_1y','evergreen')),
    trust_tag TEXT NOT NULL CHECK (trust_tag IN ('owner_verified','repo_declared','agent_dreamed','third_party_untrusted')),
    sensitivity TEXT NOT NULL CHECK (sensitivity IN ('normal','l4','unknown')),
    status TEXT NOT NULL CHECK (status IN ('active','contested','superseded','retracted','expired')),
    supersedes_id TEXT REFERENCES kb_claims(claim_id),
    t_valid_from TEXT NOT NULL,
    t_valid_to TEXT,
    t_recorded_at TEXT NOT NULL,
    t_expired_at TEXT,
    source_ref TEXT NOT NULL,
    source_quote TEXT,
    confidence REAL NOT NULL DEFAULT 0.8,
    upvote_count INTEGER NOT NULL DEFAULT 0,
    last_upvoted_at TEXT,
    readd_blocked_until TEXT,
    legacy_claim_json TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_claims_slot ON kb_claims(owner, brain, subject_id, predicate, qualifier, status);

`

const KB_INDEXES_SQL = `
  CREATE TABLE IF NOT EXISTS kb_anchors_v2 (
    anchor_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    brain TEXT NOT NULL DEFAULT 'work' CHECK (brain IN ('private','work')),
    repo TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    file_path TEXT NOT NULL,
    symbol_id TEXT,
    line_start INTEGER NOT NULL,
    line_end INTEGER NOT NULL,
    body_hash TEXT NOT NULL,
    discourse_ref TEXT NOT NULL,
    speaker_id TEXT,
    discourse_ts TEXT NOT NULL,
    quote TEXT NOT NULL,
    decision_state TEXT NOT NULL DEFAULT 'agreed'
      CHECK (decision_state IN ('proposed','agreed','implementing','implemented','superseded','reverted')),
    verify_status TEXT NOT NULL DEFAULT 'verified'
      CHECK (verify_status IN ('verified','healed','drifted','stale')),
    last_verified_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS kb_people_v2 (
    person_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    display_name TEXT NOT NULL,
    role_summary TEXT,
    vip_weight REAL NOT NULL DEFAULT 1.0,
    page_slug TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS kb_person_identities (
    network TEXT NOT NULL,
    external_id TEXT NOT NULL,
    person_id TEXT NOT NULL REFERENCES kb_people_v2(person_id) ON DELETE CASCADE,
    verified_source TEXT NOT NULL CHECK (verified_source IN ('api_exact','owner_confirmed')),
    PRIMARY KEY (network, external_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS kb_person_merge_suggestions (
    id TEXT PRIMARY KEY,
    person_a TEXT NOT NULL,
    person_b TEXT NOT NULL,
    evidence_diff_json TEXT NOT NULL CHECK (json_valid(evidence_diff_json)),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','merged','distinct')),
    created_at TEXT NOT NULL
  ) STRICT;

`

const CLAIMS_AUXILIARY_SQL = `
  CREATE TABLE IF NOT EXISTS learning_signals (
    signal_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN (
      'draft_approved_unmodified',
      'draft_edited',
      'draft_rejected_explicit',
      'draft_expired_unattended',
      'funnel_feedback',
      'claim_corrected',
      'dream_reverted',
      'harness_trajectory',
      'verdict_violation',
      'disclosure_corrected',
      'code_review_feedback',
      'tool_policy_rejected',
      'verbal_correction'
    )),
    scope_key TEXT,
    brain TEXT NOT NULL DEFAULT 'work' CHECK (brain IN ('private','work')),
    sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK (sensitivity IN ('normal','l4','unknown')),
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    processed_by_dream_id TEXT,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_signals_unprocessed ON learning_signals(owner, brain, processed_by_dream_id, created_at);

  CREATE TABLE IF NOT EXISTS kb_claim_sources (
    id TEXT PRIMARY KEY,
    claim_id TEXT NOT NULL,
    source_ref TEXT NOT NULL,
    quote TEXT,
    trust_tag TEXT NOT NULL,
    observed_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_kb_claim_sources_claim ON kb_claim_sources(claim_id, observed_at DESC);

  CREATE TABLE IF NOT EXISTS disclosure_rules (
    rule_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    pattern TEXT NOT NULL,
    label TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('hard_block','redact')),
    created_at TEXT NOT NULL
  ) STRICT;
`

export const MEMORY_V3_MIGRATION_SQL = `
  DROP TABLE IF EXISTS episodes;
  DROP TABLE IF EXISTS rules;
  DROP TABLE IF EXISTS facts;
  ${KB_CLAIMS_SQL}
  ${KB_INDEXES_SQL}
  ${CLAIMS_AUXILIARY_SQL}
`

export const memoryV3Migration: Migration = {
  id: '034-memory-v3-claims-signals',
  dependsOn: ['030-living-knowledge-base'],
  sql: MEMORY_V3_MIGRATION_SQL,
}

export function ensureKbClaimsV4Columns(db: DatabaseSync): void {
  const hasClaims = Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'kb_claims'").get(),
  )
  if (!hasClaims) return
  const cols = new Set(db.prepare('PRAGMA table_info(kb_claims)').all().map(r => String(r.name)))
  if (!cols.has('reinforcement_count')) {
    db.exec('ALTER TABLE kb_claims ADD COLUMN reinforcement_count INTEGER NOT NULL DEFAULT 0;')
  }
  if (!cols.has('holder_id')) {
    db.exec('ALTER TABLE kb_claims ADD COLUMN holder_id TEXT;')
  }
  if (!cols.has('legacy_claim_json')) {
    db.exec('ALTER TABLE kb_claims ADD COLUMN legacy_claim_json TEXT;')
  }
}

export function ensureKbLegacyClaimColumn(db: DatabaseSync): boolean {
  const hasKbClaims = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'kb_claims'").get())
  if (!hasKbClaims) return false
  const hasCol = Boolean(
    db.prepare("SELECT 1 FROM pragma_table_info('kb_claims') WHERE name = 'legacy_claim_json'").get(),
  )
  if (!hasCol) {
    db.exec('ALTER TABLE kb_claims ADD COLUMN legacy_claim_json TEXT;')
  }
  return true
}

export function ensureClaimsSchema(db: DatabaseSync): void {
  const existingRow = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'kb_claims'")
    .get() as { sql?: string } | undefined

  if (!existingRow) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS kb_claims (
        claim_id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        brain TEXT NOT NULL CHECK (brain IN ('private','work')),
        subject_id TEXT NOT NULL,
        predicate TEXT NOT NULL CHECK (length(trim(predicate)) > 0),
        qualifier TEXT NOT NULL DEFAULT '',
        value_json TEXT NOT NULL CHECK (json_valid(value_json)),
        cardinality TEXT NOT NULL CHECK (cardinality IN ('single','multi')),
        decay_tier TEXT NOT NULL CHECK (decay_tier IN ('event_1w','commitment_3m','durable_1y','evergreen')),
        trust_tag TEXT NOT NULL CHECK (trust_tag IN ('owner_verified','repo_declared','agent_dreamed','third_party_untrusted')),
        sensitivity TEXT NOT NULL CHECK (sensitivity IN ('normal','l4','unknown')),
        status TEXT NOT NULL CHECK (status IN ('active','contested','superseded','retracted','expired')),
        supersedes_id TEXT REFERENCES kb_claims(claim_id),
        t_valid_from TEXT NOT NULL,
        t_valid_to TEXT,
        t_recorded_at TEXT NOT NULL,
        t_expired_at TEXT,
        source_ref TEXT NOT NULL,
        source_quote TEXT,
        confidence REAL NOT NULL DEFAULT 0.8,
        upvote_count INTEGER NOT NULL DEFAULT 0,
        reinforcement_count INTEGER NOT NULL DEFAULT 0,
        holder_id TEXT,
        last_upvoted_at TEXT,
        readd_blocked_until TEXT,
        legacy_claim_json TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_claims_slot ON kb_claims(owner, brain, subject_id, predicate, qualifier, status);
    `)
    return
  }

  ensureKbClaimsV4Columns(db)

  const ddl = String(existingRow.sql ?? '')
  const hasClosedPredicateCheck = /CHECK\s*\(\s*predicate\s+IN\s*\(/iu.test(ddl)
  if (hasClosedPredicateCheck) {
    const fkRow = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys?: number } | undefined
    const fkWasOn = Number(fkRow?.foreign_keys ?? 0) === 1
    if (fkWasOn && !db.isTransaction) {
      db.exec('PRAGMA foreign_keys=OFF;')
    }
    try {
      const nested = db.isTransaction
      db.exec(nested ? 'SAVEPOINT claims_open_pred_rebuild' : 'BEGIN IMMEDIATE')
      try {
        db.exec(`
          CREATE TABLE kb_claims_v5 (
            claim_id TEXT PRIMARY KEY,
            owner TEXT NOT NULL,
            brain TEXT NOT NULL CHECK (brain IN ('private','work')),
            subject_id TEXT NOT NULL,
            predicate TEXT NOT NULL CHECK (length(trim(predicate)) > 0),
            qualifier TEXT NOT NULL DEFAULT '',
            value_json TEXT NOT NULL CHECK (json_valid(value_json)),
            cardinality TEXT NOT NULL CHECK (cardinality IN ('single','multi')),
            decay_tier TEXT NOT NULL CHECK (decay_tier IN ('event_1w','commitment_3m','durable_1y','evergreen')),
            trust_tag TEXT NOT NULL CHECK (trust_tag IN ('owner_verified','repo_declared','agent_dreamed','third_party_untrusted')),
            sensitivity TEXT NOT NULL CHECK (sensitivity IN ('normal','l4','unknown')),
            status TEXT NOT NULL CHECK (status IN ('active','contested','superseded','retracted','expired')),
            supersedes_id TEXT REFERENCES kb_claims_v5(claim_id),
            t_valid_from TEXT NOT NULL,
            t_valid_to TEXT,
            t_recorded_at TEXT NOT NULL,
            t_expired_at TEXT,
            source_ref TEXT NOT NULL,
            source_quote TEXT,
            confidence REAL NOT NULL DEFAULT 0.8,
            upvote_count INTEGER NOT NULL DEFAULT 0,
            reinforcement_count INTEGER NOT NULL DEFAULT 0,
            holder_id TEXT,
            last_upvoted_at TEXT,
            readd_blocked_until TEXT,
            legacy_claim_json TEXT
          ) STRICT;
          INSERT INTO kb_claims_v5 (
            claim_id, owner, brain, subject_id, predicate, qualifier, value_json,
            cardinality, decay_tier, trust_tag, sensitivity, status, supersedes_id,
            t_valid_from, t_valid_to, t_recorded_at, t_expired_at,
            source_ref, source_quote, confidence, upvote_count,
            reinforcement_count, holder_id, last_upvoted_at, readd_blocked_until, legacy_claim_json
          )
          SELECT
            claim_id, owner, brain, subject_id, predicate, qualifier, value_json,
            cardinality, decay_tier, trust_tag, sensitivity, status, supersedes_id,
            t_valid_from, t_valid_to, t_recorded_at, t_expired_at,
            source_ref, source_quote, confidence, upvote_count,
            COALESCE(reinforcement_count, 0), holder_id, last_upvoted_at, readd_blocked_until, legacy_claim_json
          FROM kb_claims;
          DROP TABLE kb_claims;
          ALTER TABLE kb_claims_v5 RENAME TO kb_claims;
          CREATE INDEX IF NOT EXISTS idx_claims_slot ON kb_claims(owner, brain, subject_id, predicate, qualifier, status);
        `)
        db.exec(nested ? 'RELEASE claims_open_pred_rebuild' : 'COMMIT')
      } catch (err) {
        db.exec(nested ? 'ROLLBACK TO claims_open_pred_rebuild; RELEASE claims_open_pred_rebuild' : 'ROLLBACK')
        throw err
      }
    } finally {
      if (fkWasOn && !db.isTransaction) {
        db.exec('PRAGMA foreign_keys=ON;')
      }
    }
  }
}

export function ensureMemoryV3Schema(db: DatabaseSync): void {
  db.exec(KB_INDEXES_SQL)
  ensureClaimsStoreSchema(db)
}

export function ensureClaimsStoreSchema(db: DatabaseSync): void {
  ensureClaimsSchema(db)
  db.exec(CLAIMS_AUXILIARY_SQL)
  const sigRow = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'learning_signals'")
    .get() as { sql?: string } | undefined
  if (sigRow?.sql && !sigRow.sql.includes('code_review_feedback')) {
    const nested = db.isTransaction
    db.exec(nested ? 'SAVEPOINT learning_signals_v5_rebuild' : 'BEGIN IMMEDIATE')
    try {
      db.exec(`
        CREATE TABLE learning_signals_v5 (
          signal_id TEXT PRIMARY KEY,
          owner TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN (
            'draft_approved_unmodified',
            'draft_edited',
            'draft_rejected_explicit',
            'draft_expired_unattended',
            'funnel_feedback',
            'claim_corrected',
            'dream_reverted',
            'harness_trajectory',
            'verdict_violation',
            'disclosure_corrected',
            'code_review_feedback',
            'tool_policy_rejected',
            'verbal_correction'
          )),
          scope_key TEXT,
          brain TEXT NOT NULL DEFAULT 'work' CHECK (brain IN ('private','work')),
          sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK (sensitivity IN ('normal','l4','unknown')),
          payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
          processed_by_dream_id TEXT,
          created_at TEXT NOT NULL
        ) STRICT;
        INSERT INTO learning_signals_v5 (
          signal_id, owner, kind, scope_key, brain, sensitivity, payload_json, processed_by_dream_id, created_at
        )
        SELECT signal_id, owner, kind, scope_key, brain, sensitivity, payload_json, processed_by_dream_id, created_at
        FROM learning_signals;
        DROP TABLE learning_signals;
        ALTER TABLE learning_signals_v5 RENAME TO learning_signals;
        CREATE INDEX IF NOT EXISTS idx_signals_unprocessed ON learning_signals(owner, brain, processed_by_dream_id, created_at);
      `)
      db.exec(nested ? 'RELEASE learning_signals_v5_rebuild' : 'COMMIT')
    } catch (err) {
      db.exec(nested ? 'ROLLBACK TO learning_signals_v5_rebuild; RELEASE learning_signals_v5_rebuild' : 'ROLLBACK')
      throw err
    }
  }
}
