import { autonomyLevelSchema } from '../policy/autonomy.ts'
import { z } from 'zod'
import { defineRoute } from '../api/contract.ts'
import {
  actionIntentSchema, actionReversibilities, domainActionIntentSchema, entityRefSchema, initiativeLevelSchema, initiativeSchema, opSchema,
  outboundOpSchema, outboundStates, participantRefSchema, redLineCodeSchema, refSchema, sendChannelSchema, streamSchema,
} from '../domain.ts'
import { outcomeEvidenceSchema } from '../ports.ts'

export { outcomeEvidenceSchema }

const timestamp = z.number().int()

export const intentProvenanceSchema = z.object({
  kind: z.enum(['conversation', 'entity']),
  ref: z.string().min(1),
  sensitivity: z.enum(['normal', 'l4', 'unknown']),
}).strict()

export const redLineHitSchema = z.object({ code: redLineCodeSchema, reason: z.string(), refs: z.array(z.string()) })

export const audienceWarningSchema = z.object({
  code: z.enum(['outside_members', 'external_members']), count: z.number().int(), message: z.string(),
})

const appliedRule = z.object({
  ruleId: z.string(), ruleText: z.string(), scopeKey: z.string(), sourceKind: z.string().optional(), statusAtGeneration: z.string().optional(),
  ruleRevision: z.number().int().optional(), provenance: z.enum(['explicit_generation', 'scope_at_creation']).optional(),
  verifiedEffective: z.boolean().optional(),
})

const resolvedActionIntent = z.object({
  channel: sendChannelSchema, kind: z.string(), target: z.string(), payload: z.record(z.unknown()), redLines: z.array(redLineCodeSchema),
  action: z.string().optional(), targetRef: z.string().optional(), idempotencyKey: z.string().optional(),
  reversibility: z.enum(actionReversibilities).optional(), op: opSchema.optional(), domainIntent: domainActionIntentSchema.optional(),
})

const revisionPins = z.union([z.record(z.string()), z.array(z.string())])

export const outboundIntentRecordSchema = z.object({
  owner: z.string(), idempotencyKey: z.string(), project: z.string(), sourceRef: z.string(), draftId: z.string().optional(),
  draftRevision: z.number().int(), resendIndex: z.number().int(), target: refSchema,
  targetKind: z.enum(['dm', 'group', 'topic', 'agent', 'entity', 'unknown']), op: outboundOpSchema,
  knowledgeRevisions: z.array(z.string()), audience: z.array(refSchema), grantVersion: z.string(),
  provenance: z.array(intentProvenanceSchema), redLines: z.array(redLineHitSchema), audienceWarnings: z.array(audienceWarningSchema),
  state: z.enum(outboundStates), createdAt: timestamp, approvedAt: timestamp.nullable(), submittedAt: timestamp.nullable(),
  resolvedAt: timestamp.nullable(), updatedAt: timestamp,
  acknowledgedRedLines: z.boolean().optional(), receipt: refSchema.optional(), deeplink: z.string().optional(), degraded: z.boolean().optional(),
  evidence: outcomeEvidenceSchema.optional(), lastError: z.string().optional(), manualResolution: z.boolean().optional(),
  resolution: z.enum(['mark_sent', 'abandon', 'resend']).optional(), resolutionNote: z.string().optional(), resubmittedAs: z.string().optional(),
  revertedReason: z.string().optional(), actionKind: z.enum(['message', 'business_write', 'git_push_or_mr']).optional(),
  contextScopeKey: z.string().optional(), contextRev: z.number().int().optional(), contactRef: z.string().optional(), category: z.string().optional(),
  autonomy: autonomyLevelSchema.optional(), sendChannel: sendChannelSchema.optional(), isChildSession: z.boolean().optional(),
  memoryTrustTags: z.array(z.string()).optional(), effectiveText: z.string().optional(), jitterMs: z.number().int().optional(),
  banRiskWarning: z.string().optional(), runId: z.string().optional(), visibleAt: timestamp.nullable().optional(),
  expired: z.boolean().optional(), rejectedExplicit: z.boolean().optional(), originalBody: z.string().optional(),
  kbPageShas: revisionPins.optional(), claimRevisions: revisionPins.optional(), actionIntent: resolvedActionIntent.optional(),
  domainIntent: domainActionIntentSchema.optional(), appliedRules: z.array(appliedRule).optional(),
})

export const outboundDriftWarningSchema = z.object({
  oldValue: z.string(), newValue: z.string(), newSourceRef: z.string(), decidedAt: z.string(), topicKey: z.string(),
})

