import { z } from 'zod'
import type { AutomationOutcome } from './routine-types.ts'

export const automationPlanSchema = z.object({
  instructions: z.string(),
  runsIn: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('new') }).strict(),
    z.object({ kind: z.literal('session'), sessionId: z.string().min(1) }).strict(),
  ]),
  resultsTo: z.object({
    session: z.boolean(),
    briefing: z.boolean(),
    chat: z.string().min(1).optional(),
  }).strict(),
  silentWhenIdle: z.boolean(),
  origin: z.enum(['builtin', 'owner', 'pack']),
}).strict()

export type AutomationPlan = z.infer<typeof automationPlanSchema>
export type AutomationDelivery = AutomationPlan['resultsTo']

export const automationResultSchema = z.object({
  state: z.enum(['completed', 'idle']),
  result: z.string(),
}).strict()

export const automationFailureSchema = z.object({
  state: z.enum(['failed', 'interrupted']),
  reason: z.string(),
}).strict()

const executorOutcome = z.discriminatedUnion('state', [
  automationResultSchema.extend({ publication: z.unknown().optional() }),
  automationFailureSchema,
])

export function isAutomationOutcome(value: unknown): value is AutomationOutcome {
  return executorOutcome.safeParse(value).success
}
