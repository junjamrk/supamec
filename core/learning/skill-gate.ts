import type { OutcomeEvidence } from '../evidence/outcome.ts'

/** One recorded task a candidate skill was written from. */
export interface SkillReplayEpisode {
  episodeId: string
  goal?: string
  steps?: readonly string[]
  toolsUsed?: readonly string[]
  scopeKey?: string | null
  patternSlug?: string
}

export interface SkillPromotionGateResult {
  passed: boolean
  /** What the verdict rests on. Repeated success compares nothing, so it claims no improvement. */
  basis: 'repeated_success'
  reason: string
  episodesChecked: number
}

/** Separate runs of one workflow that must pass the host's own check before it is published. */
const MIN_CHECKED_RUNS = 3

/** The kind of each step, without the arguments that belong to one run. */
const stepKinds = (steps: readonly string[] | undefined) =>
  new Set((steps ?? []).map(step => step.toLowerCase().replace(/\s*\([^)]*\)/gu, '').replace(/\s+/gu, ' ').trim()).filter(Boolean))

/**
 * The gate for a workflow that cannot be replayed with and without the skill, which is any run by an agent.
 * It passes when the host's own check succeeded in enough separate runs that took every step the draft was
 * written from, with no failed check since the first of them. It claims repetition, not improvement.
 */
export function checkRepeatedSuccess(input: {
  slug: string
  runs: readonly { episode: SkillReplayEpisode, at: string, training: boolean, machineEvidence?: OutcomeEvidence }[]
  lastFailedAt?: string
}): SkillPromotionGateResult & { runIds: string[] } {
  const required = stepKinds(input.runs.filter(run => run.training).flatMap(run => run.episode.steps ?? []))
  const same = input.runs.filter(({ episode, machineEvidence, at }) => {
    if (!machineEvidence || (input.lastFailedAt !== undefined && at <= input.lastFailedAt)) return false
    const taken = stepKinds(episode.steps)
    return [...required].every(step => taken.has(step))
  })
  const passed = same.length >= MIN_CHECKED_RUNS
  return {
    passed,
    basis: 'repeated_success',
    reason: passed
      ? `${same.length} separate runs of /${input.slug} passed the host's own check. No with-and-without comparison was run.`
      : `${same.length} of ${MIN_CHECKED_RUNS} checked runs needed for /${input.slug}`,
    episodesChecked: same.length,
    runIds: same.map(run => run.episode.episodeId),
  }
}
