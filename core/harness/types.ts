import { immutableSet } from '../sdk/collections.ts'
import type { AgentSpecElevationCheck } from './facade/lifecycle.ts'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { resolveDefaultWorktreeTarget } from '../workspace/worktree-migration.ts'
import type { ApiVerificationReceipt } from '../api/schemas.ts'
import type { AgentSessionLevel } from '../policy/autonomy.ts'
import type { HookBus } from '../hooks/bus.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import type { MemoryRouter } from '../knowledge/memory-router.ts'
import type { LearningSignal } from '../knowledge/signals.ts'
import type { McpClientHub } from '../mcp/client-hub.ts'
import type { ChatModelPort } from '../ports.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import type { RuntimeAdapter, RuntimeRegistry, RuntimeSessionHandle, SandboxTier } from '../runtime/adapter.ts'
import type { SkillLoader } from '../skills/loader.ts'
import type { Store } from '../storage/store.ts'
import type { ToolRegistry } from '../tools/registry.ts'
import type { HarnessAgentLoop, HarnessLoopTool } from './agent-loop.ts'
import type { AgentEffort, AgentSpecEgress, WorkspaceMode as WorkspaceModeV4 } from './agent-spec.ts'
import type { CodingExecutorHooks } from './coding-evidence.ts'
import type { SessionFinishContractState } from './finish-contract.ts'
import type { SessionStylePlaybookState } from './runner/shared.ts'
import type { LaunchQueue } from './launch-queue.ts'
import type { LcmContextManager } from './lcm.ts'
import {
  type AgentSpec,
  type ForkMode,
  type HardWriteGateKind,
  type HarnessEvent,
  type HarnessRun,
  type HarnessSession,
  type HarnessState,
  type HarnessTrustTag,
  type ProviderCeiling,
  type SessionKind,
  type SharedTask,
  type SpawnMode,
  type SpawnSource,
  type WorkflowMode,
  type WorkspaceMode,
} from './schema.ts'
import type { AgentSpecSyncService } from './spec-sync.ts'
import type { HarnessStore, PostBoardMessageInput, WakeupQueueItem } from './store.ts'
import type { HarnessApproval } from './store/approvals.ts'

export type ChiefTurnContinuation = (
  sessionId: string,
  wakeups: readonly WakeupQueueItem[],
) => Promise<void>

export type HarnessPolicyErrorCode =
  | 'depth_exceeded'
  | 'children_exceeded'
  | 'concurrency_exceeded'
  | 'budget_exceeded'
  | 'taint_violation'
  | 'privilege_escalation'
  | 'spec_disabled'
  | 'outbox_frozen'
  | 'write_gate_blocked'
  | 'sandbox_violation'
  | 'workflow_shell_forbidden'
  | 'tool_not_registered'
  | 'invalid_state'
  | 'not_found'

export class HarnessPolicyError extends Error {
  readonly code: HarnessPolicyErrorCode
  readonly invariant: 'I1' | 'I2' | 'I3' | 'I4' | 'I5' | 'I6' | 'I7'
  readonly loophole?: 'L1' | 'L2' | 'L3' | 'L4'

  constructor(
    code: HarnessPolicyErrorCode,
    invariant: HarnessPolicyError['invariant'],
    message: string,
    loophole?: 'L1' | 'L2' | 'L3' | 'L4',
  ) {
    super(message)
    this.name = 'HarnessPolicyError'
    this.code = code
    this.invariant = invariant
    this.loophole = loophole
  }
}

export const FORBIDDEN_SHELL_TOOLS: ReadonlySet<string> = immutableSet([
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'ksh',
  'csh',
  'tcsh',
  'cmd',
  'powershell',
  'pwsh',
  'shell',
  'exec',
  'eval',
  'spawn_shell',
  'run_shell',
  'run_command',
  'child_process',
  'system',
])

export type CanonicalSseEventName =
  | 'session.created'
  | 'session.state'
  | 'session.delta'
  | 'tool.start'
  | 'tool.end'
  | 'board.posted'
  | 'task.updated'
  | 'run.state'

export interface CanonicalSseEvent {
  event: CanonicalSseEventName
  runId: string
  sessionId: string | null
  seq?: number
  ephemeral?: boolean
  ts: number
  payload: Record<string, unknown>
}

export type PendingPolicyApproval = HarnessApproval
export type PostBoardInput = Omit<PostBoardMessageInput, 'msgId' | 'nowMs'> & { wakeRecipient?: boolean }

