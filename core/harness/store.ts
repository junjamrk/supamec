import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { SendMode } from '../domain.ts'
import { isProcessAlive, type RuntimeSensitivity, type SandboxTier } from '../runtime/adapter.ts'
import {
  type AbortIntent,
  type AgentEffort,
  type AgentSpec,
  type AgentSpecBudget,
  type AgentSpecEgress,
  type BoardMessage,
  type BoardMessageAck,
  type DiffNote,
  type DiffNoteStatus,
  type DurableRequestRecord,
  type DurableRequestScope,
  type DurableRequestStatus,
  type DurableToolCheckpoint,
  type DurableToolStatus,
  type DurableTranscriptMessage,
  type DurableTranscriptToolCall,
  ensureHarnessV3Schema,
  ensureHarnessV4Schema,
  type ForkMode,
  type HarnessEvent,
  type HarnessRun,
  type HarnessSession,
  type HarnessState,
  type HarnessTrustTag,
  mergeTaintTags,
  normalizeTaintTags,
  type ProviderCeiling,
  resolveProviderSensitivityCeiling,
  sensitivityFromTaintTags,
  type SessionKind,
  type SharedTask,
  type TaskStatus,
  type ToolReplayPolicy,
  type WorkspaceMode,
  type WorkspaceModeV4,
} from './schema.ts'

export interface CreateRunInput {
  runId?: string
  owner: string
  title: string
  goal?: string
  state?: HarnessState
  originStream?: string | null
  originRef?: string | null
  maxDepth?: number
  maxChildren?: number
  outboxFrozen?: boolean
  blockedReason?: string | null
  budgetTokens?: number
  usedTokens?: number
  nowMs?: number
}

export interface CreateSessionInput {
  sessionId?: string
  runId: string
  parentSessionId?: string | null
  depth?: number
  agentSpecId?: string | null
  kind?: SessionKind
  runtimeId: string
  model?: string
  providerCeiling?: ProviderCeiling
  role: string
  workspaceMode?: WorkspaceMode | WorkspaceModeV4
  cwd: string
  worktreePath?: string | null
  sandboxTier: SandboxTier
  nativeSessionId?: string | null
  bootEpoch: string
  pid?: number | null
  pgid?: number | null
  taintTags?: readonly string[]
  maxSensitivity?: RuntimeSensitivity
  sendMode?: SendMode
  budgetTokens?: number
  usedTokens?: number
  turns?: number
  inputTokens?: number
  cachedInputTokens?: number
  outputTokens?: number
  costUsd?: number
  state?: HarnessState
  blockedReason?: string | null
  summary?: string | null
  abortIntent?: AbortIntent | null
  hasLiveExec?: boolean
  desiredModel?: string | null
  appliedModel?: string | null
  desiredPermission?: string | null
  appliedPermission?: string | null
  appliedEvidence?: string | null
  forkMode?: ForkMode | null
  nowMs?: number
}

export interface AppendEventInput {
  runId: string
  sessionId?: string | null
  kind: string
  taintTags?: readonly string[]
  payload?: unknown
  artifactSha256?: string | null
  nowMs?: number
}

export interface PostBoardMessageInput {
  msgId?: string
  runId: string
  fromSessionId: string
  toSessionId?: string | null
  topic?: string
  body: string
  trustTag?: HarnessTrustTag
  taintTags?: readonly string[]
  nowMs?: number
}

export interface CreateTaskInput {
  taskId?: string
  runId: string
  title: string
  description?: string
  requiredRole?: string | null
  dependsOn?: readonly string[]
  status?: TaskStatus
  nowMs?: number
}

export interface ClaimTaskResult {
  claimed: boolean
  task: SharedTask | null
  reason?: string
}

export interface UpdateTaskResult {
  updated: boolean
  task: SharedTask | null
  reason?: string
}

export interface UpsertAgentSpecInput {
  specId?: string
  owner: string
  name: string
  role: string
  runtimeId: string
  model?: string
  sandboxTier: SandboxTier
  maxSensitivity?: RuntimeSensitivity
  systemPrompt?: string
  tools?: readonly string[]
  avatar?: string | null
  description?: string | null
  command?: string | null
  args?: readonly string[]
  workspaceMode?: WorkspaceMode | WorkspaceModeV4
  defaultCwd?: string | null
  workspacePermission?: string
  memoryScope?: string
  sendMode?: SendMode
  budget?: AgentSpecBudget | null
  toolsDeny?: readonly string[]
  mcpServers?: readonly unknown[]
  skills?: readonly string[]
  triggers?: readonly unknown[]
  dailyCheckins?: boolean
  effort?: AgentEffort
  egress?: AgentSpecEgress | null
  contentSha256?: string | null
  sourcePath?: string | null
  deletedAt?: number | null
  nowMs?: number
}

export interface SummaryNodeRecord {
  nodeId: string
  sessionId: string
  level: number
  parentId: string | null
  childIds: string[]
  summaryText: string
  tokenCount: number
  metadata: Record<string, unknown>
  startSeq: number
  endSeq: number
  createdAt: number
}

export interface WakeupQueueItem {
  id: string
  targetSessionId: string
  priority: number
  sourceSessionId: string | null
  kind: string
  payload: Record<string, unknown>
  dedupeKey: string | null
  createdAt: number
  deliveredAt: number | null
}

export interface CreateDiffNoteInput {
  noteId?: string
  runId: string
  sessionId: string
  worktreeId: string
  filePath: string
  startLine: number
  endLine: number
  body: string
  diffIdentity: string
  nowMs?: number
}

export interface StartupRecoveryOptions {
  currentBootEpoch: string
  nowMs?: number
  isPidAlive?: (pid: number) => boolean
  canResumeNativeSession?: (session: HarnessSession) => boolean
}

export interface StartupRecoveryReport {
  checkedRuns: number
  checkedSessions: number
  resumedToWaitingSessionIds: string[]
  stoppedSessionIds: string[]
  liveSessionIds: string[]
  replayedSideEffects: 0
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((v): v is string => typeof v === 'string')
  } catch {
    return []
  }
}

function parseJsonSafe(raw: unknown): unknown {
  if (typeof raw !== 'string') return {}
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

export function sha256Hex(value: unknown): string {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value)
  return createHash('sha256').update(serialized).digest('hex')
}

