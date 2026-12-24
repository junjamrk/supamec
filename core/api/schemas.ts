// Browser-safe response contracts. This module and its imports have no Node runtime dependencies.
import { z } from 'zod'
import {
  conversationSchema, fieldsSchema, initiativeSchema, instantSchema, messageRefSchema, participantRefSchema, obligationSchema, observationErrorSchema,
  observationSchema, publicChangeSchema, streamSchema,
} from '../domain.ts'
import {
  WORKSPACE_MODES,
  agentSpecHttpPatchSchema,
  agentSpecHttpUpsertSchema,
} from '../harness/agent-spec.ts'
import { gapSchema, linkSchema } from '../ports.ts'
import { autonomyLevelSchema } from '../policy/autonomy.ts'
import { automationPlanSchema } from '../proactivity/automation-plan.ts'
import { eventTriggerFields } from '../proactivity/scheduler/events.ts'
import { apiErrorSchema, sseEvents } from './contract.ts'

export const personalFeedStatusResponse = z.object({sources:z.array(z.object({
  name:z.string().min(1),link:linkSchema,ready:z.boolean(),openGaps:z.number().int().nonnegative(),localVerification:z.boolean(),
}))})
export const healthResponse = z.object({ ok: z.literal(true) })
export const conversationsResponse = z.object({ items: z.array(conversationSchema.extend({
  lastMessage: z.object({ id: publicChangeSchema.shape.id, occurredAt: instantSchema, summary: z.string() }).nullable(),
})) })
export const messagesResponse = z.object({ items: z.array(publicChangeSchema), next: z.string().optional() })
export const freshnessState = z.enum(['FRESH', 'SWR', 'EXPIRED'])
export const entityResponse = z.object({
  entityKey: z.string(), entityType: z.string(), fields: fieldsSchema, freshness: freshnessState,
  last_confirmed_at: instantSchema, last_changed_at: instantSchema, usable: z.boolean(),
  error: observationErrorSchema.optional(),
})
export const recordedObservation = observationSchema.and(z.object({ id: z.number().int(), recorded_at: instantSchema }))
export const observationsResponse = z.object({ items: z.array(recordedObservation) })
export const ledgerResponse = z.object({
  pending_me: z.array(obligationSchema), waiting_other: z.array(obligationSchema),
  done_today: z.array(obligationSchema), life: z.array(obligationSchema), verificationIncomplete:z.boolean().optional(),
})
const privateObligation=obligationSchema.and(z.object({
  progress: z.object({ kind: z.enum(['done','progress','rescheduled']), event: z.string(), quote: z.string() }).optional(),
  counterparty: z.object({ ref: z.string(), name: z.string() }).optional(),
  sourceNames:z.record(z.string()).optional(),waitingFor:z.string().max(80).optional(),deadlineBasis:z.enum(['explicit','next_day_end','relative','inferred']).optional(),confidence:z.enum(['high','medium','low']).optional(),urgency:z.enum(['immediate','today','soon','fyi']).optional(),tier:z.enum(['L0','L1','L2','L3']).optional(),freshness:z.enum(['FRESH','SWR','EXPIRED','UNVERIFIED']).optional(),checkedAt:instantSchema.nullable().optional(),owner:z.string(),project:z.string(),sourceTitle:z.object({zh:z.string(),en:z.string()}),actionVersion:z.string().optional(),actionAsOf:instantSchema.optional(),undoUntil:instantSchema.optional()}))
export const personalLedgerResponse=ledgerResponse.extend({
  snoozed:z.array(privateObligation).default([]),pending_me:z.array(privateObligation),waiting_other:z.array(privateObligation),done_today:z.array(privateObligation),life:z.array(privateObligation),
})
export const capabilityResult = z.object({
  query: z.string(), at: instantSchema, status: z.enum(['ok', 'error']), count: z.number().int(),
  error: observationErrorSchema.optional(),
})
export type CapabilityResult = z.infer<typeof capabilityResult>
export const connectorStatus = z.object({
  name: z.string(), link: linkSchema, gaps: z.array(gapSchema.extend({ stream: streamSchema.optional() })),
  error: z.string().optional(),
})
export const mecPathsSchema = z.object({
  rootDir: z.string().min(1),
  stateDir: z.string().min(1),
  configPath: z.string().min(1),
  dbPath: z.string().min(1),
  agentsDir: z.string().min(1),
  skillsDir: z.string().min(1),
  pluginsDir: z.string().min(1),
  brainsDir: z.string().min(1),
  workBrainDir: z.string().min(1),
  privateBrainDir: z.string().min(1),
  vmDir: z.string().min(1),
  filesDir: z.string().min(1),
})
export type ApiMecPaths = z.infer<typeof mecPathsSchema>

