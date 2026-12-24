import type { AgentSpecElevationCheck } from './facade/lifecycle.ts'
import { randomUUID } from 'node:crypto'
import type { ApiVerificationReceipt } from '../api/schemas.ts'
import type { HookBus } from '../hooks/bus.ts'
import type { MemoryRouter } from '../knowledge/memory-router.ts'
import type { McpClientHub } from '../mcp/client-hub.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import type { RuntimeAdapter, RuntimeSessionHandle } from '../runtime/adapter.ts'
import type { SkillLoader } from '../skills/loader.ts'
import type { ToolRegistry } from '../tools/registry.ts'
import type { HarnessAgentLoop } from './agent-loop.ts'
import { TaskDagScheduler } from './dag-scheduler.ts'
import { createHarnessCoreState, registerBuiltinLcmToolsOnFacade, type DeltaBufferEntry } from './facade/core-builder.ts'
import {
  checkHardWriteGate,
  defineAgentSpecWithSync,
  executeExternalActionBoundary,
  recordReversibleWriteEvent,
  startRunWithRootSession,
} from './facade/lifecycle.ts'
import {
  configureSessionFinishContract,
  createFinishContractLoopTool,
  getSessionFinishContract,
  getSessionFinishedOutput,
  type SessionFinishContractConfig,
  type SessionFinishContractState,
} from './finish-contract.ts'
import { drainConcurrencyQueue, isSessionQueued } from './launch-queue.ts'
import { LcmContextManager } from './lcm.ts'
import { executeForkSessionOnSpawner } from './lcm-fork.ts'
import { MailboxRouter } from './mailbox.ts'
import {
  buildRunCockpitView,
  enforceRunBudgetCeiling,
  pauseHarnessRun,
  resumeHarnessRun,
  updateHarnessRunBudgetCeiling,
  type RunCockpitView,
} from './run-cockpit.ts'
import { waitForMcpApproval } from './runner/acp-permissions.ts'
import { SessionRunner } from './runner/lifecycle.ts'
import { settleClaimedSessionTasksOnSuccess } from './task-completion.ts'
import {
  extractCanonicalRuntimeId,
  INTERNAL_RUNTIMES,
  isExternalCliRuntime,
  type AgentSpec,
  type HardWriteGateKind,
  type HarnessEvent,
  type HarnessRun,
  type HarnessSession,
  type HarnessTrustTag,
  type ProviderCeiling,
  type SharedTask,
  type WorkflowMode,
} from './schema.ts'
import { SessionSpawner } from './spawner.ts'
import type { AgentSpecSyncService } from './spec-sync.ts'
import { HarnessStore, type WakeupQueueItem } from './store.ts'
import type { SharedTaskWithVerification, UpdateTaskWithVerificationResult } from './store/sessions-and-tasks.ts'
import {
  FORBIDDEN_SHELL_TOOLS,
  HarnessPolicyError,
  type AddressingResolution,
  type CanonicalSseEvent,
  type ChiefTurnContinuation,
  type ForkSessionInput,
  type ForkSessionResult,
  type HandoffInput,
  type HandoffResult,
  type HarnessCoreState,
  type HarnessEngineLike,
  type HarnessEngineOptions,
  type LaunchSessionInput,
  type OutboundDispatchResult,
  type PendingPolicyApproval,
  type PostBoardInput,
  type ReadBoardResult,
  type RegisteredEngineTool,
  type RunWorkflowInput,
  type RunWorkflowResult,
  type SpawnInput,
  type SpawnResult,
  type StallDetectionReport,
  type StartRunInput,
  type WaitConditionInput,
  type WaitResult,
  type WorkflowStepOutcome,
} from './types.ts'
import { WorkflowExecutor } from './workflow.ts'

export class HarnessFacade implements HarnessEngineLike {
  readonly store: HarnessStore
  readonly bootEpoch: string
  readonly maxConcurrentSessions: number
  readonly stallThresholdMs: number
  readonly maxNoProgressPolls: number
  readonly resolveCwd: HarnessCoreState['resolveCwd']
  readonly memoryRouter?: MemoryRouter
  readonly specSync?: AgentSpecSyncService
  readonly policyGate?: UnifiedPolicyGate
  readonly hookBus?: HookBus
  readonly toolRegistry?: ToolRegistry
  readonly skillLoader?: SkillLoader
  readonly mcpClientHub?: McpClientHub