export const channelWriterPreviewSchema = z.object({
  summary: z.string(), diff: z.string().optional(), target: z.string().optional(), metadata: z.record(z.unknown()).optional(),
  driftWarning: outboundDriftWarningSchema.optional(),
})

export const sendTransportPlanSchema = z.object({
  level: autonomyLevelSchema, requiresHumanApproval: z.boolean(), channel: sendChannelSchema, command: z.string(),
  cliArgs: z.array(z.string()).optional(), appendAiCloneSuffix: z.boolean(), suffix: z.string(), undoWindowMs: z.number().int().optional(),
  jitterMs: z.number().int(), banRiskWarning: z.string().optional(), downgradedFrom: autonomyLevelSchema.optional(), downgradedReason: z.string().optional(),
})

export const streamBreakerSchema = z.object({
  owner: z.string(), stream: z.string(), consecutiveAutoSends: z.number().int(), windowStartedAt: timestamp,
  consecutiveFailures: z.number().int(), lockedUntil: timestamp.nullable(),
})

export const outboundSettingsSchema = z.object({
  owner: z.string(), allowRiskAutoSend: z.boolean(), updatedAt: timestamp.optional().describe('Present after a change.'),
  warning: z.string().optional().describe('Present while risk channels may auto-send.'),
})

export const outboundModeSchema = z.object({
  owner: z.string(),
  mode: z.enum(['observe', 'live']),
  liveWrites: z.boolean(),
  allowRiskAutoSend: z.boolean(),
  maxConsecutiveAutoSends: z.number().int().min(1),
  maxConsecutiveFailures: z.number().int().min(1),
  breakerCooldownMs: z.number().int().min(1_000),
  updatedAt: timestamp,
  warning: z.string().optional(),
})

export const getOutboundMode = defineRoute({
  method: 'GET', path: '/api/outbound/mode', summary: 'Runtime Observe vs Live writes mode, risk auto-send, and breaker thresholds.',
  response: outboundModeSchema,
})

export const updateOutboundMode = defineRoute({
  method: 'POST', path: '/api/outbound/mode', summary: 'Toggles Observe vs Live writes mode, risk auto-send, and circuit-breaker thresholds.',
  body: z.object({
    mode: z.enum(['observe', 'live']).optional(),
    liveWrites: z.boolean().optional(),
    allowRiskAutoSend: z.boolean().optional(),
    maxConsecutiveAutoSends: z.number().int().min(1).max(100).optional(),
    maxConsecutiveFailures: z.number().int().min(1).max(100).optional(),
    breakerCooldownMs: z.number().int().min(1_000).max(86_400_000).optional(),
  }).strict(),
  response: outboundModeSchema,
})

export const ownerRuleSchema = z.object({
  ruleId: z.string(), text: z.string(), scope: z.enum(['global', 'session', 'source']),
  targetId: z.string().optional().describe('Session or source the rule is limited to. Absent for a rule that applies everywhere.'),
})

export const listOwnerRules = defineRoute({
  method: 'GET', path: '/api/outbound/rules', summary: 'The rules the owner has stated, as readable text.',
  response: z.object({ rules: z.array(ownerRuleSchema) }),
})

export const addOwnerRule = defineRoute({
  method: 'POST', path: '/api/outbound/rules', summary: 'Saves one rule in the owner\'s words. Read whenever a message is judged or reviewed.',
  body: z.object({ text: z.string().trim().min(2).max(400), sessionId: z.string().trim().min(1).optional() }).strict(),
  response: ownerRuleSchema,
})

export const removeOwnerRule = defineRoute({
  method: 'DELETE', path: '/api/outbound/rules/:ruleId', summary: 'Removes a rule. Drafts that cited it are no longer sent automatically.',
  response: z.object({ removed: z.boolean() }),
})

export const stopStateSchema = z.object({
  owner: z.string(), stopped: z.boolean(), stoppedAt: timestamp.nullable(), reason: z.string().nullable(), updatedAt: timestamp,
  on: z.boolean().describe('Same as stopped.'),
})

const chosen = <T extends z.ZodTypeAny>(value: T) =>
  z.object({ value, source: z.string().describe('Scope key that set the value, or factory.'), revision: z.number().int(), updatedAt: timestamp.optional() })

export const resolvedDialsSchema = z.object({
  autonomyLevel: chosen(autonomyLevelSchema), initiative: chosen(initiativeLevelSchema),
  extra: z.record(chosen(z.unknown())),
})

export const autoUndoRecheckSchema = z.object({
  held: z.array(z.string()).describe('Pending automatic sends the new setting no longer allows, now held for approval.'),
  failed: z.array(z.object({ id: z.string(), error: z.string() }))
    .describe('Pending automatic sends that could not be held. They still cannot send: sending rechecks the setting.'),
}).describe('Recheck of pending automatic sends after the setting was saved.')