export const statusResponse = z.object({
  connectors: z.array(connectorStatus),
  capabilities: z.array(z.object({ name: z.string(), latest: capabilityResult.nullable(), queries: z.array(capabilityResult) })),
  paths: mecPathsSchema.optional(),
})
export const apiEventSchema = sseEvents({
  'session.updated': z.object({ id: z.string() }),
  'session.alert': z.object({
    id: z.string().regex(/^[a-f0-9]{64}$/u), kind: z.enum(['waiting', 'deadline', 'app']),
    at: z.number().int(), sessionId: z.string().optional(),
    // Only an app's own notice carries words; the other kinds never quote a message.
    text: z.string().max(240).optional(),
  }).strict(),
  'session.removed': z.object({ id: z.string() }),
  'change.ingested': publicChangeSchema,
  'observation.recorded': recordedObservation,
  'connector.status': connectorStatus,
  cancelled_oob: z.object({
    owner: z.string(), stream: z.string(),
    clearedLoopIds: z.array(z.string()),
    abortedPreResearchCount: z.number().int().nonnegative(), timestampMs: z.number(),
  }),
})
export type ApiEvent = z.infer<typeof apiEventSchema>
const refs = z.array(z.string())
const tick = z.number().int().safe()
const anchorRef = z.object({event:messageRefSchema,stream:streamSchema})
export const messageContextResponse = anchorRef.extend({
  owner:z.string(),title:z.string(),focus:messageRefSchema,checkedAt:tick,
  items:z.array(z.object({id:messageRefSchema,stream:streamSchema,author:participantRefSchema,name:z.string(),own:z.boolean(),
    role:z.enum(['human','bot','agent']),at:tick,text:z.string()})),
  before:messageRefSchema.nullable(),after:messageRefSchema.nullable(),gaps:z.array(z.object({from:instantSchema,to:instantSchema})),
  related:z.object({decisions:z.array(z.number().int().positive()),watches:refs,knowledge:refs,obligations:refs}),
})
export const personalDecisionResponse = z.object({
  id:z.number().int().positive(), watchId:z.string(), owner:z.string(), project:z.string(), generation:z.number().int(),
  choice:z.enum(['silent','wait','verify','digest','remind_owner']), reason:z.string(), at:tick.optional(),
  asOf:tick, nextCheckAt:tick.nullable(), policyVersion:z.string(), triggerRef:z.string(), evidenceRefs:refs, knowledgeRefs:refs,
  messageAnchors:z.array(anchorRef.extend({evidenceRef:z.string().regex(/^reply-check\/[1-9]\d*$/u).optional()})).optional(),observationRef:z.string().regex(/^observation\/private\/[1-9]\d*$/u).optional(),
  discoveryRef:z.string().regex(/^discovery\/[a-f0-9]{64}$/u).optional(),
})
export const personalBriefingsResponse=z.object({windows:z.array(z.object({
  slot:tick,since:tick,cut:tick,timeZone:z.string(),items:z.array(z.object({group:z.enum(['added','escalated','completed']),item:privateObligation})),
  watches:z.array(personalDecisionResponse),
}))})
export const personalReceiptResponse = z.object({id:z.string(), owner:z.string(), watchId:z.string(), project:z.string(), decisionId:z.number().int().positive(),
    generation:z.number().int(), obligationId:z.string().nullable(), channel:z.literal('private-inbox'), level:z.literal('watch'),
    deliveredAt:tick, dedupeKey:z.string(), reason:z.string(), evidenceRefs:refs, knowledgeRefs:refs})
export const personalInboxResponse = z.object({
  items:z.array(personalReceiptResponse),
  nextCursor:z.string().nullable(), hasMore:z.boolean(),sourceIssues:z.array(z.object({
    source:z.string(),title:z.object({zh:z.string(),en:z.string()}).optional(),kind:z.enum(['auth_missing_scope','not_found','timeout','unavailable','feed_offline','feed_catching_up','history_gap','local_unverified']),
    scope:z.string().optional(),openGaps:z.number().int().positive().optional(),
  })).optional(),
})
export const responseSchemas = {
  health: healthResponse, conversations: conversationsResponse, messages: messagesResponse, entity: entityResponse,
  observations: observationsResponse, ledger: ledgerResponse, status: statusResponse, events: apiEventSchema, error: apiErrorSchema,
}

export const knowledgeVersionResponse = z.object({
  id: z.string(), revision: z.number().int().positive().safe(), project: z.string(), subject: z.string(),
  value: z.string(), validFrom: tick, validTo: tick.nullable(), recordedAt: tick,
  source: z.object({kind:z.enum(['document','message','observation']), ref:z.string(), version:z.string(), anchor:z.string()}),
})
export const personalKnowledgeResponse = z.object({
  documentState:z.enum(['accepted','candidate','absent','ambiguous']).optional(),
  excerpt:z.object({heading:z.string(),text:z.string(),startLine:z.number().int().positive(),endLine:z.number().int().positive()}).optional(),
  version: knowledgeVersionResponse, valueKind: z.enum(['duration_ms','text','mixed']), previousRevision: z.number().int().positive().safe().nullable(), currentRevision: z.number().int().positive().safe().nullable(), canEdit: z.boolean(),
})
export const personalCorrectionRequest = z.object({
  requestId: z.string().uuid().transform(id => id.toLowerCase()), baseRevision: z.number().int().positive().safe(), value: z.string().min(1).max(4096),
}).strict()
export const personalCorrectionResponse = z.object({
  version: knowledgeVersionResponse, impact: z.object({ watches:refs, decisions:z.array(z.number().int().positive()), drafts:refs }),
})

