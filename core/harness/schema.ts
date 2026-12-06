import { z } from 'zod'
import { sendModes, type SendMode } from '../domain.ts'
import type { RuntimeSensitivity, SandboxTier } from '../runtime/adapter.ts'
import type { Migration } from '../storage/migrations.ts'

/**
 * Exact 4 states for runs and sessions (`running | waiting | blocked | stopped`).
 */
export const HARNESS_STATES = ['running', 'waiting', 'blocked', 'stopped'] as const
export type HarnessState = (typeof HARNESS_STATES)[number]
export const harnessStateSchema = z.enum(HARNESS_STATES)

export const PROVIDER_CEILINGS = ['normal', 'l4', 'unknown'] as const
export type ProviderCeiling = (typeof PROVIDER_CEILINGS)[number]
export const providerCeilingSchema = z.enum(PROVIDER_CEILINGS)

export const WORKSPACE_MODES = ['inherit', 'worktree', 'remote'] as const
export type WorkspaceMode = (typeof WORKSPACE_MODES)[number]
export const workspaceModeSchema = z.enum(WORKSPACE_MODES)

export const SANDBOX_TIERS = ['seatbelt_ro', 'seatbelt_rw', 'srt', 'microvm', 'ssh_remote'] as const
export const sandboxTierSchema = z.enum(SANDBOX_TIERS)

export const TASK_STATUSES = ['open', 'claimed', 'done', 'blocked', 'cancelled'] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]
export const taskStatusSchema = z.enum(TASK_STATUSES)

export const TRUST_TAGS = [
  'owner_verified',
  'agent_dreamed',
  'third_party_untrusted',
  'repo_declared',
] as const
export type HarnessTrustTag = (typeof TRUST_TAGS)[number]
export const trustTagSchema = z.enum(TRUST_TAGS)

export const SPAWN_MODES = ['single', 'n', 'tasks', 'fork'] as const
export type SpawnMode = (typeof SPAWN_MODES)[number]
export const spawnModeSchema = z.enum(SPAWN_MODES)

export const WORKFLOW_MODES = ['parallel', 'pipeline'] as const
export type WorkflowMode = (typeof WORKFLOW_MODES)[number]
export const workflowModeSchema = z.enum(WORKFLOW_MODES)

export const WRITE_GATE_KINDS = [
  'third_party_rule_instruction',
  'soul_or_send_policy',
  'privilege_escalation',
] as const
export type HardWriteGateKind = (typeof WRITE_GATE_KINDS)[number]
export const hardWriteGateKindSchema = z.enum(WRITE_GATE_KINDS)

export const SPAWN_SOURCES = ['agent', 'owner_ui', 'system'] as const
export type SpawnSource = (typeof SPAWN_SOURCES)[number]
export const spawnSourceSchema = z.enum(SPAWN_SOURCES)

export const EXTERNAL_CLI_RUNTIMES: ReadonlySet<string> = new Set([
  'codex',
  'claude',
  'opencode',
  'acp',
  'pty',
])

export const INTERNAL_RUNTIMES: ReadonlySet<string> = new Set([
  'internal',
  'local',
  'chief',
  'harness',
  'pi-agent-core',
])

export const SENSITIVITY_RANK: Readonly<Record<RuntimeSensitivity, number>> = {
  normal: 0,
  unknown: 1,
  l4: 2,
}

export const SEND_MODE_RANK: Readonly<Record<SendMode, number>> = {
  strict: 0,
  default: 1,
  'auto-60s': 2,
  'auto-silent': 3,
}

export const SANDBOX_PRIVILEGE_RANK: Readonly<Record<SandboxTier, number>> = {
  seatbelt_ro: 0,
  microvm: 1,
  srt: 2,
  seatbelt_rw: 3,
  ssh_remote: 4,
}

export function extractCanonicalRuntimeId(runtimeId: string): string {
  const normalized = runtimeId.trim().toLowerCase()
  if (!normalized) return ''
  const colonIdx = normalized.indexOf(':')
  if (colonIdx > 0 && colonIdx < normalized.length - 1) {
    const head = normalized.slice(0, colonIdx)
    const tail = normalized.slice(colonIdx + 1)
    if (EXTERNAL_CLI_RUNTIMES.has(head)) {
      return head
    }
    return extractCanonicalRuntimeId(tail)
  }
  for (const ext of EXTERNAL_CLI_RUNTIMES) {
    if (normalized === ext || normalized.startsWith(`${ext}-`)) {
      return ext
    }
  }
  return normalized
}

export function isExternalCliRuntime(runtimeId: string): boolean {
  return EXTERNAL_CLI_RUNTIMES.has(extractCanonicalRuntimeId(runtimeId))
}

export function maxSensitivityLevel(a: RuntimeSensitivity, b: RuntimeSensitivity): RuntimeSensitivity {
  return SENSITIVITY_RANK[a] >= SENSITIVITY_RANK[b] ? a : b
}

