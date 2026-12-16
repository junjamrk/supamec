import type { OutcomeEvidence } from '../evidence/outcome.ts'
import { runPairedCounterfactualReplay, type ReplayArm } from './replay.ts'
import { runSprt, type SprtConfig, type SprtResult } from './sprt.ts'

/** One recorded task a candidate skill can be replayed against. */
export interface SkillReplayEpisode {
  episodeId: string
  goal?: string
  steps?: readonly string[]
  toolsUsed?: readonly string[]
  scopeKey?: string | null
  patternSlug?: string
}

/**
 * Executes a recorded episode with the candidate skill loaded (`with`) or without it
 * (`without`) and returns the evidence the host gathered. Self-reported success is not
 * evidence: an empty array makes the pair abstain.
 */
export type SkillEpisodeRunner = (
  arm: ReplayArm,
  episode: SkillReplayEpisode,
) => Promise<readonly OutcomeEvidence[]> | readonly OutcomeEvidence[]

export interface SkillSandboxCheck {
  passed: boolean
  reason: string
  tier?: string
}

export interface SkillPromotionGateResult {
  passed: boolean
  reason: string
  episodesChecked: number
  wins: number
  losses: number
  ties: number
  abstentions: number
  sprt: SprtResult | null
  sandboxResult?: SkillSandboxCheck
}

/**
 * Replay-gated promotion for a distilled skill: every episode is run twice on recorded
 * inputs, only machine evidence decides each arm, and an SPRT on the paired outcomes has to
 * clear its bound. Without a runner there is no evidence, so the candidate stays a candidate.
 */
export async function runSkillPromotionGate(opts: {
  slug: string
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
  if (!opts.runEpisode) {
    return { passed: false, reason: `no counterfactual replay runner for /${opts.slug}`, ...base }
  }
  if (opts.episodes.length === 0) {
    return { passed: false, reason: `no recorded episodes to replay for /${opts.slug}`, ...base }
  }

  const replay = await runPairedCounterfactualReplay({
    cases: opts.episodes.map(episode => ({
      taskId: episode.episodeId,
      taskKind: episode.patternSlug ?? `skill:${opts.slug}`,
      audience: 'shared',
      input: { episode },
    })),
    run: (arm, task) => opts.runEpisode!(arm, (task.input as { episode: SkillReplayEpisode }).episode),
    ...(opts.maxEpisodes !== undefined ? { maxCases: opts.maxEpisodes } : {}),
  })

  const counts = {
    episodesChecked: replay.cases.length, wins: replay.wins, losses: replay.losses,
    ties: replay.ties, abstentions: replay.abstentions, ...(sandboxResult ? { sandboxResult } : {}),
  }
  if (replay.wins + replay.losses === 0) {
    return { passed: false, reason: `replay produced no decidable pairs for /${opts.slug}`, sprt: null, ...counts }
  }
  const sprt = runSprt(replay.wins, replay.losses, opts.sprt)
  return {
    passed: sprt.decision === 'accept',
    reason: `sprt ${sprt.decision} for /${opts.slug} (wins=${replay.wins} losses=${replay.losses} llr=${sprt.logLikelihoodRatio.toFixed(2)} bound=${sprt.upperBound.toFixed(2)})`,
    sprt, ...counts,
  }
}