export const policyDialSchema = z.object({
  owner: z.string(), scopeKey: z.string(), field: z.string(), value: z.unknown(), revision: z.number().int(), updatedAt: timestamp,
})

export const policyDialSetRequest = z.object({
  scopeKey: z.string().min(1).default('owner'),
  field: z.string().min(1),
  value: z.unknown(),
}).strict()

const appliedRuleRequest = z.object({
  ruleId: z.string().min(1),
  ruleText: z.string().default(''),
  scopeKey: z.string().min(1).optional(),
  sourceKind: z.string().min(1).optional(),
  statusAtGeneration: z.string().min(1).optional(),
  ruleRevision: z.number().int().nonnegative().optional(),
  provenance: z.enum(['explicit_generation', 'scope_at_creation']).optional(),
}).strict()

export const createDraft = defineRoute({
  method: 'POST', path: '/api/drafts', summary: 'Creates an outbound draft and evaluates its red lines and send plan.',
  status: 201,
  body: z.object({
    initiatedBy: z.string().min(1).optional(),
    project: z.string().min(1),
    sourceRef: z.string().min(1),
    draftId: z.string().min(1).optional(),
    draftRevision: z.number().int().min(1).safe().optional(),
    target: z.union([streamSchema, entityRefSchema]),
    targetKind: z.enum(['dm', 'group', 'topic', 'agent', 'entity']).optional(),
    op: opSchema.optional(),
    knowledgeRevisions: z.array(z.string().min(1)),
    audience: z.array(participantRefSchema),
    grantVersion: z.string().min(1),
    provenance: z.array(intentProvenanceSchema).optional(),
    actionKind: z.enum(['message', 'business_write', 'git_push_or_mr']).optional(),
    contextScopeKey: z.string().min(1).optional(),
    contextRev: z.number().int().min(0).safe().optional(),
    ownerHasSentToTarget: z.boolean().optional(),
    ownerHasPostedInTarget: z.boolean().optional(),
    sourceMembers: z.array(participantRefSchema).optional(),
    ownerTenant: z.string().min(1).optional(),
    externalMembers: z.array(participantRefSchema).optional(),
    contactRef: z.string().min(1).optional(),
    category: z.string().min(1).optional(),
    isChildSession: z.boolean().optional(),
    requestedLevel: autonomyLevelSchema.optional(),
    memoryTrustTags: z.array(z.string().min(1)).optional(),
    hasMentionAll: z.boolean().optional(),
    requestedJitterMs: z.number().int().min(0).safe().optional(),
    runId: z.string().min(1).optional(),
    kbPageShas: z.record(z.string(), z.string()).optional(),
    claimRevisions: z.record(z.string(), z.string()).optional(),
    actionIntent: actionIntentSchema.optional(),
    sendChannel: sendChannelSchema.optional(),
    scopeChain: z.array(z.string().min(1)).optional(),
    situationId: z.string().min(1).optional(),
    appliedRules: z.array(appliedRuleRequest).optional(),
  }).strict(),
  response: z.object({
    intent: outboundIntentRecordSchema.extend({
      driftWarning: outboundDriftWarningSchema.optional(), previewDiff: channelWriterPreviewSchema.optional(),
    }),
    driftWarning: outboundDriftWarningSchema.optional(),
    redLines: z.array(redLineHitSchema),
    audienceWarnings: z.array(audienceWarningSchema),
    autonomy: autonomyLevelSchema,
    transportPlan: sendTransportPlanSchema,
    breaker: streamBreakerSchema,
  }),
})

export const getOutboundSettings = defineRoute({
  method: 'GET', path: '/api/outbound/settings', summary: 'Whether risk channels may auto-send.',
  response: outboundSettingsSchema,
})

export const updateOutboundSettings = defineRoute({
  method: 'POST', path: '/api/outbound/settings', summary: 'Allows or forbids auto-sending through risk channels.',
  body: z.object({ allowRiskAutoSend: z.boolean() }).strict(),
  response: outboundSettingsSchema,
})

export const getOutboundBreaker = defineRoute({
  method: 'GET', path: '/api/outbound/breaker', summary: 'Auto-send circuit breaker state, for one stream or the owner.',
  query: z.object({ stream: z.string().optional() }),
  response: z.object({ breaker: streamBreakerSchema }),
})

export const markIntentVisible = defineRoute({
  method: 'POST', path: '/api/outbound/{intentKey}/visible', summary: 'Records that the owner has seen an outbound intent.',
  response: z.object({ intent: outboundIntentRecordSchema, visibleAt: timestamp.nullable() }),
})

