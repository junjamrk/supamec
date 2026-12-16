import { z } from 'zod'
import { LEARNING_ARTIFACT_KINDS, LEARNING_ARTIFACT_STATUSES } from '../../learning/artifacts.ts'
import { defineRoute } from '../contract.ts'

const verdict = z.enum(['verified', 'failed', 'tentative', 'unverified'])
export const learningTaskSchema = z.object({
  taskId: z.string(), taskKind: z.string(), audience: z.string(), arm: z.string().nullable(), verdict,
  recordedAt: z.number().int(), judgedAt: z.number().int().nullable(),
})
export const learningArtifactSchema = z.object({
  artifactId: z.string(), kind: z.enum(LEARNING_ARTIFACT_KINDS), topic: z.string(), audience: z.string(),
  body: z.record(z.unknown()), sourceTasks: z.array(z.string()), status: z.enum(LEARNING_ARTIFACT_STATUSES),
  createdAt: z.number().int(), updatedAt: z.number().int(),
})
export const learningGenerationSchema = z.object({
  seq: z.number().int(), generationId: z.string(), parentSeq: z.number().int().nullable(),
  action: z.enum(['publish', 'rollback']), reason: z.string(), added: z.array(z.string()), removed: z.array(z.string()),
  evidenceIds: z.array(z.string()), revertsSeq: z.number().int().nullable(), revertedBySeq: z.number().int().nullable(),
  entryCount: z.number().int(), createdAt: z.number().int(),
  canRollback: z.boolean().describe('Still inside the rollback window and not already reverted.'),
})

export const getLearning = defineRoute({
  method: 'GET', path: '/api/learning',
  summary: 'What the agent learned from verified outcomes: recent tasks with verdicts, artifacts, and published generations.',
  query: z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }),
  response: z.object({
    tasks: z.array(learningTaskSchema), artifacts: z.array(learningArtifactSchema), generations: z.array(learningGenerationSchema),
  }),
})

export const rollbackLearningGeneration = defineRoute({
  method: 'POST', path: '/api/learning/generations/{generationId}/rollback',
  summary: 'Undoes one published generation of learned artifacts.',
  params: z.object({ generationId: z.string().min(1) }),
  body: z.object({ reason: z.string().trim().min(1).max(500).optional() }).strict(),
  response: z.object({ generation: learningGenerationSchema }),
})