/** How a live waiter is released: the owner decided, or the request was cancelled. */
export type ApprovalWaiterOutcome = 'approved' | 'rejected' | 'cancelled'

export interface RegisteredEngineTool<I = Record<string, unknown>, O = unknown> {
  readonly name: string
  readonly description: string
  readonly readOnly?: boolean
  readonly acceptsPreviousResult?: boolean
  execute(input: I, ctx: EngineToolInvocationContext): Promise<O> | O
}

export interface EngineToolInvocationContext {
  readonly engine: HarnessEngineLike
  readonly runId: string
  readonly sessionId?: string
  readonly source: SpawnSource
  readonly isAgentTurn?: boolean
  readonly previousResult?: unknown
  readonly abortSignal?: AbortSignal
}

export interface HarnessEngineLike {
  readonly store: HarnessStore
  spawn(input: SpawnInput): Promise<SpawnResult>
  forkSession?(input: ForkSessionInput): Promise<ForkSessionResult>
  getFinishedOutput?<T = unknown>(sessionId: string): T | undefined
  postBoard(input: PostBoardInput): ReturnType<HarnessStore['postBoardMessage']>
  readBoard(input: {
    runId: string
    sessionId: string
    topic?: string
    sinceMs?: number
    unackedOnly?: boolean
    ack?: boolean
    limit?: number
  }): ReadBoardResult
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
  }): SharedTask
  claimTask(input: {
    runId: string
    taskId: string
    sessionId: string
    expectedVersion?: number
  }): ReturnType<HarnessStore['claimTask']>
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
  }): ReturnType<HarnessStore['updateTask']>
  switchModel(input: {
    sessionId: string
    targetModel: string
    targetProviderCeiling?: ProviderCeiling
  }): HarnessSession
  steerSession(
    sessionId: string,
    message: string,
    action?: 'steer' | 'conclude_now' | 'rethink' | 'interrupt',
  ): Promise<HarnessSession>
  resumeSession(
    sessionId: string,
    opts?: { prompt?: string; systemPrompt?: string; maxTurns?: number; postResultToBoard?: boolean; timeoutMs?: number },
  ): Promise<HarnessSession>
  interruptSession(sessionId: string, reason?: string): Promise<HarnessSession>
  killSession(sessionId: string, opts?: { reason?: string; cascadeChildren?: boolean }): Promise<HarnessSession[]>
  canLaunchRuntime?(runtimeId?: string): boolean
  waitForSessionIdle?(sessionId: string, timeoutMs?: number): Promise<boolean>
  /** Waits for a child while holding back its completion wakeup, so the caller can take it inline. */
  waitForInlineResult?(sessionId: string, timeoutMs: number): Promise<void>
  /** From now on this session's news waits for the caller's turn to end instead of steering it. */
  markWorkflowStep?(sessionId: string): void
  /** The same holds while this caller has a workflow open. Returns the call that closes it. */
  openWorkflow?(callerId: string): () => void
  wait(input: WaitConditionInput): Promise<WaitResult>
  runWorkflow(input: RunWorkflowInput): Promise<RunWorkflowResult>
  handoffToAgent(input: HandoffInput): Promise<HandoffResult>
  defineAgent(input: Parameters<HarnessStore['upsertAgentSpec']>[0] & { runId?: string; sessionId?: string }, elevation?: AgentSpecElevationCheck): AgentSpec
  executeExternalAction(input: {
    runId: string
    sessionId: string
    actionKey: string
    payload: unknown
    idempotencyKey?: string
  }): Promise<OutboundDispatchResult>
  recordReversibleWrite(input: {
    runId: string
    sessionId?: string
    targetPath: string
    content: string
    previousSha256?: string | null
    gateKind?: HardWriteGateKind
    sourceTrustTag?: HarnessTrustTag
    ownerApproved?: boolean
  }): HarnessEvent
}

export interface OutboundDispatchRequest {
  runId: string
  sessionId: string
  actionKey: string
  idempotencyKey: string
  payload: unknown
}

export interface OutboundDispatchResult {
  dispatched: boolean
  idempotencyKey: string
  receipt?: string
  requiresHumanApproval?: boolean
  detail?: string
}

export type OutboundExecutor = (
  request: OutboundDispatchRequest,
  run: HarnessRun,
  session: HarnessSession,
) => Promise<OutboundDispatchResult> | OutboundDispatchResult

