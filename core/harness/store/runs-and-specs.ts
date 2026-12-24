import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { legacySendModeToken, parseAgentSessionLevel } from '../../policy/autonomy.ts'
import type { SandboxTier } from '../../runtime/adapter.ts'
import { ensureSummaryNodesAndWakeupQueueSchema } from '../../storage/migrations/index.ts'
import { normalizeAgentMemoryScope } from '../agent-spec.ts'
import { isChiefSpec } from '../chief-spec.ts'
import { defaultAssistantDescription, isWritableWorkspacePermission } from '../helper-spec.ts'
import {
  ensureAgentSpecsSchema,
  ensureHarnessV3Schema,
  ensureHarnessV4Schema,
  type AgentEffort,
  type AgentSpec,
  type AgentSpecBudget,
  type AgentSpecEgress,
  type HarnessRun,
  type HarnessState,
  type ProviderCeiling,
  type WorkspaceMode,
} from '../schema.ts'
import { SpecRevisions } from './spec-revisions.ts'
import {
  parseJsonSafe,
  parseStringArray,
  withSavepoint,
  type CreateRunInput,
  type UpsertAgentSpecInput,
} from './types.ts'

export interface HarnessRunWithBudget extends HarnessRun {
  budgetTokensRemaining: number
}

export interface AllocateBudgetSliceResult {
  ok: boolean
  runId: string
  allocatedTokens: number
  budgetTokensRemaining: number
}

export class RunsAndSpecsStore {
  private readonly db: DatabaseSync
  readonly specRevisions: SpecRevisions
  private budgetRemainingColCached?: boolean

  constructor(db: DatabaseSync) {
    this.db = db
    this.specRevisions = new SpecRevisions(db)
  }

  private hasBudgetRemainingCol(): boolean {
    if (this.budgetRemainingColCached !== undefined) return this.budgetRemainingColCached
    const cols = this.db.prepare('PRAGMA table_info(runs)').all() as Array<{ name?: string }>
    this.budgetRemainingColCached = cols.some(c => c.name === 'budget_tokens_remaining')
    return this.budgetRemainingColCached
  }