  readonly spawner: SessionSpawner
  readonly runner: SessionRunner
  readonly mailbox: MailboxRouter
  readonly dagScheduler: TaskDagScheduler
  readonly workflowExecutor: WorkflowExecutor

  private readonly core: HarnessCoreState
  private readonly deltaBuffers = new Map<string, DeltaBufferEntry>()

  constructor(options: HarnessEngineOptions) {
    this.store = options.store
    this.bootEpoch = options.bootEpoch ?? `boot_${randomUUID()}`
    this.maxConcurrentSessions = Math.max(1, options.maxConcurrentSessions ?? 16)
    this.stallThresholdMs = Math.max(1, options.stallThresholdMs ?? 60_000)
    this.maxNoProgressPolls = Math.max(1, options.maxNoProgressPolls ?? 3)
    this.memoryRouter = options.memoryRouter
    this.specSync = options.specSync
    this.policyGate = options.policyGate
    this.hookBus = options.hookBus
    this.toolRegistry = options.toolRegistry
    this.skillLoader = options.skillLoader
    this.mcpClientHub = options.mcpClientHub

    this.core = createHarnessCoreState(
      options,
      this.bootEpoch,
      this.maxConcurrentSessions,
      this.stallThresholdMs,
      this.maxNoProgressPolls,
      this.deltaBuffers,
    )

    this.resolveCwd = this.core.resolveCwd
    this.mailbox = new MailboxRouter(this.core)
    this.runner = new SessionRunner(this.core, this.mailbox)
    this.spawner = new SessionSpawner(this.core, this.runner)
    this.mailbox.bind({ runner: this.runner, spawner: this.spawner })
    this.dagScheduler = new TaskDagScheduler(this.core, this.mailbox)
    this.dagScheduler.bind({ runner: this.runner, spawner: this.spawner })
    this.workflowExecutor = new WorkflowExecutor(this.core)
    this.workflowExecutor.bind(this)

    this.core.onSessionTurnSettled = async (sessionId, summaryText, stoppedReason) => {
      if (stoppedReason !== 'budget_exceeded' && (summaryText || stoppedReason === 'completed' || stoppedReason === undefined)) {
        await settleClaimedSessionTasksOnSuccess({
          core: this.core,
          dagScheduler: this.dagScheduler,
          sessionId,
          summaryText,
          stoppedReason,
        })
      }
      const sess = this.store.getSession(sessionId)
      if (sess) {
        await enforceRunBudgetCeiling({
          core: this.core,
          interruptSession: (sid, reason) => this.interruptSession(sid, reason),
          runId: sess.runId,
        })
      }
    }
    this.core.onSessionSlotFreed = () => {
      drainConcurrencyQueue(this.core, (item) =>
        item.op === 'resume'
          ? this.runner.resumeSession(item.sessionId, item.launch.prompt ? { prompt: item.launch.prompt } : {})
          : this.runner.launchSession(item.sessionId, item.launch))
    }

    registerBuiltinLcmToolsOnFacade(
      this.store,
      (tool) => this.registerTool(tool),
      this.toolRegistry,
    )
  }

  // ---- Runtime / Tool Helpers ----

  resolveRuntimeAdapter(runtimeId: string): RuntimeAdapter | undefined {
    return this.core.resolveRuntimeAdapter(runtimeId)
  }

  getRunCockpit(runId: string): RunCockpitView {
    return buildRunCockpitView(this.core, runId)
  }

  isSessionQueued(sessionId: string): boolean {
    return isSessionQueued(this.core, sessionId)
  }

  pauseRun(runId: string, reason?: string): Promise<RunCockpitView> {
    return pauseHarnessRun({
      core: this.core,
      interruptSession: (sid, r) => this.interruptSession(sid, r),
      runId,
      reason,
    })
  }

  resumeRun(runId: string): Promise<RunCockpitView> {
    return resumeHarnessRun({
      core: this.core,
      launchSession: (sid, inp) => this.launchSession(sid, inp),
      resumeSession: (sid, inp) => this.resumeSession(sid, inp),
      runId,
    })
  }