export interface WorktreePreparationInput {
  repoCwd: string
  sessionId: string
  runId: string
  branchName?: string
  baseRef?: string
}

export interface WorktreePreparationResult {
  worktreePath: string
  usedGitWorktree: boolean
  branchName?: string
}

export type WorktreePreparer = (input: WorktreePreparationInput) => WorktreePreparationResult

export interface HarnessEngineOptions {
  store: HarnessStore
  bootEpoch?: string
  maxConcurrentSessions?: number
  stallThresholdMs?: number
  maxNoProgressPolls?: number
  wakeupCoalesceMs?: number
  deltaThrottleMs?: number
  nowMs?: () => number
  runtimeRegistry?: RuntimeRegistry
  modelPort?: ChatModelPort
  triageModel?: ChatModelPort
  workBrainDir?: string
  defaultLoopTools?: (session: HarnessSession, run: HarnessRun) => readonly HarnessLoopTool[]
  outboundGate?: OutboundGate
  outboundExecutor?: OutboundExecutor
  freezeRunOutboundIntents?: (runId: string, owner: string, reason: string) => Promise<void> | void
  cancelRunHelpers?: (runId: string, reason: string) => Promise<void> | void
  workspace?: { owner: string; root: () => string | undefined; stateDir?: string }
  worktreePreparer?: WorktreePreparer
  remoteWorkspacePreparer?: WorktreePreparer
  terminateProcess?: (pid?: number, pgid?: number) => Promise<void>
  runCanaryProbeOnSpawn?: boolean
  memoryRouter?: MemoryRouter
  dualBrain?: DualBrainKB
  appStore?: Store
  resolveStreamSession?: (owner: string, stream: string) => string | undefined
  egressBroker?: unknown
  specSync?: AgentSpecSyncService
  policyGate?: UnifiedPolicyGate
  hookBus?: HookBus
  toolRegistry?: ToolRegistry
  skillLoader?: SkillLoader
  mcpClientHub?: McpClientHub
  egressBrokerSocketPath?: string
  loopbackProxyPort?: number
  caCertPath?: string
  sessionTokenSecret?: string
  coreMcpServerUrl?: string
  /** What a connected agent may be given. Without it, nothing above `normal`. */
  agentReadCeiling?: (runtimeId: string) => ProviderCeiling
  enableStdioMcpMount?: boolean
  mcpDbPath?: string
  mcpBrainsDir?: string
  onLearningSignal?: (signal: LearningSignal) => void | Promise<void>
  chiefContinuation?: ChiefTurnContinuation
  codingExecutor?: CodingExecutorHooks
}

export interface LaunchSessionInput {
  prompt: string
  systemPrompt?: string
  maxTurns?: number
  postResultToBoard?: boolean
  skipCanaryProbe?: boolean
  timeoutMs?: number
  outputSchema?: Record<string, unknown>
  strictOutputSchema?: boolean
  assignedTaskId?: string
  onEvent?: (event: unknown) => void | Promise<void>
}

export interface StartRunInput {
  runId?: string
  owner: string
  title: string
  goal?: string
  originStream?: string | null
  originRef?: string | null
  maxDepth?: number
  maxChildren?: number
  budgetTokens?: number
  rootSession?: {
    sessionId?: string
    agentSpecId?: string | null
    kind?: SessionKind
    runtimeId?: string
    model?: string
    providerCeiling?: ProviderCeiling
    role?: string
    workspaceMode?: WorkspaceMode | WorkspaceModeV4
    cwd?: string
    sandboxTier?: SandboxTier
    nativeSessionId?: string | null
    taintTags?: readonly string[]
    maxSensitivity?: ProviderCeiling
    autonomy?: AgentSessionLevel
    budgetTokens?: number
  }
}