  ensureV3SchemaIfNeeded(): void {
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

  ensureV4SchemaIfNeeded(): void {
    const hasSpecs = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'agent_specs'").get(),
    )
    const hasSessions = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sessions'").get(),
    )
    if (hasSpecs || hasSessions) {
      ensureHarnessV4Schema(this.db)
      ensureAgentSpecsSchema(this.db)
    }
    ensureSummaryNodesAndWakeupQueueSchema(this.db)
  }

  // ---- Runs ----

  createRun(input: CreateRunInput & { budgetTokensRemaining?: number }): HarnessRunWithBudget {
    const now = input.nowMs ?? Date.now()
    const runId = input.runId?.trim() || `run_${randomUUID()}`
    const state: HarnessState = input.state ?? 'running'
    const maxDepth = input.maxDepth ?? 2
    const maxChildren = input.maxChildren ?? 16
    const budgetTokens = input.budgetTokens ?? 100_000
    const usedTokens = input.usedTokens ?? 0
    const budgetTokensRemaining = Math.max(0, Math.floor(input.budgetTokensRemaining ?? (budgetTokens - usedTokens)))
    const outboxFrozen = input.outboxFrozen ? 1 : 0
    const stoppedAt = state === 'stopped' ? now : null

    if (this.hasBudgetRemainingCol()) {
      this.db.prepare(`
        INSERT INTO runs (
          run_id, owner, title, goal, state, origin_stream, origin_ref,
          max_depth, max_children, outbox_frozen, blocked_reason,
          budget_tokens, used_tokens, budget_tokens_remaining, created_at, updated_at, stopped_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        runId, input.owner, input.title, input.goal ?? '', state,
        input.originStream ?? null, input.originRef ?? null, maxDepth, maxChildren, outboxFrozen,
        input.blockedReason ?? null, budgetTokens, usedTokens, budgetTokensRemaining, now, now, stoppedAt,
      )
    } else {
      this.db.prepare(`
        INSERT INTO runs (
          run_id, owner, title, goal, state, origin_stream, origin_ref,
          max_depth, max_children, outbox_frozen, blocked_reason,
          budget_tokens, used_tokens, created_at, updated_at, stopped_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        runId, input.owner, input.title, input.goal ?? '', state,
        input.originStream ?? null, input.originRef ?? null, maxDepth, maxChildren, outboxFrozen,
        input.blockedReason ?? null, budgetTokens, usedTokens, now, now, stoppedAt,
      )
    }

    return this.getRun(runId)!
  }

  getRun(runId: string): HarnessRunWithBudget | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId)
    return row ? this.mapRun(row) : null
  }

  listRuns(opts: { owner?: string; state?: HarnessState; limit?: number } = {}): HarnessRunWithBudget[] {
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
  ): HarnessRunWithBudget | null {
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

  freezeRunOutbox(runId: string, nowMs = Date.now()): HarnessRunWithBudget | null {
    this.db.prepare(`
      UPDATE runs SET outbox_frozen = 1, updated_at = ? WHERE run_id = ?
    `).run(nowMs, runId)
    return this.getRun(runId)
  }

  addRunTokens(runId: string, deltaTokens: number, nowMs = Date.now()): HarnessRunWithBudget | null {
    const delta = Math.max(0, Math.floor(deltaTokens))
    this.db.prepare(`
      UPDATE runs SET used_tokens = used_tokens + ?, updated_at = ? WHERE run_id = ?
    `).run(delta, nowMs, runId)
    return this.getRun(runId)
  }

  /**
   * Atomic CAS budget slice allocation against `runs.budget_tokens_remaining`.
   * Single UPDATE with WHERE guard prevents concurrent child spawns from oversubscribing.
   */
  allocateBudgetSlice(
    runId: string,
    requestedTokens: number,
    opts: { nowMs?: number; allowOwnerOverride?: boolean } = {},
  ): AllocateBudgetSliceResult {
    const now = opts.nowMs ?? Date.now()
    const requested = Math.max(0, Math.floor(requestedTokens))
    const before = this.getRun(runId)
    if (!before) {
      return { ok: false, runId, allocatedTokens: 0, budgetTokensRemaining: 0 }
    }
    if (requested === 0) {
      return { ok: true, runId, allocatedTokens: 0, budgetTokensRemaining: before.budgetTokensRemaining }
    }
    if (!this.hasBudgetRemainingCol()) {
      if (!opts.allowOwnerOverride && before.budgetTokensRemaining < requested) {
        return { ok: false, runId, allocatedTokens: 0, budgetTokensRemaining: before.budgetTokensRemaining }
      }
      return { ok: true, runId, allocatedTokens: requested, budgetTokensRemaining: Math.max(0, before.budgetTokensRemaining - requested) }
    }
    if (opts.allowOwnerOverride) {
      const clampedAllocated = Math.min(requested, before.budgetTokensRemaining)
      this.db.prepare(`
        UPDATE runs
        SET budget_tokens_remaining = MAX(0, budget_tokens_remaining - ?), updated_at = ?
        WHERE run_id = ?
      `).run(requested, now, runId)
      const after = this.getRun(runId)!
      return { ok: true, runId, allocatedTokens: clampedAllocated, budgetTokensRemaining: after.budgetTokensRemaining }
    }
    const res = this.db.prepare(`
      UPDATE runs
      SET budget_tokens_remaining = budget_tokens_remaining - ?, updated_at = ?
      WHERE run_id = ? AND budget_tokens_remaining >= ?
    `).run(requested, now, runId, requested)
    const after = this.getRun(runId)!
    if (Number(res.changes) === 0) {
      return { ok: false, runId, allocatedTokens: 0, budgetTokensRemaining: after.budgetTokensRemaining }
    }
    return { ok: true, runId, allocatedTokens: requested, budgetTokensRemaining: after.budgetTokensRemaining }
  }

  /** Returns unused child budget tokens back into `runs.budget_tokens_remaining` (capped at `MAX(0, budget_tokens - used_tokens)`). */
  returnUnusedBudget(runId: string, unusedTokens: number, nowMs = Date.now()): HarnessRunWithBudget | null {
    const credit = Math.max(0, Math.floor(unusedTokens))
    if (credit > 0 && this.hasBudgetRemainingCol()) {
      this.db.prepare(`
        UPDATE runs
        SET budget_tokens_remaining = MIN(MAX(0, budget_tokens - used_tokens), budget_tokens_remaining + ?), updated_at = ?
        WHERE run_id = ?
      `).run(credit, nowMs, runId)
    }
    return this.getRun(runId)
  }

  mapRun(row: Record<string, unknown>): HarnessRunWithBudget {
    const budgetTokens = Number(row.budget_tokens)
    const usedTokens = Number(row.used_tokens)
    const budgetTokensRemaining = row.budget_tokens_remaining == null
      ? Math.max(0, budgetTokens - usedTokens)
      : Number(row.budget_tokens_remaining)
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
      budgetTokens,
      usedTokens,
      budgetTokensRemaining,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      stoppedAt: row.stopped_at == null ? null : Number(row.stopped_at),
    }
  }

  // ---- Agent Specs ----

  upsertAgentSpec(input: UpsertAgentSpecInput): AgentSpec {
    return withSavepoint(this.db, () => {
      const spec = this.writeAgentSpec(input)
      this.specRevisions.record(spec)
      return spec
    })
  }

  private writeAgentSpec(input: UpsertAgentSpecInput): AgentSpec {
    const now = input.nowMs ?? Date.now()
    const specId = input.specId?.trim() || `spec_${randomUUID()}`
    const model = input.model ?? ''
    const maxSensitivity = input.maxSensitivity ?? 'normal'
    const systemPrompt = input.systemPrompt ?? ''
    const toolsJson = JSON.stringify(input.tools ?? [])

    const existing = this.getAgentSpec(specId, { includeDeleted: true })
    if (existing && existing.owner !== input.owner) throw new Error('AgentSpec belongs to another owner')
    const rawMetaRow = existing
      ? (this.db.prepare('SELECT description, skills_json FROM agent_specs WHERE spec_id = ?').get(specId) as { description?: string | null; skills_json?: string | null } | undefined)
      : undefined
    const storedRawDescription = rawMetaRow?.description == null ? null : String(rawMetaRow.description)
    const hadConfiguredSkills = existing ? rawMetaRow?.skills_json != null : false
    const createdAt = existing?.createdAt ?? now

    const avatar = input.avatar !== undefined ? input.avatar : (existing?.avatar ?? null)
    const description = input.description !== undefined
      ? (input.description?.trim() ? input.description.trim() : null)
      : storedRawDescription
    // Overrides belong to one program. An unrelated patch preserves them within that program only.
    const sameRuntime = existing?.runtimeId === input.runtimeId
    const command = input.command !== undefined ? input.command : sameRuntime ? existing.command ?? null : null
    const sameLaunch = sameRuntime && (existing.command ?? null) === command
    const argsJson = JSON.stringify(input.args ?? (sameLaunch ? existing.args : undefined) ?? [])
    const workspacePermission = input.workspacePermission ?? existing?.workspacePermission ?? 'ask'
    const isWritablePermission = isWritableWorkspacePermission(workspacePermission)
    const wasWritablePermission = existing ? isWritableWorkspacePermission(existing.workspacePermission) : false
    const effectiveSandboxTier: SandboxTier =
      isWritablePermission && !wasWritablePermission && input.sandboxTier === 'seatbelt_ro'
        ? 'seatbelt_rw'
        : input.sandboxTier
    const workspaceMode = input.workspaceMode
      ?? existing?.workspaceMode
      ?? (isWritablePermission ? 'worktree' : 'inherit')
    const defaultCwd = input.defaultCwd !== undefined ? input.defaultCwd : (existing?.defaultCwd ?? null)
    const memoryScope = normalizeAgentMemoryScope(input.memoryScope ?? existing?.memoryScope, {
      runtimeId: input.runtimeId,
    })
    const autonomy = input.autonomy ?? existing?.autonomy ?? 'ask'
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
    const preserveImplicitChiefSkills = Boolean(
      existing && isChiefSpec(existing) && !hadConfiguredSkills && (!input.skills || input.skills.length === 0),
    )
    const skillsJson = preserveImplicitChiefSkills
      ? null
      : input.skills !== undefined
        ? JSON.stringify(input.skills)
        : (hadConfiguredSkills && existing?.skills ? JSON.stringify(existing.skills) : null)
    const triggersJson =
      input.triggers !== undefined
        ? JSON.stringify(input.triggers)
        : (existing?.triggers ? JSON.stringify(existing.triggers) : null)
    const dailyCheckins =
      input.dailyCheckins !== undefined
        ? (input.dailyCheckins ? 1 : 0)
        : (existing?.dailyCheckins ? 1 : 0)
    const effort: AgentEffort = input.effort ?? existing?.effort ?? 'medium'
    const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : (existing?.enabled === false ? 0 : 1)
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
        daily_checkins, effort, enabled, egress_json, content_sha256, source_path, deleted_at,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        enabled = excluded.enabled,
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
      effectiveSandboxTier,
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
      legacySendModeToken(autonomy),
      budgetJson,
      toolsDenyJson,
      mcpServersJson,
      skillsJson,
      triggersJson,
      dailyCheckins,
      effort,
      enabled,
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

  listAgentSpecs(owner?: string, opts: { includeDeleted?: boolean; includeDisabled?: boolean } = {}): AgentSpec[] {
    const includeDisabled = opts.includeDisabled !== false
    const rows = this.db.prepare(`
      SELECT * FROM agent_specs
      WHERE (? IS NULL OR owner = ?)
        AND (? = 1 OR deleted_at IS NULL)
        AND (? = 1 OR COALESCE(enabled, 1) = 1)
      ORDER BY updated_at DESC, spec_id ASC
    `).all(owner ?? null, owner ?? null, opts.includeDeleted ? 1 : 0, includeDisabled ? 1 : 0)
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
      description: defaultAssistantDescription({
        name: String(row.name),
        role: String(row.role),
        runtimeId: String(row.runtime_id),
        sandboxTier: String(row.sandbox_tier),
        workspacePermission: row.workspace_permission == null ? 'ask' : String(row.workspace_permission),
        description: row.description == null ? null : String(row.description),
      }),
      command: row.command == null ? null : String(row.command),
      args: row.args_json == null ? [] : parseStringArray(row.args_json),
      workspaceMode: (row.workspace_mode == null ? 'inherit' : String(row.workspace_mode)) as WorkspaceMode,
      defaultCwd: row.default_cwd == null ? null : String(row.default_cwd),
      workspacePermission: row.workspace_permission == null ? 'ask' : String(row.workspace_permission),
      memoryScope: row.memory_scope == null ? 'isolated' : String(row.memory_scope),
      autonomy: parseAgentSessionLevel(row.send_mode) ?? 'ask',
      budget: rawBudget && typeof rawBudget === 'object' && !Array.isArray(rawBudget) ? (rawBudget as AgentSpecBudget) : null,
      toolsDeny: row.tools_deny_json == null ? [] : parseStringArray(row.tools_deny_json),
      mcpServers: Array.isArray(rawMcp) ? rawMcp : [],
      skills: row.skills_json == null ? [] : parseStringArray(row.skills_json),
      triggers: Array.isArray(rawTriggers) ? rawTriggers : [],
      dailyCheckins: Number(row.daily_checkins ?? 0) === 1,
      effort: (row.effort == null ? 'medium' : String(row.effort)) as AgentEffort,
      enabled: row.enabled === undefined || row.enabled === null ? true : Number(row.enabled) !== 0,
      egress,
      contentSha256: row.content_sha256 == null ? null : String(row.content_sha256),
      sourcePath: row.source_path == null ? null : String(row.source_path),
      deletedAt: row.deleted_at == null ? null : Number(row.deleted_at),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  hasConfiguredAgentSkills(specId: string): boolean {
    const row = this.db.prepare('SELECT skills_json FROM agent_specs WHERE spec_id = ?').get(specId) as { skills_json?: unknown } | undefined
    return row?.skills_json != null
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

    return withSavepoint(this.db, () => {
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
}
