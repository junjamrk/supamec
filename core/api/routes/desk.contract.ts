import { z } from 'zod'
import { obligationSchema } from '../../domain.ts'
import { defineRoute } from '../contract.ts'
import { deskResponse, presenceUpdateRequest, windowCaptureRequest } from '../schemas.ts'
import { privateObligationSchema } from './personal.contract.ts'

const count = z.number().int()
const timestamp = z.number().int()
const funnelTier = z.enum(['L0', 'L1', 'L2', 'L3'])
const openFunnelTier = z.enum(['L1', 'L2', 'L3'])
const confidenceLevel = z.enum(['high', 'medium', 'low'])
const urgencyLevel = z.enum(['immediate', 'today', 'soon', 'fyi'])
const funnelFreshness = z.enum(['FRESH', 'SWR', 'EXPIRED', 'UNVERIFIED'])
const digestSlot = z.enum(['morning', 'noon', 'evening'])
const deliveryTarget = z.enum(['mac', 'remote']).describe('Where the next notification would be delivered.')

export const funnelObligationSchema = obligationSchema.and(privateObligationSchema._def.right.partial())
  .describe('An obligation. The private ledger fields are present when the materialized ledger is configured.')

export const funnelCandidateSchema = z.object({
  id: z.string(), owner: z.string(), project: z.string(), tier: openFunnelTier,
  sourceKind: z.enum(['chat_low_conf', 'broadcast', 'ambient_mention', 'unknown_card', 'recognized_card', 'knowledge_conflict', 'sor_conflict']),
  stream: z.string(), anchor: z.string().nullable(), entityKey: z.string().nullable(), sender: z.string().nullable(), template: z.string().nullable(),
  title: z.string(), quote: z.string(), reason: z.string(), confidence: confidenceLevel, urgency: urgencyLevel, dueAt: z.string().nullable(),
  state: z.enum(['open', 'promoted', 'dismissed', 'muted', 'done']), evidence: z.array(z.object({ kind: z.string(), ref: z.string() })),
  occurredAt: z.string(), updatedAt: timestamp,
})

export const funnelItemSchema = z.object({
  stage: z.enum(['S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7']), disposition: z.enum(['brief', 'ledger', 'interrupt']), tier: openFunnelTier,
  kind: z.enum(['obligation', 'candidate']), id: z.string(), title: z.string(), project: z.string(), category: z.string(),
  confidence: confidenceLevel, urgency: urgencyLevel, stream: z.string().nullable().optional(), state: z.string().optional(),
  priority: z.enum(['P0', 'P1', 'P2', 'P3']).optional(), pendingSince: z.string().optional(), freshness: funnelFreshness.optional(),
  checkedAt: z.string().nullable().optional(), dueAt: z.string().nullable().optional(), reason: z.string().optional(),
  item: funnelObligationSchema.optional(), candidate: funnelCandidateSchema.optional(),
})

const funnelItems = z.array(funnelItemSchema)

export const gradedFunnelViewSchema = z.object({
  dispositions: z.object({ interrupt: funnelItems, ledger: funnelItems, brief: funnelItems }),
  L1: funnelItems, L2: funnelItems, L3: funnelItems,
  done_today: z.array(funnelObligationSchema), snoozed: z.array(funnelObligationSchema),
  counts: z.object({
    interrupt: count, ledger: count, brief: count, suppress: count, L1: count, L2: count, L3: count,
    done_today: count, snoozed: count, total_open: count, sensitivity_blocked: count,
  }),
})

export const connectorGapSchema = z.object({
  connector: z.string(), stream: z.string().optional(), from: z.string(), to: z.string(), reason: z.string(),
})

export const observeStatsSchema = z.object({
  total: count, byTier: z.object({ L0: count, L1: count, L2: count, L3: count }), sensitivityBlocked: count, passthrough: count, reviewed: count,
})

export const unrecognizedTemplateSchema = z.object({ template: z.string(), count, sampleEvents: z.array(z.string()) })

export const deadLetterBatchSchema = z.object({
  id: count, scope: z.string(), version: z.string(), batchKey: z.string(), events: z.array(z.string()), attempts: count,
  lastError: z.string(), dead: z.boolean(), createdAt: timestamp, updatedAt: timestamp,
})

