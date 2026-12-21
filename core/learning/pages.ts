import { normalizePageSlug } from '../knowledge/dual-brain-pages.ts'
import {
  renderPlaybookBullet, SHARED_AUDIENCE, type LearningArtifactRecord,
} from './artifacts.ts'
import type { GenerationRecord } from './generations.ts'

/**
 * Learned knowledge has the compiled truth of a topic on top, an
 * append-only timeline of the generations that produced it below. The page is a view;
 * the ledger stays the source of truth, so a page can always be rebuilt.
 */
export interface LearningTopicPage {
  slug: string
  title: string
  brain: 'work' | 'private'
  compiledTruth: string
  timelineEntries: string[]
}

export function learningTopicSlug(topic: string): string {
  return normalizePageSlug(`learned/${topic}`)
}

function section(heading: string, lines: readonly string[]): string[] {
  return lines.length === 0 ? [] : [`## ${heading}`, ...lines, '']
}

function lineage(artifact: LearningArtifactRecord): string {
  const gateReason = typeof artifact.gate?.reason === 'string' ? artifact.gate.reason : 'no gate record'
  return `  - lineage: ${artifact.sourceTasks.length} verified task(s), ${gateReason}`
}

export function renderLearningTopicPage(input: {
  topic: string
  audience: string
  artifacts: readonly LearningArtifactRecord[]
  generations?: readonly GenerationRecord[]
  nowIso?: string
}): LearningTopicPage {
  const active = input.artifacts.filter(artifact => artifact.status === 'active' && artifact.audience === input.audience)
  const bullets: string[] = []
  const preferences: string[] = []
  const rules: string[] = []
  const skills: string[] = []
  const bindings: string[] = []
  for (const artifact of active) {
    const body = artifact.body
    if (body.kind === 'playbook_bullet') {
      bullets.push(renderPlaybookBullet(body), lineage(artifact))
    } else if (body.kind === 'preference') {
      preferences.push(`- (${body.scopeKey}) ${body.text}`, lineage(artifact))
    } else if (body.kind === 'rule') {
      rules.push(`- (${body.scopeKey}) ${body.ruleText}`, lineage(artifact))
    } else if (body.kind === 'skill') {
      skills.push(`- \`/${body.slug}\``, lineage(artifact))
    } else {
      bindings.push(`- \`${body.toolName}\`: ${body.procedure}`, lineage(artifact))
    }
  }

  const compiledTruth = [
    ...section('Playbook', bullets),
    ...section('Rules', rules),
    ...section('Preferences (reversible, behaviour-tier)', preferences),
    ...section('Skills', skills),
    ...section('Deterministic tool bindings', bindings),
  ].join('\n').trim()

  const timelineEntries = (input.generations ?? [])
    .slice()
    .sort((a, b) => a.seq - b.seq)
    .map(generation => `${new Date(generation.createdAt).toISOString()} | ${generation.action} ${generation.generationId} (+${generation.added.length}/-${generation.removed.length}) ${generation.reason}`)

  return {
    slug: learningTopicSlug(input.topic),
    title: `Learned: ${input.topic}`,
    brain: input.audience === SHARED_AUDIENCE ? 'work' : 'private',
    compiledTruth: compiledTruth || '_Nothing promoted for this topic yet._',
    timelineEntries,
  }
}