export interface SpawnInput {
  runId: string
  /** Host-only binding supplied after looking up the active worktree in the owner's session directory. */
  worktreeSessionId?: string
  parentSessionId?: string | null
  source?: SpawnSource
  mode: SpawnMode
  count?: number
  tasks?: Array<{
    taskId?: string
    title: string
    description?: string
    requiredRole?: string
    dependsOn?: readonly string[]
    requiresVerification?: boolean
  }>
  agentSpecId?: string
  kind?: SessionKind
  runtimeId?: string
  model?: string
  providerCeiling?: ProviderCeiling
  role?: string
  workspaceMode?: WorkspaceMode | WorkspaceModeV4
  cwd?: string
  sandboxTier?: SandboxTier
  readOnly?: boolean
  toolsDeny?: readonly string[]
  nativeSessionId?: string | null
  forkUpToSeq?: number
  /** When true in `mode: 'fork'`, shares parent LCM summary DAG & prefix range with zero SQLite row duplication. */
  zeroCopyLcm?: boolean
  outputSchema?: Record<string, unknown>
  strictOutputSchema?: boolean
  assignedTaskId?: string
  taintTags?: readonly string[]
  maxSensitivity?: ProviderCeiling
  autonomy?: AgentSessionLevel
  budgetTokens?: number
  summary?: string
  prompt?: string
  systemPrompt?: string
  autoStart?: boolean
  maxTurns?: number
  postResultToBoard?: boolean
  timeoutMs?: number
  skipCanaryProbe?: boolean
  requestId?: string
}

export interface SpawnResult {
  sessions: HarnessSession[]
  tasks: SharedTask[]
  deduplicated?: boolean
}

export interface ForkBranchSpec {
  role?: string
  prompt?: string
  systemPrompt?: string
  summary?: string
  model?: string
  outputSchema?: Record<string, unknown>
  strictOutputSchema?: boolean
  budgetTokens?: number
}

export interface ForkSessionInput {
  runId?: string
  parentSessionId: string
  source?: SpawnSource
  forkUpToSeq?: number
  zeroCopyLcm?: boolean
  readOnly?: boolean
  workspaceMode?: WorkspaceMode | WorkspaceModeV4
  role?: string
  prompt?: string
  systemPrompt?: string
  summary?: string
  model?: string
  outputSchema?: Record<string, unknown>
  strictOutputSchema?: boolean
  budgetTokens?: number
  autoStart?: boolean
  maxTurns?: number
  postResultToBoard?: boolean
  timeoutMs?: number
  branches?: readonly ForkBranchSpec[]
}

export interface ForkSessionResult {
  parentSessionId: string
  forkUpToSeq: number
  zeroCopyLcm: boolean
  sessions: HarnessSession[]
}

export interface AddressingResolution {
  tier: 1 | 2 | 3 | 4 | 5
  session?: HarnessSession
  spec?: AgentSpec
  broadcast?: boolean
}

export interface HandoffInput {
  runId: string
  fromSessionId: string
  target: string
  reason: string
  payload?: unknown
  crossAvatar?: boolean
  deliveryKey?: string
  autoStart?: boolean
}

export interface HandoffResult {
  ok: true
  deduplicated: boolean
  tier: 1 | 2 | 3 | 4 | 5
  hop: number
  crossAvatar: boolean
  fromSessionId: string
  toSessionId: string
  deliveryKey: string
  boardMessageId?: string
}

export interface WaitConditionInput {
  runId: string
  forSessionId?: string
  waitFor: 'board_message' | 'task_done' | 'task_update' | 'session_state' | 'any_event'
  targetSessionId?: string
  targetTaskId?: string
  targetState?: HarnessState
  topic?: string
  afterSeq?: number
  timeoutMs?: number
  signal?: AbortSignal
}

export interface ReadBoardResult {
  messages: ReturnType<HarnessStore['readBoardMessages']>
  redactedCount: number
  session: HarnessSession
  mergedTaintTags: string[]
}

export interface WaitResult {
  matched: boolean
  timedOut: boolean
  tokensConsumed: 0
  event?: HarnessEvent
  boardMessages?: ReturnType<HarnessStore['readBoardMessages']>
  redactedCount?: number
  task?: SharedTask | null
  session?: HarnessSession | null
}

export interface WorkflowAgentStepSpec {
  handle: string
  prompt: string
  role?: string
  agentSpecId?: string
  runtimeId?: string
  model?: string
  workspaceMode?: WorkspaceMode | WorkspaceModeV4
  sandboxTier?: SandboxTier
  readOnly?: boolean
  systemPrompt?: string
  outputSchema?: Record<string, unknown>
  strictOutputSchema?: boolean
  maxTurns?: number
  timeoutMs?: number
}

export interface WorkflowStepInput {
  id?: string
  tool?: string
  args?: Record<string, unknown>
  agent?: WorkflowAgentStepSpec
}