const observeFeedback = z.enum(['promote', 'dismiss', 'mute_stream', 'mute_sender', 'mute_template'])

export const observeEntrySchema = z.object({
  id: z.string(), owner: z.string(), project: z.string(), stream: z.string(), anchor: z.string(), kind: z.string(), tier: funnelTier,
  confidence: confidenceLevel, urgency: urgencyLevel, wouldNotify: z.boolean(), sensitivity: z.enum(['normal', 'l4', 'unknown']),
  sensitivityBlocked: z.boolean(), passthrough: z.boolean(), summary: z.string(), quote: z.string(), reason: z.string(),
  dueAt: z.string().nullable(), entityKey: z.string().nullable(), model: z.string(), promptVersion: z.string(),
  feedback: observeFeedback.nullable(), occurredAt: z.string(), recordedAt: timestamp,
})

export const quickMuteSchema = z.object({
  id: z.string(), owner: z.string(), kind: z.enum(['stream', 'sender', 'template']), target: z.string(), label: z.string(),
  active: z.boolean(), createdAt: timestamp, undoneAt: timestamp.nullable(),
})

export const calibrationStatusSchema = z.object({
  unlocked: z.boolean(), elapsedDays: z.number(), calibrateDays: z.number(), totalSamples: count, minSamples: count,
  positiveSamples: count, positiveRate: z.number(), bayesianPositiveRate: z.number(),
})

const digestLedgerEntry = z.object({
  id: z.string(), title: z.string(), project: z.string(), category: z.string(), disposition: z.literal('ledger'), dueAt: z.string().nullable(),
})

export const gradedDigestSchema = z.object({
  owner: z.string(), slot: digestSlot, generatedAt: z.string(), timeZone: z.string(),
  counts: z.object({
    interrupt: count, ledger: count, brief: count, suppress: count, done_today: count, snoozed: count, total_open: count,
    sensitivity_blocked: count, owe_other: count, owed_by_other: count, pending_learnings: count, open_gaps: count, dead_letter_batches: count,
  }),
  sections: z.object({
    interrupt: z.array(z.object({
      id: z.string(), title: z.string(), project: z.string(), category: z.string(), disposition: z.literal('interrupt'),
      dueAt: z.string().nullable(), reason: z.string(),
    })),
    ledger: z.object({ pending_me: z.array(digestLedgerEntry), waiting_other: z.array(digestLedgerEntry) }),
    brief: z.array(z.object({ id: z.string(), title: z.string(), category: z.string(), disposition: z.literal('brief'), reason: z.string() })),
    pending_learnings: z.array(z.object({ id: z.string(), section: z.string(), key: z.string(), proposedValue: z.string(), reason: z.string() })),
  }),
  text: z.string(),
})

export const unifiedBriefingItemSchema = z.object({
  id: z.string(), title: z.string(), project: z.string(), category: z.string(), priority: z.string().optional(),
  disposition: z.enum(['interrupt', 'ledger', 'brief']), dueAt: z.string().nullable(), reason: z.string().optional(),
  changeKind: z.enum(['added', 'escalated', 'completed']).optional(),
})

export const coalescedDigestEntrySchema = z.object({
  entryId: z.string(), scopeKey: z.string(), channel: z.enum(['silent', 'digest', 'decide', 'interrupt']), score: z.number().nullable(),
  title: z.string(), ref: z.string().nullable(), reasons: z.array(z.string()), createdAt: timestamp,
})

export const coalescedDigestSummarySchema = z.object({
  day: z.string(), totalCount: count,
  byScope: z.array(z.object({
    scopeKey: z.string(), count, latestTitle: z.string(), latestAt: timestamp, refs: z.array(z.string()), reasons: z.array(z.string()),
  })),
  entries: z.array(coalescedDigestEntrySchema),
})

export const unifiedBriefingDreamRunSchema = z.object({
  dreamId: z.string(), triggerKind: z.string(), status: z.string(), branchName: z.string(), baseSha: z.string(), headSha: z.string().nullable(),
  pagesUpdated: count, diffSummary: z.string(), diffRef: z.string(), revertRef: z.string(), createdAt: timestamp,
})

