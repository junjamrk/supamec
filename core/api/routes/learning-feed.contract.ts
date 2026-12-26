import { z } from 'zod'
import { learningFeedItem } from '../../learning/feed-model.ts'
import { defineRoute } from '../contract.ts'

const token = z.string().min(1).max(8192).regex(/^[A-Za-z0-9_-]+$/u)
export const learningFeedItemSchema = learningFeedItem

export const getLearningFeed = defineRoute({
  method: 'GET', path: '/api/learning/feed',
  summary: 'Owner learning activity, newest first. Times are Unix milliseconds.',
  query: z.object({
    limit: z.coerce.number().int().min(1).max(200).optional(),
    cursor: token.optional(),
  }).strict(),
  response: z.object({ items: z.array(learningFeedItemSchema), nextCursor: z.string().nullable() }),
})

export const confirmLearningProposal = defineRoute({
  method: 'POST', path: '/api/learning/feed/{id}/confirm',
  summary: 'Acknowledge the displayed proposal without changing permissions or locked pages.',
  params: z.object({ id: token }),
  response: z.object({ ok: z.literal(true), id: z.string() }),
})

export const undoLearningFeedItem = defineRoute({
  method: 'POST', path: '/api/learning/feed/{id}/undo',
  summary: 'Undo one unchanged learning activity, including the whole publication for a replayed skill.',
  params: z.object({ id: token }),
  response: z.object({ ok: z.literal(true), id: z.string() }),
})
