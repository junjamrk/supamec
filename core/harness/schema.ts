import { immutableSet } from '../sdk/collections.ts'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { ORCHESTRATION_MESSAGE_KINDS } from '../storage/migrations/066-orchestration.ts'
import { agentSessionLevelSchema, stricterSessionLevel, type AgentSessionLevel } from '../policy/autonomy.ts'
import type { RuntimeSensitivity } from '../runtime/types.ts'
import {
  AGENT_SPEC_V4_COLUMNS,
  AGENT_SPEC_V5_COLUMNS,
  DURABLE_AGENT_LOOP_SQL,
  durableAgentLoopMigration,
  durableRequestBootEpochMigration,
  DYNAMIC_HARNESS_SQL,
  dynamicHarnessMigration,
  ensureAgentSpecsSchema as ensureAgentSpecsSchemaMigration,
  ensureDurableAgentLoopSchema as ensureDurableAgentLoopSchemaMigration,
  ensureDynamicHarnessSchema as ensureDynamicHarnessSchemaMigration,
  ensureHarnessV3Schema as ensureHarnessV3SchemaMigration,
  ensureHarnessV4Schema as ensureHarnessV4SchemaMigration,
  HARNESS_V3_FIXES_SQL,
  harnessV3FixesMigration,
  SESSIONS_V4_TABLE_SQL,
} from '../storage/migrations/index.ts'
import {
  AGENT_EFFORTS,
  PROVIDER_CEILINGS,
  SANDBOX_TIERS,
  WORKSPACE_MODES as WORKSPACE_MODES_V4,
  agentEffortSchema,
  agentSpecBudgetSchema,
  agentSpecEgressSchema,
  agentSpecSchema,
  providerCeilingSchema,
  sandboxTierSchema,
  workspaceModeSchema as workspaceModeV4Schema,
  type AgentEffort,
  type AgentSpec as AgentSpecV4,
  type AgentSpecBudget,
  type AgentSpecEgress,
  type ProviderCeiling,
  type SandboxTier,
  type WorkspaceMode as WorkspaceModeV4,
} from './agent-spec.ts'

import { extractCanonicalRuntimeId, isExternalCliRuntime } from './runtime-ids.ts'
export { EXTERNAL_CLI_RUNTIMES, extractCanonicalRuntimeId, isExternalCliRuntime } from './runtime-ids.ts'

export {
  AGENT_EFFORTS,
  PROVIDER_CEILINGS,
  SANDBOX_TIERS,
  WORKSPACE_MODES_V4,
  agentEffortSchema,
  agentSpecBudgetSchema,
  agentSpecEgressSchema,
  agentSpecSchema,
  providerCeilingSchema,
  sandboxTierSchema,
  workspaceModeV4Schema,
  type AgentEffort,
  type AgentSpecV4,
  type AgentSpecBudget,
  type AgentSpecEgress,
  type ProviderCeiling,
  type SandboxTier,
  type WorkspaceModeV4,
}

export const WORKSPACE_MODES = ['inherit', 'worktree', 'microvm', 'remote'] as const
export type WorkspaceMode = (typeof WORKSPACE_MODES)[number]
export const workspaceModeSchema = z.enum(WORKSPACE_MODES)
export type AgentSpec = AgentSpecV4

/**
 * Exact 4 states for runs and sessions (`running | waiting | blocked | stopped`).
 */
export const HARNESS_STATES = ['running', 'waiting', 'blocked', 'stopped'] as const
export type HarnessState = (typeof HARNESS_STATES)[number]
export const harnessStateSchema = z.enum(HARNESS_STATES)

export const TASK_STATUSES = ['open', 'claimed', 'ready_for_verification', 'done', 'blocked', 'cancelled'] as const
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

export const ABORT_INTENTS = ['interrupt', 'kill', 'stop_run'] as const
export type AbortIntent = (typeof ABORT_INTENTS)[number]
export const abortIntentSchema = z.enum(ABORT_INTENTS)

export const FORK_MODES = ['native', 'transcript_clone', 'summary_snapshot'] as const
export type ForkMode = (typeof FORK_MODES)[number]
export const forkModeSchema = z.enum(FORK_MODES)