export interface RunWorkflowInput {
  runId: string
  sessionId?: string
  source?: SpawnSource
  isAgentTurn?: boolean
  mode: WorkflowMode
  failFast?: boolean
  handles?: Readonly<Record<string, string>>
  steps: readonly WorkflowStepInput[]
  /** Aborts with the caller's request, so a workflow nobody is waiting for stops. */
  signal?: AbortSignal
}

export interface WorkflowStepOutcome {
  id: string
  tool: string
  output: unknown
  sessionId?: string
  reusedSession?: boolean
  error?: string
}

export interface RunWorkflowResult {
  mode: WorkflowMode
  results: WorkflowStepOutcome[]
  handles?: Record<string, string>
}

export interface StallDetectionReport {
  checked: number
  blockedSessions: HarnessSession[]
  /** Live sessions newly reported as silent. They keep running. */
  quietSessions: HarnessSession[]
}

export interface SessionProgressTracker {
  lastProgressAt: number
  lastSignature: string
  noProgressPolls: number
  /** When the current silence began, once the owner has been told about it. */
  quietSince?: number
}

export function isolatedGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  }
}

export function defaultWorktreePreparer(input: WorktreePreparationInput): WorktreePreparationResult {
  const target = resolveDefaultWorktreeTarget(input.repoCwd)
  const baseCwd = target.baseCwd
  const worktreesRoot = join(target.worktreesRoot, input.runId)
  const worktreePath = join(worktreesRoot, input.sessionId)
  const gitEnv = isolatedGitEnv()

  let isGitRepo = false
  try {
    const out = execFileSync('git', ['-C', baseCwd, 'rev-parse', '--is-inside-work-tree'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      env: gitEnv,
    }).trim()
    isGitRepo = out === 'true'
  } catch {
    isGitRepo = false
  }

  if (!isGitRepo) {
    return { worktreePath, usedGitWorktree: false }
  }

  mkdirSync(worktreesRoot, { recursive: true })
  const branchName = input.branchName ?? `harness/${input.runId}/${input.sessionId}`.replace(/[^a-zA-Z0-9/_-]/g, '-')
  if (existsSync(worktreePath)) {
    try {
      const existingOut = execFileSync('git', ['-C', worktreePath, 'rev-parse', '--is-inside-work-tree'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        env: gitEnv,
      }).trim()
      if (existingOut === 'true') {
        return { worktreePath, usedGitWorktree: true, branchName }
      }
    } catch {
      return { worktreePath, usedGitWorktree: false }
    }
    return { worktreePath, usedGitWorktree: false }
  }

  try {
    execFileSync(
      'git',
      ['-C', baseCwd, 'worktree', 'add', '-b', branchName, worktreePath, input.baseRef ?? 'HEAD'],
      { stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv },
    )
    return { worktreePath, usedGitWorktree: true, branchName }
  } catch {
    return { worktreePath, usedGitWorktree: false }
  }
}

export interface QueuedSessionLaunch {
  runId: string
  sessionId: string
  op?: 'launch' | 'resume'
  launch: LaunchSessionInput
  enqueuedAt: number
  reason: string
}

export interface SpecEnforcementOverrides {
  effort?: AgentEffort
  egress?: AgentSpecEgress | null
  command?: string | null
  args?: string[]
  workspacePermission?: string
  memoryScope?: string
  budget?: {
    maxTokens?: number
    maxTurns?: number
    timeoutMs?: number
    maxCostUsd?: number
  } | null
}