export const listPolicyDials = defineRoute({
  method: 'GET', path: '/api/policy/dials', summary: 'Resolved policy dials for a scope chain and the dials set on a scope.',
  query: z.object({
    scopeKey: z.string().optional(),
    scopeChain: z.string().optional().describe('Comma-separated scope keys, most specific first. Defaults to scopeKey, then owner.'),
  }),
  response: z.object({ resolved: resolvedDialsSchema, dials: z.array(policyDialSchema) }),
})

export const setPolicyDial = defineRoute({
  method: 'PUT', path: '/api/policy/dials', summary: 'Sets a policy dial on a scope.',
  body: policyDialSetRequest,
  response: z.object({ dial: policyDialSchema }),
})

export const savePolicyDial = defineRoute({
  method: 'POST', path: '/api/policy/dials', summary: 'Sets a policy dial on a scope. Same as PUT.',
  body: policyDialSetRequest,
  response: z.object({ dial: policyDialSchema }),
})

export const resetPolicyDial = defineRoute({
  method: 'DELETE', path: '/api/policy/dials', summary: 'Removes a policy dial from a scope.',
  query: z.object({ field: z.string().min(1), scopeKey: z.string().optional().describe('Defaults to owner.') }),
  response: z.object({ deleted: z.boolean() }),
})

export const getOutboundStop = defineRoute({
  method: 'GET', path: '/api/stop', summary: 'Whether all outbound sending is stopped.',
  response: stopStateSchema,
})

export const setOutboundStop = defineRoute({
  method: 'POST', path: '/api/stop', summary: 'Stops or resumes all outbound sending.',
  body: z.union([
    z.object({ on: z.boolean(), reason: z.string().max(500).optional() }).strict(),
    z.object({ stopped: z.boolean(), reason: z.string().max(500).optional() }).strict(),
  ]),
  response: stopStateSchema,
})

export const getIntent = defineRoute({
  method: 'GET', path: '/api/intents/{intentKey}', summary: 'An outbound intent with its red lines and breaker state.',
  response: z.object({
    intent: outboundIntentRecordSchema,
    draftRevision: z.number().int(),
    state: z.enum(outboundStates),
    receipt: refSchema.optional(),
    deeplink: z.string().optional(),
    redLines: z.array(redLineHitSchema),
    audienceWarnings: z.array(audienceWarningSchema),
    autonomy: autonomyLevelSchema,
    breaker: streamBreakerSchema,
  }),
})

export const approveIntent = defineRoute({
  method: 'POST', path: '/api/intents/{intentKey}/approve', summary: 'Approves a draft revision and submits it.',
  body: z.object({
    draftRevision: z.number().int().min(1).safe(),
    knowledgeRevisions: z.array(z.string().min(1)),
    audience: z.array(participantRefSchema),
    grantVersion: z.string().min(1),
    expectedContextRev: z.number().int().min(0).safe().optional(),
    acknowledgedRedLines: z.boolean().optional(),
    edited: z.boolean().optional(),
    disclosureCorrected: z.boolean().optional(),
  }).strict(),
  response: z.object({
    intent: outboundIntentRecordSchema,
    state: z.enum(outboundStates),
    receipt: refSchema.optional(),
    deeplink: z.string().optional(),
    breaker: streamBreakerSchema,
  }),
})

export const previewIntent = defineRoute({
  method: 'POST', path: '/api/intents/{intentKey}/preview', summary: 'Previews what the channel writer would send. The body is optional.',
  body: z.object({
    text: z.string().optional(),
    op: opSchema.optional(),
    situationId: z.string().min(1).optional(),
    channel: sendChannelSchema.optional(),
  }).strict(),
  response: z.object({
    intent: outboundIntentRecordSchema,
    preview: channelWriterPreviewSchema.nullable(),
    driftWarning: outboundDriftWarningSchema.optional(),
  }),
})

export const resolveIntent = defineRoute({
  method: 'POST', path: '/api/intents/{intentKey}/resolve', summary: 'Resolves an intent whose delivery is unknown. Resend asks the channel first and answers mark_sent if the message arrived.',
  body: z.object({
    action: z.enum(['mark_sent', 'abandon', 'resend']),
    note: z.string().max(500).optional(),
  }).strict(),
  response: z.object({
    action: z.enum(['mark_sent', 'abandon', 'resend']),
    intent: outboundIntentRecordSchema,
    previous: outboundIntentRecordSchema.optional().describe('The superseded intent, when action is resend.'),
  }),
})
