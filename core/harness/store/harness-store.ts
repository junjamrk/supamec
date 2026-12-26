import type { ScenarioPackRegistry } from '../../pack-ports.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { LcmForkAnchorPayload } from '../lcm-fork.ts'
import { isProcessAlive } from '../../runtime/adapter.ts'
import type {
  AgentSpec, BoardMessage, DiffNote, DiffNoteStatus,
  DurableRequestRecord, DurableRequestScope, DurableRequestStatus, DurableToolCheckpoint, DurableToolStatus,
  DurableTranscriptMessage, TranscriptAppend, HarnessEvent, HarnessRun, HarnessSession,
  HarnessState, SharedTask, TaskStatus, ToolReplayPolicy,
} from '../schema.ts'
import { revokeToken } from '../../security/session-token.ts'
import { ensureOrchestrationSchema } from '../../storage/migrations/066-orchestration.ts'
import { WorkspaceCheckpoints } from './workspace-checkpoints.ts'
import { HarnessApprovalStore, isMcpApproval } from './approvals.ts'
import { OrchestrationStore } from './orchestration.ts'
import { type SpecRevisions, specDefinition } from './spec-revisions.ts'
import { BoardAndWakeupsStore } from './board-and-wakeups.ts'
import { RunsAndSpecsStore, type AllocateBudgetSliceResult, type HarnessRunWithBudget } from './runs-and-specs.ts'
import { DiffNoteStore } from './diff-notes.ts'
import { SessionsAndTasksStore, type SharedTaskWithVerification, type UpdateTaskWithVerificationResult } from './sessions-and-tasks.ts'
import { TranscriptsAndEventsStore } from './transcripts-and-events.ts'
import {
  withSavepoint,
  type AppendEventInput,
  type ClaimTaskResult,
  type CreateDiffNoteInput,
  type CreateRunInput,
  type CreateSessionInput,
  type CreateTaskInput,
  type PostBoardMessageInput,
  type StartupRecoveryOptions,
  type StartupRecoveryReport,
  type SummaryNodeRecord,
  type UpsertAgentSpecInput,
  type WakeupQueueItem,
} from './types.ts'

export class HarnessStore {
  readonly packRegistry?: ScenarioPackRegistry
  readonly forkAnchors = new Map<string, LcmForkAnchorPayload>()
  private readonly db: DatabaseSync
  readonly specRevisions: SpecRevisions
  readonly approvals: HarnessApprovalStore
  readonly workspaceCheckpoints: WorkspaceCheckpoints
  readonly orchestration: OrchestrationStore
  private readonly runsAndSpecs: RunsAndSpecsStore
  private readonly diffNotes: DiffNoteStore
  private readonly sessionsAndTasks: SessionsAndTasksStore
  private readonly slicedSessionSet = new Set<string>()
  private readonly returnedBudgetBySession = new Map<string, number>()
  private readonly transcriptsAndEvents: TranscriptsAndEventsStore
  private readonly boardAndWakeups: BoardAndWakeupsStore