export const deskDispositionSchema = z.enum(['interrupt', 'ledger', 'brief'])
export const deskReplyStatusSchema = z.enum(['pending', 'verified', 'answered_unverified'])

export const deskSubItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  category: z.string(),
  priority: z.enum(['P0', 'P1', 'P2', 'P3']),
  dueAt: instantSchema.nullable(),
}).strict()

export const deskCardSchema = z.object({
  id: z.string(),
  stream: z.string().nullable(),
  title: z.string(),
  project: z.string(),
  category: z.string(),
  priority: z.enum(['P0', 'P1', 'P2', 'P3']),
  disposition: z.enum(['interrupt', 'ledger']),
  state: z.enum(['pending_me', 'waiting_other', 'snoozed', 'answered_unverified', 'open', 'promoted']),
  dueAt: instantSchema.nullable(),
  pendingSince: instantSchema.nullable(),
  freshness: z.enum(['FRESH', 'SWR', 'EXPIRED', 'UNVERIFIED']),
  itemCount: z.number().int().positive(),
  items: z.array(deskSubItemSchema),
  entityKey: z.string().nullable().optional(),
  waitingFor: z.string().optional(),
  reason: z.string().optional(),
  replyStatus: deskReplyStatusSchema.optional(),
  unverifiedReplyRef: z.string().nullable().optional(),
  verificationBadge: z.enum(['verifier_independent', 'slow_tail_converged', 'verified', 'unverified', 'self_healed']).optional(),
  slowSourceLabel: z.string().optional(),
  cancelledOob: z.boolean().optional(),
}).strict()

export const deskBriefItemSchema = z.object({
  id: z.string(),
  kind: z.enum(['obligation', 'candidate', 'learning', 'dream', 'gap']),
  title: z.string(),
  project: z.string(),
  category: z.string(),
  disposition: z.literal('brief'),
  reason: z.string(),
  dueAt: instantSchema.nullable(),
  stream: z.string().nullable().optional(),
  entityKey: z.string().nullable().optional(),
}).strict()

/**
 * External Desk API contract (`GET /api/desk`):
 * Strictly exposes `pending_me` (1-conversation-1-card), `waiting_other`, `brief`, and `suppressed_count`.
 * Zero `L0–L3` or `T0–T3` tier numbers.
 */
export const deskResponse = z.object({
  pending_me: z.array(deskCardSchema),
  waiting_other: z.array(deskCardSchema),
  brief: z.array(deskBriefItemSchema),
  suppressed_count: z.number().int().nonnegative(),
  perceptionStats: z.object({
    phaticCollapsedCount: z.number().int().nonnegative(),
    stateLabel: z.string(),
    totalIngestedCount: z.number().int().nonnegative().optional(),
    deterministicRatio: z.number().optional(),
  }).optional(),
  releaseBoundary: z.enum(['git_commit', 'agent_completed', 'window_focus_5s', 'mic_released_15s']).optional(),
}).strict()

export type DeskCard = z.infer<typeof deskCardSchema>
export type DeskBriefItem = z.infer<typeof deskBriefItemSchema>
export type DeskResponse = z.infer<typeof deskResponse>

// ---- Harness & Living KB API Schemas ----

export const apiSandboxTierSchema = z.enum(['seatbelt_ro', 'seatbelt_rw', 'seatbelt_egress', 'srt', 'microvm', 'ssh_remote'])
export const apiSensitivitySchema = z.enum(['normal', 'l4', 'unknown'])
export const apiWorkspaceModeSchema = z.enum(WORKSPACE_MODES)
export const apiHarnessStateSchema = z.enum(['running', 'waiting', 'blocked', 'stopped'])
export const apiDreamTriggerKindSchema = z.enum(['idle', 'session_end', 'nightly', 'manual'])

export const harnessCreateRunRequest = z.object({
  owner: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1).max(240),
  goal: z.string().max(4000).optional(),
  originStream: z.string().trim().min(1).nullable().optional(),
  origin_stream: z.string().trim().min(1).nullable().optional(),
  originRef: z.string().trim().min(1).nullable().optional(),
  origin_ref: z.string().trim().min(1).nullable().optional(),
  maxDepth: z.number().int().min(0).max(8).optional(),
  max_depth: z.number().int().min(0).max(8).optional(),
  maxChildren: z.number().int().min(1).max(64).optional(),
  max_children: z.number().int().min(1).max(64).optional(),
  budgetTokens: z.number().int().min(0).optional(),
  budget_tokens: z.number().int().min(0).optional(),
}).strict()

