import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'
import { ensureAgentSpecsSchema, ensureHarnessV4Schema, SUMMARY_NODES_AND_WAKEUP_SQL } from './harness.ts'
import {
  AMBIENT_JUDGE_SQL,
  ATTENTION_FEEDBACK_SQL,
  ensureEchoRegistryFlexSchema,
  OPEN_LOOPS_SQL,
  PROACTIVITY_DESK_SQL,
  REVOKED_TOKENS_TABLE_SQL,
  ROUTINES_AND_ATTENTION_SQL,
} from './outbound-and-proactivity.ts'
import { REPLY_WAIT_OUTCOMES_SQL, SYNC_CURSORS_V2_SQL, UNIFIED_BRIEFINGS_SQL } from './personal-domain.ts'

export const SCHEMA_UNIFICATION_SQL = `
  CREATE TABLE IF NOT EXISTS pack_kv_state (
    owner TEXT NOT NULL,
    pack_id TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner, pack_id, scope_key)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_pack_kv_lookup ON pack_kv_state(owner, pack_id, updated_at DESC);

  CREATE TABLE IF NOT EXISTS memory_attributions (
    attribution_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    brain TEXT NOT NULL CHECK (brain IN ('work', 'private')),
    source_kind TEXT NOT NULL CHECK (source_kind IN ('claim', 'page', 'style_rule')),
    source_id TEXT NOT NULL,
    conversation_id TEXT,
    outcome TEXT NOT NULL CHECK (outcome IN ('used_approved', 'edited', 'rejected', 'unused')),
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_memory_attr_source ON memory_attributions(owner, source_kind, source_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS deferred_agency_cards (
    card_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    conversation_key TEXT NOT NULL,
    conversation_id TEXT,
    stream TEXT NOT NULL DEFAULT '',
    anchor_id TEXT,
    title TEXT NOT NULL,
    initiative_level INTEGER NOT NULL CHECK (initiative_level BETWEEN 0 AND 4),
    evidence_json TEXT NOT NULL DEFAULT '[]',
    research_summary TEXT,
    draft_text TEXT,
    pre_research_dispatched INTEGER NOT NULL DEFAULT 0 CHECK (pre_research_dispatched IN (0, 1)),
    status TEXT NOT NULL CHECK (status IN ('open', 'approved', 'dismissed', 'cancelled', 'expired')),
    expires_at INTEGER,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_deferred_cards_active_conv
    ON deferred_agency_cards(owner, conversation_key) WHERE status = 'open';
  CREATE INDEX IF NOT EXISTS idx_deferred_cards_status_exp
    ON deferred_agency_cards(owner, status, expires_at);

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

  CREATE TABLE IF NOT EXISTS eval_runs (
    eval_run_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'replay',
    suite TEXT NOT NULL DEFAULT 'default',
    candidate_id TEXT,
    baseline_pass_rate REAL NOT NULL DEFAULT 0,
    candidate_pass_rate REAL NOT NULL DEFAULT 0,
    verdict_violations INTEGER NOT NULL DEFAULT 0,
    passed INTEGER NOT NULL DEFAULT 0,
    metrics_json TEXT NOT NULL DEFAULT '{}',
    summary_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_eval_runs_owner ON eval_runs(owner, created_at DESC);

  ${REPLY_WAIT_OUTCOMES_SQL}
  ${SYNC_CURSORS_V2_SQL}
  ${UNIFIED_BRIEFINGS_SQL}
  ${AMBIENT_JUDGE_SQL}
  ${ATTENTION_FEEDBACK_SQL}
  ${OPEN_LOOPS_SQL}
  ${PROACTIVITY_DESK_SQL}
  ${ROUTINES_AND_ATTENTION_SQL}
  ${REVOKED_TOKENS_TABLE_SQL}
  ${SUMMARY_NODES_AND_WAKEUP_SQL}
`

function tableSql(db: DatabaseSync, tableName: string): string | null {
  const row = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?")
    .get(tableName) as { sql?: string } | undefined
  return row?.sql ? String(row.sql) : null
}

