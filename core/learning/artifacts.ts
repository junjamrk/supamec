import { createHash } from 'node:crypto'
import { z } from 'zod'

/** Audience of a learned artifact. `shared` may enter any pack; anything else only its own. */
export const SHARED_AUDIENCE = 'shared'

export const LEARNING_ARTIFACT_KINDS = ['playbook_bullet', 'skill', 'rule', 'preference', 'tool_binding'] as const
export type LearningArtifactKind = (typeof LEARNING_ARTIFACT_KINDS)[number]

export const LEARNING_ARTIFACT_STATUSES = ['candidate', 'active', 'retired', 'rejected'] as const
export type LearningArtifactStatus = (typeof LEARNING_ARTIFACT_STATUSES)[number]

const text = z.string().trim().min(1).max(4000)
const slug = z.string().trim().regex(/^[a-z0-9][a-z0-9/_-]{0,96}$/u)
const counter = z.number().int().nonnegative().max(1_000_000)

/** ACE-style itemized bullet: one lesson, with its own helpful/harmful counters. */
export const playbookBulletSchema = z.object({
  kind: z.literal('playbook_bullet'),
  text,
  helpful: counter.default(0),
  harmful: counter.default(0),
}).strict()

export const learnedSkillSchema = z.object({
  kind: z.literal('skill'),
  slug,
  markdown: z.string().min(1).max(48_000),
}).strict()

export const learnedRuleSchema = z.object({
  kind: z.literal('rule'),
  ruleText: text,
  scopeKey: z.string().trim().min(1).max(240),
  /** Mirrors the DecisionLoop rule this artifact publishes through. */
  ruleId: z.string().trim().min(1).max(512).optional(),
}).strict()

export const learnedPreferenceSchema = z.object({
  kind: z.literal('preference'),
  text,
  scopeKey: z.string().trim().min(1).max(240),
}).strict()

/** A fully deterministic procedure belongs in a tool, not in a prompt. */
export const toolBindingSchema = z.object({
  kind: z.literal('tool_binding'),
  toolName: z.string().trim().regex(/^[a-z][a-z0-9_]{1,63}$/u),
  procedure: text,
  argsTemplate: z.record(z.string().max(240)).optional(),
}).strict()

export const learningArtifactBodySchema = z.discriminatedUnion('kind', [
  playbookBulletSchema, learnedSkillSchema, learnedRuleSchema, learnedPreferenceSchema, toolBindingSchema,
])
export type LearningArtifactBody = z.infer<typeof learningArtifactBodySchema>

export interface LearningArtifactRecord {
  owner: string
  artifactId: string
  kind: LearningArtifactKind
  topic: string
  audience: string
  body: LearningArtifactBody
  /** Tasks whose verified outcomes justified this artifact. Lineage, not provenance prose. */
  sourceTasks: string[]
  status: LearningArtifactStatus
  gate: Record<string, unknown> | null
  createdAt: number
  updatedAt: number
}

/** Identity is the lesson itself, so re-deriving the same bullet updates it instead of duplicating. */
export function learningArtifactId(input: {
  kind: LearningArtifactKind, topic: string, audience: string, body: LearningArtifactBody,
}): string {
  const identity = input.body.kind === 'playbook_bullet'
    ? input.body.text
    : input.body.kind === 'skill'
      ? JSON.stringify([input.body.slug, input.body.markdown])
      : input.body.kind === 'rule'
        ? `${input.body.scopeKey}\0${input.body.ruleText}`
        : input.body.kind === 'preference'
          ? `${input.body.scopeKey}\0${input.body.text}`
          : `${input.body.toolName}\0${input.body.procedure}`
  return createHash('sha256')
    .update(JSON.stringify([input.kind, input.topic, input.audience, identity]))
    .digest('hex')
    .slice(0, 32)
}

/** Private material never reaches a pack built for a task someone else can see. */
export function isAudienceVisible(artifactAudience: string, taskAudience: string): boolean {
  return artifactAudience === taskAudience || artifactAudience === SHARED_AUDIENCE
}

export function renderPlaybookBullet(body: z.infer<typeof playbookBulletSchema>): string {
  return `- [helpful:${body.helpful}|harmful:${body.harmful}] ${body.text.trim()}`
}
