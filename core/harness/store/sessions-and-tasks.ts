import { migratedWorktreePath } from '../../workspace/worktree-migration.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ApiVerificationReceipt } from '../../api/schemas.ts'
import { legacySendModeToken, parseAgentSessionLevel } from '../../policy/autonomy.ts'
import type { RuntimeSensitivity, SandboxTier } from '../../runtime/adapter.ts'
import {
  mergeTaintTags,
  normalizeTaintTags,
  resolveProviderSensitivityCeiling,
  sensitivityFromTaintTags,
  type AbortIntent,
  type DiffNote,
  type DiffNoteStatus,
  type ForkMode,
  type HarnessRun,
  type HarnessSession,
  type HarnessState,
  type ProviderCeiling,
  type SessionKind,
  type SharedTask,
  type TaskStatus,
  type WorkspaceMode,
} from '../schema.ts'
import {
  parseJsonSafe,
  parseStringArray,
  withSavepoint,
  type ClaimTaskResult,
  type CreateDiffNoteInput,
  type CreateSessionInput,
  type CreateTaskInput,
} from './types.ts'

export const DEFAULT_SESSION_BUDGET_TOKENS = 200_000

export interface SharedTaskWithVerification extends SharedTask {
  requiresVerification: boolean
  verificationReceipt: ApiVerificationReceipt | null
}

export function isReceiptIndependentAndPassing(task: SharedTaskWithVerification): boolean {
  const rec = task.verificationReceipt
  if (!rec || rec.passed !== true) return false
  if (typeof rec.verifierSessionId !== 'string' || !rec.verifierSessionId.trim()) return false
  if (typeof rec.groundingScore === 'number' && rec.groundingScore < 0.5) return false
  const claimedBy = task.claimedBySessionId?.trim() || ''
  if (!claimedBy || rec.verifierSessionId.trim() === claimedBy) return false
  return true
}

export function isTaskDependencySatisfied(task: SharedTaskWithVerification): boolean {
  return task.status === 'done' && (!task.requiresVerification || isReceiptIndependentAndPassing(task))
}

export interface UpdateTaskWithVerificationResult {
  updated: boolean
  task: SharedTaskWithVerification | null
  reason?: string
  errorCode?: 'verification_required' | 'verification_failed_ungrounded'
}

import type { ScenarioPackRegistry } from '../../pack-ports.ts'

export class SessionsAndTasksStore {
  private readonly packRegistry?: ScenarioPackRegistry
  private readonly db: DatabaseSync
  private readonly addRunTokens: (
    runId: string,
    deltaTokens: number,
    nowMs?: number,
    sessionId?: string,
  ) => HarnessRun | null
  private taskVerificationColsCached?: boolean

  constructor(
    db: DatabaseSync,
    addRunTokens: (
      runId: string,
      deltaTokens: number,
      nowMs?: number,
      sessionId?: string,
    ) => HarnessRun | null,
    packRegistry?: ScenarioPackRegistry,
  ) {
    this.packRegistry = packRegistry
    this.db = db
    this.addRunTokens = addRunTokens
  }

  private hasTaskVerificationCols(): boolean {
    if (this.taskVerificationColsCached !== undefined) return this.taskVerificationColsCached
    const cols = this.db.prepare('PRAGMA table_info(shared_tasks)').all() as Array<{ name?: string }>
    const names = new Set(cols.map(c => String(c.name)))
    this.taskVerificationColsCached = names.has('requires_verification') && names.has('verification_receipt_json')
    return this.taskVerificationColsCached
  }

  // ---- Sessions ----

