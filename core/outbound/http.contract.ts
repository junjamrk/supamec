import { autonomyLevelSchema } from '../policy/autonomy.ts'
import { z } from 'zod'
import { defineRoute } from '../api/contract.ts'
import {
  actionReversibilities, domainActionIntentSchema, initiativeLevelSchema, initiativeSchema, opSchema,
  outboundOpSchema, outboundStates, redLineCodeSchema, refSchema, sendChannelSchema,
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