  setRunBudgetCeiling(runId: string, budgetCeilingUsd: number | null): Promise<RunCockpitView> {
    return updateHarnessRunBudgetCeiling({
      core: this.core,
      interruptSession: (sid, r) => this.interruptSession(sid, r),
      runId,
      budgetCeilingUsd,
    })
  }

  resolveSessionAllowedTools(
    session: HarnessSession | null,
    candidateToolNames: readonly string[],
    parentAllowedTools?: readonly string[],
  ): Set<string> {
    return this.core.resolveSessionAllowedTools(session, candidateToolNames, parentAllowedTools)
  }

  registerTool<I = Record<string, unknown>, O = unknown>(tool: RegisteredEngineTool<I, O>): void {
    const name = tool.name.trim()
    if (!name) throw new Error('Tool name must be non-empty')
    if (FORBIDDEN_SHELL_TOOLS.has(name.toLowerCase())) {
      throw new HarnessPolicyError(
        'workflow_shell_forbidden',
        'I7',
        `Cannot register forbidden bare-shell tool: ${name}`,
        'L4',
      )
    }
    this.core.tools.set(name, tool as RegisteredEngineTool)
  }

  getRegisteredTool(name: string): RegisteredEngineTool | undefined {
    return this.core.tools.get(name)
  }

  listRegisteredTools(): string[] {
    return [...this.core.tools.keys()].sort()
  }

  hasExecutionBackend(): boolean {
    return Boolean(this.core.modelPort)
  }

  canLaunchRuntime(runtimeId = 'internal'): boolean {
    const canonical = extractCanonicalRuntimeId(runtimeId)
    const isInternal = INTERNAL_RUNTIMES.has(canonical) && !isExternalCliRuntime(runtimeId)
    if (isInternal) {
      return Boolean(this.core.modelPort || this.core.resolveRuntimeAdapter(runtimeId))
    }
    return Boolean(this.core.resolveRuntimeAdapter(runtimeId))
  }

  attachLoop(sessionId: string, loop: HarnessAgentLoop): void {
    this.core.loops.set(sessionId, loop)
  }

  detachLoop(sessionId: string): boolean {
    return this.core.loops.delete(sessionId)
  }

  registerChiefContinuation(fn: ChiefTurnContinuation): void {
    this.core.chiefContinuation = fn
  }

  attachRuntimeHandle(sessionId: string, handle: RuntimeSessionHandle): void {
    this.core.runtimeHandles.set(sessionId, handle)
  }

  getLcmManager(sessionId: string): LcmContextManager {
    let mgr = this.core.lcmManagers.get(sessionId)
    if (!mgr) {
      mgr = new LcmContextManager({
        store: this.store,
        sessionId,
        modelPort: this.core.triageModel ?? this.core.modelPort,
        now: this.core.nowMs,
      })
      this.core.lcmManagers.set(sessionId, mgr)
    }
    return mgr
  }

  // ---- Subscriptions ----

  subscribeEvents(listener: (event: HarnessEvent) => void): () => void {
    this.core.listeners.add(listener)
    return () => {
      this.core.listeners.delete(listener)
    }
  }

  subscribeSseEvents(listener: (event: CanonicalSseEvent) => void): () => void {
    this.core.sseListeners.add(listener)
    return () => {
      this.core.sseListeners.delete(listener)
    }
  }

  subscribeStreamEvents(listener: (event: CanonicalSseEvent) => void): () => void {
    return this.subscribeSseEvents(listener)
  }

  // ---- Run Lifecycle ----

  startRun(input: StartRunInput): { run: HarnessRun; rootSession: HarnessSession | null } {
    return startRunWithRootSession(this.core, input)
  }

  defineAgent(
    input: Parameters<HarnessStore['upsertAgentSpec']>[0] & { runId?: string; sessionId?: string },
    elevation?: AgentSpecElevationCheck,
  ): AgentSpec {
    return defineAgentSpecWithSync(this.core, this.specSync, input, elevation)
  }

  // ---- Delegated Module APIs ----

  spawn(input: SpawnInput): Promise<SpawnResult> {
    return this.spawner.spawn(input)
  }

  forkSession(input: ForkSessionInput): Promise<ForkSessionResult> {
    return executeForkSessionOnSpawner(this.store, (spawnInput) => this.spawner.spawn(spawnInput), input)
  }

  bindFinishContract(sessionId: string, config: SessionFinishContractConfig): SessionFinishContractState {
    return configureSessionFinishContract(this.core, sessionId, config)
  }

