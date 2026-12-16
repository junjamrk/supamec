import { z } from 'zod'
import { verificationReceiptSchema } from '../../api/schemas.ts'
import { messageRefSchema, participantRefSchema, streamSchema } from '../../domain.ts'
import { agentSessionLevelSchema, autonomyLevelSchema } from '../../policy/autonomy.ts'
import { TRUST_TAGS } from '../../knowledge/trust.ts'
import {
  harnessStateSchema,
  providerCeilingSchema,
  sandboxTierSchema,
  sessionKindSchema,
  spawnModeSchema,
  spawnSourceSchema,
  taskStatusSchema,
  trustTagSchema,
  workflowModeSchema,
  workspaceModeV4Schema,
} from '../schema.ts'

export const spawnTaskShardSchema = z.object({
  taskId: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1),
  description: z.string().optional(),
  requiredRole: z.string().trim().min(1).optional(),
  dependsOn: z.array(z.string().trim().min(1)).optional(),
  requiresVerification: z.boolean().optional(),
}).strict()

export const spawnSchema = z.object({
  mode: spawnModeSchema,
  count: z.number().int().min(1).max(32).optional(),
  tasks: z.array(spawnTaskShardSchema).optional(),
  agentSpecId: z.string().trim().min(1).optional(),
  specId: z.string().trim().min(1).optional(),
  kind: sessionKindSchema.optional(),
  runtimeId: z.string().trim().min(1).optional(),
  model: z.string().trim().optional(),
  providerCeiling: providerCeilingSchema.optional(),
  role: z.string().trim().min(1).optional(),
  workspaceMode: workspaceModeV4Schema.optional(),
  cwd: z.string().trim().min(1).optional(),
  sandboxTier: sandboxTierSchema.optional(),
  readOnly: z.boolean().optional(),
  toolsDeny: z.array(z.string().trim().min(1)).optional(),
  nativeSessionId: z.string().trim().min(1).nullable().optional(),
  forkUpToSeq: z.number().int().min(1).optional(),
  taintTags: z.array(z.string().trim().min(1)).optional(),
  maxSensitivity: providerCeilingSchema.optional(),
  autonomy: agentSessionLevelSchema.optional(),
  budgetTokens: z.number().int().min(0).optional(),
  summary: z.string().optional(),
  prompt: z.string().min(1).max(16_000).optional(),
  systemPrompt: z.string().max(16_000).optional(),
  autoStart: z.boolean().optional(),
  maxTurns: z.number().int().min(1).max(20).optional(),
  postResultToBoard: z.boolean().optional(),
  requestId: z.string().trim().min(1).max(160).optional(),
  source: spawnSourceSchema.optional(),
  parentSessionId: z.string().trim().min(1).nullable().optional(),
  skipCanaryProbe: z.boolean().optional(),
}).strict()

export const postBoardSchema = z.object({
  fromSessionId: z.string().trim().min(1).optional(),
  toSessionId: z.string().trim().min(1).nullable().optional(),
  topic: z.string().trim().min(1).optional(),
  body: z.string().min(1),
  trustTag: trustTagSchema.optional(),
  taintTags: z.array(z.string().trim().min(1)).optional(),
}).strict()

export const readBoardSchema = z.object({
  sessionId: z.string().trim().min(1).optional(),
  topic: z.string().trim().min(1).optional(),
  sinceMs: z.number().int().optional(),
  unackedOnly: z.boolean().optional(),
  ack: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).optional(),
}).strict()

export const messageAgentSchema = z.object({
  fromSessionId: z.string().trim().min(1).optional(),
  toSessionId: z.string().trim().min(1),
  topic: z.string().trim().min(1).default('direct'),
  body: z.string().min(1),
  trustTag: trustTagSchema.optional(),
  taintTags: z.array(z.string().trim().min(1)).optional(),
}).strict()

export const waitSchema = z.object({
  waitFor: z.enum(['board_message', 'task_done', 'task_update', 'session_state', 'any_event']),
  forSessionId: z.string().trim().min(1).optional(),
  targetSessionId: z.string().trim().min(1).optional(),
  targetTaskId: z.string().trim().min(1).optional(),
  targetState: harnessStateSchema.optional(),
  topic: z.string().trim().min(1).optional(),
  afterSeq: z.number().int().min(0).optional(),
  timeoutMs: z.number().int().min(0).max(300_000).optional(),
}).strict()

export const taskCreateSchema = z.object({
  taskId: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1),
  description: z.string().optional(),
  requiredRole: z.string().trim().min(1).nullable().optional(),
  dependsOn: z.array(z.string().trim().min(1)).optional(),
  requiresVerification: z.boolean().optional(),
}).strict()

export const taskClaimSchema = z.object({
  taskId: z.string().trim().min(1),
  sessionId: z.string().trim().min(1).optional(),
  expectedVersion: z.number().int().min(1).optional(),
}).strict()

export const taskUpdateSchema = z.object({
  taskId: z.string().trim().min(1),
  expectedVersion: z.number().int().min(1),
  status: taskStatusSchema.optional(),
  resultSummary: z.string().nullable().optional(),
  claimedBySessionId: z.string().trim().min(1).nullable().optional(),
  requiresVerification: z.boolean().optional(),
  verificationReceipt: verificationReceiptSchema.nullable().optional(),
}).strict()

