import { z } from 'zod'
import { defineRoute } from '../contract.ts'

export const learnedPreferenceSchema = z.object({
  preferenceId: z.string(),
  kind: z.enum(['style', 'drafting', 'attention']).describe('style: how drafts should read; drafting: which drafts get sent; attention: what to surface first.'),
  subjectKind: z.enum(['global', 'contact', 'sender', 'stream']),
  subjectRef: z.string(),
  statement: z.string(),
  weight: z.number().min(-1).max(1).describe('Positive means prefer, negative means avoid.'),
  support: z.number().int(),
  against: z.number().int(),
  brain: z.enum(['private', 'work']),
  evidence: z.array(z.string()).readonly().describe('Behaviour signals this was derived from (most recent last).'),
  firstSeenAt: z.number().int(),
  lastSeenAt: z.number().int(),
  retractedAt: z.number().int().nullable(),
})

export const preferenceRebuildSchema = z.object({
  derivation: z.string(), rebuiltAt: z.number().int(), signalsSeen: z.number().int(),
})

export const listPreferences = defineRoute({
  method: 'GET', path: '/api/preferences',
  summary: 'Preferences learned from behaviour (edits, approvals, dismissals), with the signals behind each. Rebuilt from the signal log.',
  query: z.object({
    kind: z.enum(['style', 'drafting', 'attention']).optional(),
    retracted: z.enum(['true', 'false']).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  }),
  response: z.object({ preferences: z.array(learnedPreferenceSchema).readonly(), rebuild: preferenceRebuildSchema }),
})

export const retractPreference = defineRoute({
  method: 'POST', path: '/api/preferences/{preferenceId}/retract',
  summary: 'Marks a learned preference as wrong. It stays hidden across rebuilds and leaves the drafting style playbook.',
  params: z.object({ preferenceId: z.string().min(1) }),
  response: z.object({ preference: learnedPreferenceSchema }),
})

export const restorePreference = defineRoute({
  method: 'POST', path: '/api/preferences/{preferenceId}/restore',
  summary: 'Undoes a retraction.',
  params: z.object({ preferenceId: z.string().min(1) }),
  response: z.object({ preference: learnedPreferenceSchema }),
})