function tableColumns(db: DatabaseSync, tableName: string): Set<string> {
  return new Set(db.prepare(`PRAGMA table_info(${tableName})`).all().map(r => String(r.name)))
}

function upgradeRunsBudgetRemaining(db: DatabaseSync): void {
  if (!tableSql(db, 'runs')) return
  const cols = tableColumns(db, 'runs')
  if (!cols.has('budget_tokens_remaining')) {
    db.exec('ALTER TABLE runs ADD COLUMN budget_tokens_remaining INTEGER NOT NULL DEFAULT 100000;')
    db.exec('UPDATE runs SET budget_tokens_remaining = MAX(0, budget_tokens - used_tokens);')
  }
}

function upgradeSharedTasksVerification(db: DatabaseSync): void {
  const sql = tableSql(db, 'shared_tasks')
  if (!sql) return
  const cols = tableColumns(db, 'shared_tasks')
  const needsRebuild =
    !sql.includes("'ready_for_verification'")
    || !cols.has('requires_verification')
    || !cols.has('verification_receipt_json')
  if (!needsRebuild) return

  const reqVerExpr = cols.has('requires_verification') ? 'COALESCE(requires_verification, 0)' : '0'
  const receiptExpr = cols.has('verification_receipt_json') ? 'verification_receipt_json' : 'NULL'
  db.exec(`
    CREATE TABLE shared_tasks_v6 (
      task_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      required_role TEXT,
      depends_on_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','claimed','ready_for_verification','done','blocked','cancelled')),
      claimed_by_session_id TEXT REFERENCES sessions(session_id) ON DELETE SET NULL,
      version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
      result_summary TEXT,
      requires_verification INTEGER NOT NULL DEFAULT 0 CHECK (requires_verification IN (0, 1)),
      verification_receipt_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO shared_tasks_v6 (
      task_id, run_id, title, description, required_role, depends_on_json,
      status, claimed_by_session_id, version, result_summary,
      requires_verification, verification_receipt_json, created_at, updated_at
    )
    SELECT
      task_id, run_id, title, description, required_role, depends_on_json,
      status, claimed_by_session_id, version, result_summary,
      ${reqVerExpr}, ${receiptExpr}, created_at, updated_at
    FROM shared_tasks;
    DROP TABLE shared_tasks;
    ALTER TABLE shared_tasks_v6 RENAME TO shared_tasks;
    CREATE INDEX IF NOT EXISTS harness_tasks_run_status ON shared_tasks(run_id, status, created_at ASC);
  `)
}