export const taskVerifySchema = z.object({
  taskId: z.string().trim().min(1),
  verifierSessionId: z.string().trim().min(1).optional(),
  verifierRole: z.string().trim().min(1).optional(),
  decision: z.enum(['approve', 'reject']),
  evidence: z.string().trim().min(1),
  evidenceRefs: z.array(z.string().trim().min(1)).optional(),
  groundingScore: z.number().min(0).max(1).optional(),
  rejectionReason: z.string().trim().min(1).optional(),
  expectedVersion: z.number().int().min(1).optional(),
}).strict()

export const steerSchema = z.object({
  sessionId: z.string().trim().min(1),
  message: z.string().min(1),
  action: z.enum(['steer', 'conclude_now', 'rethink', 'interrupt']).default('steer'),
}).strict()

export const interruptSchema = z.object({
  sessionId: z.string().trim().min(1),
  reason: z.string().trim().min(1).optional(),
}).strict()

export const switchModelSchema = z.object({
  sessionId: z.string().trim().min(1).optional(),
  targetModel: z.string().trim().min(1),
  targetProviderCeiling: providerCeilingSchema.optional(),
}).strict()

export const killSchema = z.object({
  sessionId: z.string().trim().min(1),
  reason: z.string().trim().min(1).optional(),
  cascadeChildren: z.boolean().default(true),
}).strict()

export const handoffToAgentSchema = z.object({
  target: z.string().trim().min(1),
  reason: z.string().trim().min(1).max(4_000),
  fromSessionId: z.string().trim().min(1).optional(),
  payload: z.unknown().optional(),
  crossAvatar: z.boolean().optional(),
  deliveryKey: z.string().trim().min(1).max(160).optional(),
  autoStart: z.boolean().optional(),
}).strict()

export const harnessControlSchema = z.object({
  action: z.enum(['list_runs', 'steer', 'interrupt', 'switch_model', 'stop_run', 'resume', 'kill']),
  runId: z.string().trim().min(1).optional(),
  sessionId: z.string().trim().min(1).optional(),
  message: z.string().trim().min(1).max(4_000).optional(),
  prompt: z.string().trim().min(1).max(4_000).optional(),
  reason: z.string().trim().min(1).max(400).optional(),
  targetModel: z.string().trim().min(1).max(160).optional(),
  cascadeChildren: z.boolean().default(true),
}).strict()

export const workflowAgentStepSchema = z.object({
  handle: z.string().trim().min(1).max(120),
  prompt: z.string().min(1).max(16_000),
  role: z.string().trim().min(1).max(120).optional(),
  agentSpecId: z.string().trim().min(1).max(160).optional(),
  runtimeId: z.string().trim().min(1).optional(),
  model: z.string().trim().max(160).optional(),
  workspaceMode: workspaceModeV4Schema.optional(),
  sandboxTier: sandboxTierSchema.optional(),
  readOnly: z.boolean().optional(),
  systemPrompt: z.string().max(16_000).optional(),
  outputSchema: z.record(z.unknown()).optional(),
  strictOutputSchema: z.boolean().optional(),
  maxTurns: z.number().int().min(1).max(64).optional(),
  timeoutMs: z.number().int().min(100).max(600_000).optional(),
}).strict()

export const runWorkflowSchema = z.object({
  mode: workflowModeSchema,
  failFast: z.boolean().optional(),
  handles: z.record(z.string().trim().min(1)).optional(),
  steps: z.array(z.object({
    id: z.string().trim().min(1).optional(),
    tool: z.string().trim().min(1).optional(),
    args: z.record(z.unknown()).optional(),
    agent: workflowAgentStepSchema.optional(),
  }).strict().refine(s => Boolean(s.tool) !== Boolean(s.agent), {
    message: 'Each workflow step must specify either tool or agent (exclusively)',
  })).min(1),
}).strict()

export const queryKbSchema = z.object({
  query: z.string().trim().min(1).max(300),
  limit: z.number().int().min(1).max(20).optional(),
}).strict()

export const harnessCreateDraftSchema = z.object({
  target: streamSchema,
  targetKind: z.enum(['dm', 'group', 'topic', 'agent']),
  text: z.string().trim().min(1).max(2000),
  replyTo: messageRefSchema.optional(),
  project: z.string().trim().min(1).max(120).optional(),
  sourceRef: z.string().trim().min(1).max(256),
  audience: z.array(participantRefSchema).default([]),
  actionKind: z.enum(['message', 'business_write', 'git_push_or_mr']).optional(),
  contextScopeKey: z.string().trim().min(1).max(256).optional(),
  ownerHasSentToTarget: z.boolean().optional(),
  ownerHasPostedInTarget: z.boolean().optional(),
  requestedLevel: autonomyLevelSchema.optional(),
  contactRef: z.string().trim().min(1).optional(),
  category: z.string().trim().min(1).optional(),
  memoryTrustTags: z.array(z.enum(TRUST_TAGS)).optional(),
}).strict()
