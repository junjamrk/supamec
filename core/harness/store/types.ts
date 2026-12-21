import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ApiVerificationReceipt } from '../../api/schemas.ts'
import type { AgentSessionLevel } from '../../policy/autonomy.ts'
import type { RuntimeSensitivity, SandboxTier } from '../../runtime/adapter.ts'
import type {
  AbortIntent,
  AgentEffort,
  AgentSpecBudget,
  AgentSpecEgress,
  ForkMode,
  HarnessSession,
  HarnessState,
  HarnessTrustTag,
  OrchestrationMessageKind,
  ProviderCeiling,
  SessionKind,
  SharedTask,
  TaskStatus,
  WorkspaceMode,
  WorkspaceModeV4,
} from '../schema.ts'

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
  autonomy?: AgentSessionLevel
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
  kind?: OrchestrationMessageKind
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
  requiresVerification?: boolean
  verificationReceipt?: ApiVerificationReceipt | null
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
  autonomy?: AgentSessionLevel
  budget?: AgentSpecBudget | null
  toolsDeny?: readonly string[]
  mcpServers?: readonly unknown[]
  skills?: readonly string[]
  triggers?: readonly unknown[]
  dailyCheckins?: boolean
  effort?: AgentEffort
  enabled?: boolean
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

export function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((v): v is string => typeof v === 'string')
  } catch {
    return []
  }
}

export function parseJsonSafe(raw: unknown): unknown {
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

export function withSavepoint<T>(db: DatabaseSync, work: () => T): T {
  db.exec('SAVEPOINT harness_store')
  try {
    const value = work()
    db.exec('RELEASE harness_store')
    return value
  } catch (error) {
    db.exec('ROLLBACK TO harness_store; RELEASE harness_store')
    throw error
  }
}