export class HarnessStore {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
    this.ensureV3SchemaIfNeeded()
    this.ensureV4SchemaIfNeeded()
  }

  private ensureV3SchemaIfNeeded(): void {
    const hasSessions = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sessions'").get(),
    )
    if (!hasSessions) return
    const hasAcks = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'board_message_acks'").get(),
    )
    const hasDiffNotes = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'diff_notes'").get(),
    )
    const sessionCols = new Set(
      this.db.prepare('PRAGMA table_info(sessions)').all().map((r) => String(r.name)),
    )
    if (!hasAcks || !hasDiffNotes || !sessionCols.has('abort_intent') || !sessionCols.has('has_live_exec')) {
      ensureHarnessV3Schema(this.db)
    }
  }

  private ensureV4SchemaIfNeeded(): void {
    const hasSpecs = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'agent_specs'").get(),
    )
    const hasSessions = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sessions'").get(),
    )
    if (hasSpecs || hasSessions) {
      ensureHarnessV4Schema(this.db)
    }
    this.db.exec(`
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
      CREATE INDEX IF NOT EXISTS wakeup_queue_pending_idx
        ON wakeup_queue(target_session_id, delivered_at, priority DESC, created_at ASC);
    `)
  }

  runInTransaction<T>(work: () => T): T {
    return this.withSavepoint(work)
  }

  private withSavepoint<T>(work: () => T): T {
    this.db.exec('SAVEPOINT harness_store')
    try {
      const value = work()
      this.db.exec('RELEASE harness_store')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK TO harness_store; RELEASE harness_store')
      throw error
    }
  }

  // ---- Runs ----

  createRun(input: CreateRunInput): HarnessRun {
    const now = input.nowMs ?? Date.now()
    const runId = input.runId?.trim() || `run_${randomUUID()}`
    const state: HarnessState = input.state ?? 'running'
    const maxDepth = input.maxDepth ?? 2
    const maxChildren = input.maxChildren ?? 6
    const budgetTokens = input.budgetTokens ?? 100_000
    const usedTokens = input.usedTokens ?? 0
    const outboxFrozen = input.outboxFrozen ? 1 : 0
    const stoppedAt = state === 'stopped' ? now : null

    this.db.prepare(`
      INSERT INTO runs (
        run_id, owner, title, goal, state, origin_stream, origin_ref,
        max_depth, max_children, outbox_frozen, blocked_reason,
        budget_tokens, used_tokens, created_at, updated_at, stopped_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      runId,
      input.owner,
      input.title,
      input.goal ?? '',
      state,
      input.originStream ?? null,
      input.originRef ?? null,
      maxDepth,
      maxChildren,
      outboxFrozen,
      input.blockedReason ?? null,
      budgetTokens,
      usedTokens,
      now,
      now,
      stoppedAt,
    )

    return this.getRun(runId)!
  }

  getRun(runId: string): HarnessRun | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId)
    return row ? this.mapRun(row) : null
  }

  listRuns(opts: { owner?: string; state?: HarnessState; limit?: number } = {}): HarnessRun[] {
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)))
    const rows = this.db.prepare(`
      SELECT * FROM runs
      WHERE (? IS NULL OR owner = ?)
        AND (? IS NULL OR state = ?)
      ORDER BY updated_at DESC, run_id DESC
      LIMIT ?
    `).all(opts.owner ?? null, opts.owner ?? null, opts.state ?? null, opts.state ?? null, limit)
    return rows.map((r) => this.mapRun(r))
  }

  updateRunState(
    runId: string,
    state: HarnessState,
    opts: { blockedReason?: string | null; outboxFrozen?: boolean; nowMs?: number } = {},
  ): HarnessRun | null {
    const now = opts.nowMs ?? Date.now()
    const current = this.getRun(runId)
    if (!current) return null
    const outboxFrozen = opts.outboxFrozen !== undefined ? (opts.outboxFrozen ? 1 : 0) : (current.outboxFrozen ? 1 : 0)
    const stoppedAt = state === 'stopped' ? (current.stoppedAt ?? now) : null
    const blockedReason = state === 'blocked' ? (opts.blockedReason ?? current.blockedReason) : (opts.blockedReason ?? null)

    this.db.prepare(`
      UPDATE runs
      SET state = ?, blocked_reason = ?, outbox_frozen = ?, updated_at = ?, stopped_at = ?
      WHERE run_id = ?
    `).run(state, blockedReason, outboxFrozen, now, stoppedAt, runId)
    return this.getRun(runId)
  }

  freezeRunOutbox(runId: string, nowMs = Date.now()): HarnessRun | null {
    this.db.prepare(`
      UPDATE runs SET outbox_frozen = 1, updated_at = ? WHERE run_id = ?
    `).run(nowMs, runId)
    return this.getRun(runId)
  }

  addRunTokens(runId: string, deltaTokens: number, nowMs = Date.now()): HarnessRun | null {
    const delta = Math.max(0, Math.floor(deltaTokens))
    this.db.prepare(`
      UPDATE runs SET used_tokens = used_tokens + ?, updated_at = ? WHERE run_id = ?
    `).run(delta, nowMs, runId)
    return this.getRun(runId)
  }

  private mapRun(row: Record<string, unknown>): HarnessRun {
    return {
      runId: String(row.run_id),
      owner: String(row.owner),
      title: String(row.title),
      goal: String(row.goal),
      state: String(row.state) as HarnessState,
      originStream: row.origin_stream == null ? null : String(row.origin_stream),
      originRef: row.origin_ref == null ? null : String(row.origin_ref),
      maxDepth: Number(row.max_depth),
      maxChildren: Number(row.max_children),
      outboxFrozen: Number(row.outbox_frozen) === 1,
      blockedReason: row.blocked_reason == null ? null : String(row.blocked_reason),
      budgetTokens: Number(row.budget_tokens),
      usedTokens: Number(row.used_tokens),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      stoppedAt: row.stopped_at == null ? null : Number(row.stopped_at),
    }
  }

  // ---- Agent Specs ----

  upsertAgentSpec(input: UpsertAgentSpecInput): AgentSpec {
    const now = input.nowMs ?? Date.now()
    const specId = input.specId?.trim() || `spec_${randomUUID()}`
    const model = input.model ?? ''
    const maxSensitivity = input.maxSensitivity ?? 'normal'
    const systemPrompt = input.systemPrompt ?? ''
    const toolsJson = JSON.stringify(input.tools ?? [])

    const existing = this.getAgentSpec(specId, { includeDeleted: true })
    const createdAt = existing?.createdAt ?? now

    const avatar = input.avatar !== undefined ? input.avatar : (existing?.avatar ?? null)
    const description = input.description !== undefined ? input.description : (existing?.description ?? null)
    const command = input.command !== undefined ? input.command : (existing?.command ?? null)
    const argsJson =
      input.args !== undefined
        ? JSON.stringify(input.args)
        : existing?.args !== undefined
          ? JSON.stringify(existing.args)
          : null
    const workspaceMode = input.workspaceMode ?? existing?.workspaceMode ?? 'inherit'
    const defaultCwd = input.defaultCwd !== undefined ? input.defaultCwd : (existing?.defaultCwd ?? null)
    const workspacePermission = input.workspacePermission ?? existing?.workspacePermission ?? 'ask'
    const memoryScope = input.memoryScope ?? existing?.memoryScope ?? 'isolated'
    const sendMode = input.sendMode ?? existing?.sendMode ?? 'default'
    const budgetJson =
      input.budget !== undefined
        ? (input.budget === null ? null : JSON.stringify(input.budget))
        : (existing?.budget ? JSON.stringify(existing.budget) : null)
    const toolsDenyJson =
      input.toolsDeny !== undefined
        ? JSON.stringify(input.toolsDeny)
        : (existing?.toolsDeny ? JSON.stringify(existing.toolsDeny) : null)
    const mcpServersJson =
      input.mcpServers !== undefined
        ? JSON.stringify(input.mcpServers)
        : (existing?.mcpServers ? JSON.stringify(existing.mcpServers) : null)
    const skillsJson =
      input.skills !== undefined
        ? JSON.stringify(input.skills)
        : (existing?.skills ? JSON.stringify(existing.skills) : null)
    const triggersJson =
      input.triggers !== undefined
        ? JSON.stringify(input.triggers)
        : (existing?.triggers ? JSON.stringify(existing.triggers) : null)
    const dailyCheckins =
      input.dailyCheckins !== undefined
        ? (input.dailyCheckins ? 1 : 0)
        : (existing?.dailyCheckins ? 1 : 0)
    const effort: AgentEffort = input.effort ?? existing?.effort ?? 'medium'
    const egressJson =
      input.egress !== undefined
        ? JSON.stringify(input.egress ?? { allowedDomains: [], secrets: [] })
        : existing?.egress !== undefined
          ? JSON.stringify(existing.egress ?? { allowedDomains: [], secrets: [] })
          : '{}'
    const contentSha256 =
      input.contentSha256 !== undefined ? input.contentSha256 : (existing?.contentSha256 ?? null)
    const sourcePath = input.sourcePath !== undefined ? input.sourcePath : (existing?.sourcePath ?? null)
    const deletedAt = input.deletedAt !== undefined ? input.deletedAt : null

    this.db.prepare(`
      INSERT INTO agent_specs (
        spec_id, owner, name, role, runtime_id, model, sandbox_tier,
        max_sensitivity, system_prompt, tools_json,
        avatar, description, command, args_json, workspace_mode, default_cwd,
        workspace_permission, memory_scope, send_mode, budget_json,
        tools_deny_json, mcp_servers_json, skills_json, triggers_json,
        daily_checkins, effort, egress_json, content_sha256, source_path, deleted_at,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(spec_id) DO UPDATE SET
        name = excluded.name,
        role = excluded.role,
        runtime_id = excluded.runtime_id,
        model = excluded.model,
        sandbox_tier = excluded.sandbox_tier,
        max_sensitivity = excluded.max_sensitivity,
        system_prompt = excluded.system_prompt,
        tools_json = excluded.tools_json,
        avatar = excluded.avatar,
        description = excluded.description,
        command = excluded.command,
        args_json = excluded.args_json,
        workspace_mode = excluded.workspace_mode,
        default_cwd = excluded.default_cwd,
        workspace_permission = excluded.workspace_permission,
        memory_scope = excluded.memory_scope,
        send_mode = excluded.send_mode,
        budget_json = excluded.budget_json,
        tools_deny_json = excluded.tools_deny_json,
        mcp_servers_json = excluded.mcp_servers_json,
        skills_json = excluded.skills_json,
        triggers_json = excluded.triggers_json,
        daily_checkins = excluded.daily_checkins,
        effort = excluded.effort,
        egress_json = excluded.egress_json,
        content_sha256 = excluded.content_sha256,
        source_path = excluded.source_path,
        deleted_at = excluded.deleted_at,
        updated_at = excluded.updated_at
    `).run(
      specId,
      input.owner,
      input.name,
      input.role,
      input.runtimeId,
      model,
      input.sandboxTier,
      maxSensitivity,
      systemPrompt,
      toolsJson,
      avatar,
      description,
      command,
      argsJson,
      workspaceMode,
      defaultCwd,
      workspacePermission,
      memoryScope,
      sendMode,
      budgetJson,
      toolsDenyJson,
      mcpServersJson,
      skillsJson,
      triggersJson,
      dailyCheckins,
      effort,
      egressJson,
      contentSha256,
      sourcePath,
      deletedAt,
      createdAt,
      now,
    )
    return this.getAgentSpec(specId, { includeDeleted: deletedAt !== null })!
  }

  getAgentSpec(specId: string, opts: { includeDeleted?: boolean } = {}): AgentSpec | null {
    const row = this.db.prepare(`
      SELECT * FROM agent_specs
      WHERE spec_id = ? AND (? = 1 OR deleted_at IS NULL)
    `).get(specId, opts.includeDeleted ? 1 : 0)
    return row ? this.mapAgentSpec(row) : null
  }

  listAgentSpecs(owner?: string, opts: { includeDeleted?: boolean } = {}): AgentSpec[] {
    const rows = this.db.prepare(`
      SELECT * FROM agent_specs
      WHERE (? IS NULL OR owner = ?)
        AND (? = 1 OR deleted_at IS NULL)
      ORDER BY updated_at DESC, spec_id ASC
    `).all(owner ?? null, owner ?? null, opts.includeDeleted ? 1 : 0)
    return rows.map((r) => this.mapAgentSpec(r))
  }

  deleteAgentSpec(specId: string, opts: { soft?: boolean; nowMs?: number } = {}): boolean {
    if (opts.soft) {
      const now = opts.nowMs ?? Date.now()
      const res = this.db.prepare(`
        UPDATE agent_specs SET deleted_at = ?, updated_at = ? WHERE spec_id = ? AND deleted_at IS NULL
      `).run(now, now, specId)
      return Number(res.changes) > 0
    }
    const res = this.db.prepare('DELETE FROM agent_specs WHERE spec_id = ?').run(specId)
    return Number(res.changes) > 0
  }

  private mapAgentSpec(row: Record<string, unknown>): AgentSpec {
    const rawBudget = typeof row.budget_json === 'string' && row.budget_json ? parseJsonSafe(row.budget_json) : null
    const rawMcp = typeof row.mcp_servers_json === 'string' && row.mcp_servers_json ? parseJsonSafe(row.mcp_servers_json) : null
    const rawTriggers = typeof row.triggers_json === 'string' && row.triggers_json ? parseJsonSafe(row.triggers_json) : null
    const rawEgress = typeof row.egress_json === 'string' && row.egress_json ? parseJsonSafe(row.egress_json) : null
    const egressObj = rawEgress && typeof rawEgress === 'object' && !Array.isArray(rawEgress)
      ? (rawEgress as Record<string, unknown>)
      : null
    const egress: AgentSpecEgress | null = egressObj
      ? {
          allowedDomains: Array.isArray(egressObj.allowedDomains)
            ? egressObj.allowedDomains.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            : [],
          secrets: Array.isArray(egressObj.secrets)
            ? egressObj.secrets.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            : [],
        }
      : null
    return {
      specId: String(row.spec_id),
      owner: String(row.owner),
      name: String(row.name),
      role: String(row.role),
      runtimeId: String(row.runtime_id),
      model: String(row.model),
      sandboxTier: String(row.sandbox_tier) as SandboxTier,
      maxSensitivity: String(row.max_sensitivity) as ProviderCeiling,
      systemPrompt: String(row.system_prompt),
      tools: parseStringArray(row.tools_json),
      avatar: row.avatar == null ? null : String(row.avatar),
      description: row.description == null ? null : String(row.description),
      command: row.command == null ? null : String(row.command),
      args: row.args_json == null ? [] : parseStringArray(row.args_json),
      workspaceMode: (row.workspace_mode == null ? 'inherit' : String(row.workspace_mode)) as WorkspaceMode,
      defaultCwd: row.default_cwd == null ? null : String(row.default_cwd),
      workspacePermission: row.workspace_permission == null ? 'ask' : String(row.workspace_permission),
      memoryScope: row.memory_scope == null ? 'isolated' : String(row.memory_scope),
      sendMode: (row.send_mode == null ? 'default' : String(row.send_mode)) as SendMode,
      budget: rawBudget && typeof rawBudget === 'object' && !Array.isArray(rawBudget) ? (rawBudget as AgentSpecBudget) : null,
      toolsDeny: row.tools_deny_json == null ? [] : parseStringArray(row.tools_deny_json),
      mcpServers: Array.isArray(rawMcp) ? rawMcp : [],
      skills: row.skills_json == null ? [] : parseStringArray(row.skills_json),
      triggers: Array.isArray(rawTriggers) ? rawTriggers : [],
      dailyCheckins: Number(row.daily_checkins ?? 0) === 1,
      effort: (row.effort == null ? 'medium' : String(row.effort)) as AgentEffort,
      egress,
      contentSha256: row.content_sha256 == null ? null : String(row.content_sha256),
      sourcePath: row.source_path == null ? null : String(row.source_path),
      deletedAt: row.deleted_at == null ? null : Number(row.deleted_at),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  // ---- Sessions ----

  createSession(input: CreateSessionInput): HarnessSession {
    const now = input.nowMs ?? Date.now()
    const sessionId = input.sessionId?.trim() || `sess_${randomUUID()}`
    const model = input.model ?? ''
    const providerCeiling =
      input.providerCeiling ?? resolveProviderSensitivityCeiling(model, input.runtimeId)
    const taintTags = normalizeTaintTags(input.taintTags)
    const maxSensitivity = input.maxSensitivity ?? sensitivityFromTaintTags(taintTags, 'normal')
    const state: HarnessState = input.state ?? 'running'
    const kind: SessionKind =
      input.kind ??
      (input.role === 'helper' ? 'helper' : input.role === 'chief_coordinator' ? 'coordinator' : 'worker')
    const desiredModel = input.desiredModel !== undefined ? input.desiredModel : (model || null)

    this.db.prepare(`
      INSERT INTO sessions (
        session_id, run_id, parent_session_id, depth, agent_spec_id, kind,
        runtime_id, model, provider_ceiling, role, workspace_mode, cwd, worktree_path,
        sandbox_tier, native_session_id, boot_epoch, pid, pgid,
        taint_tags_json, max_sensitivity, send_mode, budget_tokens, used_tokens,
        turns, input_tokens, cached_input_tokens, output_tokens, cost_usd,
        state, blocked_reason, stop_requested_at, exit_code, summary,
        abort_intent, has_live_exec, desired_model, applied_model,
        desired_permission, applied_permission, applied_evidence, fork_mode,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      sessionId,
      input.runId,
      input.parentSessionId ?? null,
      input.depth ?? 0,
      input.agentSpecId ?? null,
      kind,
      input.runtimeId,
      model,
      providerCeiling,
      input.role,
      input.workspaceMode ?? 'inherit',
      input.cwd,
      input.worktreePath ?? null,
      input.sandboxTier,
      input.nativeSessionId ?? null,
      input.bootEpoch,
      input.pid ?? null,
      input.pgid ?? null,
      JSON.stringify(taintTags),
      maxSensitivity,
      input.sendMode ?? 'default',
      input.budgetTokens ?? 0,
      input.usedTokens ?? 0,
      input.turns ?? 0,
      input.inputTokens ?? 0,
      input.cachedInputTokens ?? 0,
      input.outputTokens ?? 0,
      input.costUsd ?? 0,
      state,
      input.blockedReason ?? null,
      state === 'stopped' ? now : null,
      null,
      input.summary ?? null,
      input.abortIntent ?? null,
      input.hasLiveExec ? 1 : 0,
      desiredModel,
      input.appliedModel ?? null,
      input.desiredPermission ?? null,
      input.appliedPermission ?? null,
      input.appliedEvidence ?? null,
      input.forkMode ?? null,
      now,
      now,
    )

    return this.getSession(sessionId)!
  }

  getSession(sessionId: string): HarnessSession | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId)
    return row ? this.mapSession(row) : null
  }

  listSessions(opts: { runId?: string; state?: HarnessState; parentSessionId?: string } = {}): HarnessSession[] {
    const rows = this.db.prepare(`
      SELECT * FROM sessions
      WHERE (? IS NULL OR run_id = ?)
        AND (? IS NULL OR state = ?)
        AND (? IS NULL OR parent_session_id = ?)
      ORDER BY depth ASC, created_at ASC, session_id ASC
    `).all(
      opts.runId ?? null,
      opts.runId ?? null,
      opts.state ?? null,
      opts.state ?? null,
      opts.parentSessionId ?? null,
      opts.parentSessionId ?? null,
    )
    return rows.map((r) => this.mapSession(r))
  }

  listChildSessions(parentSessionId: string): HarnessSession[] {
    return this.listSessions({ parentSessionId })
  }

  countRunChildren(runId: string): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count FROM sessions
      WHERE run_id = ? AND parent_session_id IS NOT NULL
    `).get(runId)
    return Number(row?.count ?? 0)
  }

  countDirectChildren(parentSessionId: string): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count FROM sessions
      WHERE parent_session_id = ?
    `).get(parentSessionId)
    return Number(row?.count ?? 0)
  }

  countActiveGlobalSessions(): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count FROM sessions
      WHERE state = 'running' AND has_live_exec = 1
    `).get()
    return Number(row?.count ?? 0)
  }

  countConcurrentHelpers(parentSessionId: string): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count FROM sessions
      WHERE parent_session_id = ?
        AND (kind = 'helper' OR role = 'helper')
        AND state = 'running'
    `).get(parentSessionId)
    return Number(row?.count ?? 0)
  }

  updateSession(
    sessionId: string,
    patch: Partial<{
      kind: SessionKind
      model: string
      providerCeiling: ProviderCeiling
      nativeSessionId: string | null
      bootEpoch: string
      pid: number | null
      pgid: number | null
      taintTags: readonly string[]
      maxSensitivity: RuntimeSensitivity
      budgetTokens: number
      usedTokens: number
      turns: number
      inputTokens: number
      cachedInputTokens: number
      outputTokens: number
      costUsd: number
      state: HarnessState
      blockedReason: string | null
      stopRequestedAt: number | null
      exitCode: number | null
      summary: string | null
      worktreePath: string | null
      abortIntent: AbortIntent | null
      hasLiveExec: boolean
      desiredModel: string | null
      appliedModel: string | null
      desiredPermission: string | null
      appliedPermission: string | null
      appliedEvidence: string | null
      forkMode: ForkMode | null
    }>,
    nowMs = Date.now(),
  ): HarnessSession | null {
    const current = this.getSession(sessionId)
    if (!current) return null

    const taintTags = patch.taintTags
      ? mergeTaintTags(current.taintTags, patch.taintTags)
      : current.taintTags

    const nextState = patch.state ?? current.state
    const nextStopRequested =
      patch.stopRequestedAt !== undefined
        ? patch.stopRequestedAt
        : nextState === 'stopped' && current.stopRequestedAt === null
          ? nowMs
          : current.stopRequestedAt

    this.db.prepare(`
      UPDATE sessions SET
        kind = ?,
        model = ?,
        provider_ceiling = ?,
        native_session_id = ?,
        boot_epoch = ?,
        pid = ?,
        pgid = ?,
        taint_tags_json = ?,
        max_sensitivity = ?,
        budget_tokens = ?,
        used_tokens = ?,
        turns = ?,
        input_tokens = ?,
        cached_input_tokens = ?,
        output_tokens = ?,
        cost_usd = ?,
        state = ?,
        blocked_reason = ?,
        stop_requested_at = ?,
        exit_code = ?,
        summary = ?,
        worktree_path = ?,
        abort_intent = ?,
        has_live_exec = ?,
        desired_model = ?,
        applied_model = ?,
        desired_permission = ?,
        applied_permission = ?,
        applied_evidence = ?,
        fork_mode = ?,
        updated_at = ?
      WHERE session_id = ?
    `).run(
      patch.kind ?? current.kind ?? 'worker',
      patch.model ?? current.model,
      patch.providerCeiling ?? current.providerCeiling,
      patch.nativeSessionId !== undefined ? patch.nativeSessionId : current.nativeSessionId,
      patch.bootEpoch ?? current.bootEpoch,
      patch.pid !== undefined ? patch.pid : current.pid,
      patch.pgid !== undefined ? patch.pgid : current.pgid,
      JSON.stringify(taintTags),
      patch.maxSensitivity ?? current.maxSensitivity,
      patch.budgetTokens ?? current.budgetTokens,
      patch.usedTokens ?? current.usedTokens,
      patch.turns ?? current.turns ?? 0,
      patch.inputTokens ?? current.inputTokens ?? 0,
      patch.cachedInputTokens ?? current.cachedInputTokens ?? 0,
      patch.outputTokens ?? current.outputTokens ?? 0,
      patch.costUsd ?? current.costUsd ?? 0,
      nextState,
      patch.blockedReason !== undefined ? patch.blockedReason : current.blockedReason,
      nextStopRequested,
      patch.exitCode !== undefined ? patch.exitCode : current.exitCode,
      patch.summary !== undefined ? patch.summary : current.summary,
      patch.worktreePath !== undefined ? patch.worktreePath : current.worktreePath,
      patch.abortIntent !== undefined ? patch.abortIntent : (current.abortIntent ?? null),
      (patch.hasLiveExec !== undefined ? patch.hasLiveExec : Boolean(current.hasLiveExec)) ? 1 : 0,
      patch.desiredModel !== undefined ? patch.desiredModel : (current.desiredModel ?? null),
      patch.appliedModel !== undefined ? patch.appliedModel : (current.appliedModel ?? null),
      patch.desiredPermission !== undefined ? patch.desiredPermission : (current.desiredPermission ?? null),
      patch.appliedPermission !== undefined ? patch.appliedPermission : (current.appliedPermission ?? null),
      patch.appliedEvidence !== undefined ? patch.appliedEvidence : (current.appliedEvidence ?? null),
      patch.forkMode !== undefined ? patch.forkMode : (current.forkMode ?? null),
      nowMs,
      sessionId,
    )

    return this.getSession(sessionId)
  }

  addSessionTaint(sessionId: string, incomingTags: readonly string[], nowMs = Date.now()): HarnessSession | null {
    return this.withSavepoint(() => {
      const current = this.getSession(sessionId)
      if (!current) return null
      const merged = mergeTaintTags(current.taintTags, incomingTags)
      const effectiveSensitivity = sensitivityFromTaintTags(merged, current.maxSensitivity)
      return this.updateSession(
        sessionId,
        {
          taintTags: merged,
          maxSensitivity: effectiveSensitivity,
        },
        nowMs,
      )
    })
  }

  addSessionTokens(sessionId: string, deltaTokens: number, nowMs = Date.now()): HarnessSession | null {
    return this.withSavepoint(() => {
      const current = this.getSession(sessionId)
      if (!current) return null
      const delta = Math.max(0, Math.floor(deltaTokens))
      this.db.prepare(`
        UPDATE sessions SET used_tokens = used_tokens + ?, updated_at = ? WHERE session_id = ?
      `).run(delta, nowMs, sessionId)
      this.addRunTokens(current.runId, delta, nowMs)
      return this.getSession(sessionId)
    })
  }

  recordSessionTurnUsage(
    sessionId: string,
    usage: {
      turnsDelta?: number
      inputTokens?: number
      cachedInputTokens?: number
      outputTokens?: number
      totalTokens?: number
      costUsd?: number
    },
    nowMs = Date.now(),
  ): HarnessSession | null {
    return this.withSavepoint(() => {
      const current = this.getSession(sessionId)
      if (!current) return null
      const turnsDelta = Math.max(0, Math.floor(usage.turnsDelta ?? 0))
      const inDelta = Math.max(0, Math.floor(usage.inputTokens ?? 0))
      const cachedDelta = Math.max(0, Math.floor(usage.cachedInputTokens ?? 0))
      const outDelta = Math.max(0, Math.floor(usage.outputTokens ?? 0))
      const totalDelta = Math.max(
        0,
        Math.floor(usage.totalTokens ?? (inDelta + cachedDelta + outDelta)),
      )
      const costDelta = Math.max(0, Number(usage.costUsd ?? 0))
      this.db.prepare(`
        UPDATE sessions
        SET used_tokens = used_tokens + ?,
            turns = turns + ?,
            input_tokens = input_tokens + ?,
            cached_input_tokens = cached_input_tokens + ?,
            output_tokens = output_tokens + ?,
            cost_usd = cost_usd + ?,
            updated_at = ?
        WHERE session_id = ?
      `).run(totalDelta, turnsDelta, inDelta, cachedDelta, outDelta, costDelta, nowMs, sessionId)
      if (totalDelta > 0) {
        this.addRunTokens(current.runId, totalDelta, nowMs)
      }
      return this.getSession(sessionId)
    })
  }

  private mapSession(row: Record<string, unknown>): HarnessSession {
    return {
      sessionId: String(row.session_id),
      runId: String(row.run_id),
      parentSessionId: row.parent_session_id == null ? null : String(row.parent_session_id),
      depth: Number(row.depth),
      agentSpecId: row.agent_spec_id == null ? null : String(row.agent_spec_id),
      kind: (row.kind == null ? 'worker' : String(row.kind)) as SessionKind,
      runtimeId: String(row.runtime_id),
      model: String(row.model),
      providerCeiling: String(row.provider_ceiling) as ProviderCeiling,
      role: String(row.role),
      workspaceMode: String(row.workspace_mode) as WorkspaceMode,
      cwd: String(row.cwd),
      worktreePath: row.worktree_path == null ? null : String(row.worktree_path),
      sandboxTier: String(row.sandbox_tier) as SandboxTier,
      nativeSessionId: row.native_session_id == null ? null : String(row.native_session_id),
      bootEpoch: String(row.boot_epoch),
      pid: row.pid == null ? null : Number(row.pid),
      pgid: row.pgid == null ? null : Number(row.pgid),
      taintTags: parseStringArray(row.taint_tags_json),
      maxSensitivity: String(row.max_sensitivity) as ProviderCeiling,
      sendMode: String(row.send_mode) as SendMode,
      budgetTokens: Number(row.budget_tokens),
      usedTokens: Number(row.used_tokens),
      turns: Number(row.turns ?? 0),
      inputTokens: Number(row.input_tokens ?? 0),
      cachedInputTokens: Number(row.cached_input_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0),
      costUsd: Number(row.cost_usd ?? 0),
      state: String(row.state) as HarnessState,
      blockedReason: row.blocked_reason == null ? null : String(row.blocked_reason),
      stopRequestedAt: row.stop_requested_at == null ? null : Number(row.stop_requested_at),
      exitCode: row.exit_code == null ? null : Number(row.exit_code),
      summary: row.summary == null ? null : String(row.summary),
      abortIntent: row.abort_intent == null ? null : (String(row.abort_intent) as AbortIntent),
      hasLiveExec: Number(row.has_live_exec ?? 0) === 1,
      desiredModel: row.desired_model == null ? null : String(row.desired_model),
      appliedModel: row.applied_model == null ? null : String(row.applied_model),
      desiredPermission: row.desired_permission == null ? null : String(row.desired_permission),
      appliedPermission: row.applied_permission == null ? null : String(row.applied_permission),
      appliedEvidence: row.applied_evidence == null ? null : String(row.applied_evidence),
      forkMode: row.fork_mode == null ? null : (String(row.fork_mode) as ForkMode),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  // ---- Events (append-only) ----

  appendEvent(input: AppendEventInput): HarnessEvent {
    const now = input.nowMs ?? Date.now()
    const taintTags = normalizeTaintTags(input.taintTags)
    const payloadJson = JSON.stringify(input.payload ?? {})
    const row = this.db.prepare(`
      INSERT INTO harness_events (
        run_id, session_id, kind, taint_tags_json, payload_json, artifact_sha256, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      RETURNING seq
    `).get(
      input.runId,
      input.sessionId ?? null,
      input.kind,
      JSON.stringify(taintTags),
      payloadJson,
      input.artifactSha256 ?? null,
      now,
    )
    const seq = Number(row?.seq)
    return this.getEvent(seq)!
  }

  getEvent(seq: number): HarnessEvent | null {
    const row = this.db.prepare('SELECT * FROM harness_events WHERE seq = ?').get(seq)
    return row ? this.mapEvent(row) : null
  }

  listEvents(
    runId: string,
    opts: { sessionId?: string; afterSeq?: number; kind?: string; limit?: number } = {},
  ): HarnessEvent[] {
    const limit = Math.max(1, Math.min(1000, Math.floor(opts.limit ?? 200)))
    const afterSeq = opts.afterSeq ?? 0
    const rows = this.db.prepare(`
      SELECT * FROM harness_events
      WHERE run_id = ?
        AND seq > ?
        AND (? IS NULL OR session_id = ?)
        AND (? IS NULL OR kind = ?)
      ORDER BY seq ASC
      LIMIT ?
    `).all(
      runId,
      afterSeq,
      opts.sessionId ?? null,
      opts.sessionId ?? null,
      opts.kind ?? null,
      opts.kind ?? null,
      limit,
    )
    return rows.map((r) => this.mapEvent(r))
  }

  getLatestEventSeq(runId: string): number {
    const row = this.db.prepare('SELECT MAX(seq) AS max_seq FROM harness_events WHERE run_id = ?').get(runId)
    return row?.max_seq == null ? 0 : Number(row.max_seq)
  }

  private mapEvent(row: Record<string, unknown>): HarnessEvent {
    return {
      seq: Number(row.seq),
      runId: String(row.run_id),
      sessionId: row.session_id == null ? null : String(row.session_id),
      kind: String(row.kind),
      taintTags: parseStringArray(row.taint_tags_json),
      payload: parseJsonSafe(row.payload_json),
      artifactSha256: row.artifact_sha256 == null ? null : String(row.artifact_sha256),
      createdAt: Number(row.created_at),
    }
  }

  // ---- Board Messages ----

  postBoardMessage(input: PostBoardMessageInput): BoardMessage {
    const now = input.nowMs ?? Date.now()
    const msgId = input.msgId?.trim() || `msg_${randomUUID()}`
    const taintTags = normalizeTaintTags(input.taintTags)
    const trustTag: HarnessTrustTag = input.trustTag ?? 'agent_dreamed'
    const topic = input.topic?.trim() || 'general'

    this.db.prepare(`
      INSERT INTO board_messages (
        msg_id, run_id, from_session_id, to_session_id, topic, body,
        trust_tag, taint_tags_json, delivered_at, acked_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
    `).run(
      msgId,
      input.runId,
      input.fromSessionId,
      input.toSessionId ?? null,
      topic,
      input.body,
      trustTag,
      JSON.stringify(taintTags),
      now,
      now,
    )
    return this.getBoardMessage(msgId)!
  }

  getBoardMessage(msgId: string): BoardMessage | null {
    const row = this.db.prepare('SELECT * FROM board_messages WHERE msg_id = ?').get(msgId)
    return row ? this.mapBoardMessage(row) : null
  }

  readBoardMessages(
    runId: string,
    opts: {
      forSessionId?: string
      topic?: string
      sinceMs?: number
      unackedOnly?: boolean
      limit?: number
    } = {},
  ): BoardMessage[] {
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)))
    if (opts.forSessionId) {
      const rows = this.db.prepare(`
        SELECT bm.*, ack.acked_at AS session_acked_at
        FROM board_messages bm
        LEFT JOIN board_message_acks ack
          ON ack.msg_id = bm.msg_id AND ack.session_id = ?
        WHERE bm.run_id = ?
          AND (bm.to_session_id IS NULL OR bm.to_session_id = ?)
          AND (? IS NULL OR bm.topic = ?)
          AND (? IS NULL OR bm.created_at >= ?)
          AND (? = 0 OR (ack.acked_at IS NULL AND (bm.to_session_id IS NULL OR bm.acked_at IS NULL)))
        ORDER BY bm.created_at ASC, bm.msg_id ASC
        LIMIT ?
      `).all(
        opts.forSessionId,
        runId,
        opts.forSessionId,
        opts.topic ?? null,
        opts.topic ?? null,
        opts.sinceMs ?? null,
        opts.sinceMs ?? null,
        opts.unackedOnly ? 1 : 0,
        limit,
      )
      return rows.map((r) => this.mapBoardMessage(r, true))
    }
    const rows = this.db.prepare(`
      SELECT * FROM board_messages
      WHERE run_id = ?
        AND (? IS NULL OR topic = ?)
        AND (? IS NULL OR created_at >= ?)
        AND (? = 0 OR acked_at IS NULL)
      ORDER BY created_at ASC, msg_id ASC
      LIMIT ?
    `).all(
      runId,
      opts.topic ?? null,
      opts.topic ?? null,
      opts.sinceMs ?? null,
      opts.sinceMs ?? null,
      opts.unackedOnly ? 1 : 0,
      limit,
    )
    return rows.map((r) => this.mapBoardMessage(r))
  }

  ackBoardMessage(msgId: string, sessionIdOrNowMs?: string | number, nowMs?: number): BoardMessage | null {
    if (typeof sessionIdOrNowMs === 'string') {
      const sessionId = sessionIdOrNowMs
      const ts = nowMs ?? Date.now()
      const msg = this.getBoardMessage(msgId)
      if (!msg) return null
      this.db.prepare(`
        INSERT OR IGNORE INTO board_message_acks (msg_id, session_id, acked_at)
        VALUES (?, ?, ?)
      `).run(msgId, sessionId, ts)
      if (msg.toSessionId === sessionId) {
        this.db.prepare('UPDATE board_messages SET acked_at = COALESCE(acked_at, ?) WHERE msg_id = ?').run(ts, msgId)
      }
      const row = this.db.prepare(`
        SELECT bm.*, ack.acked_at AS session_acked_at
        FROM board_messages bm
        LEFT JOIN board_message_acks ack
          ON ack.msg_id = bm.msg_id AND ack.session_id = ?
        WHERE bm.msg_id = ?
      `).get(sessionId, msgId)
      return row ? this.mapBoardMessage(row, true) : null
    }
    const ts = sessionIdOrNowMs ?? Date.now()
    this.db.prepare('UPDATE board_messages SET acked_at = COALESCE(acked_at, ?) WHERE msg_id = ?').run(ts, msgId)
    return this.getBoardMessage(msgId)
  }

  listBoardMessageAcks(msgId: string): BoardMessageAck[] {
    const rows = this.db.prepare(`
      SELECT msg_id, session_id, acked_at
      FROM board_message_acks
      WHERE msg_id = ?
      ORDER BY acked_at ASC, session_id ASC
    `).all(msgId)
    return rows.map((r) => ({
      msgId: String(r.msg_id),
      sessionId: String(r.session_id),
      ackedAt: Number(r.acked_at),
    }))
  }

  private mapBoardMessage(row: Record<string, unknown>, sessionScoped = false): BoardMessage {
    let ackedAt: number | null = row.acked_at == null ? null : Number(row.acked_at)
    if (sessionScoped) {
      if (row.session_acked_at != null) {
        ackedAt = Number(row.session_acked_at)
      } else if (row.to_session_id == null) {
        ackedAt = null
      }
    }
    return {
      msgId: String(row.msg_id),
      runId: String(row.run_id),
      fromSessionId: String(row.from_session_id),
      toSessionId: row.to_session_id == null ? null : String(row.to_session_id),
      topic: String(row.topic),
      body: String(row.body),
      trustTag: String(row.trust_tag) as HarnessTrustTag,
      taintTags: parseStringArray(row.taint_tags_json),
      deliveredAt: row.delivered_at == null ? null : Number(row.delivered_at),
      ackedAt,
      createdAt: Number(row.created_at),
    }
  }

  // ---- Shared Tasks (Atomic CAS DAG) ----

  createTask(input: CreateTaskInput): SharedTask {
    const now = input.nowMs ?? Date.now()
    const taskId = input.taskId?.trim() || `task_${randomUUID()}`
    const dependsOn = normalizeTaintTags(input.dependsOn)

    this.db.prepare(`
      INSERT INTO shared_tasks (
        task_id, run_id, title, description, required_role, depends_on_json,
        status, claimed_by_session_id, version, result_summary, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1, NULL, ?, ?)
    `).run(
      taskId,
      input.runId,
      input.title,
      input.description ?? '',
      input.requiredRole ?? null,
      JSON.stringify(dependsOn),
      input.status ?? 'open',
      now,
      now,
    )
    return this.getTask(taskId)!
  }

  getTask(taskId: string): SharedTask | null {
    const row = this.db.prepare('SELECT * FROM shared_tasks WHERE task_id = ?').get(taskId)
    return row ? this.mapTask(row) : null
  }

  listTasks(runId: string, opts: { status?: TaskStatus } = {}): SharedTask[] {
    const rows = this.db.prepare(`
      SELECT * FROM shared_tasks
      WHERE run_id = ?
        AND (? IS NULL OR status = ?)
      ORDER BY created_at ASC, task_id ASC
    `).all(runId, opts.status ?? null, opts.status ?? null)
    return rows.map((r) => this.mapTask(r))
  }

  claimTask(input: {
    taskId: string
    sessionId: string
    expectedVersion?: number
    nowMs?: number
  }): ClaimTaskResult {
    const now = input.nowMs ?? Date.now()
    return this.withSavepoint(() => {
      const current = this.getTask(input.taskId)
      if (!current) {
        return { claimed: false, task: null, reason: 'task_not_found' }
      }
      if (current.status !== 'open') {
        return { claimed: false, task: current, reason: `task_not_open:${current.status}` }
      }
      if (input.expectedVersion !== undefined && current.version !== input.expectedVersion) {
        return { claimed: false, task: current, reason: 'version_conflict' }
      }
      for (const depId of current.dependsOn) {
        const dep = this.getTask(depId)
        if (!dep || dep.status !== 'done') {
          return { claimed: false, task: current, reason: `unmet_dependency:${depId}` }
        }
      }

      const res = this.db.prepare(`
        UPDATE shared_tasks
        SET status = 'claimed',
            claimed_by_session_id = ?,
            version = version + 1,
            updated_at = ?
        WHERE task_id = ?
          AND status = 'open'
          AND version = ?
      `).run(input.sessionId, now, input.taskId, current.version)

      const updated = this.getTask(input.taskId)
      if (Number(res.changes) !== 1) {
        return { claimed: false, task: updated, reason: 'cas_race_lost' }
      }
      return { claimed: true, task: updated }
    })
  }

  updateTask(input: {
    taskId: string
    expectedVersion: number
    status?: TaskStatus
    resultSummary?: string | null
    claimedBySessionId?: string | null
    nowMs?: number
  }): UpdateTaskResult {
    const now = input.nowMs ?? Date.now()
    return this.withSavepoint(() => {
      const current = this.getTask(input.taskId)
      if (!current) {
        return { updated: false, task: null, reason: 'task_not_found' }
      }
      if (current.version !== input.expectedVersion) {
        return { updated: false, task: current, reason: 'version_conflict' }
      }
      const nextStatus = input.status ?? current.status
      const nextSummary = input.resultSummary !== undefined ? input.resultSummary : current.resultSummary
      const nextClaimedBy =
        input.claimedBySessionId !== undefined
          ? input.claimedBySessionId
          : nextStatus === 'open'
            ? null
            : current.claimedBySessionId

      const res = this.db.prepare(`
        UPDATE shared_tasks
        SET status = ?,
            claimed_by_session_id = ?,
            result_summary = ?,
            version = version + 1,
            updated_at = ?
        WHERE task_id = ? AND version = ?
      `).run(nextStatus, nextClaimedBy, nextSummary, now, input.taskId, input.expectedVersion)

      const updated = this.getTask(input.taskId)
      if (Number(res.changes) !== 1) {
        return { updated: false, task: updated, reason: 'cas_race_lost' }
      }
      return { updated: true, task: updated }
    })
  }

  private mapTask(row: Record<string, unknown>): SharedTask {
    return {
      taskId: String(row.task_id),
      runId: String(row.run_id),
      title: String(row.title),
      description: String(row.description),
      requiredRole: row.required_role == null ? null : String(row.required_role),
      dependsOn: parseStringArray(row.depends_on_json),
      status: String(row.status) as TaskStatus,
      claimedBySessionId: row.claimed_by_session_id == null ? null : String(row.claimed_by_session_id),
      version: Number(row.version),
      resultSummary: row.result_summary == null ? null : String(row.result_summary),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  // ---- Durable Transcript, Tool Checkpoints & Request Idempotency (Path A) ----

  appendTranscriptMessage(
    sessionId: string,
    msg: {
      role: 'user' | 'assistant' | 'tool'
      content: string
      toolCalls?: readonly DurableTranscriptToolCall[]
      toolCallId?: string
      toolName?: string
      isError?: boolean
    },
    nowMs = Date.now(),
  ): number {
    return this.withSavepoint(() => {
      const row = this.db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM durable_transcript WHERE session_id = ?')
        .get(sessionId) as { max_seq?: number } | undefined
      const seq = Number(row?.max_seq ?? 0) + 1
      this.db.prepare(`
        INSERT INTO durable_transcript (
          session_id, seq, role, content, tool_calls_json, tool_call_id, tool_name, is_error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        sessionId,
        seq,
        msg.role,
        msg.content,
        msg.toolCalls && msg.toolCalls.length > 0 ? JSON.stringify(msg.toolCalls) : null,
        msg.toolCallId ?? null,
        msg.toolName ?? null,
        msg.isError ? 1 : 0,
        nowMs,
      )
      return seq
    })
  }

  loadTranscript(sessionId: string): DurableTranscriptMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM durable_transcript WHERE session_id = ? ORDER BY seq ASC')
      .all(sessionId)
    return rows.map((r) => {
      let toolCalls: DurableTranscriptToolCall[] | undefined
      if (typeof r.tool_calls_json === 'string' && r.tool_calls_json) {
        const parsed = parseJsonSafe(r.tool_calls_json)
        if (Array.isArray(parsed)) {
          toolCalls = parsed as DurableTranscriptToolCall[]
        }
      }
      return {
        sessionId: String(r.session_id),
        seq: Number(r.seq),
        role: String(r.role) as DurableTranscriptMessage['role'],
        content: String(r.content ?? ''),
        ...(toolCalls ? { toolCalls } : {}),
        ...(typeof r.tool_call_id === 'string' ? { toolCallId: r.tool_call_id } : {}),
        ...(typeof r.tool_name === 'string' ? { toolName: r.tool_name } : {}),
        ...(Number(r.is_error ?? 0) === 1 ? { isError: true } : {}),
        createdAt: Number(r.created_at),
      }
    })
  }

  hasResumableTranscript(sessionId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS found FROM durable_transcript WHERE session_id = ? LIMIT 1')
      .get(sessionId)
    return Boolean(row)
  }

  /**
   * Returns `true` strictly when persisted transcript ends in an unfinished turn
   * (trailing `user` prompt, or trailing `assistant` message with `toolCalls` awaiting results/follow-up LLM turn).
   */
  hasIncompleteTranscript(sessionId: string): boolean {
    const transcript = this.loadTranscript(sessionId)
    if (transcript.length === 0) return false
    let lastUserIdx = -1
    let lastAssistantIdx = -1
    for (let i = 0; i < transcript.length; i += 1) {
      const role = transcript[i]!.role
      if (role === 'user') lastUserIdx = i
      else if (role === 'assistant') lastAssistantIdx = i
    }
    if (lastUserIdx > lastAssistantIdx) return true
    if (lastAssistantIdx >= 0) {
      const calls = transcript[lastAssistantIdx]!.toolCalls ?? []
      return calls.length > 0
    }
    return false
  }

  beginToolCheckpoint(input: {
    sessionId: string
    toolCallId: string
    toolName: string
    argsJson: string
    replayPolicy: ToolReplayPolicy
    nowMs?: number
  }): void {
    const now = input.nowMs ?? Date.now()
    this.db.prepare(`
      INSERT INTO durable_tool_checkpoints (
        session_id, tool_call_id, tool_name, args_json, replay_policy, status,
        result_json, error_message, started_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, NULL)
      ON CONFLICT(session_id, tool_call_id) DO UPDATE SET
        tool_name = excluded.tool_name,
        args_json = excluded.args_json,
        replay_policy = excluded.replay_policy,
        status = 'pending',
        result_json = NULL,
        error_message = NULL,
        started_at = excluded.started_at,
        finished_at = NULL
    `).run(input.sessionId, input.toolCallId, input.toolName, input.argsJson, input.replayPolicy, now)
  }

  completeToolCheckpoint(input: {
    sessionId: string
    toolCallId: string
    status: Exclude<DurableToolStatus, 'pending'>
    resultJson?: string | null
    errorMessage?: string | null
    nowMs?: number
  }): void {
    const now = input.nowMs ?? Date.now()
    this.db.prepare(`
      UPDATE durable_tool_checkpoints
      SET status = ?, result_json = ?, error_message = ?, finished_at = ?
      WHERE session_id = ? AND tool_call_id = ?
    `).run(
      input.status,
      input.resultJson ?? null,
      input.errorMessage ?? null,
      now,
      input.sessionId,
      input.toolCallId,
    )
  }

  getToolCheckpoint(sessionId: string, toolCallId: string): DurableToolCheckpoint | null {
    const row = this.db
      .prepare('SELECT * FROM durable_tool_checkpoints WHERE session_id = ? AND tool_call_id = ?')
      .get(sessionId, toolCallId)
    return row ? this.mapToolCheckpoint(row) : null
  }

  listToolCheckpoints(sessionId: string, status?: DurableToolStatus): DurableToolCheckpoint[] {
    const rows = this.db.prepare(`
      SELECT * FROM durable_tool_checkpoints
      WHERE session_id = ? AND (? IS NULL OR status = ?)
      ORDER BY started_at ASC, tool_call_id ASC
    `).all(sessionId, status ?? null, status ?? null)
    return rows.map((r) => this.mapToolCheckpoint(r))
  }

  private mapToolCheckpoint(r: Record<string, unknown>): DurableToolCheckpoint {
    return {
      sessionId: String(r.session_id),
      toolCallId: String(r.tool_call_id),
      toolName: String(r.tool_name),
      argsJson: String(r.args_json),
      replayPolicy: r.replay_policy === 'safe' ? 'safe' : 'unsafe',
      status: String(r.status) as DurableToolStatus,
      resultJson: r.result_json == null ? null : String(r.result_json),
      errorMessage: r.error_message == null ? null : String(r.error_message),
      startedAt: Number(r.started_at),
      finishedAt: r.finished_at == null ? null : Number(r.finished_at),
    }
  }

  getDurableRequest(owner: string, scope: DurableRequestScope, requestId: string): DurableRequestRecord | null {
    const row = this.db.prepare(`
      SELECT * FROM durable_requests
      WHERE owner = ? AND scope = ? AND request_id = ?
    `).get(owner, scope, requestId)
    return row ? this.mapDurableRequest(row) : null
  }

  upsertDurableRequest(input: {
    owner: string
    scope: DurableRequestScope
    requestId: string
    status: DurableRequestStatus
    bootEpoch?: string | null
    sessionId?: string | null
    runId?: string | null
    responseJson?: string | null
    errorMessage?: string | null
    nowMs?: number
  }): DurableRequestRecord {
    const now = input.nowMs ?? Date.now()
    this.db.prepare(`
      INSERT INTO durable_requests (
        owner, scope, request_id, status, boot_epoch, session_id, run_id, response_json, error_message, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner, scope, request_id) DO UPDATE SET
        status = excluded.status,
        boot_epoch = COALESCE(excluded.boot_epoch, durable_requests.boot_epoch),
        session_id = COALESCE(excluded.session_id, durable_requests.session_id),
        run_id = COALESCE(excluded.run_id, durable_requests.run_id),
        response_json = COALESCE(excluded.response_json, durable_requests.response_json),
        error_message = excluded.error_message,
        updated_at = excluded.updated_at
    `).run(
      input.owner,
      input.scope,
      input.requestId,
      input.status,
      input.bootEpoch ?? null,
      input.sessionId ?? null,
      input.runId ?? null,
      input.responseJson ?? null,
      input.errorMessage ?? null,
      now,
      now,
    )
    return this.getDurableRequest(input.owner, input.scope, input.requestId)!
  }

  private mapDurableRequest(r: Record<string, unknown>): DurableRequestRecord {
    return {
      owner: String(r.owner),
      scope: String(r.scope) as DurableRequestScope,
      requestId: String(r.request_id),
      status: String(r.status) as DurableRequestStatus,
      bootEpoch: r.boot_epoch == null ? null : String(r.boot_epoch),
      sessionId: r.session_id == null ? null : String(r.session_id),
      runId: r.run_id == null ? null : String(r.run_id),
      responseJson: r.response_json == null ? null : String(r.response_json),
      errorMessage: r.error_message == null ? null : String(r.error_message),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }
  }

  // ---- Startup Crash Recovery (I1) ----

  /**
   * Inspects active runs/sessions across daemon restarts:
   * - Same boot_epoch with live PID/PGID stays active.
   * - Prior boot_epoch or exited process with resumable `nativeSessionId` -> `'waiting'`.
   * - Unresumable sessions -> `'stopped'`.
   * - NEVER replays irreversible external side effects.
   */
  recoverOnStartup(opts: StartupRecoveryOptions): StartupRecoveryReport {
    const now = opts.nowMs ?? Date.now()
    const checkPid = opts.isPidAlive ?? isProcessAlive
    const canResume =
      opts.canResumeNativeSession ??
      ((s: HarnessSession) =>
        Boolean(s.nativeSessionId && s.nativeSessionId.trim().length > 0)
        || this.hasResumableTranscript(s.sessionId))

    return this.withSavepoint(() => {
      const activeRuns = this.db
        .prepare("SELECT * FROM runs WHERE state IN ('running','waiting','blocked')")
        .all()
        .map((r) => this.mapRun(r))

      const resumedToWaitingSessionIds: string[] = []
      const stoppedSessionIds: string[] = []
      const liveSessionIds: string[] = []
      let checkedSessions = 0

      for (const run of activeRuns) {
        const sessions = this.listSessions({ runId: run.runId })
        for (const sess of sessions) {
          if (sess.state === 'stopped') continue
          checkedSessions++

          const pidLive =
            sess.bootEpoch === opts.currentBootEpoch &&
            ((sess.pid !== null && checkPid(sess.pid)) || (sess.pgid !== null && checkPid(sess.pgid)))

          if (pidLive) {
            liveSessionIds.push(sess.sessionId)
            continue
          }

          if (canResume(sess)) {
            this.updateSession(
              sess.sessionId,
              {
                state: 'waiting',
                bootEpoch: opts.currentBootEpoch,
                pid: null,
                pgid: null,
                hasLiveExec: false,
                abortIntent: null,
              },
              now,
            )
            this.appendEvent({
              runId: run.runId,
              sessionId: sess.sessionId,
              kind: 'recovery.resumed_waiting',
              taintTags: sess.taintTags,
              payload: {
                previousBootEpoch: sess.bootEpoch,
                currentBootEpoch: opts.currentBootEpoch,
                nativeSessionId: sess.nativeSessionId,
                replayedSideEffects: false,
              },
              nowMs: now,
            })
            resumedToWaitingSessionIds.push(sess.sessionId)
          } else {
            this.updateSession(
              sess.sessionId,
              {
                state: 'stopped',
                pid: null,
                pgid: null,
                hasLiveExec: false,
                abortIntent: null,
                stopRequestedAt: sess.stopRequestedAt ?? now,
                summary: sess.summary ?? 'Recovered on startup as stopped (no resumable native session)',
              },
              now,
            )
            this.appendEvent({
              runId: run.runId,
              sessionId: sess.sessionId,
              kind: 'recovery.stopped',
              taintTags: sess.taintTags,
              payload: {
                previousBootEpoch: sess.bootEpoch,
                currentBootEpoch: opts.currentBootEpoch,
                reason: 'unresumable_after_restart',
                replayedSideEffects: false,
              },
              nowMs: now,
            })
            stoppedSessionIds.push(sess.sessionId)
          }
        }

        const refreshed = this.listSessions({ runId: run.runId })
        const hasLiveOrWaiting = refreshed.some((s) => s.state === 'running' || s.state === 'waiting')
        const hasBlocked = refreshed.some((s) => s.state === 'blocked')
        const nextRunState: HarnessState = hasLiveOrWaiting
          ? 'waiting'
          : hasBlocked
            ? 'blocked'
            : 'stopped'
        this.updateRunState(run.runId, nextRunState, { nowMs: now })
      }

      return {
        checkedRuns: activeRuns.length,
        checkedSessions,
        resumedToWaitingSessionIds,
        stoppedSessionIds,
        liveSessionIds,
        replayedSideEffects: 0,
      }
    })
  }

  // ---- Fork Transcript Cloning ----

  cloneTranscriptForFork(
    sourceSessionId: string,
    targetSessionId: string,
    opts: { upToSeq?: number; nowMs?: number } = {},
  ): { clonedMessages: number; clonedCheckpoints: number } {
    return this.withSavepoint(() => {
      const upToSeq = opts.upToSeq ?? null
      const rows = this.db.prepare(`
        SELECT seq, role, content, tool_calls_json, tool_call_id, tool_name, is_error, created_at
        FROM durable_transcript
        WHERE session_id = ?
          AND (? IS NULL OR seq <= ?)
        ORDER BY seq ASC
      `).all(sourceSessionId, upToSeq, upToSeq)

      const insertMsg = this.db.prepare(`
        INSERT OR REPLACE INTO durable_transcript (
          session_id, seq, role, content, tool_calls_json, tool_call_id, tool_name, is_error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const referencedCallIds = new Set<string>()
      for (const r of rows) {
        insertMsg.run(
          targetSessionId,
          Number(r.seq),
          String(r.role),
          String(r.content ?? ''),
          r.tool_calls_json == null ? null : String(r.tool_calls_json),
          r.tool_call_id == null ? null : String(r.tool_call_id),
          r.tool_name == null ? null : String(r.tool_name),
          Number(r.is_error ?? 0),
          Number(r.created_at),
        )
        if (typeof r.tool_call_id === 'string' && r.tool_call_id) {
          referencedCallIds.add(r.tool_call_id)
        }
        if (typeof r.tool_calls_json === 'string' && r.tool_calls_json) {
          const parsed = parseJsonSafe(r.tool_calls_json)
          if (Array.isArray(parsed)) {
            for (const tc of parsed) {
              if (tc && typeof tc === 'object' && typeof (tc as { callId?: unknown }).callId === 'string') {
                referencedCallIds.add((tc as { callId: string }).callId)
              }
            }
          }
        }
      }

      let clonedCheckpoints = 0
      if (referencedCallIds.size > 0) {
        const ckpts = this.db.prepare(`
          SELECT tool_call_id, tool_name, args_json, replay_policy, status, result_json, error_message, started_at, finished_at
          FROM durable_tool_checkpoints
          WHERE session_id = ?
        `).all(sourceSessionId)
        const insertCkpt = this.db.prepare(`
          INSERT OR REPLACE INTO durable_tool_checkpoints (
            session_id, tool_call_id, tool_name, args_json, replay_policy, status, result_json, error_message, started_at, finished_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        for (const c of ckpts) {
          const callId = String(c.tool_call_id)
          if (!referencedCallIds.has(callId)) continue
          insertCkpt.run(
            targetSessionId,
            callId,
            String(c.tool_name),
            String(c.args_json),
            String(c.replay_policy),
            String(c.status),
            c.result_json == null ? null : String(c.result_json),
            c.error_message == null ? null : String(c.error_message),
            Number(c.started_at),
            c.finished_at == null ? null : Number(c.finished_at),
          )
          clonedCheckpoints += 1
        }
      }

      return { clonedMessages: rows.length, clonedCheckpoints }
    })
  }

  // ---- Scoped Outbound Freeze (stopRun) ----

  freezeRunScopedOutboundIntents(runId: string, reason: string, nowMs = Date.now()): number {
    const hasTable = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'personal_outbound_intents'").get(),
    )
    if (!hasTable) return 0
    const cols = new Set(
      this.db.prepare('PRAGMA table_info(personal_outbound_intents)').all().map((r) => String(r.name)),
    )
    const hasRunIdCol = cols.has('run_id')
    const sourcePattern = `harness:${runId}:%`
    const rows = hasRunIdCol
      ? this.db.prepare(`
          SELECT owner, idempotency_key, data
          FROM personal_outbound_intents
          WHERE (run_id = ? OR source_ref LIKE ?)
            AND state IN ('draft', 'approved')
        `).all(runId, sourcePattern)
      : this.db.prepare(`
          SELECT owner, idempotency_key, data
          FROM personal_outbound_intents
          WHERE source_ref LIKE ?
            AND state IN ('draft', 'approved')
        `).all(sourcePattern)

    if (rows.length === 0) return 0

    return this.withSavepoint(() => {
      const updateStmt = this.db.prepare(`
        UPDATE personal_outbound_intents
        SET state = 'denied',
            resolved_at = COALESCE(resolved_at, ?),
            updated_at = ?,
            data = ?
        WHERE owner = ? AND idempotency_key = ?
      `)
      let count = 0
      for (const r of rows) {
        const owner = String(r.owner)
        const key = String(r.idempotency_key)
        const parsed = parseJsonSafe(r.data)
        const nextData =
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? {
                ...(parsed as Record<string, unknown>),
                state: 'denied',
                resolvedAt: (parsed as { resolvedAt?: unknown }).resolvedAt ?? nowMs,
                updatedAt: nowMs,
                revertedReason: reason,
              }
            : { state: 'denied', resolvedAt: nowMs, updatedAt: nowMs, revertedReason: reason }
        const res = updateStmt.run(nowMs, nowMs, JSON.stringify(nextData), owner, key)
        count += Number(res.changes)
      }
      return count
    })
  }

  // ---- Diff Notes ----

  createDiffNote(input: CreateDiffNoteInput): DiffNote {
    const now = input.nowMs ?? Date.now()
    const noteId = input.noteId?.trim() || `note_${randomUUID()}`
    this.db.prepare(`
      INSERT INTO diff_notes (
        note_id, run_id, session_id, worktree_id, file_path,
        start_line, end_line, body, diff_identity, status, created_at, sent_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)
    `).run(
      noteId,
      input.runId,
      input.sessionId,
      input.worktreeId,
      input.filePath,
      input.startLine,
      input.endLine,
      input.body,
      input.diffIdentity,
      now,
    )
    return this.getDiffNote(noteId)!
  }

  getDiffNote(noteId: string): DiffNote | null {
    const row = this.db.prepare('SELECT * FROM diff_notes WHERE note_id = ?').get(noteId)
    return row ? this.mapDiffNote(row) : null
  }

  listDiffNotes(sessionId: string, opts: { status?: DiffNoteStatus } = {}): DiffNote[] {
    const rows = this.db.prepare(`
      SELECT * FROM diff_notes
      WHERE session_id = ?
        AND (? IS NULL OR status = ?)
      ORDER BY created_at ASC, note_id ASC
    `).all(sessionId, opts.status ?? null, opts.status ?? null)
    return rows.map((r) => this.mapDiffNote(r))
  }

  markDiffNotesSent(noteIds: readonly string[], nowMs = Date.now()): number {
    if (noteIds.length === 0) return 0
    return this.withSavepoint(() => {
      const stmt = this.db.prepare(`
        UPDATE diff_notes
        SET status = 'sent', sent_at = ?
        WHERE note_id = ? AND status = 'pending'
      `)
      let count = 0
      for (const id of noteIds) {
        count += Number(stmt.run(nowMs, id).changes)
      }
      return count
    })
  }

  resolveDiffNote(noteId: string): DiffNote | null {
    this.db.prepare("UPDATE diff_notes SET status = 'resolved' WHERE note_id = ?").run(noteId)
    return this.getDiffNote(noteId)
  }

  private mapDiffNote(row: Record<string, unknown>): DiffNote {
    return {
      noteId: String(row.note_id),
      runId: String(row.run_id),
      sessionId: String(row.session_id),
      worktreeId: String(row.worktree_id),
      filePath: String(row.file_path),
      startLine: Number(row.start_line),
      endLine: Number(row.end_line),
      body: String(row.body),
      diffIdentity: String(row.diff_identity),
      status: String(row.status) as DiffNoteStatus,
      createdAt: Number(row.created_at),
      sentAt: row.sent_at == null ? null : Number(row.sent_at),
    }
  }

  // ---- LCM Summary Nodes & Transcript Slice/Search ----

  insertSummaryNode(input: {
    nodeId?: string
    sessionId: string
    level: number
    parentId?: string | null
    childIds?: readonly string[]
    summaryText: string
    tokenCount: number
    metadata?: Record<string, unknown>
    startSeq: number
    endSeq: number
    nowMs?: number
  }): SummaryNodeRecord {
    const nodeId = input.nodeId?.trim() || `sum_${randomUUID()}`
    const createdAt = input.nowMs ?? Date.now()
    this.db.prepare(`
      INSERT INTO summary_nodes (
        node_id, session_id, level, parent_id, child_ids_json,
        summary_text, token_count, metadata_json, start_seq, end_seq, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      nodeId,
      input.sessionId,
      Math.max(0, Math.floor(input.level)),
      input.parentId ?? null,
      JSON.stringify(input.childIds ?? []),
      input.summaryText,
      Math.max(0, Math.floor(input.tokenCount)),
      JSON.stringify(input.metadata ?? {}),
      Math.max(0, Math.floor(input.startSeq)),
      Math.max(0, Math.floor(input.endSeq)),
      createdAt,
    )
    return this.getSummaryNode(nodeId)!
  }

  getSummaryNode(nodeId: string): SummaryNodeRecord | null {
    const row = this.db.prepare('SELECT * FROM summary_nodes WHERE node_id = ?').get(nodeId)
    return row ? this.mapSummaryNode(row) : null
  }

  listSummaryNodes(
    sessionId: string,
    opts: { level?: number; unparentedOnly?: boolean } = {},
  ): SummaryNodeRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM summary_nodes
      WHERE session_id = ?
        AND (? IS NULL OR level = ?)
        AND (? = 0 OR parent_id IS NULL)
      ORDER BY level ASC, start_seq ASC, created_at ASC, node_id ASC
    `).all(
      sessionId,
      opts.level ?? null,
      opts.level ?? null,
      opts.unparentedOnly ? 1 : 0,
    )
    return rows.map((r) => this.mapSummaryNode(r))
  }

  linkSummaryChildren(childIds: readonly string[], parentId: string): number {
    if (childIds.length === 0) return 0
    return this.withSavepoint(() => {
      const stmt = this.db.prepare('UPDATE summary_nodes SET parent_id = ? WHERE node_id = ?')
      let count = 0
      for (const id of childIds) {
        count += Number(stmt.run(parentId, id).changes)
      }
      return count
    })
  }

  listTranscriptRange(sessionId: string, startSeq: number, endSeq: number): DurableTranscriptMessage[] {
    const rows = this.db.prepare(`
      SELECT * FROM durable_transcript
      WHERE session_id = ? AND seq >= ? AND seq <= ?
      ORDER BY seq ASC
    `).all(sessionId, Math.max(0, Math.floor(startSeq)), Math.max(0, Math.floor(endSeq)))
    return rows.map((r) => {
      let toolCalls: DurableTranscriptToolCall[] | undefined
      if (typeof r.tool_calls_json === 'string' && r.tool_calls_json) {
        const parsed = parseJsonSafe(r.tool_calls_json)
        if (Array.isArray(parsed)) {
          toolCalls = parsed as DurableTranscriptToolCall[]
        }
      }
      return {
        sessionId: String(r.session_id),
        seq: Number(r.seq),
        role: String(r.role) as DurableTranscriptMessage['role'],
        content: String(r.content ?? ''),
        ...(toolCalls ? { toolCalls } : {}),
        ...(typeof r.tool_call_id === 'string' ? { toolCallId: r.tool_call_id } : {}),
        ...(typeof r.tool_name === 'string' ? { toolName: r.tool_name } : {}),
        ...(Number(r.is_error ?? 0) === 1 ? { isError: true } : {}),
        createdAt: Number(r.created_at),
      }
    })
  }

  grepTranscriptAndSummaries(
    sessionId: string,
    query: string,
    opts: { limit?: number } = {},
  ): {
    transcriptMatches: DurableTranscriptMessage[]
    summaryMatches: SummaryNodeRecord[]
  } {
    const q = query.trim().toLowerCase()
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 30)))
    if (!q) {
      return { transcriptMatches: [], summaryMatches: [] }
    }
    const like = `%${q.replace(/[%_\\]/gu, '\\$&')}%`
    const txRows = this.db.prepare(`
      SELECT * FROM durable_transcript
      WHERE session_id = ?
        AND (
          LOWER(content) LIKE ? ESCAPE '\\'
          OR LOWER(COALESCE(tool_name, '')) LIKE ? ESCAPE '\\'
          OR LOWER(COALESCE(tool_calls_json, '')) LIKE ? ESCAPE '\\'
        )
      ORDER BY seq DESC
      LIMIT ?
    `).all(sessionId, like, like, like, limit)
    const sumRows = this.db.prepare(`
      SELECT * FROM summary_nodes
      WHERE session_id = ?
        AND (
          LOWER(summary_text) LIKE ? ESCAPE '\\'
          OR LOWER(metadata_json) LIKE ? ESCAPE '\\'
        )
      ORDER BY level DESC, end_seq DESC
      LIMIT ?
    `).all(sessionId, like, like, limit)
    return {
      transcriptMatches: txRows.map((r) => {
        let toolCalls: DurableTranscriptToolCall[] | undefined
        if (typeof r.tool_calls_json === 'string' && r.tool_calls_json) {
          const parsed = parseJsonSafe(r.tool_calls_json)
          if (Array.isArray(parsed)) toolCalls = parsed as DurableTranscriptToolCall[]
        }
        return {
          sessionId: String(r.session_id),
          seq: Number(r.seq),
          role: String(r.role) as DurableTranscriptMessage['role'],
          content: String(r.content ?? ''),
          ...(toolCalls ? { toolCalls } : {}),
          ...(typeof r.tool_call_id === 'string' ? { toolCallId: r.tool_call_id } : {}),
          ...(typeof r.tool_name === 'string' ? { toolName: r.tool_name } : {}),
          ...(Number(r.is_error ?? 0) === 1 ? { isError: true } : {}),
          createdAt: Number(r.created_at),
        }
      }),
      summaryMatches: sumRows.map((r) => this.mapSummaryNode(r)),
    }
  }

  private mapSummaryNode(row: Record<string, unknown>): SummaryNodeRecord {
    const parsedMeta = parseJsonSafe(row.metadata_json)
    return {
      nodeId: String(row.node_id),
      sessionId: String(row.session_id),
      level: Number(row.level),
      parentId: row.parent_id == null ? null : String(row.parent_id),
      childIds: parseStringArray(row.child_ids_json),
      summaryText: String(row.summary_text),
      tokenCount: Number(row.token_count),
      metadata: parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)
        ? (parsedMeta as Record<string, unknown>)
        : {},
      startSeq: Number(row.start_seq),
      endSeq: Number(row.end_seq),
      createdAt: Number(row.created_at),
    }
  }

  // ---- Durable Wakeup Queue (MailboxRouter) ----

  enqueueWakeup(input: {
    id?: string
    targetSessionId: string
    priority?: number
    sourceSessionId?: string | null
    kind: string
    payload?: Record<string, unknown>
    dedupeKey?: string | null
    nowMs?: number
  }): WakeupQueueItem {
    const id = input.id?.trim() || `wu_${randomUUID()}`
    const createdAt = input.nowMs ?? Date.now()
    this.db.prepare(`
      INSERT INTO wakeup_queue (
        id, target_session_id, priority, source_session_id, kind, payload_json, dedupe_key, created_at, delivered_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(
      id,
      input.targetSessionId,
      Math.floor(input.priority ?? 0),
      input.sourceSessionId ?? null,
      input.kind,
      JSON.stringify(input.payload ?? {}),
      input.dedupeKey ?? null,
      createdAt,
    )
    const row = this.db.prepare('SELECT * FROM wakeup_queue WHERE id = ?').get(id)!
    return this.mapWakeupQueueItem(row)
  }

  listPendingWakeups(targetSessionId?: string, opts: { limit?: number } = {}): WakeupQueueItem[] {
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)))
    const rows = this.db.prepare(`
      SELECT * FROM wakeup_queue
      WHERE delivered_at IS NULL
        AND (? IS NULL OR target_session_id = ?)
      ORDER BY priority DESC, created_at ASC, id ASC
      LIMIT ?
    `).all(targetSessionId ?? null, targetSessionId ?? null, limit)
    return rows.map((r) => this.mapWakeupQueueItem(r))
  }

  markWakeupsDelivered(ids: readonly string[], nowMs = Date.now()): number {
    if (ids.length === 0) return 0
    return this.withSavepoint(() => {
      const stmt = this.db.prepare('UPDATE wakeup_queue SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL')
      let count = 0
      for (const id of ids) {
        count += Number(stmt.run(nowMs, id).changes)
      }
      return count
    })
  }

  private mapWakeupQueueItem(row: Record<string, unknown>): WakeupQueueItem {
    const parsedPayload = parseJsonSafe(row.payload_json)
    return {
      id: String(row.id),
      targetSessionId: String(row.target_session_id),
      priority: Number(row.priority),
      sourceSessionId: row.source_session_id == null ? null : String(row.source_session_id),
      kind: String(row.kind),
      payload: parsedPayload && typeof parsedPayload === 'object' && !Array.isArray(parsedPayload)
        ? (parsedPayload as Record<string, unknown>)
        : {},
      dedupeKey: row.dedupe_key == null ? null : String(row.dedupe_key),
      createdAt: Number(row.created_at),
      deliveredAt: row.delivered_at == null ? null : Number(row.delivered_at),
    }
  }
}