export const unifiedBriefingLearningProposalSchema = z.object({
  proposalId: z.string(), source: z.enum(['learning_proposals', 'review_learnings']), kind: z.string(), scopeKey: z.string(),
  status: z.string(), summary: z.string(), payload: z.record(z.unknown()), createdAt: timestamp,
})

export const unifiedBriefingHarnessRunSchema = z.object({
  runId: z.string(), title: z.string(), state: z.string(), originStream: z.string().nullable(), updatedAt: timestamp,
})

export const unifiedBriefingDataGapsSchema = z.object({
  openGaps: z.array(connectorGapSchema),
  deadLetterBatches: z.array(z.object({ id: count, scope: z.string(), attempts: count, lastError: z.string(), updatedAt: timestamp })),
  sensitivityBlocked: count,
})

export const unifiedBriefingMorningNoteSchema = z.object({
  dreamId: z.string().nullable(), triggerKind: z.string().nullable(), status: z.string().nullable(), pagesUpdated: count,
  diffSummary: z.string(), diffRef: z.string().nullable(), revertRef: z.string().nullable(), keepAction: z.string().nullable(),
  undoAction: z.string().nullable(), pendingProposals: count,
})

export const unifiedBriefingPlanesSchema = z.object({
  inbox: z.array(unifiedBriefingItemSchema), brief: z.array(unifiedBriefingItemSchema), suppressedCount: count,
  suppressed: z.array(z.object({ id: z.string(), title: z.string(), project: z.string(), reason: z.string() })),
})

const briefingItems = z.array(unifiedBriefingItemSchema)

export const unifiedBriefingSchema = z.object({
  version: z.literal('3.0'), briefingId: z.string(), sequence: count, contentHash: z.string(), owner: z.string(),
  trigger: z.enum([
    'scheduled_morning', 'scheduled_noon', 'scheduled_evening', 'morning_first_open', 'return_after_30m', 'post_meeting', 'manual',
  ]),
  slot: digestSlot, generatedAt: z.string(), timeZone: z.string(),
  sections: z.object({
    pending_me: briefingItems, waiting_other: briefingItems, completed: briefingItems, funnel_brief: briefingItems,
    coalesced_attention: coalescedDigestSummarySchema, kb_dream_runs: z.array(unifiedBriefingDreamRunSchema),
    learning_proposals: z.array(unifiedBriefingLearningProposalSchema), harness_runs: z.array(unifiedBriefingHarnessRunSchema),
    data_gaps: unifiedBriefingDataGapsSchema,
  }),
  planes: unifiedBriefingPlanesSchema.optional(),
  morningNote: unifiedBriefingMorningNoteSchema.nullable().optional(),
  summaryLine: z.string().nullable().optional(),
  counts: z.object({
    pending_me: count, waiting_other: count, completed: count, funnel_brief: count, coalesced_attention: count, kb_dream_runs: count,
    learning_proposals: count, harness_runs: count, open_gaps: count, dead_letter_batches: count, sensitivity_blocked: count,
  }),
  text: z.string(),
})

export const scenarioPackChannelSchema = z.object({
  channelId: z.string(), kind: z.string(), displayName: z.string(), requiresRedlineCheck: z.boolean(),
})

export const scenarioPackCategorySchema = z.object({ id: z.string(), label: z.string(), description: z.string().optional() })

export const scenarioPackSummarySchema = z.object({
  id: z.string(), displayName: z.string(), version: z.string(), description: z.string().optional(), enabled: z.boolean(),
  channels: z.array(scenarioPackChannelSchema).readonly(), categories: z.array(scenarioPackCategorySchema).readonly(),
  toolCount: count, presetCount: count, hasWebhook: z.boolean(), uiLabels: z.record(z.string()),
})

export const scenarioPackChangeSchema = z.object({
  ok: z.literal(true), id: z.string(), enabled: z.boolean(), version: z.string().optional(),
  restartRequired: z.boolean().optional().describe('The change takes effect after Core restarts; the status is then 202.'),
  pack: scenarioPackSummarySchema.optional().describe('The pack, when it is active after the change.'),
})