export function isSensitivityPermitted(
  required: RuntimeSensitivity,
  ceiling: RuntimeSensitivity,
): boolean {
  return SENSITIVITY_RANK[required] <= SENSITIVITY_RANK[ceiling]
}

export function normalizeTaintTags(tags: readonly string[] | undefined): string[] {
  const out = new Set<string>()
  if (!tags) return []
  for (const raw of tags) {
    const trimmed = raw.trim()
    if (trimmed.length > 0) {
      out.add(trimmed)
    }
  }
  return [...out].sort()
}

export function mergeTaintTags(
  existing: readonly string[],
  incoming: readonly string[],
): string[] {
  return normalizeTaintTags([...existing, ...incoming])
}

export function sensitivityFromTaintTags(
  taintTags: readonly string[],
  floor: RuntimeSensitivity = 'normal',
): RuntimeSensitivity {
  let effective: RuntimeSensitivity = floor
  for (const tag of taintTags) {
    const lower = tag.toLowerCase()
    if (
      lower === 'l4' ||
      lower === 'sensitivity:l4' ||
      lower.startsWith('l4:') ||
      lower.includes(':l4') ||
      lower.includes('private-brain')
    ) {
      return 'l4'
    }
    if (lower === 'unknown' || lower === 'sensitivity:unknown' || lower.startsWith('unknown:')) {
      effective = maxSensitivityLevel(effective, 'unknown')
    }
  }
  return effective
}

export function resolveProviderSensitivityCeiling(
  model: string,
  runtimeId: string,
  explicitCeiling?: ProviderCeiling,
): ProviderCeiling {
  const canonicalRuntime = extractCanonicalRuntimeId(runtimeId)
  const isExternalRuntime = isExternalCliRuntime(runtimeId)
  const lowerModel = model.trim().toLowerCase()

  const isFirstPartyModel =
    lowerModel.startsWith('aiden/') ||
    lowerModel.startsWith('aiu-gateway/') ||
    lowerModel.startsWith('aiu/') ||
    lowerModel.startsWith('internal/') ||
    lowerModel.startsWith('local/') ||
    lowerModel.startsWith('first-party/')

  const isClearlyExternalModel =
    lowerModel.startsWith('openai/') ||
    lowerModel.startsWith('anthropic/') ||
    lowerModel.startsWith('openrouter/') ||
    lowerModel.startsWith('external/') ||
    lowerModel.startsWith('gpt-') ||
    lowerModel.startsWith('o1-') ||
    lowerModel.startsWith('o3-') ||
    lowerModel.startsWith('claude-') ||
    lowerModel.startsWith('codex-') ||
    lowerModel.startsWith('gemini-')

  let inferredModelCeiling: ProviderCeiling = isFirstPartyModel
    ? 'l4'
    : isClearlyExternalModel
      ? 'normal'
      : INTERNAL_RUNTIMES.has(canonicalRuntime) && !lowerModel
        ? 'l4'
        : 'normal'

  if (explicitCeiling !== undefined) {
    if (isExternalRuntime && explicitCeiling === 'l4') {
      // External CLIs never receive L4 data.
      inferredModelCeiling = 'unknown'
    } else if (isClearlyExternalModel && explicitCeiling === 'l4') {
      inferredModelCeiling = 'normal'
    } else {
      inferredModelCeiling = explicitCeiling
    }
  }

  if (isExternalRuntime && inferredModelCeiling === 'l4') {
    return 'unknown'
  }
  if (isExternalRuntime && !explicitCeiling) {
    return 'normal'
  }
  return inferredModelCeiling
}

export function clampChildSendMode(
  requested: SendMode | undefined,
  parentSendMode: SendMode,
  source: SpawnSource,
): SendMode {
  if (requested === 'auto-60s') {
    throw new Error("SendMode 'auto-60s' is globally disallowed")
  }
  if (source === 'owner_ui') {
    return requested ?? parentSendMode
  }
  // I4: children NEVER inherit auto-* and are clamped <= 'default'
  const baseMode = requested ?? parentSendMode
  if (baseMode === 'strict' || parentSendMode === 'strict') {
    return 'strict'
  }
  return 'default'
}

export const harnessRunSchema = z.object({
  runId: z.string().min(1),
  owner: z.string().min(1),
  title: z.string().min(1),
  goal: z.string(),
  state: harnessStateSchema,
  originStream: z.string().nullable(),
  originRef: z.string().nullable(),
  maxDepth: z.number().int().min(0),
  maxChildren: z.number().int().min(1),
  outboxFrozen: z.boolean(),
  blockedReason: z.string().nullable(),
  budgetTokens: z.number().int().min(0),
  usedTokens: z.number().int().min(0),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  stoppedAt: z.number().int().nullable(),
})
export type HarnessRun = z.infer<typeof harnessRunSchema>

