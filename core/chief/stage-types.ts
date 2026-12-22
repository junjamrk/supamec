import type { ChiefObligationSummary, UNVERIFIED_BADGE } from '../contract/validate.ts'
import type { Verdict, VerdictViolation } from '../contract/verdict.ts'
import type { HarnessAgentLoop } from '../harness/agent-loop.ts'
import type { HarnessFacade } from '../harness/facade.ts'
import type { LcmContextManager } from '../harness/lcm.ts'
import type { ModelPromptContext } from '../harness/schema.ts'
import type { HarnessStore } from '../harness/store.ts'
import type { SharedTaskWithVerification } from '../harness/store/sessions-and-tasks.ts'
import type { HookBus } from '../hooks/bus.ts'
import type { LearningSignal } from '../knowledge/signals.ts'
import type { TrustTag } from '../knowledge/trust.ts'
import type { ChatModelPort, ChatTurnMessage, ChatTurnUsage, StreamChunk } from '../ports.ts'
import type { ModelPort } from '../ports.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import type { PerceptionStatsSnapshot } from '../proactivity/perception-bridge.ts'
import type { ToolRegistry, GroundingReceipt as ContractGroundingReceipt } from '../tools/registry.ts'
import type { ChiefHostFacts } from './host-facts.ts'
import type { ChiefDispatch } from './dispatch.ts'
import type { ModelRouter } from '../model/router.ts'
import type { ChiefIntentClassification, RecommendedHarnessPlan } from './intent-router.ts'
import type { ChiefToolContext, McpShapeTool, SensitivityLevel, toModelToolSpecs } from './tools.ts'

export interface ChiefLimits {
  maxTurns?: number
  timeoutMs?: number
  maxTotalTokens?: number
  maxToolOutputChars?: number
}

export interface ChiefToolTrace {
  turn: number
  name: string
  args: unknown
  ok: boolean
  elapsedMs: number
  summary: string
}

export interface ChiefMeterSnapshot {
  turns: number
  maxTurns: number
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  totalTokens: number
  maxTotalTokens: number
  elapsedMs: number
  timeoutMs: number
}

export interface ChiefAnswerValidation {
  outcome: 'accepted' | 'degraded'
  badge?: typeof UNVERIFIED_BADGE
  verdict?: Verdict
  violations: VerdictViolation[]
}

export type ChiefVerificationBadge = 'verifier_independent' | 'slow_tail_converged'

export interface ChiefSwarmSubtask {
  id: string
  sourceLabel: string
  run: (signal: AbortSignal) => Promise<{ ok: boolean; summary: string; citations?: readonly string[] }>
}

export type ChiefReadonlyHelperRunner = (input: {
  reason: string
  sources: readonly string[]
  timeoutMs: number
  signal: AbortSignal
}) => Promise<{ ok: boolean; evidence: string; citations?: readonly string[]; timedOutSources?: readonly string[] }>

export interface ChiefAskResult {
  answer: string
  citations: string[]
  draftKeys: string[]
  toolCalls: ChiefToolTrace[]
  meter: ChiefMeterSnapshot
  stoppedReason: 'completed' | 'max_turns' | 'max_tokens' | 'timeout' | 'model_error'
  model: string
  validation?: ChiefAnswerValidation
  intentMode?: ChiefIntentClassification['mode']
  sessionId?: string
  runId?: string
  requestId?: string
  blockedReason?: string
  deduplicated?: boolean
  resumed?: boolean
  replayedTools?: string[]
  interruptedTools?: string[]
  verificationBadge?: ChiefVerificationBadge
  slowSourceLabel?: string
  escalationsUsed?: number
  hostFacts?: ChiefHostFacts
}

export type ChiefStreamChunk = StreamChunk & { result?: ChiefAskResult }

export interface ChiefAskInput {
  mainConversation?: boolean
  question: string
  history?: readonly ChatTurnMessage[]
  sensitivity?: 'normal' | 'l4' | 'unknown'
  model?: string
  limits?: ChiefLimits
  requestId?: string
  sessionId?: string
  runId?: string
  enforceIndependentVerification?: boolean
  precreateDag?: boolean
  swarmSubtasks?: readonly ChiefSwarmSubtask[]
  readonlyHelperRunner?: ChiefReadonlyHelperRunner
  abortSignal?: AbortSignal
  onChunk?: (chunk: ChiefStreamChunk) => void | Promise<void>
}

export interface PostTurnEvolutionPayload {
  owner: string
  runId: string
  sessionId: string
  scopeKey?: string
  appliedRuleIds?: readonly string[]
  question: string
  rawAnswer: string
  validatedAnswer: string
  validationOutcome: 'accepted' | 'degraded'
  violations: ReadonlyArray<{ code: string }>
  turnSensitivity: SensitivityLevel
  toolCalls: ReadonlyArray<ChiefToolTrace>
  failedCallsAndFixes: ReadonlyArray<{ tool: string; error: string; fix?: string }>
  draftKeys: readonly string[]
  stoppedReason: ChiefAskResult['stoppedReason']
  verificationBadge?: ChiefVerificationBadge
  slowSourceLabel?: string
  dispatchedAtMs: number
}

