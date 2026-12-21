import type { DatabaseSync } from 'node:sqlite'
import { ensureChiefConversation } from './076-chief-conversation.ts'
import type { Migration } from './runner.ts'

export const DYNAMIC_HARNESS_SQL = `
  CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    title TEXT NOT NULL,
    goal TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL CHECK (state IN ('running','waiting','blocked','stopped')),
    origin_stream TEXT,
    origin_ref TEXT,
    max_depth INTEGER NOT NULL DEFAULT 2 CHECK (max_depth >= 0),
    max_children INTEGER NOT NULL DEFAULT 6 CHECK (max_children >= 1),
    outbox_frozen INTEGER NOT NULL DEFAULT 0 CHECK (outbox_frozen IN (0,1)),
    blocked_reason TEXT,
    budget_tokens INTEGER NOT NULL DEFAULT 100000 CHECK (budget_tokens >= 0),
    used_tokens INTEGER NOT NULL DEFAULT 0 CHECK (used_tokens >= 0),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    stopped_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS harness_runs_owner_state ON runs(owner, state, updated_at DESC);

  CREATE TABLE IF NOT EXISTS agent_specs (
    spec_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    runtime_id TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    sandbox_tier TEXT NOT NULL CHECK (sandbox_tier IN ('seatbelt_ro','seatbelt_rw','srt','microvm','ssh_remote')),
    max_sensitivity TEXT NOT NULL CHECK (max_sensitivity IN ('normal','l4','unknown')),
    system_prompt TEXT NOT NULL DEFAULT '',
    tools_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS harness_agent_specs_owner ON agent_specs(owner, updated_at DESC);

  CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
    parent_session_id TEXT REFERENCES sessions(session_id),
    depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0),
    agent_spec_id TEXT REFERENCES agent_specs(spec_id),
    runtime_id TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    provider_ceiling TEXT NOT NULL DEFAULT 'normal' CHECK (provider_ceiling IN ('normal','l4','unknown')),
    role TEXT NOT NULL,
    workspace_mode TEXT NOT NULL DEFAULT 'inherit' CHECK (workspace_mode IN ('inherit','worktree','remote')),
    cwd TEXT NOT NULL,
    worktree_path TEXT,
    sandbox_tier TEXT NOT NULL CHECK (sandbox_tier IN ('seatbelt_ro','seatbelt_rw','srt','microvm','ssh_remote')),
    native_session_id TEXT,
    boot_epoch TEXT NOT NULL,
    pid INTEGER,
    pgid INTEGER,
    taint_tags_json TEXT NOT NULL DEFAULT '[]',
    max_sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK (max_sensitivity IN ('normal','l4','unknown')),
    send_mode TEXT NOT NULL DEFAULT 'default' CHECK (send_mode IN ('strict','default','auto-60s','auto-silent')),
    budget_tokens INTEGER NOT NULL DEFAULT 0 CHECK (budget_tokens >= 0),
    used_tokens INTEGER NOT NULL DEFAULT 0 CHECK (used_tokens >= 0),
    state TEXT NOT NULL CHECK (state IN ('running','waiting','blocked','stopped')),
    blocked_reason TEXT,
    stop_requested_at INTEGER,
    exit_code INTEGER,
    summary TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS harness_sessions_run_state ON sessions(run_id, state, depth);
  CREATE INDEX IF NOT EXISTS harness_sessions_parent ON sessions(parent_session_id);
  CREATE INDEX IF NOT EXISTS harness_sessions_state_global ON sessions(state);

  CREATE TABLE IF NOT EXISTS harness_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
    session_id TEXT REFERENCES sessions(session_id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    taint_tags_json TEXT NOT NULL DEFAULT '[]',
    payload_json TEXT NOT NULL DEFAULT '{}',
    artifact_sha256 TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS harness_events_run_seq ON harness_events(run_id, seq ASC);
  CREATE INDEX IF NOT EXISTS harness_events_session_seq ON harness_events(session_id, seq ASC);

  CREATE TABLE IF NOT EXISTS board_messages (
    msg_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
    from_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    to_session_id TEXT REFERENCES sessions(session_id) ON DELETE CASCADE,
    topic TEXT NOT NULL DEFAULT 'general',
    body TEXT NOT NULL,
    trust_tag TEXT NOT NULL DEFAULT 'agent_dreamed' CHECK (trust_tag IN ('owner_verified','agent_dreamed','third_party_untrusted','repo_declared')),
    taint_tags_json TEXT NOT NULL DEFAULT '[]',
    delivered_at INTEGER,
    acked_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS harness_board_run_target ON board_messages(run_id, to_session_id, created_at ASC);

  CREATE TABLE IF NOT EXISTS shared_tasks (
    task_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    required_role TEXT,
    depends_on_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','claimed','done','blocked','cancelled')),
    claimed_by_session_id TEXT REFERENCES sessions(session_id) ON DELETE SET NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    result_summary TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS harness_tasks_run_status ON shared_tasks(run_id, status, created_at ASC);
`

