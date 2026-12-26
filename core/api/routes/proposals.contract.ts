import { z } from 'zod'
import { defineRoute } from '../contract.ts'
import {
  evolutionRuleStatusSchema,
  evolutionSourceKindSchema,
} from '../../knowledge/evolution/types.ts'
import { proposalKindSchema, proposalStatusSchema } from '../../knowledge/signals.ts'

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