export interface HarnessCoreState {
  readonly store: HarnessStore
  readonly bootEpoch: string
  readonly maxConcurrentSessions: number
  readonly stallThresholdMs: number
  readonly maxNoProgressPolls: number
  readonly wakeupCoalesceMs: number
  readonly deltaThrottleMs: number
  readonly nowMs: () => number
  readonly runtimeRegistry?: RuntimeRegistry
  readonly modelPort?: ChatModelPort
  readonly triageModel?: ChatModelPort
  readonly workBrainDir?: string
  readonly defaultLoopTools?: (session: HarnessSession, run: HarnessRun) => readonly HarnessLoopTool[]
  readonly outboundGate?: OutboundGate
  readonly outboundExecutor?: OutboundExecutor
  readonly freezeRunOutboundIntents?: (runId: string, owner: string, reason: string) => Promise<void> | void
  readonly cancelRunHelpers?: (runId: string, reason: string) => Promise<void> | void
  readonly resolveCwd: (input: {
    owner: string
    cwd?: string
    defaultCwd?: string | null
    parentCwd?: string
  }) => string
  readonly worktreePreparer: WorktreePreparer
  readonly remoteWorkspacePreparer?: WorktreePreparer
  readonly codingExecutor: CodingExecutorHooks
  readonly terminateProcess: (pid?: number, pgid?: number) => Promise<void>
  readonly runCanaryProbeOnSpawn: boolean
  readonly memoryRouter?: MemoryRouter
  readonly dualBrain?: DualBrainKB
  readonly appStore?: Store
  readonly resolveStreamSession?: HarnessEngineOptions['resolveStreamSession']
  readonly egressBroker?: unknown
  readonly specSync?: AgentSpecSyncService
  readonly policyGate?: UnifiedPolicyGate
  readonly hookBus?: HookBus
  readonly toolRegistry?: ToolRegistry
  readonly skillLoader?: SkillLoader
  readonly mcpClientHub?: McpClientHub
  readonly egressBrokerSocketPath?: string
  readonly loopbackProxyPort?: number
  readonly caCertPath?: string
  readonly sessionTokenSecret?: string
  readonly coreMcpServerUrl?: string
  readonly agentReadCeiling?: (runtimeId: string) => ProviderCeiling
  readonly enableStdioMcpMount: boolean
  readonly mcpDbPath?: string
  readonly mcpBrainsDir?: string
  readonly onLearningSignal?: (signal: LearningSignal) => void | Promise<void>
  chiefContinuation?: ChiefTurnContinuation

  readonly listeners: Set<(event: HarnessEvent) => void>
  readonly sseListeners: Set<(event: CanonicalSseEvent) => void>
  readonly progress: Map<string, SessionProgressTracker>
  readonly tools: Map<string, RegisteredEngineTool>
  readonly executions: Map<string, Promise<void>>
  readonly loops: Map<string, HarnessAgentLoop>
  readonly lcmManagers: Map<string, LcmContextManager>
  readonly runtimeHandles: Map<string, RuntimeSessionHandle>
  readonly launchingSessions: Set<string>
  /** Live agent requests blocked on an owner decision, keyed by approvalId. */
  readonly approvalWaiters: Map<string, {
    settle: (outcome: ApprovalWaiterOutcome) => void
    expired?: () => boolean
  }>
  readonly finishContracts: Map<string, SessionFinishContractState>
  readonly sessionStyles: Map<string, SessionStylePlaybookState>
  readonly sessionToolsDeny: Map<string, Set<string>>
  readonly inflightSpawns: Map<string, Promise<SpawnResult>>
  readonly inflightHandoffs: Map<string, Promise<HandoffResult>>
  readonly launchQueue: LaunchQueue
  readonly sessionRetryCounts: Map<string, number>
  readonly activeToolCalls: Map<string, number>
  onSessionTurnSettled?: (sessionId: string, summaryText: string, stoppedReason?: string) => Promise<void> | void
  onSessionSlotFreed?: () => void

  closed: boolean

  emitAndRecordEvent(input: {
    runId: string
    sessionId?: string | null
    kind: string
    taintTags?: readonly string[]
    payload?: unknown
    artifactSha256?: string | null
    nowMs?: number
    canonicalSse?: { event: CanonicalSseEventName; payload?: Record<string, unknown> }
  }): HarnessEvent
  emitSseEvent(event: CanonicalSseEvent): void
  emitTransientDelta(runId: string, sessionId: string, channel: 'text' | 'reasoning', delta: string): void
  flushDeltaBuffer(sessionId?: string): void
  onTaskCompleted?: (task: SharedTask, sourceSessionId: string | null, nowMs: number) => void
  maybeTransitionRunToWaiting(runId: string, nowMs?: number): void
  recordProgress(sessionId: string, signature?: string): void
  assertKnownRuntimeId(runtimeId: string): void
  validateWorkspaceMode(workspaceMode: WorkspaceMode | WorkspaceModeV4): void
  validateSandboxFloor(runtimeId: string, sandboxTier: SandboxTier): void
  resolveRuntimeAdapter(runtimeId: string): RuntimeAdapter | undefined
  resolveSessionAllowedTools(
    session: HarnessSession | null,
    candidateToolNames: readonly string[],
    parentAllowedTools?: readonly string[],
  ): Set<string>
}
