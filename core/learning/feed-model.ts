import { z } from 'zod'
import { LEARNING_ARTIFACT_KINDS, LEARNING_ARTIFACT_STATUSES } from './artifacts.ts'

const source = z.enum(['proposal', 'preference', 'dream', 'task', 'artifact', 'rule', 'generation'])
export const feedKey = z.object({ source, sourceId: z.string().min(1), at: z.number().int().safe() })
export type FeedKey = z.infer<typeof feedKey>

export const learningFeedItem = feedKey.extend({
  id: z.string().describe('Opaque, versioned id. Use this exact id for undo.'),
  kind: z.enum([...source.options, 'skill']),
  title: z.string(),
  summary: z.string(),
  state: z.enum(['applied', 'candidate', 'proposed', 'confirmed', 'undone', 'inactive']),
  status: z.string().describe('Status in the source ledger.'),
  canUndo: z.boolean(),
  undo: z.enum(['dismiss', 'retract', 'revert', 'rollback']).nullable(),
  scopeKey: z.string().optional(),
  brain: z.enum(['work', 'private']).optional(),
  skillSlug: z.string().optional(),
  ruleId: z.string().optional(),
  generationId: z.string().optional(),
  replay: z.object({
    episodesChecked: z.number().int().nonnegative(),
    sprt: z.object({ wins: z.number().int().nonnegative(), losses: z.number().int().nonnegative() }),
  }).optional(),
  artifacts: z.array(z.object({
    artifactId: z.string(), kind: z.enum(LEARNING_ARTIFACT_KINDS), status: z.enum(LEARNING_ARTIFACT_STATUSES),
    title: z.string(), change: z.enum(['added', 'removed']),
  })).optional(),
  pagesUpdated: z.number().int().optional(),
  filesChanged: z.array(z.string()).optional(),
  diff: z.string().optional(),
  diffTruncated: z.boolean().optional(),
})
export type LearningFeedItem = z.infer<typeof learningFeedItem>