export const harnessSessionSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  parentSessionId: z.string().nullable(),
  depth: z.number().int().min(0),
  agentSpecId: z.string().nullable(),
  runtimeId: z.string().min(1),
  model: z.string(),
  providerCeiling: providerCeilingSchema,
  role: z.string().min(1),
  workspaceMode: workspaceModeSchema,
  cwd: z.string().min(1),
  worktreePath: z.string().nullable(),
  sandboxTier: sandboxTierSchema,
  nativeSessionId: z.string().nullable(),
  bootEpoch: z.string().min(1),
  pid: z.number().int().nullable(),
  pgid: z.number().int().nullable(),
  taintTags: z.array(z.string()),
  maxSensitivity: providerCeilingSchema,
  sendMode: z.enum(sendModes),
  budgetTokens: z.number().int().min(0),
  usedTokens: z.number().int().min(0),
  state: harnessStateSchema,
  blockedReason: z.string().nullable(),
  stopRequestedAt: z.number().int().nullable(),
  exitCode: z.number().int().nullable(),
  summary: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
})
export type HarnessSession = z.infer<typeof harnessSessionSchema>

export const harnessEventSchema = z.object({
  seq: z.number().int().positive(),
  runId: z.string().min(1),
  sessionId: z.string().nullable(),
  kind: z.string().min(1),
  taintTags: z.array(z.string()),
  payload: z.unknown(),
  artifactSha256: z.string().nullable(),
  createdAt: z.number().int(),
})
export type HarnessEvent = z.infer<typeof harnessEventSchema>

export const boardMessageSchema = z.object({
  msgId: z.string().min(1),
  runId: z.string().min(1),
  fromSessionId: z.string().min(1),
  toSessionId: z.string().nullable(),
  topic: z.string().min(1),
  body: z.string(),
  trustTag: trustTagSchema,
  taintTags: z.array(z.string()),
  deliveredAt: z.number().int().nullable(),
  ackedAt: z.number().int().nullable(),
  createdAt: z.number().int(),
})
export type BoardMessage = z.infer<typeof boardMessageSchema>

export const sharedTaskSchema = z.object({
  taskId: z.string().min(1),
  runId: z.string().min(1),
  title: z.string().min(1),
  description: z.string(),
  requiredRole: z.string().nullable(),
  dependsOn: z.array(z.string()),
  status: taskStatusSchema,
  claimedBySessionId: z.string().nullable(),
  version: z.number().int().min(1),
  resultSummary: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
})
export type SharedTask = z.infer<typeof sharedTaskSchema>

export const agentSpecSchema = z.object({
  specId: z.string().min(1),
  owner: z.string().min(1),
  name: z.string().min(1),
  role: z.string().min(1),
  runtimeId: z.string().min(1),
  model: z.string(),
  sandboxTier: sandboxTierSchema,
  maxSensitivity: providerCeilingSchema,
  systemPrompt: z.string(),
  tools: z.array(z.string()),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
})
export type AgentSpec = z.infer<typeof agentSpecSchema>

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

export const toolReplayPolicies = ['safe', 'unsafe'] as const
export type ToolReplayPolicy = (typeof toolReplayPolicies)[number]

export interface DurableTranscriptToolCall {
  callId: string
  name: string
  argumentsJson: string
}

export interface DurableTranscriptMessage {
  sessionId: string
  seq: number
  role: 'user' | 'assistant' | 'tool'
  content: string
  toolCalls?: DurableTranscriptToolCall[]
  toolCallId?: string
  toolName?: string
  isError?: boolean
  createdAt: number
}

export type DurableToolStatus = 'pending' | 'completed' | 'error' | 'interrupted'

export interface DurableToolCheckpoint {
  sessionId: string
  toolCallId: string
  toolName: string
  argsJson: string
  replayPolicy: ToolReplayPolicy
  status: DurableToolStatus
  resultJson: string | null
  errorMessage: string | null
  startedAt: number
  finishedAt: number | null
}

export type DurableRequestScope = 'chief_ask' | 'harness_spawn'
export type DurableRequestStatus = 'in_flight' | 'completed' | 'failed'

export interface DurableRequestRecord {
  owner: string
  scope: DurableRequestScope
  requestId: string
  status: DurableRequestStatus
  bootEpoch: string | null
  sessionId: string | null
  runId: string | null
  responseJson: string | null
  errorMessage: string | null
  createdAt: number
  updatedAt: number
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

export function ensureDurableAgentLoopSchema(db: { exec(sql: string): unknown }): void {
  db.exec(DURABLE_AGENT_LOOP_SQL)
  ensureDurableRequestBootEpochColumn(db)
}

export function ensureDynamicHarnessSchema(db: { exec(sql: string): unknown }): void {
  db.exec(DYNAMIC_HARNESS_SQL)
  db.exec(DURABLE_AGENT_LOOP_SQL)
  ensureDurableRequestBootEpochColumn(db)
}