export const presenceSnapshotSchema = z.object({
  owner: z.string(), frontApp: z.string(), focus: z.string(), inMeeting: z.boolean(), micActive: z.boolean(),
  charging: z.boolean().nullable(), batteryPercent: z.number().nullable(), locked: z.boolean(), idleSeconds: z.number(),
  canNotify: z.boolean(), canNotifyAt: timestamp, updatedAt: timestamp, source: z.enum(['state_probe', 'osascript', 'manual']),
})

export const activeWorkspaceSnapshotSchema = z.object({
  owner: z.string(), frontApp: z.string(), allowedForWorkspaceContext: z.boolean(), activeRepoPath: z.string().nullable(),
  gitBranch: z.string().nullable(), sanitizedWindowTitle: z.string().nullable(), updatedAt: timestamp,
})

export const workflowStateSchema = z.enum([
  'IDLE', 'NORMAL_ACTIVE', 'DEEP_FLOW', 'STUCK_THRASHING', 'CONTEXT_SWITCH_RESUMPTION', 'IN_MEETING', 'POST_MEETING_ACTION_WINDOW',
])

export const releaseBoundarySchema = z.enum(['git_commit', 'agent_completed', 'window_focus_5s', 'mic_released_15s'])

const flag = (description: string) => z.enum(['1']).optional().describe(description)

const deskFeedbackAction = z.enum([
  'accept', 'useful', 'approve', 'promote', 'dismiss', 'mute', 'mute_stream', 'mute_sender', 'mute_template', 'snooze', 'reject',
])

export const getDesk = defineRoute({
  method: 'GET', path: '/api/desk', summary: 'The owner\'s desk: cards waiting on the owner or others, the brief and the suppressed count.',
  query: z.object({ includePerception: flag('`1` attaches perception statistics even before anything was ingested.') }),
  response: deskResponse,
})

export const sendDeskFeedback = defineRoute({
  method: 'POST', path: '/api/desk/feedback', summary: 'Records the owner\'s reaction to a desk card as an attention calibration sample.',
  body: z.object({
    action: deskFeedbackAction,
    scopeKey: z.string().trim().min(1).max(200).optional(),
    ref: z.string().trim().min(1).max(200).optional(),
    category: z.string().trim().min(1).max(80).optional(),
    senderId: z.string().trim().min(1).max(160).optional(),
    appContext: z.string().trim().min(1).max(120).optional(),
    note: z.string().trim().max(400).optional(),
    dwellMs: z.number().nonnegative().optional(),
    ruleId: z.string().trim().min(1).max(120).optional(),
  }).strict(),
  response: z.object({
    ok: z.literal(true), action: deskFeedbackAction, positive: z.boolean(),
    sampleId: z.string().nullable().describe('Null when no attention engine is configured.'),
    calibration: calibrationStatusSchema.nullable(),
  }),
})

export const getFunnel = defineRoute({
  method: 'GET', path: '/api/funnel', summary: 'The graded attention funnel with gaps, observe statistics and unrecognized templates.',
  response: gradedFunnelViewSchema.extend({
    asOf: z.string(), lastCheckedAt: z.string().nullable(), pureRead: z.literal(true), gaps: z.array(connectorGapSchema),
    observeStats: observeStatsSchema, deadLetters: count.describe('Number of dead-letter batches.'),
    unrecognizedTemplates: z.array(unrecognizedTemplateSchema),
  }),
})

export const sendFunnelFeedback = defineRoute({
  method: 'POST', path: '/api/funnel/{candidateId}/feedback', summary: 'Promotes, dismisses or mutes a funnel candidate.',
  body: z.object({ action: observeFeedback }).strict(),
  response: z.object({ candidate: funnelCandidateSchema, mute: quickMuteSchema.optional().describe('The mute rule a mute action created.') }),
})

export const listMutes = defineRoute({
  method: 'GET', path: '/api/mutes', summary: 'Quick mute rules, active ones only unless all is set.',
  query: z.object({ all: flag('`1` includes undone mute rules.') }),
  response: z.object({ items: z.array(quickMuteSchema) }),
})