export const harnessUpsertSpecRequest = agentSpecHttpUpsertSchema

export const harnessPatchSpecRequest = agentSpecHttpPatchSchema

export const harnessAddAgentRequest = z.object({
  spec_id: z.string().trim().min(1).optional(),
  specId: z.string().trim().min(1).optional(),
  runtime_id: z.string().trim().min(1).optional(),
  runtimeId: z.string().trim().min(1).optional(),
  model: z.string().trim().max(160).optional(),
  role: z.string().trim().min(1).max(120).optional(),
  workspace_mode: apiWorkspaceModeSchema.optional(),
  workspaceMode: apiWorkspaceModeSchema.optional(),
  sandbox_tier: apiSandboxTierSchema.optional(),
  sandboxTier: apiSandboxTierSchema.optional(),
  max_sensitivity: apiSensitivitySchema.optional(),
  maxSensitivity: apiSensitivitySchema.optional(),
  cwd: z.string().trim().min(1).optional(),
  source: z.enum(['agent', 'owner_ui', 'system']).optional(),
  summary: z.string().max(1000).optional(),
  prompt: z.string().min(1).max(16_000).optional(),
  system_prompt: z.string().max(16_000).optional(),
  systemPrompt: z.string().max(16_000).optional(),
  auto_start: z.boolean().optional(),
  autoStart: z.boolean().optional(),
  max_turns: z.number().int().min(1).max(20).optional(),
  maxTurns: z.number().int().min(1).max(20).optional(),
  post_result_to_board: z.boolean().optional(),
  postResultToBoard: z.boolean().optional(),
  skip_canary_probe: z.boolean().optional(),
  skipCanaryProbe: z.boolean().optional(),
  request_id: z.string().trim().min(1).max(160).optional(),
  requestId: z.string().trim().min(1).max(160).optional(),
}).strict().refine(
  v => Boolean((v.spec_id ?? v.specId) || (v.runtime_id ?? v.runtimeId)),
  { message: 'spec_id or runtime_id is required' },
)

export const harnessSteerRequest = z.object({
  message: z.string().trim().min(1).max(8000),
  action: z.enum(['steer', 'conclude_now', 'rethink', 'interrupt']).optional(),
}).strict()

export const harnessSwitchModelRequest = z.object({
  model: z.string().trim().min(1).max(160).optional(),
  targetModel: z.string().trim().min(1).max(160).optional(),
  target_model: z.string().trim().min(1).max(160).optional(),
  provider_ceiling: apiSensitivitySchema.optional(),
  providerCeiling: apiSensitivitySchema.optional(),
  targetProviderCeiling: apiSensitivitySchema.optional(),
}).strict().refine(
  v => Boolean(v.model ?? v.targetModel ?? v.target_model),
  { message: 'model is required' },
)

export const verificationReceiptSchema = z.object({
  receiptId: z.string().trim().min(1),
  verifierSessionId: z.string().trim().min(1),
  verifierRole: z.string().trim().min(1),
  passed: z.boolean(),
  groundingScore: z.number().min(0).max(1),
  evidenceRefs: z.array(z.string().trim().min(1)),
  commandOutputs: z.array(z.object({
    command: z.string(),
    exitCode: z.number().int(),
  })).optional(),
  reason: z.string().optional(),
  verifiedAt: z.number().int(),
}).strict()
export type ApiVerificationReceipt = z.infer<typeof verificationReceiptSchema>

export const harnessStopRunRequest = z.object({
  reason: z.string().trim().max(500).optional(),
}).strict()

export const memoryPauseRequest = z.object({
  paused: z.boolean(),
  reason: z.string().trim().max(500).optional(),
}).strict()

export const dreamPageConsolidationRequest = z.object({
  slug: z.string().trim().min(1).max(240),
  title: z.string().trim().max(240).optional(),
  compiledTruth: z.string().max(32_000).optional(),
  compiled_truth: z.string().max(32_000).optional(),
  timelineEntry: z.string().max(4000).optional(),
  timeline_entry: z.string().max(4000).optional(),
  appendTimeline: z.boolean().optional(),
  append_timeline: z.boolean().optional(),
  wikilinks: z.array(z.string().trim().min(1)).optional(),
  sensitivity: apiSensitivitySchema.optional(),
  sourceRef: z.string().trim().max(256).optional(),
  source_ref: z.string().trim().max(256).optional(),
}).strict()

export const memoryDreamRequest = z.object({
  trigger_kind: apiDreamTriggerKindSchema.optional(),
  triggerKind: apiDreamTriggerKindSchema.optional(),
  brain: z.enum(['private', 'work']).optional(),
  pages: z.array(dreamPageConsolidationRequest).max(100).optional(),
}).strict()

export const memoryDreamRevertRequest = z.object({
  reason: z.string().trim().max(500).optional(),
}).strict()