export const dynamicHarnessMigration: Migration = {
  id: '029-dynamic-harness',
  dependsOn: ['026-super-agent-core'],
  sql: DYNAMIC_HARNESS_SQL,
}

export const DURABLE_AGENT_LOOP_SQL = `
  CREATE TABLE IF NOT EXISTS durable_transcript (
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user','assistant','tool')),
    content TEXT NOT NULL DEFAULT '',
    tool_calls_json TEXT,
    tool_call_id TEXT,
    tool_name TEXT,
    is_error INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, seq)
  );

  CREATE TABLE IF NOT EXISTS durable_tool_checkpoints (
    session_id TEXT NOT NULL,
    tool_call_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    args_json TEXT NOT NULL,
    replay_policy TEXT NOT NULL DEFAULT 'unsafe' CHECK (replay_policy IN ('safe','unsafe')),
    status TEXT NOT NULL CHECK (status IN ('pending','completed','error','interrupted')),
    result_json TEXT,
    error_message TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    PRIMARY KEY (session_id, tool_call_id)
  );
  CREATE INDEX IF NOT EXISTS idx_durable_tool_status
    ON durable_tool_checkpoints(session_id, status);

  CREATE TABLE IF NOT EXISTS durable_requests (
    owner TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('chief_ask','harness_spawn')),
    request_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_flight','completed','failed')),
    session_id TEXT,
    run_id TEXT,
    response_json TEXT,
    error_message TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner, scope, request_id)
  );
`

export const durableAgentLoopMigration: Migration = {
  id: '031-durable-agent-loop',
  dependsOn: ['029-dynamic-harness'],
  sql: DURABLE_AGENT_LOOP_SQL,
}

export const durableRequestBootEpochMigration: Migration = {
  id: '032-durable-request-boot-epoch',
  dependsOn: ['031-durable-agent-loop'],
  sql: 'ALTER TABLE durable_requests ADD COLUMN boot_epoch TEXT;',
}

export const AGENT_SPEC_V3_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['avatar', 'TEXT'],
  ['description', 'TEXT'],
  ['command', 'TEXT'],
  ['args_json', 'TEXT'],
  ['workspace_mode', "TEXT NOT NULL DEFAULT 'inherit'"],
  ['default_cwd', 'TEXT'],
  ['workspace_permission', "TEXT NOT NULL DEFAULT 'ask'"],
  ['memory_scope', "TEXT NOT NULL DEFAULT 'isolated'"],
  ['send_mode', "TEXT NOT NULL DEFAULT 'default'"],
  ['budget_json', 'TEXT'],
  ['tools_deny_json', 'TEXT'],
  ['mcp_servers_json', 'TEXT'],
  ['skills_json', 'TEXT'],
  ['triggers_json', 'TEXT'],
  ['daily_checkins', 'INTEGER NOT NULL DEFAULT 0'],
  ['content_sha256', 'TEXT'],
  ['source_path', 'TEXT'],
  ['deleted_at', 'INTEGER'],
]

export const AGENT_SPEC_V4_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['effort', "TEXT NOT NULL DEFAULT 'medium'"],
  ['egress_json', "TEXT NOT NULL DEFAULT '{}'"],
]

export const AGENT_SPEC_V5_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['enabled', 'INTEGER NOT NULL DEFAULT 1'],
]

