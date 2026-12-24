import type { OutcomeEvidence } from '../evidence/outcome.ts'
import type { LearningArtifactBody } from './artifacts.ts'
import type { RecordedDecision } from './recorded-replay.ts'
import { runPairedCounterfactualReplay, type ReplayArm, type PairedCaseResult } from './replay.ts'
import { runSprt, type SprtConfig, type SprtResult } from './sprt.ts'

/** One recorded task a candidate skill can be replayed against. */
export interface SkillReplayEpisode {
  episodeId: string
  goal?: string
  steps?: readonly string[]
  toolsUsed?: readonly string[]
  scopeKey?: string | null
  patternSlug?: string
  decision?: RecordedDecision
}

/**
 * Executes a recorded episode with the candidate skill loaded (`with`) or without it
 * (`without`) and returns the evidence the host gathered. Self-reported success is not
 * evidence: an empty array makes the pair abstain.
 */
export type SkillEpisodeRunner = (
  arm: ReplayArm,
  episode: SkillReplayEpisode,
  skill?: Extract<LearningArtifactBody, { kind: 'skill' }>,
) => Promise<readonly OutcomeEvidence[]> | readonly OutcomeEvidence[]

export interface SkillSandboxCheck {
  passed: boolean
  reason: string
  tier?: string
}

export interface SkillPromotionGateResult {
  passed: boolean
  /** What the verdict rests on. Repeated success compares nothing, so its wins, losses and SPRT stay empty. */
  basis?: 'paired_replay' | 'repeated_success'
  reason: string
  episodesChecked: number
  wins: number
  losses: number
  ties: number
  abstentions: number
  sprt: SprtResult | null
  sandboxResult?: SkillSandboxCheck
  cases?: PairedCaseResult[]
}

/**
 * Replay-gated promotion for a distilled skill: every episode is run twice on recorded
 * inputs, only machine evidence decides each arm, and an SPRT on the paired outcomes has to
 * clear its bound. Without a runner there is no evidence, so the candidate stays a candidate.
 */
export async function runSkillPromotionGate(opts: {
  slug: string
  skillMarkdown?: string
  episodes: readonly SkillReplayEpisode[]
  runEpisode?: SkillEpisodeRunner
  sandboxProbe?: () => Promise<SkillSandboxCheck> | SkillSandboxCheck
  sprt?: SprtConfig
  maxEpisodes?: number
}): Promise<SkillPromotionGateResult> {
  const sandboxResult = opts.sandboxProbe ? await opts.sandboxProbe() : undefined
  const base = {
    episodesChecked: 0, wins: 0, losses: 0, ties: 0, abstentions: 0, sprt: null,
    ...(sandboxResult ? { sandboxResult } : {}),
  }
  if (sandboxResult && !sandboxResult.passed) {
    return { passed: false, reason: sandboxResult.reason, ...base }
  }
  const run = opts.runEpisode
  if (!run) {
    return { passed: false, reason: `no counterfactual replay runner for /${opts.slug}`, ...base }
  }
  if (opts.episodes.length === 0) {
    return { passed: false, reason: `no recorded episodes to replay for /${opts.slug}`, ...base }
  }

  const episodes = new Map(opts.episodes.map(episode => [episode.episodeId, episode]))
  const replay = await runPairedCounterfactualReplay({
    cases: [...episodes.values()].map(episode => ({
      taskId: episode.episodeId,
      taskKind: episode.patternSlug ?? `skill:${opts.slug}`,
      audience: episode.scopeKey ?? 'shared',
      input: {},
    })),
    run: (arm, task) => {
      const episode = episodes.get(task.taskId)
      return episode ? run(arm, episode, opts.skillMarkdown
        ? { kind: 'skill', slug: opts.slug, markdown: opts.skillMarkdown } : undefined) : []
    },
    ...(opts.maxEpisodes !== undefined ? { maxCases: opts.maxEpisodes } : {}),
  })

  const counts = {
    episodesChecked: replay.cases.length, cases: replay.cases, wins: replay.wins, losses: replay.losses,
    ties: replay.ties, abstentions: replay.abstentions, ...(sandboxResult ? { sandboxResult } : {}),
  }
  if (replay.wins + replay.losses === 0) {
    return { passed: false, reason: `replay produced no decidable pairs for /${opts.slug}`, sprt: null, ...counts }
  }
  const sprt = runSprt(replay.wins, replay.losses, opts.sprt)
  if (replay.losses > 0) {
    return { passed: false, reason: `skill regressed ${replay.losses} replayed task(s)`, sprt, ...counts }
  }
  return {
    passed: sprt.decision === 'accept',
    reason: `sprt ${sprt.decision} for /${opts.slug} (wins=${replay.wins} losses=${replay.losses} llr=${sprt.logLikelihoodRatio.toFixed(2)} bound=${sprt.upperBound.toFixed(2)})`,
    sprt, ...counts,
  }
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
    episodesChecked: same.length, wins: 0, losses: 0, ties: 0, abstentions: 0, sprt: null,
    runIds: same.map(run => run.episode.episodeId),
  }
}
