import { z } from 'zod'
import { initiativeSchema, outboundStates } from '../domain.ts'
import { autoUndoRecheckSchema, outboundIntentRecordSchema, policyDialSchema, resolvedDialsSchema } from '../outbound/http.contract.ts'
import { autonomyAudiences, autonomyLevels } from '../policy/autonomy.ts'
import { defineRoute } from './contract.ts'

export const intentRejectionRequest = z.object({
  reason: z.string().optional().describe('Defaults to rejected_explicit, or cancelled_by_owner when cancelling.'),
})

export const intentRejectionSchema = z.object({ intent: outboundIntentRecordSchema, state: z.enum(outboundStates) })

export const policyDialPatchRequest = z.object({
  scopeKey: z.string().optional().catch(undefined).describe('Defaults to owner.'),
  scope_key: z.string().optional().catch(undefined).describe('Same as scopeKey.'),
  field: z.string().trim().min(1),
  value: z.union([initiativeSchema, z.string(), z.boolean()]).nullable().describe('Null removes the dial from the scope.'),
})

const dialState = { resolved: resolvedDialsSchema, dials: z.array(policyDialSchema) }

export const rejectIntent = defineRoute({
  method: 'POST', path: '/api/intents/{intentKey}/reject', summary: 'Rejects an outbound draft. The body is optional.',
  body: intentRejectionRequest,
  response: intentRejectionSchema,
})

export const cancelIntent = defineRoute({
  method: 'POST', path: '/api/intents/{intentKey}/cancel', summary: 'Cancels an outbound intent before it is sent. The body is optional.',
  body: intentRejectionRequest,
  response: intentRejectionSchema,
})

export const patchPolicyDial = defineRoute({
  method: 'PATCH', path: '/api/policy/dials', summary: 'Sets a policy dial on a scope, or removes it when the value is null.',
  body: policyDialPatchRequest,
  response: z.union([
    z.object({ reset: z.literal(true), deleted: z.boolean(), ...dialState, recheck: autoUndoRecheckSchema.optional() })
      .describe('Sent when the value was null.'),
    z.object({ dial: policyDialSchema, ...dialState, recheck: autoUndoRecheckSchema.optional() }),
  ]),
})

const autonomyCell = z.object({
  action: z.string().min(1).max(180), audience: z.enum(autonomyAudiences), level: z.enum(autonomyLevels),
  configured: z.enum(autonomyLevels), source: z.enum(['owner', 'factory']),
  cappedBy: z.array(z.string()).describe('Reasons the effective level is below the configured one (weak model, ...).'),
  suggested: z.enum(autonomyLevels).nullable()
    .describe('One level up, offered passively after a long streak of unchanged approvals with no undo. Never applied automatically.'),
})
const autonomyState = z.object({
  cells: z.array(autonomyCell),
  sessionDefaults: z.object({
    level: z.enum(autonomyLevels), person: z.enum(autonomyLevels), group: z.enum(autonomyLevels),
  }),
  recheck: autoUndoRecheckSchema.optional().describe('Only in the answer to a change.'),
})

export const getAutonomy = defineRoute({
  method: 'GET', path: '/api/policy/autonomy', summary: 'The autonomy matrix: one level per action and audience, with any active caps.',
  response: autonomyState,
})

export const putAutonomy = defineRoute({
  method: 'PUT', path: '/api/policy/autonomy', summary: 'Sets one autonomy cell, or restores its default when level is null.',
  body: z.object({ action: z.string().min(1).max(180), audience: z.enum(autonomyAudiences), level: z.enum(autonomyLevels).nullable() }).strict(),
  response: autonomyState,
})