const SESSIONS_V3_TABLE_SQL = `
  CREATE TABLE sessions_v3 (
    session_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
    parent_session_id TEXT REFERENCES sessions(session_id),
    depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0),
    agent_spec_id TEXT REFERENCES agent_specs(spec_id) ON DELETE SET NULL,
    kind TEXT NOT NULL DEFAULT 'worker' CHECK (kind IN ('coordinator','worker','helper')),
    runtime_id TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    provider_ceiling TEXT NOT NULL DEFAULT 'normal' CHECK (provider_ceiling IN ('normal','l4','unknown')),
    role TEXT NOT NULL,
    workspace_mode TEXT NOT NULL DEFAULT 'inherit' CHECK (workspace_mode IN ('inherit','worktree','remote')),
    cwd TEXT NOT NULL,
    worktree_path TEXT,
    sandbox_tier TEXT NOT NULL CHECK (sandbox_tier IN ('seatbelt_ro','seatbelt_rw','srt','microvm','ssh_remote')),
    native_session_id TEXT,
    boot_epoch TEXT NOT NULL,
    pid INTEGER,
    pgid INTEGER,
    taint_tags_json TEXT NOT NULL DEFAULT '[]',
    max_sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK (max_sensitivity IN ('normal','l4','unknown')),
    send_mode TEXT NOT NULL DEFAULT 'default' CHECK (send_mode IN ('strict','default','auto-60s','auto-silent')),
    budget_tokens INTEGER NOT NULL DEFAULT 0 CHECK (budget_tokens >= 0),
    used_tokens INTEGER NOT NULL DEFAULT 0 CHECK (used_tokens >= 0),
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
`