export const memoryMorningBriefSchema = z.object({
  dream_id: z.string(),
  pages_updated: z.number().int().nonnegative(),
  summary: z.string(),
  status: z.string(),
  diff_summary: z.string(),
  created_at: z.number().int(),
}).strict()

export const memoryPauseResponse = z.object({
  paused: z.boolean(),
  reason: z.string(),
  updated_at: z.number().int(),
}).strict()

export const memoryDreamDiffResponse = z.object({
  dream_id: z.string(),
  brain: z.enum(['private', 'work']).optional(),
  status: z.string().optional(),
  pages_updated: z.number().int().nonnegative().optional(),
  base_sha: z.string().optional(),
  head_sha: z.string().nullable().optional(),
  diff_summary: z.string().optional(),
  diff: z.string(),
  files_changed: z.array(z.string()),
}).strict()

export const memoryDreamRevertResponse = z.object({
  dream_id: z.string(),
  status: z.string(),
  regression_sample_path: z.string(),
  revert_commit_sha: z.string().optional(),
  dream_run: z.unknown().optional(),
}).strict()

export const harnessRunsResponse = z.object({
  runs: z.array(z.unknown()),
  sessions: z.array(z.unknown()),
  board_messages: z.array(z.unknown()),
  shared_tasks: z.array(z.unknown()),
  tasks: z.array(z.unknown()).optional(),
  specs: z.array(z.unknown()),
}).strict()

export const harnessStopRunResponse = z.object({
  run: z.unknown(),
  stopped_sessions: z.array(z.unknown()).optional(),
  outbox_frozen: z.literal(true),
}).strict()

export const harnessBoardPostRequest = z.object({
  from_session_id: z.string().trim().min(1).optional(),
  fromSessionId: z.string().trim().min(1).optional(),
  to_session_id: z.string().trim().min(1).nullable().optional(),
  toSessionId: z.string().trim().min(1).nullable().optional(),
  topic: z.enum(['status', 'result', 'handoff', 'question', 'decision', 'alert']).default('status'),
  body: z.string().trim().min(1).max(16_000),
  trust_tag: z.enum(['owner_verified', 'repo_declared', 'agent_dreamed', 'third_party_untrusted']).optional(),
  trustTag: z.enum(['owner_verified', 'repo_declared', 'agent_dreamed', 'third_party_untrusted']).optional(),
}).strict()

export const harnessKillSessionRequest = z.object({
  reason: z.string().trim().max(500).optional(),
  cascade_children: z.boolean().optional(),
  cascadeChildren: z.boolean().optional(),
}).strict()

export const harnessDiffNoteCreateRequest = z.object({
  file_path: z.string().trim().min(1).max(500).optional(),
  filePath: z.string().trim().min(1).max(500).optional(),
  start_line: z.number().int().min(1).optional(),
  startLine: z.number().int().min(1).optional(),
  end_line: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
  body: z.string().trim().min(1).max(4000),
  diff_identity: z.string().trim().min(1).max(200).optional(),
  diffIdentity: z.string().trim().min(1).max(200).optional(),
}).strict()

export const harnessDiffNoteSendRequest = z.object({
  note_ids: z.array(z.string().trim().min(1)).max(100).optional(),
  noteIds: z.array(z.string().trim().min(1)).max(100).optional(),
}).strict()

export const learningSignalPostRequest = z.object({
  proposal_id: z.string().trim().min(1).optional(),
  proposalId: z.string().trim().min(1).optional(),
  action: z.enum(['confirm', 'dismiss']).optional(),
  kind: z.enum([
    'draft_approved_unmodified',
    'draft_edited',
    'draft_rejected_explicit',
    'draft_expired_unattended',
    'funnel_feedback',
    'claim_corrected',
    'dream_reverted',
    'harness_trajectory',
    'verdict_violation',
    'disclosure_corrected',
    'code_review_feedback',
    'tool_policy_rejected',
    'verbal_correction',
  ]).optional(),
  scope_key: z.string().trim().max(240).optional(),
  scopeKey: z.string().trim().max(240).optional(),
  brain: z.enum(['private', 'work']).optional(),
  sensitivity: apiSensitivitySchema.optional(),
  payload: z.record(z.unknown()).optional(),
}).strict()

export const memoryPagePutRequest = z.object({
  title: z.string().trim().max(240).optional(),
  compiled_truth: z.string().max(64_000).optional(),
  compiledTruth: z.string().max(64_000).optional(),
  timeline_entry: z.string().max(8000).optional(),
  timelineEntry: z.string().max(8000).optional(),
  append_timeline: z.boolean().optional(),
  appendTimeline: z.boolean().optional(),
  wikilinks: z.array(z.string().trim().min(1)).optional(),
  sensitivity: apiSensitivitySchema.optional(),
  trust_tag: z.enum(['owner_verified', 'repo_declared', 'agent_dreamed', 'third_party_untrusted']).optional(),
  trustTag: z.enum(['owner_verified', 'repo_declared', 'agent_dreamed', 'third_party_untrusted']).optional(),
  source_ref: z.string().trim().max(256).optional(),
  sourceRef: z.string().trim().max(256).optional(),
  commit_message: z.string().trim().max(300).optional(),
  commitMessage: z.string().trim().max(300).optional(),
}).strict()