  constructor(db: DatabaseSync, packRegistry?: ScenarioPackRegistry) {
    this.packRegistry = packRegistry
    this.db = db
    this.runsAndSpecs = new RunsAndSpecsStore(db)
    this.diffNotes = new DiffNoteStore(db)
    this.sessionsAndTasks = new SessionsAndTasksStore(db, (runId, delta, nowMs, sessionId) => {
      const updated = this.runsAndSpecs.addRunTokens(runId, delta, nowMs)
      if (delta > 0 && sessionId && this.getSessionBudgetSliceSource(sessionId) === 'none') {
        this.runsAndSpecs.allocateBudgetSlice(runId, delta, { nowMs, allowOwnerOverride: true })
        return this.runsAndSpecs.getRun(runId)
      }
      return updated
    }, packRegistry)
    this.transcriptsAndEvents = new TranscriptsAndEventsStore(db)
    this.boardAndWakeups = new BoardAndWakeupsStore(db)
    this.runsAndSpecs.ensureV3SchemaIfNeeded()
    this.runsAndSpecs.ensureV4SchemaIfNeeded()
    this.specRevisions = this.runsAndSpecs.specRevisions
    this.approvals = new HarnessApprovalStore(db)
    this.workspaceCheckpoints = new WorkspaceCheckpoints(db)
    this.orchestration = new OrchestrationStore(db)
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sessions' AND type='table'").get()) {
      this.runInTransaction(() => {
        if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='harness_dispatches'").get()) {
          ensureOrchestrationSchema(db)
        }
        for (const spec of this.runsAndSpecs.listAgentSpecs(undefined, { includeDeleted: true })) this.specRevisions.record(spec)
        const unpinned = db.prepare(`SELECT s.session_id,s.agent_spec_id FROM sessions s
          JOIN agent_specs a ON a.spec_id=s.agent_spec_id JOIN runs r ON r.run_id=s.run_id AND a.owner=r.owner
          LEFT JOIN session_spec_pins p ON p.session_id=s.session_id WHERE p.session_id IS NULL`).all()
        for (const row of unpinned) {
          const spec = this.getAgentSpec(String(row.agent_spec_id), { includeDeleted: true })
          if (spec) this.specRevisions.pin(String(row.session_id), spec, true)
        }
      })
    }
  }

  revokeSessionToken({ ttlSeconds, ...token }: { jti: string; sessionId: string; runId: string; ttlSeconds: number }): void {
    revokeToken(this.db, { ...token, expiresAt: Math.ceil(Date.now() / 1000) + ttlSeconds })
  }

  runInTransaction<T>(work: () => T): T {
    return withSavepoint(this.db, work)
  }

  createRun(input: CreateRunInput & { budgetTokensRemaining?: number }): HarnessRunWithBudget {
    return this.runsAndSpecs.createRun(input)
  }

  getRun(runId: string): HarnessRunWithBudget | null {
    return this.runsAndSpecs.getRun(runId)
  }

  listRuns(opts: { owner?: string; state?: HarnessState; limit?: number } = {}): HarnessRunWithBudget[] {
    return this.runsAndSpecs.listRuns(opts)
  }

  updateRunState(
    runId: string,
    state: HarnessState,
    opts: { blockedReason?: string | null; outboxFrozen?: boolean; nowMs?: number } = {},
  ): HarnessRunWithBudget | null {
    return this.runsAndSpecs.updateRunState(runId, state, opts)
  }

  freezeRunOutbox(runId: string, nowMs = Date.now()): HarnessRunWithBudget | null {
    return this.runsAndSpecs.freezeRunOutbox(runId, nowMs)
  }

  addRunTokens(runId: string, deltaTokens: number, nowMs = Date.now()): HarnessRunWithBudget | null {
    return this.runsAndSpecs.addRunTokens(runId, deltaTokens, nowMs)
  }

  allocateBudgetSlice(
    runId: string,
    requestedTokens: number,
    opts: { nowMs?: number; allowOwnerOverride?: boolean } = {},
  ): AllocateBudgetSliceResult {
    return this.runsAndSpecs.allocateBudgetSlice(runId, requestedTokens, opts)
  }

  returnUnusedBudget(runId: string, unusedTokens: number, nowMs = Date.now()): HarnessRunWithBudget | null {
    return this.runsAndSpecs.returnUnusedBudget(runId, unusedTokens, nowMs)
  }

  markSessionBudgetSliced(
    sessionId: string,
    nowMs = Date.now(),
    sliceSource: 'run' | 'parent' = 'run',
  ): void {
    this.slicedSessionSet.add(sessionId)
    const sess = this.getSession(sessionId)
    if (!sess) return
    const exists = this.db.prepare(`
      SELECT 1 FROM harness_events
      WHERE run_id = ? AND session_id = ? AND kind = 'budget.sliced'
      LIMIT 1
    `).get(sess.runId, sessionId)
    if (!exists) {
      this.transcriptsAndEvents.appendEvent({
        runId: sess.runId,
        sessionId,
        kind: 'budget.sliced',
        payload: { budgetTokens: sess.budgetTokens, sliceSource },
        nowMs,
      })
    }
  }

  getSessionBudgetSliceSource(sessionId: string, visited = new Set<string>()): 'none' | 'run' | 'parent' {
    if (visited.has(sessionId)) return 'none'
    visited.add(sessionId)
    const sess = this.getSession(sessionId)
    if (!sess) return 'none'
    const row = this.db.prepare(`
      SELECT payload_json FROM harness_events
      WHERE run_id = ? AND session_id = ? AND kind = 'budget.sliced'
      ORDER BY seq DESC
      LIMIT 1
    `).get(sess.runId, sessionId) as { payload_json?: string } | undefined
    if (row?.payload_json) {
      this.slicedSessionSet.add(sessionId)
      try {
        const parsed = JSON.parse(row.payload_json) as { sliceSource?: unknown }
        if (parsed.sliceSource === 'run' || parsed.sliceSource === 'parent') {
          return parsed.sliceSource
        }
      } catch {
        // fall through to parent lineage inference
      }
      if (sess.parentSessionId === null) return 'run'
      return this.getSessionBudgetSliceSource(sess.parentSessionId, visited) !== 'none' ? 'parent' : 'run'
    }
    if (this.slicedSessionSet.has(sessionId)) {
      if (sess.parentSessionId === null) return 'run'
      return this.getSessionBudgetSliceSource(sess.parentSessionId, visited) !== 'none' ? 'parent' : 'run'
    }
    if (sess.parentSessionId === null) return 'none'
    return this.getSessionBudgetSliceSource(sess.parentSessionId, visited) !== 'none' ? 'parent' : 'run'
  }

  getNetReturnedBudgetTokens(sessionId: string): number {
    const sess = this.getSession(sessionId)
    if (!sess) return 0
    const retRow = this.db.prepare(`
      SELECT COALESCE(SUM(CAST(json_extract(payload_json, '$.returnedDelta') AS INTEGER)), 0) AS total
      FROM harness_events
      WHERE run_id = ? AND session_id = ? AND kind = 'budget.returned'
    `).get(sess.runId, sessionId) as { total?: number } | undefined
    const resliceRow = this.db.prepare(`
      SELECT COALESCE(SUM(CAST(json_extract(payload_json, '$.allocatedDelta') AS INTEGER)), 0) AS total
      FROM harness_events
      WHERE run_id = ? AND session_id = ? AND kind = 'budget.resliced'
    `).get(sess.runId, sessionId) as { total?: number } | undefined
    const durableReturned = Number(retRow?.total ?? 0)
    const durableResliced = Number(resliceRow?.total ?? 0)
    return Math.max(0, durableReturned - durableResliced)
  }

  getEffectiveSessionBudgetTokens(sessionId: string, sessOverride?: HarnessSession): number {
    const sess = sessOverride ?? this.getSession(sessionId)
    if (!sess) return 0
    if (this.getSessionBudgetSliceSource(sessionId) === 'none') return sess.budgetTokens
    const netReturned = this.getNetReturnedBudgetTokens(sessionId)
    return Math.max(sess.usedTokens, sess.budgetTokens - netReturned)
  }

  getDirectParentSlicedChildrenBudget(parentSessionId: string): number {
    return this.listChildSessions(parentSessionId)
      .filter((c) => this.getSessionBudgetSliceSource(c.sessionId) === 'parent')
      .reduce((acc, c) => acc + this.getEffectiveSessionBudgetTokens(c.sessionId, c), 0)
  }

  reallocateReturnedBudgetSlice(sessionId: string, nowMs = Date.now(), visited = new Set<string>()): HarnessSession | null {
    if (visited.has(sessionId)) return this.getSession(sessionId)
    visited.add(sessionId)
    return withSavepoint(this.db, () => {
      const sess = this.getSession(sessionId)
      if (!sess) return null
      const sliceSrc = this.getSessionBudgetSliceSource(sessionId)
      if (sliceSrc === 'none') return sess
      const netReturned = this.getNetReturnedBudgetTokens(sessionId)
      if (netReturned <= 0) return sess

      let allocated = 0
      if (sliceSrc === 'run') {
        const run = this.getRun(sess.runId)
        const take = run ? Math.min(netReturned, Math.max(0, run.budgetTokensRemaining)) : 0
        if (take > 0) {
          const cas = this.runsAndSpecs.allocateBudgetSlice(sess.runId, take, { nowMs })
          if (cas.ok) allocated = cas.allocatedTokens
        }
      } else if (sess.parentSessionId) {
        const parent = this.getSession(sess.parentSessionId)
        if (parent && parent.state !== 'stopped') {
          if (this.getSessionBudgetSliceSource(parent.sessionId) !== 'none' && this.getNetReturnedBudgetTokens(parent.sessionId) > 0) {
            this.reallocateReturnedBudgetSlice(parent.sessionId, nowMs, visited)
          }
          const refreshedParent = this.getSession(parent.sessionId)
          if (refreshedParent && refreshedParent.state !== 'stopped') {
            const parentEff = this.getEffectiveSessionBudgetTokens(refreshedParent.sessionId, refreshedParent)
            const siblings = this.getDirectParentSlicedChildrenBudget(refreshedParent.sessionId)
            const parentAvail = Math.max(0, parentEff - refreshedParent.usedTokens - siblings)
            allocated = Math.min(netReturned, parentAvail)
          }
        }
      }

      if (allocated > 0) {
        this.transcriptsAndEvents.appendEvent({
          runId: sess.runId,
          sessionId,
          kind: 'budget.resliced',
          payload: { allocatedDelta: allocated, allocatedFrom: sliceSrc },
          nowMs,
        })
        const remainingReturned = Math.max(0, netReturned - allocated)
        this.returnedBudgetBySession.set(sessionId, remainingReturned)
      }
      return this.getSession(sessionId)
    })
  }

  returnSessionUnusedBudget(sessionId: string, nowMs = Date.now()): number {
    return withSavepoint(this.db, () => {
      const sess = this.getSession(sessionId)
      if (!sess) return 0
      const sliceSrc = this.getSessionBudgetSliceSource(sessionId)
      if (sliceSrc === 'none') return 0
      const effectiveBudget = this.getEffectiveSessionBudgetTokens(sessionId, sess)
      const childAllocated = this.getDirectParentSlicedChildrenBudget(sessionId)
      const unused = Math.max(0, effectiveBudget - sess.usedTokens - childAllocated)
      if (unused <= 0) return 0

      const nextReturned = this.getNetReturnedBudgetTokens(sessionId) + unused
      this.returnedBudgetBySession.set(sessionId, nextReturned)
      this.transcriptsAndEvents.appendEvent({
        runId: sess.runId,
        sessionId,
        kind: 'budget.returned',
        payload: { returnedDelta: unused, totalReturned: nextReturned, returnedTo: sliceSrc },
        nowMs,
      })
      if (sliceSrc === 'run') {
        this.runsAndSpecs.returnUnusedBudget(sess.runId, unused, nowMs)
      } else if (sess.parentSessionId) {
        const parent = this.getSession(sess.parentSessionId)
        if (parent && parent.state === 'stopped') {
          this.returnSessionUnusedBudget(parent.sessionId, nowMs)
        }
      }
      return unused
    })
  }

  // ---- Agent Specs ----

  upsertAgentSpec(input: UpsertAgentSpecInput): AgentSpec {
    return this.runsAndSpecs.upsertAgentSpec(input)
  }

  getAgentSpec(specId: string, opts: { includeDeleted?: boolean } = {}): AgentSpec | null {
    return this.runsAndSpecs.getAgentSpec(specId, opts)
  }

  isProgramAssistant(owner: string, specId: string): boolean {
    // Standalone harness stores can be opened without the product migrations.
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='program_assistants' AND type='table'").get()) return false
    return !!this.db.prepare('SELECT 1 FROM program_assistants WHERE owner=? AND spec_id=?').get(owner, specId)
  }

  listAgentSpecs(owner?: string, opts: { includeDeleted?: boolean; includeDisabled?: boolean } = {}): AgentSpec[] {
    return this.runsAndSpecs.listAgentSpecs(owner, opts)
  }

  deleteAgentSpec(specId: string, opts: { soft?: boolean; nowMs?: number } = {}): boolean {
    return this.runsAndSpecs.deleteAgentSpec(specId, opts)
  }

  // ---- Sessions ----

  getSessionSpec(session: HarnessSession): AgentSpec | null {
    return this.specRevisions.pinned(session.sessionId)?.spec ?? null
  }

  executionSpec(session: HarnessSession): AgentSpec | null {
    const pin = this.specRevisions.pinned(session.sessionId)
    if (!session.agentSpecId && !pin) return null
    const live = session.agentSpecId ? this.getAgentSpec(session.agentSpecId) : null
    if (!pin || !live || pin.spec.owner !== live.owner) throw new Error('AgentSpec no longer available')
    const pinned = pin.spec
    // Changes to isolation or data access require a fresh session with a new grant.
    const fields = ['memoryScope', 'maxSensitivity', 'egress', 'sandboxTier', 'workspacePermission',
      'defaultCwd', 'workspaceMode', 'mcpServers', 'autonomy', 'runtimeId', 'command', 'args', 'skills'] as const
    if (fields.some(field => JSON.stringify(pinned[field]) !== JSON.stringify(live[field])) ||
        this.specRevisions.skillsChangedSince(pin)) {
      throw new Error('AgentSpec execution permissions changed; start a new session')
    }
    return pinned
  }

  createSession(input: CreateSessionInput, selectedSpec?: AgentSpec | null): HarnessSession {
    const specId = input.agentSpecId
    if (!specId) return this.sessionsAndTasks.createSession(input)
    return this.runInTransaction(() => {
      const live = this.getAgentSpec(specId)
      if (!live || live.enabled === false || this.getRun(input.runId)?.owner !== live.owner) throw new Error('AgentSpec unavailable for this run')
      if (selectedSpec && specDefinition(selectedSpec) !== specDefinition(live)) throw new Error('AgentSpec changed during dispatch')
      const session = this.sessionsAndTasks.createSession(input)
      this.specRevisions.pin(session.sessionId, live)
      return session
    })
  }

  getSession(sessionId: string): HarnessSession | null {
    return this.sessionsAndTasks.getSession(sessionId)
  }

  bindSessionAgent(sessionId: string, agent: Parameters<SessionsAndTasksStore['bindSessionAgent']>[1], nowMs = Date.now()): HarnessSession | null {
    return this.sessionsAndTasks.bindSessionAgent(sessionId, agent, nowMs)
  }

  listSessions(opts: { runId?: string; state?: HarnessState; parentSessionId?: string } = {}): HarnessSession[] {
    return this.sessionsAndTasks.listSessions(opts)
  }

  listChildSessions(parentSessionId: string): HarnessSession[] {
    return this.sessionsAndTasks.listChildSessions(parentSessionId)
  }

  countRunChildren(runId: string): number {
    return this.sessionsAndTasks.countRunChildren(runId)
  }

  countActiveGlobalSessions(): number {
    return this.sessionsAndTasks.countActiveGlobalSessions()
  }

  countConcurrentHelpers(parentSessionId: string): number {
    return this.sessionsAndTasks.countConcurrentHelpers(parentSessionId)
  }

  updateSession(
    sessionId: string,
    patch: Parameters<SessionsAndTasksStore['updateSession']>[1],
    nowMs = Date.now(),
  ): HarnessSession | null {
    return this.sessionsAndTasks.updateSession(sessionId, patch, nowMs)
  }

  addSessionTaint(sessionId: string, incomingTags: readonly string[], nowMs = Date.now()): HarnessSession | null {
    return this.sessionsAndTasks.addSessionTaint(sessionId, incomingTags, nowMs)
  }

  recordSessionTurnUsage(
    sessionId: string,
    usage: Parameters<SessionsAndTasksStore['recordSessionTurnUsage']>[1],
    nowMs = Date.now(),
  ): HarnessSession | null {
    return this.sessionsAndTasks.recordSessionTurnUsage(sessionId, usage, nowMs)
  }

  // ---- Events ----

  appendEvent(input: AppendEventInput): HarnessEvent {
    return this.transcriptsAndEvents.appendEvent(input)
  }

  getEvent(seq: number): HarnessEvent | null {
    return this.transcriptsAndEvents.getEvent(seq)
  }

  /** How the last turn of a session ended. `end` is null while it runs, and after a crash cut it off. */
  lastTurn(session: HarnessSession): { started: boolean; end: HarnessEvent | null } {
    const last = (kinds: readonly string[]) => kinds
      .map(kind => this.latestSessionEvent(session.runId, session.sessionId, kind))
      .reduce((a, b) => (b && (!a || b.seq > a.seq) ? b : a), null)
    const start = last(['runtime.launched', 'loop.launched', 'loop.resumed'])
    const end = last(['runtime.completed', 'runtime.interrupted', 'runtime.aborted', 'runtime.error', 'runtime.failed', 'loop.finished'])
    return { started: start !== null, end: end && (!start || end.seq > start.seq) ? end : null }
  }

  listEvents(
    runId: string,
    opts: { sessionId?: string; afterSeq?: number; kind?: string; limit?: number } = {},
  ): HarnessEvent[] {
    return this.transcriptsAndEvents.listEvents(runId, opts)
  }

  latestSessionEvent(runId: string, sessionId: string, kind: string): HarnessEvent | null {
    return this.transcriptsAndEvents.latestSessionEvent(runId, sessionId, kind)
  }

  // ---- Board Messages ----

  postBoardMessage(input: PostBoardMessageInput): BoardMessage {
    return this.boardAndWakeups.postBoardMessage(input)
  }

  getBoardMessage(msgId: string): BoardMessage | null {
    return this.boardAndWakeups.getBoardMessage(msgId)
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
    return this.boardAndWakeups.readBoardMessages(runId, opts)
  }

  ackBoardMessage(msgId: string, sessionIdOrNowMs?: string | number, nowMs?: number): BoardMessage | null {
    return this.boardAndWakeups.ackBoardMessage(msgId, sessionIdOrNowMs, nowMs)
  }

  // ---- Shared Tasks ----

  createTasks(inputs: readonly CreateTaskInput[]): SharedTaskWithVerification[] {
    return this.sessionsAndTasks.createTasks(inputs)
  }

  createTask(input: CreateTaskInput): SharedTaskWithVerification {
    return this.sessionsAndTasks.createTask(input)
  }

  getTask(taskId: string): SharedTaskWithVerification | null {
    return this.sessionsAndTasks.getTask(taskId)
  }

  listTasks(runId: string, opts: { status?: TaskStatus } = {}): SharedTaskWithVerification[] {
    return this.sessionsAndTasks.listTasks(runId, opts)
  }

  claimTask(input: Parameters<SessionsAndTasksStore['claimTask']>[0]): ClaimTaskResult {
    return this.sessionsAndTasks.claimTask(input)
  }

  updateTask(input: Parameters<SessionsAndTasksStore['updateTask']>[0]): UpdateTaskWithVerificationResult {
    return this.sessionsAndTasks.updateTask(input)
  }

  // ---- Durable Transcript, Checkpoints & Requests ----

  contextNonce(sessionId: string): string {
    return this.transcriptsAndEvents.contextNonce(sessionId)
  }

  appendTranscriptMessage(
    sessionId: string,
    msg: TranscriptAppend,
    nowMs = Date.now(),
  ): number {
    return this.transcriptsAndEvents.appendTranscriptMessage(sessionId, msg, nowMs)
  }

  loadTranscript(sessionId: string, modelScope?: string): DurableTranscriptMessage[] {
    return this.transcriptsAndEvents.loadTranscript(sessionId, modelScope)
  }

  hasResumableTranscript(sessionId: string): boolean {
    return this.transcriptsAndEvents.hasResumableTranscript(sessionId)
  }

  hasIncompleteTranscript(sessionId: string): boolean {
    return this.transcriptsAndEvents.hasIncompleteTranscript(sessionId)
  }

  beginToolCheckpoint(input: {
    sessionId: string
    toolCallId: string
    toolName: string
    argsJson: string
    replayPolicy: ToolReplayPolicy
    nowMs?: number
  }): void {
    this.transcriptsAndEvents.beginToolCheckpoint(input)
  }

  completeToolCheckpoint(input: {
    sessionId: string
    toolCallId: string
    status: Exclude<DurableToolStatus, 'pending'>
    resultJson?: string | null
    errorMessage?: string | null
    nowMs?: number
  }): void {
    this.transcriptsAndEvents.completeToolCheckpoint(input)
  }

  getToolCheckpoint(sessionId: string, toolCallId: string): DurableToolCheckpoint | null {
    return this.transcriptsAndEvents.getToolCheckpoint(sessionId, toolCallId)
  }

  listToolCheckpoints(sessionId: string, status?: DurableToolStatus): DurableToolCheckpoint[] {
    return this.transcriptsAndEvents.listToolCheckpoints(sessionId, status)
  }

  getDurableRequest(owner: string, scope: DurableRequestScope, requestId: string): DurableRequestRecord | null {
    return this.transcriptsAndEvents.getDurableRequest(owner, scope, requestId)
  }

  upsertDurableRequest(input: {
    mainQuestion?: string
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
    return this.transcriptsAndEvents.upsertDurableRequest(input)
  }

  // ---- Startup Crash Recovery (I1) ----

  recoverOnStartup(opts: StartupRecoveryOptions): StartupRecoveryReport {
    const now = opts.nowMs ?? Date.now()
    const checkPid = opts.isPidAlive ?? isProcessAlive
    const canResume =
      opts.canResumeNativeSession ??
      ((s: HarnessSession) =>
        Boolean(s.nativeSessionId && s.nativeSessionId.trim().length > 0)
        || this.hasResumableTranscript(s.sessionId)
        || this.orchestration.hasPendingLaunch(s.sessionId))

    return this.runInTransaction(() => {
      this.workspaceCheckpoints.recover()
      for (const pending of this.approvals.listPending()) {
        if (!isMcpApproval(pending.approvalId)) continue
        this.approvals.decide(pending.approvalId, 'cancelled', now, 'request_closed')
        const session = this.getSession(pending.sessionId)
        if (session?.blockedReason === 'policy_approval_required' &&
            !this.approvals.listPending({ sessionId: pending.sessionId }).length) {
          this.updateSession(pending.sessionId, { blockedReason: null }, now)
        }
      }
      const activeRuns = this.db
        .prepare("SELECT * FROM runs WHERE state IN ('running','waiting','blocked')")
        .all()
        .map((r) => this.runsAndSpecs.mapRun(r))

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

          const told = sess.abortIntent
          if (told !== 'kill' && told !== 'stop_run' && canResume(sess)) {
            const helper = sess.kind !== 'chief' && sess.kind !== 'coordinator' && sess.role !== 'chief_coordinator'
            const failed = helper && sess.state === 'blocked' && sess.blockedReason !== null
            const interrupted = helper && !failed && this.wasCutOff(sess)
            const unassigned = interrupted && !this.listTasks(sess.runId, { status: 'claimed' }).some(task => task.claimedBySessionId === sess.sessionId)
            if (interrupted && !unassigned) this.orchestration.queueContinuation(sess, now)
            const state = failed || unassigned ? 'blocked' : 'waiting'
            this.updateSession(
              sess.sessionId,
              {
                state,
                ...(unassigned ? { blockedReason: 'interrupted_without_task' } : {}),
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
                state,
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

  /** It worked on a task when Core died. One the owner had just interrupted waits, unless a pause did that. */
  private wasCutOff(session: HarnessSession): boolean {
    if (this.orchestration.hasPendingLaunch(session.sessionId)) return false
    if (session.abortIntent === 'interrupt' && !this.orchestration.isPaused(session.runId)) return false
    const { started, end } = this.lastTurn(session)
    return end === null && (started || session.state === 'running')
  }

  // ---- Fork Transcript Cloning & Outbound Freeze ----

  cloneTranscriptForFork(
    sourceSessionId: string,
    targetSessionId: string,
    opts: { upToSeq?: number; nowMs?: number } = {},
  ): { clonedMessages: number; clonedCheckpoints: number } {
    return this.transcriptsAndEvents.cloneTranscriptForFork(sourceSessionId, targetSessionId, opts)
  }

  freezeRunScopedOutboundIntents(runId: string, reason: string, nowMs = Date.now()): number {
    return this.runsAndSpecs.freezeRunScopedOutboundIntents(runId, reason, nowMs)
  }

  // ---- Diff Notes ----

  createDiffNote(input: CreateDiffNoteInput): DiffNote {
    return this.diffNotes.createDiffNote(input)
  }

  getDiffNote(noteId: string): DiffNote | null {
    return this.diffNotes.getDiffNote(noteId)
  }

  listDiffNotes(sessionId: string, opts: { status?: DiffNoteStatus } = {}): DiffNote[] {
    return this.diffNotes.listDiffNotes(sessionId, opts)
  }

  // ---- LCM Summary Nodes & Transcript Slice/Search ----

  insertSummaryNode(input: Parameters<TranscriptsAndEventsStore['insertSummaryNode']>[0]): SummaryNodeRecord {
    return this.transcriptsAndEvents.insertSummaryNode(input)
  }

  getSummaryNode(nodeId: string): SummaryNodeRecord | null {
    return this.transcriptsAndEvents.getSummaryNode(nodeId)
  }

  listSummaryNodes(
    sessionId: string,
    opts: { level?: number; unparentedOnly?: boolean } = {},
  ): SummaryNodeRecord[] {
    return this.transcriptsAndEvents.listSummaryNodes(sessionId, opts)
  }

  linkSummaryChildren(childIds: readonly string[], parentId: string): number {
    return this.transcriptsAndEvents.linkSummaryChildren(childIds, parentId)
  }

  listTranscriptRange(sessionId: string, startSeq: number, endSeq: number): DurableTranscriptMessage[] {
    return this.transcriptsAndEvents.listTranscriptRange(sessionId, startSeq, endSeq)
  }

  grepTranscriptAndSummaries(
    sessionId: string,
    query: string,
    opts: { limit?: number } = {},
  ): {
    transcriptMatches: DurableTranscriptMessage[]
    summaryMatches: SummaryNodeRecord[]
  } {
    return this.transcriptsAndEvents.grepTranscriptAndSummaries(sessionId, query, opts)
  }

  // ---- Durable Wakeup Queue ----
  hasConfiguredAgentSkills(specId: string): boolean { return this.runsAndSpecs.hasConfiguredAgentSkills(specId) }
  deleteUnclaimedTasks(taskIds: readonly string[], activeClaimers: ReadonlySet<string>): number { return this.sessionsAndTasks.deleteUnclaimedTasks(taskIds, activeClaimers) }
  pendingWakeupTargets() { return this.boardAndWakeups.pendingWakeupTargets() }
  claimWakeupBatch(...args: Parameters<BoardAndWakeupsStore['claimWakeupBatch']>) { return this.boardAndWakeups.claimWakeupBatch(...args) }
  enqueueWakeup(input: Parameters<BoardAndWakeupsStore['enqueueWakeup']>[0]): WakeupQueueItem { return this.boardAndWakeups.enqueueWakeup(input) }
  listPendingWakeups(targetSessionId?: string, opts: { limit?: number } = {}): WakeupQueueItem[] { return this.boardAndWakeups.listPendingWakeups(targetSessionId, opts) }
  markWakeupsDelivered(ids: readonly string[], nowMs = Date.now()): number { return this.boardAndWakeups.markWakeupsDelivered(ids, nowMs) }
}