function upgradeAgentSpecsSandboxTier(db: DatabaseSync): void {
  ensureAgentSpecsSchema(db)
  const sql = tableSql(db, 'agent_specs')
  if (!sql || sql.includes("'seatbelt_egress'")) return

  db.exec(`
    CREATE TABLE agent_specs_v6 (
      spec_id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      runtime_id TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      sandbox_tier TEXT NOT NULL CHECK (sandbox_tier IN ('seatbelt_ro','seatbelt_rw','seatbelt_egress','srt','microvm','ssh_remote')),
      max_sensitivity TEXT NOT NULL CHECK (max_sensitivity IN ('normal','l4','unknown')),
      system_prompt TEXT NOT NULL DEFAULT '',
      tools_json TEXT NOT NULL DEFAULT '[]',
      avatar TEXT,
      description TEXT,
      command TEXT,
      args_json TEXT,
      workspace_mode TEXT NOT NULL DEFAULT 'inherit',
      default_cwd TEXT,
      workspace_permission TEXT NOT NULL DEFAULT 'ask',
      memory_scope TEXT NOT NULL DEFAULT 'isolated',
      send_mode TEXT NOT NULL DEFAULT 'default',
      budget_json TEXT,
      tools_deny_json TEXT,
      mcp_servers_json TEXT,
      skills_json TEXT,
      triggers_json TEXT,
      daily_checkins INTEGER NOT NULL DEFAULT 0,
      effort TEXT NOT NULL DEFAULT 'medium',
      egress_json TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      content_sha256 TEXT,
      source_path TEXT,
      deleted_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO agent_specs_v6 (
      spec_id, owner, name, role, runtime_id, model, sandbox_tier, max_sensitivity,
      system_prompt, tools_json, avatar, description, command, args_json,
      workspace_mode, default_cwd, workspace_permission, memory_scope, send_mode,
      budget_json, tools_deny_json, mcp_servers_json, skills_json, triggers_json,
      daily_checkins, effort, egress_json, enabled, content_sha256, source_path,
      deleted_at, created_at, updated_at
    )
    SELECT
      spec_id, owner, name, role, runtime_id, model, sandbox_tier, max_sensitivity,
      system_prompt, tools_json, avatar, description, command, args_json,
      workspace_mode, default_cwd, workspace_permission, memory_scope, send_mode,
      budget_json, tools_deny_json, mcp_servers_json, skills_json, triggers_json,
      daily_checkins, effort, egress_json, enabled, content_sha256, source_path,
      deleted_at, created_at, updated_at
    FROM agent_specs;
    DROP TABLE agent_specs;
    ALTER TABLE agent_specs_v6 RENAME TO agent_specs;
    CREATE INDEX IF NOT EXISTS harness_agent_specs_owner ON agent_specs(owner, updated_at DESC);
  `)
}

function upgradeSessionsSandboxTier(db: DatabaseSync): void {
  ensureHarnessV4Schema(db)
  const sql = tableSql(db, 'sessions')
  if (!sql || sql.includes("'seatbelt_egress'")) return

  db.exec(`
    CREATE TABLE sessions_v6 (
      session_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
      parent_session_id TEXT REFERENCES sessions(session_id),
      depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0),
      agent_spec_id TEXT REFERENCES agent_specs(spec_id) ON DELETE SET NULL,
      kind TEXT NOT NULL DEFAULT 'worker' CHECK (kind IN ('chief','coordinator','worker','helper')),
      runtime_id TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      provider_ceiling TEXT NOT NULL DEFAULT 'normal' CHECK (provider_ceiling IN ('normal','l4','unknown')),
      role TEXT NOT NULL,
      workspace_mode TEXT NOT NULL DEFAULT 'inherit' CHECK (workspace_mode IN ('inherit','worktree','microvm','remote')),
      cwd TEXT NOT NULL,
      worktree_path TEXT,
      sandbox_tier TEXT NOT NULL CHECK (sandbox_tier IN ('seatbelt_ro','seatbelt_rw','seatbelt_egress','srt','microvm','ssh_remote')),
      native_session_id TEXT,
      boot_epoch TEXT NOT NULL,
      pid INTEGER,
      pgid INTEGER,
      taint_tags_json TEXT NOT NULL DEFAULT '[]',
      max_sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK (max_sensitivity IN ('normal','l4','unknown')),
      send_mode TEXT NOT NULL DEFAULT 'default' CHECK (send_mode IN ('strict','default','auto-60s','auto-silent')),
      budget_tokens INTEGER NOT NULL DEFAULT 0 CHECK (budget_tokens >= 0),
      used_tokens INTEGER NOT NULL DEFAULT 0 CHECK (used_tokens >= 0),
      turns INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      cached_input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      state TEXT NOT NULL CHECK (state IN ('running','waiting','blocked','stopped')),
      blocked_reason TEXT,
      stop_requested_at INTEGER,
      exit_code INTEGER,
      summary TEXT,
      abort_intent TEXT CHECK (abort_intent IN ('interrupt','kill','stop_run')),
      has_live_exec INTEGER NOT NULL DEFAULT 0 CHECK (has_live_exec IN (0,1)),
      desired_model TEXT,
      applied_model TEXT,
      desired_permission TEXT,
      applied_permission TEXT,
      applied_evidence TEXT,
      fork_mode TEXT CHECK (fork_mode IN ('native','transcript_clone','summary_snapshot')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO sessions_v6 (
      session_id, run_id, parent_session_id, depth, agent_spec_id, kind,
      runtime_id, model, provider_ceiling, role, workspace_mode, cwd, worktree_path,
      sandbox_tier, native_session_id, boot_epoch, pid, pgid,
      taint_tags_json, max_sensitivity, send_mode, budget_tokens, used_tokens,
      turns, input_tokens, cached_input_tokens, output_tokens, cost_usd,
      state, blocked_reason, stop_requested_at, exit_code, summary,
      abort_intent, has_live_exec, desired_model, applied_model,
      desired_permission, applied_permission, applied_evidence, fork_mode,
      created_at, updated_at
    )
    SELECT
      session_id, run_id, parent_session_id, depth, agent_spec_id, kind,
      runtime_id, model, provider_ceiling, role, workspace_mode, cwd, worktree_path,
      sandbox_tier, native_session_id, boot_epoch, pid, pgid,
      taint_tags_json, max_sensitivity, send_mode, budget_tokens, used_tokens,
      turns, input_tokens, cached_input_tokens, output_tokens, cost_usd,
      state, blocked_reason, stop_requested_at, exit_code, summary,
      abort_intent, has_live_exec, desired_model, applied_model,
      desired_permission, applied_permission, applied_evidence, fork_mode,
      created_at, updated_at
    FROM sessions;
    DROP TABLE sessions;
    ALTER TABLE sessions_v6 RENAME TO sessions;
    CREATE INDEX IF NOT EXISTS harness_sessions_run_state ON sessions(run_id, state, depth);
    CREATE INDEX IF NOT EXISTS harness_sessions_parent ON sessions(parent_session_id);
    CREATE INDEX IF NOT EXISTS harness_sessions_state_global ON sessions(state);
    CREATE INDEX IF NOT EXISTS harness_sessions_live_exec ON sessions(state, has_live_exec);
  `)
}