  createSession(input: CreateSessionInput): HarnessSession {
    const now = input.nowMs ?? Date.now()
    const sessionId = input.sessionId?.trim() || `sess_${randomUUID()}`
    if (input.parentSessionId && this.getSession(input.parentSessionId)?.runId !== input.runId) {
      throw new Error('Parent session must belong to this run')
    }
    const model = input.model ?? ''
    const providerCeiling =
      input.providerCeiling ?? resolveProviderSensitivityCeiling(model, input.runtimeId, undefined, this.packRegistry?.allFirstPartyModelPrefixes())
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
      legacySendModeToken(input.autonomy ?? 'ask'),
      input.budgetTokens ?? DEFAULT_SESSION_BUDGET_TOKENS,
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
    return withSavepoint(this.db, () => {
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
    return withSavepoint(this.db, () => {
      const current = this.getSession(sessionId)
      if (!current) return null
      const delta = Math.max(0, Math.floor(deltaTokens))
      this.db.prepare(`
        UPDATE sessions SET used_tokens = used_tokens + ?, updated_at = ? WHERE session_id = ?
      `).run(delta, nowMs, sessionId)
      this.addRunTokens(current.runId, delta, nowMs, sessionId)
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
    return withSavepoint(this.db, () => {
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
        this.addRunTokens(current.runId, totalDelta, nowMs, sessionId)
      }
      return this.getSession(sessionId)
    })
  }

  private mapSession(row: Record<string, unknown>): HarnessSession & { allocatedBudgetTokens: number } {
    const allocatedBudgetTokens = Number(row.budget_tokens)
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
      cwd: migratedWorktreePath(String(row.cwd)),
      worktreePath: row.worktree_path == null ? null : migratedWorktreePath(String(row.worktree_path)),
      sandboxTier: String(row.sandbox_tier) as SandboxTier,
      nativeSessionId: row.native_session_id == null ? null : String(row.native_session_id),
      bootEpoch: String(row.boot_epoch),
      pid: row.pid == null ? null : Number(row.pid),
      pgid: row.pgid == null ? null : Number(row.pgid),
      taintTags: parseStringArray(row.taint_tags_json),
      maxSensitivity: String(row.max_sensitivity) as ProviderCeiling,
      autonomy: parseAgentSessionLevel(row.send_mode) ?? 'ask',
      budgetTokens: allocatedBudgetTokens,
      allocatedBudgetTokens,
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

  // ---- Shared Tasks (Atomic CAS DAG) ----

  createTask(input: CreateTaskInput): SharedTaskWithVerification {
    return this.createTasks([input])[0]!
  }

  createTasks(inputs: readonly CreateTaskInput[]): SharedTaskWithVerification[] {
    return withSavepoint(this.db, () => {
      const tasks = inputs.map(input => this.insertTask(input))
      const checked = new Set<string>()
      for (const task of tasks) this.checkDependencies(task, checked)
      return tasks
    })
  }

  private checkDependencies(task: SharedTask, checked: Set<string>): void {
    const visiting = new Set<string>()
    const visit = (node: SharedTask) => {
      if (checked.has(node.taskId)) return
      if (visiting.has(node.taskId)) throw new Error('Task dependency cycle')
      visiting.add(node.taskId)
      for (const id of node.dependsOn) {
        const dependency = this.getTask(id)
        if (dependency?.runId !== task.runId) throw new Error('Dependency task must belong to this run')
        visit(dependency)
      }
      visiting.delete(node.taskId)
      checked.add(node.taskId)
    }
    visit(task)
  }

  private insertTask(input: CreateTaskInput): SharedTaskWithVerification {
    const now = input.nowMs ?? Date.now()
    const taskId = input.taskId?.trim() || `task_${randomUUID()}`
    const dependsOn = [...new Set(input.dependsOn?.map(id => id.trim()))].sort()
    if (dependsOn.includes('')) throw new Error('Dependency task id is required')
    if (input.verificationReceipt && this.getSession(input.verificationReceipt.verifierSessionId)?.runId !== input.runId) {
      throw new Error('Verifier must belong to this run')
    }
    const reqVerif = input.requiresVerification ? 1 : 0
    const receiptJson = input.verificationReceipt ? JSON.stringify(input.verificationReceipt) : null

    if (this.hasTaskVerificationCols()) {
      this.db.prepare(`
        INSERT INTO shared_tasks (
          task_id, run_id, title, description, required_role, depends_on_json,
          status, claimed_by_session_id, version, result_summary,
          requires_verification, verification_receipt_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1, NULL, ?, ?, ?, ?)
      `).run(
        taskId, input.runId, input.title, input.description ?? '', input.requiredRole ?? null,
        JSON.stringify(dependsOn), input.status ?? 'open', reqVerif, receiptJson, now, now,
      )
    } else {
      this.db.prepare(`
        INSERT INTO shared_tasks (
          task_id, run_id, title, description, required_role, depends_on_json,
          status, claimed_by_session_id, version, result_summary, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1, NULL, ?, ?)
      `).run(
        taskId, input.runId, input.title, input.description ?? '', input.requiredRole ?? null,
        JSON.stringify(dependsOn), input.status ?? 'open', now, now,
      )
    }
    return this.getTask(taskId)!
  }

  getTask(taskId: string): SharedTaskWithVerification | null {
    const row = this.db.prepare('SELECT * FROM shared_tasks WHERE task_id = ?').get(taskId)
    return row ? this.mapTask(row) : null
  }

  listTasks(runId: string, opts: { status?: TaskStatus } = {}): SharedTaskWithVerification[] {
    const rows = this.db.prepare(`
      SELECT * FROM shared_tasks
      WHERE run_id = ?
        AND (? IS NULL OR status = ?)
      ORDER BY created_at ASC, task_id ASC
    `).all(runId, opts.status ?? null, opts.status ?? null)
    return rows.map((r) => this.mapTask(r))
  }

  private activeDispatchSessionId(taskId: string): string | null {
    const row = this.db.prepare(`SELECT session_id FROM harness_dispatches
      WHERE task_id = ? AND settled_at IS NULL`).get(taskId)
    return row ? String(row.session_id) : null
  }

  private dispatchBlocker(task: SharedTask, sessionId: string | null): string | null {
    if (sessionId) {
      const target = this.db.prepare(`
        SELECT s.state, r.state AS run_state FROM sessions s JOIN runs r ON r.run_id = s.run_id
        WHERE s.run_id = ? AND s.session_id = ?
      `).get(task.runId, sessionId)
      if (!target || target.run_state === 'stopped' || target.state === 'stopped') return 'inactive_session'
      if (this.db.prepare(`SELECT 1 FROM harness_decision_gates
        WHERE run_id = ? AND session_id = ? AND status = 'pending'`).get(task.runId, sessionId)) {
        return 'pending_approval'
      }
      if (target.state === 'blocked') return 'blocked_session'
    }
    const assigned = this.activeDispatchSessionId(task.taskId)
    if (assigned !== null && assigned !== sessionId) return 'dispatch_session_mismatch'
    for (const id of task.dependsOn) {
      const dep = this.getTask(id)
      if (dep?.runId !== task.runId || !isTaskDependencySatisfied(dep)) return `unmet_dependency:${id}`
    }
    return null
  }

  claimTask(input: {
    runId?: string
    taskId: string
    sessionId: string
    expectedVersion?: number
    nowMs?: number
  }): ClaimTaskResult {
    const now = input.nowMs ?? Date.now()
    return withSavepoint(this.db, () => {
      const current = this.getTask(input.taskId)
      if (!current || (input.runId !== undefined && input.runId !== current.runId)
        || this.getSession(input.sessionId)?.runId !== current.runId) {
        return { claimed: false, task: null, reason: 'task_not_found' }
      }
      if (current.status !== 'open') {
        return { claimed: false, task: current, reason: `task_not_open:${current.status}` }
      }
      if (input.expectedVersion !== undefined && current.version !== input.expectedVersion) {
        return { claimed: false, task: current, reason: 'version_conflict' }
      }
      const blocker = this.dispatchBlocker(current, input.sessionId)
      if (blocker) return { claimed: false, task: current, reason: blocker }

      const res = this.db.prepare(`
        UPDATE shared_tasks
        SET status = 'claimed',
            claimed_by_session_id = ?,
            ${this.hasTaskVerificationCols() ? 'verification_receipt_json = NULL,' : ''}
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
    runId?: string
    sessionId?: string
    taskId: string
    expectedVersion: number
    status?: TaskStatus
    resultSummary?: string | null
    claimedBySessionId?: string | null
    requiresVerification?: boolean
    verificationReceipt?: ApiVerificationReceipt | null
    nowMs?: number
  }): UpdateTaskWithVerificationResult {
    const now = input.nowMs ?? Date.now()
    return withSavepoint(this.db, () => {
      const current = this.getTask(input.taskId)
      if (!current || (input.runId !== undefined && current.runId !== input.runId)
        || (input.sessionId !== undefined && this.getSession(input.sessionId)?.runId !== current.runId)) {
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
      if (nextClaimedBy !== null && this.getSession(nextClaimedBy)?.runId !== current.runId) {
        return { updated: false, task: current, reason: 'invalid_assignee' }
      }
      if (input.verificationReceipt && this.getSession(input.verificationReceipt.verifierSessionId)?.runId !== current.runId) {
        return { updated: false, task: current, reason: 'invalid_verifier' }
      }
      const assigned = current.claimedBySessionId ?? this.activeDispatchSessionId(current.taskId)
      if (input.sessionId !== undefined && assigned !== null && input.sessionId !== assigned
        && !(current.status === 'ready_for_verification' && input.verificationReceipt?.verifierSessionId === input.sessionId)) {
        return { updated: false, task: current, reason: 'dispatch_session_mismatch' }
      }
      if (nextStatus === 'claimed' || nextStatus === 'ready_for_verification' || nextStatus === 'done') {
        if (!nextClaimedBy && nextStatus !== 'done') return { updated: false, task: current, reason: 'missing_assignee' }
        if (current.status === 'open' && input.sessionId && nextClaimedBy && input.sessionId !== nextClaimedBy) {
          return { updated: false, task: current, reason: 'dispatch_session_mismatch' }
        }
        const blocker = this.dispatchBlocker(current, nextClaimedBy)
        if (blocker) return { updated: false, task: current, reason: blocker }
      }
      const nextReqVerif = input.requiresVerification !== undefined ? input.requiresVerification : current.requiresVerification
      const newAttempt = nextStatus === 'claimed' && current.status !== 'claimed' && current.status !== 'ready_for_verification'
      const nextReceipt = nextStatus === 'open' || newAttempt
        ? null
        : input.verificationReceipt !== undefined ? input.verificationReceipt : current.verificationReceipt
      const nextReceiptJson = nextReceipt ? JSON.stringify(nextReceipt) : null

      const res = this.hasTaskVerificationCols()
        ? this.db.prepare(`
            UPDATE shared_tasks
            SET status = ?,
                claimed_by_session_id = ?,
                result_summary = ?,
                requires_verification = ?,
                verification_receipt_json = ?,
                version = version + 1,
                updated_at = ?
            WHERE task_id = ? AND version = ?
          `).run(nextStatus, nextClaimedBy, nextSummary, nextReqVerif ? 1 : 0, nextReceiptJson, now, input.taskId, input.expectedVersion)
        : this.db.prepare(`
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

  private mapTask(row: Record<string, unknown>): SharedTaskWithVerification {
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
      requiresVerification: Number(row.requires_verification ?? 0) === 1,
      verificationReceipt: (row.verification_receipt_json ? parseJsonSafe(row.verification_receipt_json) : null) as ApiVerificationReceipt | null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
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
    return withSavepoint(this.db, () => {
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
}