export const memoryClaimPostRequest = z.object({
  action: z.enum(['reconcile', 'retract']).default('reconcile'),
  claim_id: z.string().trim().min(1).optional(),
  claimId: z.string().trim().min(1).optional(),
  brain: z.enum(['private', 'work']).default('work'),
  subject_id: z.string().trim().min(1).max(240).optional(),
  subjectId: z.string().trim().min(1).max(240).optional(),
  predicate: z.string().trim().min(1).max(160).optional(),
  qualifier: z.string().trim().max(160).optional(),
  value: z.unknown().optional(),
  effect: z.enum(['repeats', 'changes', 'ends', 'unrelated']).optional(),
  trust_tag: z.enum(['owner_verified', 'repo_declared', 'agent_dreamed', 'third_party_untrusted']).optional(),
  trustTag: z.enum(['owner_verified', 'repo_declared', 'agent_dreamed', 'third_party_untrusted']).optional(),
  sensitivity: apiSensitivitySchema.optional(),
  source_ref: z.string().trim().max(256).optional(),
  sourceRef: z.string().trim().max(256).optional(),
  reason: z.string().trim().max(500).optional(),
}).strict()

const routineMatch = z.object({
  ...eventTriggerFields,
  eventKind: z.string().min(1).optional(),
  source: z.string().min(1).optional(),
  stream: z.string().min(1).optional(),
  category: z.string().min(1).optional(),
  sender: z.string().min(1).optional(),
  textPattern: z.string().optional(),
  glob: z.string().optional(),
  paths: z.array(z.string().min(1)).optional(),
  cooldownMs: z.number().int().nonnegative().optional(),
  timeZone: z.string().trim().min(1).max(80).optional(),
  wakeOnFirst: z.boolean().optional(),
}).strict()

const routineFields = z.object({
  title: z.string().trim().min(1).max(240),
  agentSpecId: z.string().min(1),
  kind: z.enum(['cron', 'event', 'watch_diff', 'sla_due', 'daily_checkin']),
  scheduleExpr: z.string().trim().min(1).max(120).optional()
    .describe('Five-field cron, an interval, or comma-separated local times such as 09:00,13:30,18:30.'),
  match: routineMatch.optional(),
}).strict()

export const routineCreateRequest = routineFields.extend({
  plan: automationPlanSchema.extend({
    origin: z.literal('owner'),
    silentWhenIdle: z.boolean().default(true),
  }),
})

export const routinePatchRequest = routineFields.partial().extend({
  match: routineMatch.extend({ builtin: z.enum(['briefing', 'look_around', 'dream']).optional() }).optional(),
  plan: automationPlanSchema.optional(),
  state: z.enum(['active', 'paused', 'parked']).optional(),
})

export const presenceUpdateRequest = z.object({
  front_app: z.string().trim().max(200).optional(),
  frontApp: z.string().trim().max(200).optional(),
  focus: z.string().trim().max(200).optional(),
  idle_seconds: z.number().min(0).optional(),
  idleSeconds: z.number().min(0).optional(),
  idle: z.number().min(0).optional(),
  locked: z.boolean().optional(),
  in_meeting: z.boolean().optional(),
  inMeeting: z.boolean().optional(),
  mic_active: z.boolean().optional(),
  micActive: z.boolean().optional(),
  mic_busy: z.boolean().optional(),
  micBusy: z.boolean().optional(),
  charging: z.boolean().nullable().optional(),
  on_ac_power: z.boolean().nullable().optional(),
  onAcPower: z.boolean().nullable().optional(),
  battery_percent: z.number().min(0).max(100).nullable().optional(),
  batteryPercent: z.number().min(0).max(100).nullable().optional(),
  can_notify: z.boolean().optional(),
  canNotify: z.boolean().optional(),
  can_notify_at: z.number().int().optional(),
  canNotifyAt: z.number().int().optional(),
  source: z.string().trim().max(80).optional(),
  ts: z.number().int().optional(),
  updated_at: z.number().int().optional(),
  updatedAt: z.number().int().optional(),
  active_repo_path: z.string().trim().max(500).optional(),
  activeRepoPath: z.string().trim().max(500).optional(),
  git_branch: z.string().trim().max(200).optional(),
  gitBranch: z.string().trim().max(200).optional(),
  git_changed: z.boolean().optional(),
  gitChanged: z.boolean().optional(),
  sanitized_window_title: z.string().trim().max(120).optional(),
  sanitizedWindowTitle: z.string().trim().max(120).optional(),
}).strict()

export type PresenceUpdatePayload = z.infer<typeof presenceUpdateRequest>