const HARNESS_V3_AUX_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS board_message_acks (
    msg_id TEXT NOT NULL REFERENCES board_messages(msg_id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    acked_at INTEGER NOT NULL,
    PRIMARY KEY (msg_id, session_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS diff_notes (
    note_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    worktree_id TEXT NOT NULL,
    file_path TEXT NOT NULL,
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    body TEXT NOT NULL,
    diff_identity TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','resolved')),
    created_at INTEGER NOT NULL,
    sent_at INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_diff_notes_session ON diff_notes(session_id, status);
`

export const HARNESS_V3_FIXES_SQL = `
  ${AGENT_SPEC_V3_COLUMNS.map(([col, def]) => `ALTER TABLE agent_specs ADD COLUMN ${col} ${def};`).join('\n  ')}

  ${SESSIONS_V3_TABLE_SQL}
  INSERT INTO sessions_v3 (
    session_id, run_id, parent_session_id, depth, agent_spec_id, kind,
    runtime_id, model, provider_ceiling, role, workspace_mode, cwd, worktree_path,
    sandbox_tier, native_session_id, boot_epoch, pid, pgid,
    taint_tags_json, max_sensitivity, send_mode, budget_tokens, used_tokens,
    state, blocked_reason, stop_requested_at, exit_code, summary,
    abort_intent, has_live_exec, desired_model, applied_model,
    desired_permission, applied_permission, applied_evidence, fork_mode,
    created_at, updated_at
  )
  SELECT
    session_id, run_id, parent_session_id, depth, agent_spec_id,
    CASE
      WHEN role = 'helper' THEN 'helper'
      WHEN role = 'chief_coordinator' THEN 'coordinator'
      ELSE 'worker'
    END,
    runtime_id, model, provider_ceiling, role, workspace_mode, cwd, worktree_path,
    sandbox_tier, native_session_id, boot_epoch, pid, pgid,
    taint_tags_json, max_sensitivity, send_mode, budget_tokens, used_tokens,
    state, blocked_reason, stop_requested_at, exit_code, summary,
    NULL, 0, NULLIF(model, ''), NULL,
    NULL, NULL, NULL, NULL,
    created_at, updated_at
  FROM sessions;
  DROP TABLE sessions;
  ALTER TABLE sessions_v3 RENAME TO sessions;
  CREATE INDEX IF NOT EXISTS harness_sessions_run_state ON sessions(run_id, state, depth);
  CREATE INDEX IF NOT EXISTS harness_sessions_parent ON sessions(parent_session_id);
  CREATE INDEX IF NOT EXISTS harness_sessions_state_global ON sessions(state);
  CREATE INDEX IF NOT EXISTS harness_sessions_live_exec ON sessions(state, has_live_exec);

  ${HARNESS_V3_AUX_TABLES_SQL}
`

export const harnessV3FixesMigration: Migration = {
  id: '033-harness-v3-fixes',
  dependsOn: ['032-durable-request-boot-epoch'],
  disableForeignKeys: true,
  sql: HARNESS_V3_FIXES_SQL,
}

function ensureDurableRequestBootEpochColumn(db: { exec(sql: string): unknown }): void {
  try {
    db.exec('ALTER TABLE durable_requests ADD COLUMN boot_epoch TEXT;')
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    if (!/duplicate column name/iu.test(msg)) {
      throw error
    }
  }
}

export function ensureHarnessV3Schema(db: DatabaseSync | { exec(sql: string): unknown }): void {
  if (!('prepare' in db && typeof db.prepare === 'function')) {
    for (const [col, def] of AGENT_SPEC_V3_COLUMNS) {
      try {
        db.exec(`ALTER TABLE agent_specs ADD COLUMN ${col} ${def};`)
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        if (!/duplicate column name/iu.test(msg)) throw error
      }
    }
    db.exec(HARNESS_V3_AUX_TABLES_SQL)
    return
  }

  const sqliteDb = db as DatabaseSync
  const existingSpecCols = new Set(
    sqliteDb.prepare('PRAGMA table_info(agent_specs)').all().map((r) => String(r.name)),
  )
  for (const [col, def] of AGENT_SPEC_V3_COLUMNS) {
    if (!existingSpecCols.has(col)) {
      sqliteDb.exec(`ALTER TABLE agent_specs ADD COLUMN ${col} ${def};`)
    }
  }

  const sessionCols = new Set(
    sqliteDb.prepare('PRAGMA table_info(sessions)').all().map((r) => String(r.name)),
  )
  const sessionsTableRow = sqliteDb
    .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'sessions'")
    .get() as { sql?: string } | undefined
  const sessionsSql = String(sessionsTableRow?.sql ?? '')
  const needsSessionRebuild =
    !sessionCols.has('abort_intent') ||
    !sessionCols.has('has_live_exec') ||
    !sessionCols.has('kind') ||
    !/ON\s+DELETE\s+SET\s+NULL/iu.test(sessionsSql)

  if (needsSessionRebuild) {
    const colExpr = (col: string, fallback: string) => (sessionCols.has(col) ? col : fallback)
    const rebuildSql = `
      ${SESSIONS_V3_TABLE_SQL}
      INSERT INTO sessions_v3 (
        session_id, run_id, parent_session_id, depth, agent_spec_id, kind,
        runtime_id, model, provider_ceiling, role, workspace_mode, cwd, worktree_path,
        sandbox_tier, native_session_id, boot_epoch, pid, pgid,
        taint_tags_json, max_sensitivity, send_mode, budget_tokens, used_tokens,
        state, blocked_reason, stop_requested_at, exit_code, summary,
        abort_intent, has_live_exec, desired_model, applied_model,
        desired_permission, applied_permission, applied_evidence, fork_mode,
        created_at, updated_at
      )
      SELECT
        session_id, run_id, parent_session_id, depth, agent_spec_id,
        ${colExpr('kind', "CASE WHEN role = 'helper' THEN 'helper' WHEN role = 'chief_coordinator' THEN 'coordinator' ELSE 'worker' END")},
        runtime_id, model, provider_ceiling, role, workspace_mode, cwd, worktree_path,
        sandbox_tier, native_session_id, boot_epoch, pid, pgid,
        taint_tags_json, max_sensitivity, send_mode, budget_tokens, used_tokens,
        state, blocked_reason, stop_requested_at, exit_code, summary,
        ${colExpr('abort_intent', 'NULL')},
        ${colExpr('has_live_exec', '0')},
        ${colExpr('desired_model', "NULLIF(model, '')")},
        ${colExpr('applied_model', 'NULL')},
        ${colExpr('desired_permission', 'NULL')},
        ${colExpr('applied_permission', 'NULL')},
        ${colExpr('applied_evidence', 'NULL')},
        ${colExpr('fork_mode', 'NULL')},
        created_at, updated_at
      FROM sessions;
      DROP TABLE sessions;
      ALTER TABLE sessions_v3 RENAME TO sessions;
      CREATE INDEX IF NOT EXISTS harness_sessions_run_state ON sessions(run_id, state, depth);
      CREATE INDEX IF NOT EXISTS harness_sessions_parent ON sessions(parent_session_id);
      CREATE INDEX IF NOT EXISTS harness_sessions_state_global ON sessions(state);
      CREATE INDEX IF NOT EXISTS harness_sessions_live_exec ON sessions(state, has_live_exec);
    `

    const fkWasOn = Number(sqliteDb.prepare('PRAGMA foreign_keys').get()?.foreign_keys) === 1
    const inTx = sqliteDb.isTransaction
    if (!inTx && fkWasOn) {
      sqliteDb.exec('PRAGMA foreign_keys=OFF')
    }
    try {
      if (!inTx) sqliteDb.exec('BEGIN IMMEDIATE')
      try {
        sqliteDb.exec(rebuildSql)
        const violations = sqliteDb.prepare('PRAGMA foreign_key_check').all()
        if (violations.length > 0) {
          throw new Error(`Foreign key check failed during ensureHarnessV3Schema: ${JSON.stringify(violations[0])}`)
        }
        if (!inTx) sqliteDb.exec('COMMIT')
      } catch (err) {
        if (!inTx) sqliteDb.exec('ROLLBACK')
        throw err
      }
    } finally {
      if (!inTx && fkWasOn) {
        sqliteDb.exec('PRAGMA foreign_keys=ON')
      }
    }
  } else {
    sqliteDb.exec('CREATE INDEX IF NOT EXISTS harness_sessions_live_exec ON sessions(state, has_live_exec);')
  }

  sqliteDb.exec(HARNESS_V3_AUX_TABLES_SQL)
}

export function ensureDurableAgentLoopSchema(db: { exec(sql: string): unknown }): void {
  db.exec(DURABLE_AGENT_LOOP_SQL)
  ensureDurableRequestBootEpochColumn(db)
}

export function ensureAgentSpecsSchema(db: DatabaseSync | { exec(sql: string): unknown }): void {
  const allSpecColumns: ReadonlyArray<readonly [string, string]> = [
    ...AGENT_SPEC_V3_COLUMNS,
    ...AGENT_SPEC_V4_COLUMNS,
    ...AGENT_SPEC_V5_COLUMNS,
  ]
  if (!('prepare' in db && typeof db.prepare === 'function')) {
    for (const [col, def] of allSpecColumns) {
      try {
        db.exec(`ALTER TABLE agent_specs ADD COLUMN ${col} ${def};`)
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        if (!/duplicate column name/iu.test(msg)) throw error
      }
    }
    return
  }

  const sqliteDb = db as DatabaseSync
  const hasSpecs = Boolean(
    sqliteDb.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'agent_specs'").get(),
  )
  if (!hasSpecs) return

  const existingSpecCols = new Set(
    sqliteDb.prepare('PRAGMA table_info(agent_specs)').all().map((r) => String(r.name)),
  )
  for (const [col, def] of allSpecColumns) {
    if (!existingSpecCols.has(col)) {
      sqliteDb.exec(`ALTER TABLE agent_specs ADD COLUMN ${col} ${def};`)
    }
  }
}

export const SESSIONS_V4_TABLE_SQL = `
  CREATE TABLE sessions_v4 (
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
    sandbox_tier TEXT NOT NULL CHECK (sandbox_tier IN ('seatbelt_ro','seatbelt_rw','srt','microvm','ssh_remote')),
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
`

export function ensureHarnessV4Schema(db: DatabaseSync | { exec(sql: string): unknown }): void {
  ensureAgentSpecsSchema(db)
  if (!('prepare' in db && typeof db.prepare === 'function')) {
    return
  }

  const sqliteDb = db as DatabaseSync

  const hasSessions = Boolean(
    sqliteDb.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sessions'").get(),
  )
  if (!hasSessions) return

  const sessionCols = new Set(
    sqliteDb.prepare('PRAGMA table_info(sessions)').all().map((r) => String(r.name)),
  )
  const sessionsTableRow = sqliteDb
    .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'sessions'")
    .get() as { sql?: string } | undefined
  const sessionsSql = String(sessionsTableRow?.sql ?? '')
  const needsV4Rebuild =
    !sessionCols.has('turns') ||
    !sessionCols.has('input_tokens') ||
    !sessionCols.has('cached_input_tokens') ||
    !sessionCols.has('output_tokens') ||
    !sessionCols.has('cost_usd') ||
    !/'chief'/u.test(sessionsSql) ||
    !/'microvm'/u.test(sessionsSql)

  if (!needsV4Rebuild) return

  const colExpr = (col: string, fallback: string) => (sessionCols.has(col) ? col : fallback)
  const rebuildSql = `
    ${SESSIONS_V4_TABLE_SQL}
    INSERT INTO sessions_v4 (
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
      session_id, run_id, parent_session_id, depth, agent_spec_id,
      ${colExpr('kind', "'worker'")},
      runtime_id, model, provider_ceiling, role, workspace_mode, cwd, worktree_path,
      sandbox_tier, native_session_id, boot_epoch, pid, pgid,
      taint_tags_json, max_sensitivity, send_mode, budget_tokens, used_tokens,
      ${colExpr('turns', '0')},
      ${colExpr('input_tokens', '0')},
      ${colExpr('cached_input_tokens', '0')},
      ${colExpr('output_tokens', '0')},
      ${colExpr('cost_usd', '0')},
      state, blocked_reason, stop_requested_at, exit_code, summary,
      ${colExpr('abort_intent', 'NULL')},
      ${colExpr('has_live_exec', '0')},
      ${colExpr('desired_model', "NULLIF(model, '')")},
      ${colExpr('applied_model', 'NULL')},
      ${colExpr('desired_permission', 'NULL')},
      ${colExpr('applied_permission', 'NULL')},
      ${colExpr('applied_evidence', 'NULL')},
      ${colExpr('fork_mode', 'NULL')},
      created_at, updated_at
    FROM sessions;
    DROP TABLE sessions;
    ALTER TABLE sessions_v4 RENAME TO sessions;
    CREATE INDEX IF NOT EXISTS harness_sessions_run_state ON sessions(run_id, state, depth);
    CREATE INDEX IF NOT EXISTS harness_sessions_parent ON sessions(parent_session_id);
    CREATE INDEX IF NOT EXISTS harness_sessions_state_global ON sessions(state);
    CREATE INDEX IF NOT EXISTS harness_sessions_live_exec ON sessions(state, has_live_exec);
  `

  const fkWasOn = Number(sqliteDb.prepare('PRAGMA foreign_keys').get()?.foreign_keys) === 1
  const inTx = sqliteDb.isTransaction
  if (!inTx && fkWasOn) {
    sqliteDb.exec('PRAGMA foreign_keys=OFF')
  }
  try {
    if (!inTx) sqliteDb.exec('BEGIN IMMEDIATE')
    try {
      sqliteDb.exec(rebuildSql)
      const violations = sqliteDb.prepare('PRAGMA foreign_key_check').all()
      if (violations.length > 0) {
        throw new Error(`Foreign key check failed during ensureHarnessV4Schema: ${JSON.stringify(violations[0])}`)
      }
      if (!inTx) sqliteDb.exec('COMMIT')
    } catch (err) {
      if (!inTx) sqliteDb.exec('ROLLBACK')
      throw err
    }
  } finally {
    if (!inTx && fkWasOn) {
      sqliteDb.exec('PRAGMA foreign_keys=ON')
    }
  }
}

export function ensureDynamicHarnessSchema(db: DatabaseSync | { exec(sql: string): unknown }): void {
  db.exec(DYNAMIC_HARNESS_SQL)
  db.exec(DURABLE_AGENT_LOOP_SQL)
  ensureDurableRequestBootEpochColumn(db)
  ensureChiefConversation(db)
  ensureHarnessV3Schema(db)
  ensureHarnessV4Schema(db)
  ensureAgentSpecsSchema(db)
}

export const SUMMARY_NODES_AND_WAKEUP_SQL = `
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
  CREATE INDEX IF NOT EXISTS summary_nodes_session_level_idx
    ON summary_nodes(session_id, level, start_seq);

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
  CREATE INDEX IF NOT EXISTS wakeup_queue_pending_idx
    ON wakeup_queue(target_session_id, delivered_at, priority DESC, created_at ASC);
`

export function ensureSummaryNodesAndWakeupQueueSchema(db: DatabaseSync): void {
  db.exec(SUMMARY_NODES_AND_WAKEUP_SQL)
  db.exec('CREATE TABLE IF NOT EXISTS wakeup_batches(target TEXT PRIMARY KEY, ids TEXT NOT NULL)')
}