export const undoMute = defineRoute({
  method: 'POST', path: '/api/mutes/{muteId}/undo', summary: 'Deactivates a quick mute rule.',
  response: z.object({ mute: quickMuteSchema }),
})

export const getObservePanel = defineRoute({
  method: 'GET', path: '/api/observe', summary: 'Recent observe-mode classifications with their statistics and dead letters.',
  query: z.object({
    tier: funnelTier.optional(),
    limit: z.coerce.number().optional().describe('Defaults to 100.'),
    blocked: flag('`1` lists only entries blocked for sensitivity.'),
  }),
  response: z.object({
    stats: observeStatsSchema, items: z.array(observeEntrySchema), deadLetters: z.array(deadLetterBatchSchema),
    unrecognizedTemplates: z.array(unrecognizedTemplateSchema),
  }),
})

export const getLatestDigest = defineRoute({
  method: 'GET', path: '/api/digest/latest', summary: 'Builds the graded digest for a slot and emits the unified briefing.',
  query: z.object({
    slot: digestSlot.optional().describe('Inferred from the time of day when absent.'),
    tz: z.string().optional().describe('IANA time zone. Defaults to the host time zone.'),
  }),
  response: gradedDigestSchema.extend({
    unified_briefing: unifiedBriefingSchema.optional().describe('Present when the briefing service is configured.'),
  }),
})

export const listPacks = defineRoute({
  method: 'GET', path: '/api/packs', summary: 'Active scenario packs, and every pack that could be enabled.',
  response: z.object({ items: z.array(scenarioPackSummarySchema), available: z.array(scenarioPackSummarySchema) }),
})

export const enablePack = defineRoute({
  method: 'POST', path: '/api/packs/{packId}/enable', summary: 'Enables a scenario pack. Responds 202 when Core must restart.',
  response: scenarioPackChangeSchema,
})

export const disablePack = defineRoute({
  method: 'POST', path: '/api/packs/{packId}/disable', summary: 'Disables an active scenario pack. Responds 202 when Core must restart.',
  response: scenarioPackChangeSchema,
})

export const reloadPack = defineRoute({
  method: 'POST', path: '/api/packs/{packId}/reload', summary: 'Reloads a scenario pack. Responds 202 when Core must restart.',
  response: scenarioPackChangeSchema,
})

export const captureWindow = defineRoute({
  method: 'POST', path: '/api/presence/window-capture', summary: 'Delivers the result of a window capture Core requested from the client.',
  body: windowCaptureRequest,
  response: z.object({
    ok: z.literal(true), matched: z.boolean().describe('Whether a pending capture request had this id.'), requestId: z.string(),
  }),
})

export const getPresence = defineRoute({
  method: 'GET', path: '/api/presence', summary: 'The owner\'s latest presence, active workspace and delivery target.',
  response: z.object({
    snapshot: presenceSnapshotSchema.nullable(), workspace: activeWorkspaceSnapshotSchema.optional(), delivery_target: deliveryTarget,
  }),
})

export const updatePresence = defineRoute({
  method: 'POST', path: '/api/presence', summary: 'Reports the owner\'s presence from the client.',
  body: presenceUpdateRequest,
  response: z.object({
    snapshot: presenceSnapshotSchema.extend({
      activeRepoPath: z.string().optional(), gitBranch: z.string().optional(), sanitizedWindowTitle: z.string().optional(),
    }),
    workspace: activeWorkspaceSnapshotSchema,
    delivery_target: deliveryTarget,
    workflowState: workflowStateSchema.optional(),
    releaseBoundary: releaseBoundarySchema.optional().describe('The release boundary this report crossed.'),
  }),
})

export const receiveWebhook = defineRoute({
  method: 'POST', path: '/api/webhooks/{packId}',
  summary: 'Receives a scenario pack webhook. Authenticated by its HMAC signature headers instead of the owner token.',
  body: z.unknown().describe('Opaque JSON payload handed to the pack.'),
  response: z.object({
    ok: z.literal(true), pack_id: z.string(), body_hash: z.string(),
    outcome: z.unknown().optional().describe('What the pack\'s webhook handler returned.'),
  }),
})