export interface NormalizedApiPresenceSnapshot {
  owner: string
  frontApp: string
  focus: string
  inMeeting: boolean
  micActive: boolean
  charging: boolean | null
  batteryPercent?: number | null
  locked: boolean
  idleSeconds: number
  canNotify: boolean
  canNotifyAt: number
  updatedAt: number
  source: 'state_probe' | 'osascript' | 'manual'
  activeRepoPath?: string
  gitBranch?: string
  sanitizedWindowTitle?: string
}

export function normalizeApiPresenceSnapshot(
  owner: string,
  raw: PresenceUpdatePayload,
  nowMs = Date.now(),
): NormalizedApiPresenceSnapshot {
  const updatedAt = raw.updatedAt ?? raw.updated_at ?? raw.ts ?? nowMs
  const canNotify = raw.canNotify ?? raw.can_notify ?? true
  const canNotifyAt = raw.canNotifyAt ?? raw.can_notify_at ?? (canNotify ? updatedAt : 0)
  const chargingRaw = raw.charging ?? raw.onAcPower ?? raw.on_ac_power
  const batteryRaw = raw.batteryPercent ?? raw.battery_percent
  const batteryPercent = typeof batteryRaw === 'number' && Number.isFinite(batteryRaw)
    ? Math.max(0, Math.min(100, Math.round(batteryRaw)))
    : null
  const source = raw.source === 'osascript' || raw.source === 'manual' ? raw.source : 'state_probe'
  const activeRepoPath = (raw.activeRepoPath ?? raw.active_repo_path)?.trim()
  const gitBranch = (raw.gitBranch ?? raw.git_branch)?.trim()
  const sanitizedWindowTitle = (raw.sanitizedWindowTitle ?? raw.sanitized_window_title)?.trim()
  return {
    owner,
    frontApp: String(raw.frontApp ?? raw.front_app ?? '').trim(),
    focus: String(raw.focus ?? '').trim(),
    inMeeting: Boolean(raw.inMeeting ?? raw.in_meeting ?? false),
    micActive: Boolean(raw.micActive ?? raw.mic_active ?? raw.micBusy ?? raw.mic_busy ?? false),
    charging: typeof chargingRaw === 'boolean' ? chargingRaw : null,
    batteryPercent,
    locked: Boolean(raw.locked ?? false),
    idleSeconds: Math.max(0, Number(raw.idleSeconds ?? raw.idle_seconds ?? raw.idle ?? 0) || 0),
    canNotify: Boolean(canNotify),
    canNotifyAt: Number.isFinite(canNotifyAt) ? Number(canNotifyAt) : 0,
    updatedAt: Number.isFinite(updatedAt) ? Number(updatedAt) : nowMs,
    source,
    ...(activeRepoPath ? { activeRepoPath } : {}),
    ...(gitBranch ? { gitBranch } : {}),
    ...(sanitizedWindowTitle ? { sanitizedWindowTitle } : {}),
  }
}

export const windowCaptureRequest = z.object({
  requestId: z.string().trim().min(1).optional(),
  request_id: z.string().trim().min(1).optional(),
  ok: z.boolean(),
  appName: z.string().trim().max(200).optional(),
  app_name: z.string().trim().max(200).optional(),
  windowTitle: z.string().trim().max(240).optional(),
  window_title: z.string().trim().max(240).optional(),
  repoPath: z.string().trim().max(500).optional(),
  repo_path: z.string().trim().max(500).optional(),
  gitBranch: z.string().trim().max(200).optional(),
  git_branch: z.string().trim().max(200).optional(),
  ocrTextSnippet: z.string().max(16_000).optional(),
  ocr_text_snippet: z.string().max(16_000).optional(),
  imageBase64: z.string().max(8_000_000).optional(),
  image_base64: z.string().max(8_000_000).optional(),
  error: z.string().trim().max(500).optional(),
}).strict().refine(
  v => Boolean(v.requestId ?? v.request_id),
  { message: 'requestId is required' },
)
export type WindowCapturePayload = z.infer<typeof windowCaptureRequest>

export const policySimulateToolRequest = z.object({
  mode: z.literal('tool'),
  toolName: z.string().trim().min(1).optional(),
  tool_name: z.string().trim().min(1).optional(),
  args: z.record(z.unknown()).optional(),
  caller: z.string().trim().min(1).optional(),
  agentSpecId: z.string().trim().min(1).optional(),
  agent_spec_id: z.string().trim().min(1).optional(),
  sensitivity: apiSensitivitySchema.optional(),
  approvalGranted: z.boolean().optional(),
  approval_granted: z.boolean().optional(),
}).strict()