export const SESSION_KINDS = ['chief', 'coordinator', 'worker', 'helper'] as const
export type SessionKind = (typeof SESSION_KINDS)[number]
export const sessionKindSchema = z.enum(SESSION_KINDS)

export const DIFF_NOTE_STATUSES = ['pending', 'sent', 'resolved'] as const
export type DiffNoteStatus = (typeof DIFF_NOTE_STATUSES)[number]
export const diffNoteStatusSchema = z.enum(DIFF_NOTE_STATUSES)

export const INTERNAL_RUNTIMES: ReadonlySet<string> = immutableSet([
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

export const SANDBOX_PRIVILEGE_RANK: Readonly<Record<SandboxTier, number>> = {
  seatbelt_ro: 0,
  seatbelt_egress: 1,
  microvm: 2,
  srt: 3,
  seatbelt_rw: 4,
  ssh_remote: 5,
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

/** The taint tags that describe what a session's own result may contain. */
export function sessionSensitivityTags(
  session: { readonly taintTags: readonly string[]; readonly maxSensitivity: RuntimeSensitivity },
): string[] {
  return mergeTaintTags(session.taintTags, session.maxSensitivity === 'normal' ? [] : [session.maxSensitivity])
}

/** Told to a caller in place of content it may not read. */
export const WITHHELD_RESULT = 'private result, readable by the owner only'

/** Whether a session may receive content carrying these taint tags. */
export function canSessionReadTaint(
  reader: { readonly runtimeId: string; readonly providerCeiling: ProviderCeiling },
  taintTags: readonly string[],
): boolean {
  const sensitivity = sensitivityFromTaintTags(taintTags)
  return !(sensitivity === 'l4' && isExternalCliRuntime(reader.runtimeId))
    && isSensitivityPermitted(sensitivity, reader.providerCeiling)
}

export function isFirstPartyModelPrefix(model: string, prefixes: readonly string[] = []): boolean {
  const lowerModel = model.trim().toLowerCase()
  if (
    lowerModel.startsWith('internal/') ||
    lowerModel.startsWith('local/') ||
    lowerModel.startsWith('first-party/')
  ) {
    return true
  }
  return prefixes.some(raw => {
    const prefix = raw.trim().toLowerCase()
    return Boolean(prefix) && lowerModel.startsWith(prefix)
  })
}

export function resolveProviderSensitivityCeiling(
  model: string,
  runtimeId: string,
  explicitCeiling?: ProviderCeiling,
  firstPartyPrefixes: readonly string[] = [],
): ProviderCeiling {
  const canonicalRuntime = extractCanonicalRuntimeId(runtimeId)
  const isExternalRuntime = isExternalCliRuntime(runtimeId)
  const lowerModel = model.trim().toLowerCase()

  const isFirstPartyModel = isFirstPartyModelPrefix(lowerModel, firstPartyPrefixes)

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
      : INTERNAL_RUNTIMES.has(canonicalRuntime) && (!lowerModel || lowerModel === 'default')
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

/**
 * I4: an agent-spawned child never holds more autonomy than its parent and never auto-sends; the
 * owner spawning from the UI sets the level directly.
 */
export function clampChildAutonomy(
  requested: AgentSessionLevel | undefined,
  parent: AgentSessionLevel,
  source: SpawnSource,
): AgentSessionLevel {
  if (source === 'owner_ui') return requested ?? parent
  return stricterSessionLevel(stricterSessionLevel(requested ?? parent, parent), 'ask')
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
  kind: sessionKindSchema.optional(),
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
  autonomy: agentSessionLevelSchema,
  budgetTokens: z.number().int().min(0),
  usedTokens: z.number().int().min(0),
  turns: z.number().int().min(0).optional(),
  inputTokens: z.number().int().min(0).optional(),
  cachedInputTokens: z.number().int().min(0).optional(),
  outputTokens: z.number().int().min(0).optional(),
  costUsd: z.number().min(0).optional(),
  state: harnessStateSchema,
  blockedReason: z.string().nullable(),
  stopRequestedAt: z.number().int().nullable(),
  exitCode: z.number().int().nullable(),
  summary: z.string().nullable(),
  abortIntent: abortIntentSchema.nullable().optional(),
  hasLiveExec: z.boolean().optional(),
  desiredModel: z.string().nullable().optional(),
  appliedModel: z.string().nullable().optional(),
  desiredPermission: z.string().nullable().optional(),
  appliedPermission: z.string().nullable().optional(),
  appliedEvidence: z.string().nullable().optional(),
  forkMode: forkModeSchema.nullable().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  /** Sent by the runs routes once DiffService has read the working tree; never stored. */
  branch: z.string().optional().describe('The branch checked out in the working tree; absent when detached or unknown.'),
  diffStat: z.object({ additions: z.number().int().nonnegative(), deletions: z.number().int().nonnegative() }).strict().optional()
    .describe('Lines added and removed in the working tree, against the same base as the session diff.'),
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

export { ORCHESTRATION_MESSAGE_KINDS }
export const orchestrationMessageKindSchema = z.enum(ORCHESTRATION_MESSAGE_KINDS)
export type OrchestrationMessageKind = z.infer<typeof orchestrationMessageKindSchema>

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
export type OrchestrationMessage = BoardMessage & { kind: OrchestrationMessageKind }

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

export const boardMessageAckSchema = z.object({
  msgId: z.string().min(1),
  sessionId: z.string().min(1),
  ackedAt: z.number().int(),
})
export type BoardMessageAck = z.infer<typeof boardMessageAckSchema>

export const diffNoteSchema = z.object({
  noteId: z.string().min(1),
  runId: z.string().min(1),
  sessionId: z.string().min(1),
  worktreeId: z.string().min(1),
  filePath: z.string().min(1),
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
  body: z.string(),
  diffIdentity: z.string().min(1),
  status: diffNoteStatusSchema,
  createdAt: z.number().int(),
  sentAt: z.number().int().nullable(),
})
export type DiffNote = z.infer<typeof diffNoteSchema>

export {
  DYNAMIC_HARNESS_SQL,
  dynamicHarnessMigration,
}

export const toolReplayPolicies = ['safe', 'unsafe'] as const
export type ToolReplayPolicy = (typeof toolReplayPolicies)[number]

export interface DurableTranscriptToolCall {
  callId: string
  name: string
  argumentsJson: string
}

export interface ModelPromptContext {
  scope: string
  prefix: string
}

export type TranscriptAppend = Omit<DurableTranscriptMessage, 'sessionId' | 'seq' | 'createdAt' | 'toolCalls'> & {
  toolCalls?: readonly DurableTranscriptToolCall[]
  modelContext?: ModelPromptContext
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
  mainQuestion: string | null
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

export {
  AGENT_SPEC_V4_COLUMNS,
  AGENT_SPEC_V5_COLUMNS,
  DURABLE_AGENT_LOOP_SQL,
  durableAgentLoopMigration,
  durableRequestBootEpochMigration,
  HARNESS_V3_FIXES_SQL,
  harnessV3FixesMigration,
  SESSIONS_V4_TABLE_SQL,
}

export function ensureHarnessV3Schema(db: DatabaseSync | { exec(sql: string): unknown }): void {
  ensureHarnessV3SchemaMigration(db)
}

export function ensureDurableAgentLoopSchema(db: { exec(sql: string): unknown }): void {
  ensureDurableAgentLoopSchemaMigration(db)
}

export function ensureDynamicHarnessSchema(db: DatabaseSync | { exec(sql: string): unknown }): void {
  ensureDynamicHarnessSchemaMigration(db)
}

export function ensureAgentSpecsSchema(db: DatabaseSync | { exec(sql: string): unknown }): void {
  ensureAgentSpecsSchemaMigration(db)
}

export function ensureHarnessV4Schema(db: DatabaseSync | { exec(sql: string): unknown }): void {
  ensureHarnessV4SchemaMigration(db)
}

export const checkpointSummary = z.object({
  id: z.string(),
  phase: z.enum(['capturing', 'ready', 'reverting', 'reverted', 'unavailable']),
  files: z.array(z.string()),
  startedAt: z.number().int(),
})
export type CheckpointSummary = z.infer<typeof checkpointSummary>