export interface ChiefAgentOptions {
  configuredOwner?: string
  modelRouter?: ModelRouter
  policyGate?: UnifiedPolicyGate
  hookBus?: HookBus
  harness?: HarnessFacade
  toolRegistry?: ToolRegistry
  workspaceSensor?: { getLatest(owner: string): unknown }
  triageModel?: ChatModelPort | ModelPort
  defaultContext?: Omit<ChiefToolContext, 'onCitation' | 'onDraftCreated'>
  resolveWakeupContext?: (sessionId: string) => Omit<ChiefToolContext, 'onCitation' | 'onDraftCreated'> | undefined
  onProactiveTurn?: ChiefToolContext['onProactiveTurn']
  onLearningSignal?: (signal: LearningSignal) => void | Promise<void>
  onAsyncEvolutionDispatch?: (payload: PostTurnEvolutionPayload) => void | Promise<void>
}

export interface SwarmReadonlySubquery {
  source: string
  prompt: string
}

export interface TurnContextState {
  question: string
  requestId: string | undefined
  bootEpoch: string
  sessionId: string
  runId: string
  shouldResume: boolean
  startedAt: number
  stageTimingMs: number
  maxTurns: number
  timeoutMs: number
  maxTotalTokens: number
  maxToolChars: number
  effectiveModel: string
  dispatch: ChiefDispatch
  caller: 'owner' | 'external'
  isFirstPartyModel: boolean
  triageModel?: ChatModelPort | ModelPort
  isTriageFirstParty: boolean
  hasLiveHarnessBackend: boolean
  durableStore: HarnessStore
  harness: HarnessFacade
  policyGate?: UnifiedPolicyGate
  hookBus?: HookBus
  toolRegistry: ToolRegistry
  lcm: LcmContextManager
  intentClassification: ChiefIntentClassification
  harnessPlan: RecommendedHarnessPlan
  perceptionStats?: PerceptionStatsSnapshot
  instructions: string
  modelContext: ModelPromptContext
  contextNonce: string
  turnTools: readonly McpShapeTool[]
  turnToolSpecs: ReturnType<typeof toModelToolSpecs>
  resolvedCtx: ChiefToolContext
  citations: Set<string>
  retrievedAttributionTargets: Array<{ brain: 'work' | 'private'; sourceKind: 'claim' | 'page'; sourceId: string; evidenceSnippet?: string }>
  draftKeys: string[]
  toolCalls: ChiefToolTrace[]
  groundingReceipts: ContractGroundingReceipt[]
  citedTrustTags: Set<TrustTag>
  citedObligations: ChiefObligationSummary[]
  citedEntityKeys: Set<string>
  citedEventRefs: Set<string>
  citedDecisionRefs: Set<string>
  citedKnowledgeRevisions: Set<string>
  citedClaimRevisions: Set<string>
  citedKbPageShas: Set<string>
  recordedCallIds: Set<string>
  rehydratedCallIds: Set<string>
  turnTaintTags: Set<string>
  evolutionScopeKey: string
  appliedRuleIds: string[]
  getTurnSensitivity: () => SensitivityLevel
  recordTurnTaint: (level: SensitivityLevel, tags?: readonly string[]) => void
}

export interface PrecreatedDagPair {
  generateTask: SharedTaskWithVerification
  verifyTask: SharedTaskWithVerification
}

export interface ReadonlyHelperFanoutSpec {
  enabled: boolean
  sandboxTier: 'seatbelt_ro'
  readOnly: true
  toolsDeny: readonly string[]
  maxHelpers: number
  workerRoles: readonly string[]
  noVerifierDagNode: true
}

export interface AdaptivePlanResult {
  mode: ChiefIntentClassification['mode']
  requiresVerification: boolean
  precreatedDag: PrecreatedDagPair | null
  readonlyHelperSpec: ReadonlyHelperFanoutSpec
  escalationPolicy: {
    maxEscalations: 1
    minTokenRemainingRatio: number
    minTimeRemainingRatio: number
    slowTailAbortFraction: number
  }
  ensureMutatingDag: () => PrecreatedDagPair | null
  deriveReadonlySubqueries: (opts?: { timeoutMs?: number }) => Promise<SwarmReadonlySubquery[]>
  fanoutReadonlyHelpers: (opts: {
    subtasks?: readonly ChiefSwarmSubtask[]
    helperRunner?: ChiefReadonlyHelperRunner
    queries?: readonly SwarmReadonlySubquery[]
    reason?: string
    sources?: readonly string[]
    timeoutMs: number
    abortSignal?: AbortSignal
  }) => Promise<SlowTailConvergenceResult>
}

export interface SlowTailConvergenceResult {
  converged: boolean
  timedOut: boolean
  timedOutSources: string[]
  slowSourceLabel?: string
  verificationBadge?: 'slow_tail_converged'
  evidenceSummaries: string[]
  citations: string[]
  completedCount: number
  totalCount: number
}

export interface ActiveSessionEntry {
  loop?: HarnessAgentLoop
  harness: HarnessFacade
  runId: string
  aborted: boolean
}

export interface LoopExecutionOutput {
  loopRes: {
    text: string
    turns: number
    stoppedReason: 'completed' | 'max_turns' | 'budget_exceeded' | 'timeout' | 'aborted' | 'error'
    errorMessage?: string
    resumed: boolean
    replayedTools: string[]
    interruptedTools: string[]
  }
  usage: ChatTurnUsage
  aborted: boolean
  approvalBlockedReason?: string
  failedCallsAndFixes: Array<{ tool: string; error: string; fix?: string }>
  recentToolFailures: Map<string, { tool: string; error: string }>
  escalationsUsed: number
  slowTailMeta?: SlowTailConvergenceResult
}
