import { z } from 'zod'
import { defineRoute } from '../contract.ts'
import { apiSensitivitySchema, learningSignalPostRequest, proposalActionRequest } from '../schemas.ts'
import {
  evolutionRuleStatusSchema,
  evolutionSourceKindSchema,
  explicitRulePostRequestSchema,
} from '../../knowledge/evolution/types.ts'
import { learningSignalKindSchema, proposalKindSchema, proposalStatusSchema } from '../../knowledge/signals.ts'
import { brainKindSchema, dreamStatusSchema, memoryRecordSchema, reviewLearningSchema } from './memory.contract.ts'

export const learningProposalSchema = z.object({
  proposalId: z.string(),
  owner: z.string(),
  kind: proposalKindSchema,
  scopeKey: z.string(),
  payload: z.record(z.unknown()),
  status: proposalStatusSchema,
  createdAt: z.number(),
  resolvedAt: z.number().nullable(),
})

export const evolutionRuleSchema = z.object({
  id: z.string(),
  ruleId: z.string(),
  title: z.string(),
  summary: z.string(),
  ruleText: z.string(),
  status: evolutionRuleStatusSchema,
  scopeKey: z.string(),
  sourceKind: evolutionSourceKindSchema,
  occurrenceCount: z.number().int(),
  adoptionCount: z.number().int(),
  positiveCount: z.number().int(),
  positiveRate: z.number(),
  consecutiveFailures: z.number().int(),
  distinctScopes: z.array(z.string()),
  tombstonedUntil: z.string().nullable(),
  tombstonedUntilMs: z.number().nullable(),
  regressionCheckedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  skillSlug: z.string().optional(),
  skillMarkdown: z.string().optional(),
  explicit: z.boolean().optional(),
  decisionPolicy: z.boolean().optional(),
})

/** A recorded learning signal. Only the claims-store fallback reports brain, sensitivity, payloadJson and processedByDreamId. */
export const learningSignalRecordSchema = z.object({
  signalId: z.string(),
  owner: z.string(),
  kind: learningSignalKindSchema,
  scopeKey: z.string().nullable(),
  payload: z.unknown(),
  createdAt: z.string(),
  brain: brainKindSchema.optional(),
  sensitivity: apiSensitivitySchema.optional(),
  payloadJson: z.string().optional(),
  processedByDreamId: z.string().nullable().optional(),
})

/** A confirmed proposal; `execution` reports whether its change was applied. */
export const proposalConfirmationSchema = z.object({
  proposal: learningProposalSchema,
  execution: z.object({
    applied: z.boolean(),
    detail: z.string().optional(),
    commitSha: z.string().optional(),
    skillPath: z.string().optional(),
  }).nullable(),
})

export const proposalDismissalSchema = z.object({ proposal: learningProposalSchema })

export const evolutionRuleChangeSchema = z.object({ ok: z.literal(true), rule: evolutionRuleSchema })

export const proposalDecisionRequestSchema = proposalActionRequest.extend({ proposalId: z.string() }).strip()
export const proposalCreateRequestSchema = z.object({
  kind: proposalKindSchema,
  scopeKey: z.string().optional(),
  scope_key: z.string().optional(),
  payload: z.record(z.unknown()).optional(),
  proposalId: z.string().optional(),
})
export const proposalCreationSchema = z.object({
  proposal: learningProposalSchema.nullable().describe('Null when the proposal store is not migrated.'),
})

export const learningSignalReceiptSchema = z.object({ signalId: z.string(), createdAt: z.string() })
/** A signal recorded without a policy gate. */
export const recordedLearningSignalSchema = z.object({
  signal: learningSignalRecordSchema,
  createdProposals: z.array(learningProposalSchema),
})

export const listProposals = defineRoute({
  method: 'GET', path: '/api/proposals', summary: 'Learning proposals and evolution rules.',
  query: z.object({
    status: proposalStatusSchema.optional(),
    kind: proposalKindSchema.optional(),
    scopeKey: z.string().optional(),
    scope_key: z.string().optional().describe('Alias of `scopeKey`.'),
  }),
  response: z.object({ items: z.array(learningProposalSchema), evolutionRules: z.array(evolutionRuleSchema) }),
})