  /** The tool that hands in the result this session owes, if it owes one. */
  sessionFinishTool(session: HarnessSession) {
    const contract = getSessionFinishContract(this.core, session.sessionId)
    return contract && createFinishContractLoopTool({ core: this.core, session, contract })
  }

  getFinishedOutput<T = unknown>(sessionId: string): T | undefined {
    return getSessionFinishedOutput<T>(this.core, sessionId)
  }

  launchSession(sessionId: string, input: LaunchSessionInput): Promise<HarnessSession> {
    return this.runner.launchSession(sessionId, input)
  }

  resumeSession(
    sessionId: string,
    opts?: {
      prompt?: string
      systemPrompt?: string
      maxTurns?: number
      postResultToBoard?: boolean
      timeoutMs?: number
      onEvent?: (event: unknown) => void | Promise<void>
    },
  ): Promise<HarnessSession> {
    return this.runner.resumeSession(sessionId, opts)
  }

  requestMcpApproval(input: Parameters<typeof waitForMcpApproval>[2], signal: AbortSignal) {
    return waitForMcpApproval(this.core, this.mailbox, input, signal)
  }

  resolvePendingApproval(
    sessionId: string,
    opts: { approved: boolean; approvalId?: string; reason?: string; resumeAfterApprove?: boolean },
  ): Promise<HarnessSession> {
    return this.runner.resolvePendingApproval(sessionId, opts)
  }

  listPendingApprovals(runId?: string): PendingPolicyApproval[] {
    return this.runner.listPendingApprovals(runId)
  }

  waitForSessionIdle(sessionId: string, timeoutMs = 30_000): Promise<boolean> {
    return this.runner.waitForSessionIdle(sessionId, timeoutMs)
  }

  waitForInlineResult(sessionId: string, timeoutMs: number): Promise<void> {
    return this.mailbox.waitForInlineResult(sessionId, timeoutMs)
  }

  markWorkflowStep(sessionId: string): void {
    this.mailbox.markWorkflowStep(sessionId)
  }

  openWorkflow(callerId: string): () => void {
    return this.mailbox.openWorkflow(callerId)
  }

  isSessionActivelyExecuting(sessionId: string): boolean {
    return this.runner.isSessionActivelyExecuting(sessionId)
  }

  shutdownActiveExecutions(reason = 'Engine shutdown'): Promise<void> {
    return this.runner.shutdownActiveExecutions(reason)
  }

  switchModel(input: {
    sessionId: string
    targetModel: string
    targetProviderCeiling?: ProviderCeiling
  }): HarnessSession {
    return this.runner.switchModel(input)
  }

  steerSession(
    sessionId: string,
    message: string,
    action: 'steer' | 'conclude_now' | 'rethink' | 'interrupt' = 'steer',
  ): Promise<HarnessSession> {
    return this.runner.steerSession(sessionId, message, action)
  }

  interruptSession(sessionId: string, reason = 'Interrupted by owner'): Promise<HarnessSession> {
    return this.runner.interruptSession(sessionId, reason)
  }

  async killSession(
    sessionId: string,
    opts: { reason?: string; cascadeChildren?: boolean } = {},
  ): Promise<HarnessSession[]> {
    const killed = await this.runner.killSession(sessionId, opts)
    const now = this.core.nowMs()
    for (const s of killed) this.store.returnSessionUnusedBudget(s.sessionId, now)
    return killed
  }

  async stopRun(runId: string, reason = 'Stopped by owner'): Promise<{ run: HarnessRun; stoppedSessions: HarnessSession[] }> {
    const res = await this.runner.stopRun(runId, reason)
    const now = this.core.nowMs()
    for (const s of res.stoppedSessions) this.store.returnSessionUnusedBudget(s.sessionId, now)
    return { run: this.store.getRun(runId) ?? res.run, stoppedSessions: res.stoppedSessions }
  }

  recordProgress(sessionId: string, signature?: string): void {
    this.core.recordProgress(sessionId, signature)
  }

  recordNoProgressPoll(sessionId: string): void {
    const now = this.core.nowMs()
    const existing = this.core.progress.get(sessionId)
    if (!existing) {
      this.core.progress.set(sessionId, {
        lastProgressAt: now,
        lastSignature: 'initial',
        noProgressPolls: 1,
      })
      return
    }
    existing.noProgressPolls += 1
  }