export function runSchemaUnificationUpgrades(db: DatabaseSync): void {
  const fkRow = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys?: number } | undefined
  const fkWasOn = Number(fkRow?.foreign_keys ?? 0) === 1
  const inTx = db.isTransaction
  if (!inTx && fkWasOn) {
    db.exec('PRAGMA foreign_keys = OFF;')
  }
  try {
    if (!inTx) {
      db.exec('BEGIN IMMEDIATE;')
    } else {
      db.exec('SAVEPOINT schema_unification_upgrades;')
    }
    try {
      ensureEchoRegistryFlexSchema(db)
      upgradeRunsBudgetRemaining(db)
      upgradeSharedTasksVerification(db)
      upgradeAgentSpecsSandboxTier(db)
      upgradeSessionsSandboxTier(db)
      const fkViolations = db.prepare('PRAGMA foreign_key_check').all()
      if (fkViolations.length > 0) {
        throw new Error(`Foreign key check failed during 039-schema-unification: ${JSON.stringify(fkViolations[0])}`)
      }
      if (!inTx) {
        db.exec('COMMIT;')
      } else {
        db.exec('RELEASE SAVEPOINT schema_unification_upgrades;')
      }
    } catch (err) {
      if (!inTx) {
        try { db.exec('ROLLBACK;') } catch { /* ignore */ }
      } else {
        try {
          db.exec('ROLLBACK TO SAVEPOINT schema_unification_upgrades; RELEASE SAVEPOINT schema_unification_upgrades;')
        } catch { /* ignore */ }
      }
      throw err
    }
  } finally {
    if (!inTx && fkWasOn) {
      db.exec('PRAGMA foreign_keys = ON;')
    }
  }
}

export const schemaUnificationMigration: Migration = {
  id: '039-schema-unification',
  dependsOn: ['038-superagent-v5'],
  disableForeignKeys: true,
  sql: SCHEMA_UNIFICATION_SQL,
  run(db) {
    runSchemaUnificationUpgrades(db)
  },
}