export const createProposal = defineRoute({
  method: 'POST', path: '/api/proposals',
  summary: 'Creates a learning proposal (201). A `{ proposalId, action }` body confirms or dismisses one instead and answers 200.',
  body: z.union([proposalDecisionRequestSchema, proposalCreateRequestSchema]),
  response: z.union([proposalConfirmationSchema, proposalCreationSchema]),
  status: 201,
})

export const confirmProposal = defineRoute({
  method: 'POST', path: '/api/proposals/{proposalId}/confirm', summary: 'Confirms a proposal and applies its change.',
  response: proposalConfirmationSchema,
})

export const rejectProposal = defineRoute({
  method: 'POST', path: '/api/proposals/{proposalId}/reject', summary: 'Dismisses a proposal.',
  response: proposalDismissalSchema,
})

export const dismissProposal = defineRoute({
  method: 'POST', path: '/api/proposals/{proposalId}/dismiss', summary: 'Dismisses a proposal.',
  response: proposalDismissalSchema,
})

export const createExplicitEvolutionRule = defineRoute({
  method: 'POST', path: '/api/proposals/evolution/explicit', summary: 'Adds a rule the owner stated explicitly.',
  body: explicitRulePostRequestSchema,
  response: evolutionRuleChangeSchema,
  status: 201,
})

export const lockEvolutionRule = defineRoute({
  method: 'POST', path: '/api/proposals/evolution/{ruleId}/lock', summary: 'Locks an evolution rule as owner-approved.',
  response: evolutionRuleChangeSchema,
})

export const blacklistEvolutionRule = defineRoute({
  method: 'POST', path: '/api/proposals/evolution/{ruleId}/blacklist', summary: 'Tombstones an evolution rule.',
  body: z.object({ reason: z.string().optional() }),
  response: evolutionRuleChangeSchema,
})

export const undoEvolutionRule = defineRoute({
  method: 'POST', path: '/api/proposals/evolution/{ruleId}/undo', summary: 'Undoes the last change to an evolution rule.',
  response: evolutionRuleChangeSchema,
})

export const keepDreamProposal = defineRoute({
  method: 'POST', path: '/api/proposals/dream/{dreamId}/keep', summary: 'Keeps a dream run from the morning note.',
  response: z.object({ ok: z.literal(true), dream_id: z.string(), decision: z.literal('keep'), status: dreamStatusSchema }),
})

export const undoDreamProposal = defineRoute({
  method: 'POST', path: '/api/proposals/dream/{dreamId}/undo', summary: 'Reverts a dream run from the morning note.',
  body: z.object({ reason: z.string().optional().describe('Defaults to `morning_note_undo`.') }),
  response: z.object({
    ok: z.literal(true),
    dream_id: z.string(),
    decision: z.literal('undo'),
    status: dreamStatusSchema,
    regression_sample_path: z.string(),
    revert_commit_sha: z.string(),
  }),
})

export const listLearnings = defineRoute({
  method: 'GET', path: '/api/learnings', summary: 'Memory changes awaiting review, recent learning signals, proposals and evolution rules.',
  query: z.object({
    status: z.enum(['pending', 'accepted', 'note_only', 'dismissed', 'all', 'open']).optional()
      .describe('Filters review items (default `pending`) and proposals; `pending` lists open proposals.'),
  }),
  response: z.object({
    items: z.array(reviewLearningSchema),
    signals: z.array(learningSignalRecordSchema),
    proposals: z.array(learningProposalSchema),
    evolutionRules: z.array(evolutionRuleSchema),
  }),
})

export const recordLearningSignal = defineRoute({
  method: 'POST', path: '/api/learnings',
  summary: 'Records a learning signal. A `proposalId` with an `action` confirms or dismisses that proposal instead.',
  body: learningSignalPostRequest,
  response: z.union([proposalConfirmationSchema, proposalDismissalSchema, learningSignalReceiptSchema, recordedLearningSignalSchema]),
})

export const decideLearning = defineRoute({
  method: 'POST', path: '/api/learnings/{learningId}/decide', summary: 'Accepts, notes or dismisses a pending memory change.',
  body: z.object({ decision: z.enum(['accept', 'note_only', 'dismiss']) }).strict(),
  response: z.object({ learning: reviewLearningSchema, memory: memoryRecordSchema.optional() }),
})
