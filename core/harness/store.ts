import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { SendMode } from '../domain.ts'
import { isProcessAlive, type RuntimeSensitivity, type SandboxTier } from '../runtime/adapter.ts'
import {
  type AgentSpec,
  type BoardMessage,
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
  type SharedTask,
  type TaskStatus,
  type WorkspaceMode,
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
  runtimeId: string
  model?: string
  providerCeiling?: ProviderCeiling
  role: string
  workspaceMode?: WorkspaceMode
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
  state?: HarnessState
  blockedReason?: string | null
  summary?: string | null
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

    const existing = this.getAgentSpec(specId)
    const createdAt = existing?.createdAt ?? now

    this.db.prepare(`
      INSERT INTO agent_specs (
        spec_id, owner, name, role, runtime_id, model, sandbox_tier,
        max_sensitivity, system_prompt, tools_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(spec_id) DO UPDATE SET
        name = excluded.name,
        role = excluded.role,
        runtime_id = excluded.runtime_id,
        model = excluded.model,
        sandbox_tier = excluded.sandbox_tier,
        max_sensitivity = excluded.max_sensitivity,
        system_prompt = excluded.system_prompt,
        tools_json = excluded.tools_json,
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
      createdAt,
      now,
    )
    return this.getAgentSpec(specId)!
  }

  getAgentSpec(specId: string): AgentSpec | null {
    const row = this.db.prepare('SELECT * FROM agent_specs WHERE spec_id = ?').get(specId)
    return row ? this.mapAgentSpec(row) : null
  }

  listAgentSpecs(owner?: string): AgentSpec[] {
    const rows = this.db.prepare(`
      SELECT * FROM agent_specs
      WHERE (? IS NULL OR owner = ?)
      ORDER BY updated_at DESC, spec_id ASC
    `).all(owner ?? null, owner ?? null)
    return rows.map((r) => this.mapAgentSpec(r))
  }

  deleteAgentSpec(specId: string): boolean {
    const res = this.db.prepare('DELETE FROM agent_specs WHERE spec_id = ?').run(specId)
    return Number(res.changes) > 0
  }

  private mapAgentSpec(row: Record<string, unknown>): AgentSpec {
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

    this.db.prepare(`
      INSERT INTO sessions (
        session_id, run_id, parent_session_id, depth, agent_spec_id,
        runtime_id, model, provider_ceiling, role, workspace_mode, cwd, worktree_path,
        sandbox_tier, native_session_id, boot_epoch, pid, pgid,
        taint_tags_json, max_sensitivity, send_mode, budget_tokens, used_tokens,
        state, blocked_reason, stop_requested_at, exit_code, summary, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      sessionId,
      input.runId,
      input.parentSessionId ?? null,
      input.depth ?? 0,
      input.agentSpecId ?? null,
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
      state,
      input.blockedReason ?? null,
      state === 'stopped' ? now : null,
      null,
      input.summary ?? null,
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
      WHERE state IN ('running', 'waiting')
    `).get()
    return Number(row?.count ?? 0)
  }

  updateSession(
    sessionId: string,
    patch: Partial<{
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
      state: HarnessState
      blockedReason: string | null
      stopRequestedAt: number | null
      exitCode: number | null
      summary: string | null
      worktreePath: string | null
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
        state = ?,
        blocked_reason = ?,
        stop_requested_at = ?,
        exit_code = ?,
        summary = ?,
        worktree_path = ?,
        updated_at = ?
      WHERE session_id = ?
    `).run(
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
      nextState,
      patch.blockedReason !== undefined ? patch.blockedReason : current.blockedReason,
      nextStopRequested,
      patch.exitCode !== undefined ? patch.exitCode : current.exitCode,
      patch.summary !== undefined ? patch.summary : current.summary,
      patch.worktreePath !== undefined ? patch.worktreePath : current.worktreePath,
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

  private mapSession(row: Record<string, unknown>): HarnessSession {
    return {
      sessionId: String(row.session_id),
      runId: String(row.run_id),
      parentSessionId: row.parent_session_id == null ? null : String(row.parent_session_id),
      depth: Number(row.depth),
      agentSpecId: row.agent_spec_id == null ? null : String(row.agent_spec_id),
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
      state: String(row.state) as HarnessState,
      blockedReason: row.blocked_reason == null ? null : String(row.blocked_reason),
      stopRequestedAt: row.stop_requested_at == null ? null : Number(row.stop_requested_at),
      exitCode: row.exit_code == null ? null : Number(row.exit_code),
      summary: row.summary == null ? null : String(row.summary),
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
    const rows = this.db.prepare(`
      SELECT * FROM board_messages
      WHERE run_id = ?
        AND (? IS NULL OR to_session_id IS NULL OR to_session_id = ?)
        AND (? IS NULL OR topic = ?)
        AND (? IS NULL OR created_at >= ?)
        AND (? = 0 OR acked_at IS NULL)
      ORDER BY created_at ASC, msg_id ASC
      LIMIT ?
    `).all(
      runId,
      opts.forSessionId ?? null,
      opts.forSessionId ?? null,
      opts.topic ?? null,
      opts.topic ?? null,
      opts.sinceMs ?? null,
      opts.sinceMs ?? null,
      opts.unackedOnly ? 1 : 0,
      limit,
    )
    return rows.map((r) => this.mapBoardMessage(r))
  }

  ackBoardMessage(msgId: string, nowMs = Date.now()): BoardMessage | null {
    this.db.prepare('UPDATE board_messages SET acked_at = COALESCE(acked_at, ?) WHERE msg_id = ?').run(nowMs, msgId)
    return this.getBoardMessage(msgId)
  }

  private mapBoardMessage(row: Record<string, unknown>): BoardMessage {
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
      ackedAt: row.acked_at == null ? null : Number(row.acked_at),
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
      ((s: HarnessSession) => Boolean(s.nativeSessionId && s.nativeSessionId.trim().length > 0))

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
}