  detectStalls(
    runId: string,
    opts: { stallThresholdMs?: number; maxNoProgressPolls?: number } = {},
  ): StallDetectionReport {
    return this.runner.detectStalls(runId, opts)
  }

  postBoard(input: PostBoardInput): ReturnType<HarnessStore['postBoardMessage']> {
    return this.mailbox.postBoard(input)
  }

  readBoard(input: {
    runId: string
    sessionId: string
    topic?: string
    sinceMs?: number
    unackedOnly?: boolean
    ack?: boolean
    limit?: number
  }): ReadBoardResult {
    return this.mailbox.readBoard(input)
  }

  enqueueWakeup(input: {
    targetSessionId: string
    sourceSessionId?: string | null
    priority?: number
    kind: string
    payload?: Record<string, unknown>
    dedupeKey?: string | null
  }): WakeupQueueItem {
    return this.mailbox.enqueueWakeup(input)
  }

  listPendingWakeups(targetSessionId?: string): WakeupQueueItem[] {
    return this.mailbox.listPendingWakeups(targetSessionId)
  }

  recoverWakeups(): void { this.mailbox.recover() }

  /** Starts what was queued when Core last stopped. Paused runs keep waiting for the owner. */
  resumeQueuedLaunches(): void { this.core.onSessionSlotFreed?.() }

  flushWakeups(targetSessionId?: string): Promise<number> {
    return this.mailbox.flushWakeups(targetSessionId)
  }

  wait(input: WaitConditionInput): Promise<WaitResult> {
    return this.mailbox.wait(input)
  }

  resolveAddressingTarget(input: {
    runId: string
    owner: string
    target: string
  }): AddressingResolution | null {
    return this.mailbox.resolveAddressingTarget(input)
  }

  handoffToAgent(input: HandoffInput): Promise<HandoffResult> {
    return this.mailbox.handoffToAgent(input)
  }

  createTask(input: {
    taskId?: string
    runId: string
    sessionId?: string
    title: string
    description?: string
    requiredRole?: string | null
    dependsOn?: readonly string[]
    requiresVerification?: boolean
    verificationReceipt?: ApiVerificationReceipt | null
  }): SharedTaskWithVerification {
    return this.dagScheduler.createTask(input)
  }

  claimTask(input: {
    runId: string
    taskId: string
    sessionId: string
    expectedVersion?: number
  }): ReturnType<HarnessStore['claimTask']> {
    return this.dagScheduler.claimTask(input)
  }

  updateTask(input: {
    runId: string
    taskId: string
    sessionId?: string
    expectedVersion: number
    status?: SharedTask['status']
    resultSummary?: string | null
    claimedBySessionId?: string | null
    requiresVerification?: boolean
    verificationReceipt?: ApiVerificationReceipt | null
  }): UpdateTaskWithVerificationResult {
    return this.dagScheduler.updateTask(input)
  }

  verifyTask(input: Parameters<TaskDagScheduler['verifyTask']>[0]): UpdateTaskWithVerificationResult {
    return this.dagScheduler.verifyTask(input)
  }

  runWorkflow(input: RunWorkflowInput): Promise<RunWorkflowResult> {
    return this.workflowExecutor.runWorkflow(input)
  }

  // ---- Side-Effect Boundary (I2) & Write Gates (I6) ----

  executeExternalAction(input: {
    runId: string
    sessionId: string
    actionKey: string
    payload: unknown
    idempotencyKey?: string
  }): Promise<OutboundDispatchResult> {
    return executeExternalActionBoundary(this.core, input)
  }

  checkWriteGate(input: {
    runId: string
    sessionId?: string
    targetPath: string
    gateKind?: HardWriteGateKind
    sourceTrustTag?: HarnessTrustTag
    ownerApproved?: boolean
  }): void {
    checkHardWriteGate(this.core, input)
  }

  recordReversibleWrite(input: {
    runId: string
    sessionId?: string
    targetPath: string
    content: string
    previousSha256?: string | null
    gateKind?: HardWriteGateKind
    sourceTrustTag?: HarnessTrustTag
    ownerApproved?: boolean
  }): HarnessEvent {
    return recordReversibleWriteEvent(this.core, input)
  }
}