export const policySimulateOutboundRequest = z.object({
  mode: z.literal('outbound'),
  owner: z.string().trim().min(1).optional(),
  scopeKey: z.string().trim().min(1).optional(),
  scope_key: z.string().trim().min(1).optional(),
  stream: z.string().trim().min(1).optional(),
  text: z.string().max(32_000).optional(),
  op: z.string().trim().min(1).optional(),
  audience: z.string().trim().min(1).optional(),
  trustTags: z.array(z.string().trim().min(1)).optional(),
  trust_tags: z.array(z.string().trim().min(1)).optional(),
  targetKind: z.string().trim().min(1).optional(),
  target_kind: z.string().trim().min(1).optional(),
  initiativeOverride: z.union([z.number().int().min(0).max(4), initiativeSchema]).optional(),
  initiative_override: z.union([z.number().int().min(0).max(4), initiativeSchema]).optional(),
  levelOverride: autonomyLevelSchema.optional(),
  level_override: autonomyLevelSchema.optional(),
}).strict()

export const policySimulateRequest = z.discriminatedUnion('mode', [
  policySimulateToolRequest,
  policySimulateOutboundRequest,
]).superRefine((val, ctx) => {
  if (val.mode === 'tool' && !(val.toolName ?? val.tool_name)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'toolName is required',
      path: ['toolName'],
    })
  }
})
export type PolicySimulateRequest = z.infer<typeof policySimulateRequest>

export const policySimulateToolResponse = z.object({
  mode: z.literal('tool'),
  decision: z.enum(['allow', 'require_approval', 'deny']),
  reason: z.string(),
  matchedRules: z.array(z.string()),
  taintRisk: z.boolean(),
  effectiveSensitivity: apiSensitivitySchema,
  egressAllowed: z.boolean(),
}).strict()

export const policySimulateOutboundResponse = z.object({
  mode: z.literal('outbound'),
  initiativeLevel: z.union([z.number().int().min(0).max(4), initiativeSchema]),
  configuredLevel: autonomyLevelSchema,
  effectiveLevel: autonomyLevelSchema,
  redlineHits: z.array(z.string()),
  loophole5TrustDowngrade: z.boolean(),
  circuitBreakerRemainingQuota: z.number().int().nonnegative(),
  allowedWithoutApproval: z.boolean(),
  reason: z.string(),
}).strict()

export const policySimulateResponse = z.discriminatedUnion('mode', [
  policySimulateToolResponse,
  policySimulateOutboundResponse,
])
export type PolicySimulateResponse = z.infer<typeof policySimulateResponse>

export const unifiedPolicyDialSetRequest = z.object({
  scope_key: z.string().trim().min(1).optional(),
  scopeKey: z.string().trim().min(1).optional(),
  field: z.enum(['autonomyLevel', 'initiative']),
  value: z.union([initiativeSchema, autonomyLevelSchema]),
}).strict()

export const proposalActionRequest = z.object({
  action: z.enum(['confirm', 'dismiss', 'undo']),
  reason: z.string().trim().max(500).optional(),
}).strict()

export const openLoopActionRequest = z.object({
  action: z.enum(['done', 'snooze', 'ignore', 'reopen']),
  until: z.string().optional(),
  reason: z.string().trim().max(500).optional(),
}).strict()

export const pluginActionRequest = z.object({
  id: z.string().trim().min(1).optional(),
  enabled: z.boolean().optional(),
}).strict()

export const mcpServerUpsertRequest = z.object({
  id: z.string().trim().min(1).max(120),
  transport: z.enum(['stdio', 'streamable-http']).optional(),
  command: z.string().trim().min(1).optional(),
  args: z.array(z.string()).optional(),
  cwd: z.string().trim().min(1).optional(),
  env: z.record(z.string()).optional(),
  sandbox: z.enum(['none', 'seatbelt', 'srt']).optional(),
  readOnly: z.boolean().optional(),
  allowNetwork: z.boolean().optional(),
  url: z.string().url().optional(),
  headers: z.record(z.string()).optional(),
  bearerToken: z.string().optional(),
  vaultSecretRef: z.string().optional(),
  allowLoopback: z.boolean().optional(),
  enabled: z.boolean().optional(),
  sensitivityCeiling: apiSensitivitySchema.optional(),
  requiresApproval: z.boolean().optional(),
  connect: z.boolean().optional(),
}).passthrough()

export const harnessApprovalResolveRequest = z.object({
  decision: z.enum(['approve_once', 'always_allow_rule', 'deny']),
  reason: z.string().trim().max(500).optional(),
}).strict()

export const workspaceActiveUpdateRequest = z.object({
  workspaceRoot: z.string().trim().min(1).nullable().optional(),
  workspace_root: z.string().trim().min(1).nullable().optional(),
  path: z.string().trim().min(1).nullable().optional(),
  reason: z.string().trim().max(240).optional(),
}).strict()

export const policyElevationGrantRequest = z.object({
  capability: z.enum(['l4', 'ssh_remote', '*']).default('*'),
  specId: z.string().trim().min(1).optional(),
  spec_id: z.string().trim().min(1).optional(),
  reason: z.string().trim().max(500).optional(),
}).strict()
