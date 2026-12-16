/**
 * Wald's sequential probability ratio test over paired outcomes.
 *
 * Only discordant pairs carry information: a pair where the candidate and the baseline
 * both pass (or both fail) says nothing about the candidate. `accept` means the candidate
 * beats the baseline at the configured effect size; `continue` means keep collecting.
 */
export interface SprtConfig {
  /** Win rate among discordant pairs under the null (no improvement). */
  p0?: number
  /** Win rate worth promoting for. */
  p1?: number
  alpha?: number
  beta?: number
  /** Never accept before this many discordant pairs, whatever the ratio says. */
  minPairs?: number
}

export interface SprtResult {
  decision: 'accept' | 'reject' | 'continue'
  wins: number
  losses: number
  logLikelihoodRatio: number
  upperBound: number
  lowerBound: number
}

const DEFAULTS = { p0: 0.5, p1: 0.8, alpha: 0.05, beta: 0.2, minPairs: 4 }

export function runSprt(wins: number, losses: number, config: SprtConfig = {}): SprtResult {
  const { p0, p1, alpha, beta, minPairs } = { ...DEFAULTS, ...config }
  if (!(p0 > 0 && p0 < 1 && p1 > p0 && p1 < 1)) throw new RangeError('Invalid SPRT hypotheses')
  if (!(alpha > 0 && alpha < 1 && beta > 0 && beta < 1)) throw new RangeError('Invalid SPRT error rates')
  const safeWins = Math.max(0, Math.trunc(wins))
  const safeLosses = Math.max(0, Math.trunc(losses))
  const logLikelihoodRatio = safeWins * Math.log(p1 / p0) + safeLosses * Math.log((1 - p1) / (1 - p0))
  const upperBound = Math.log((1 - beta) / alpha)
  const lowerBound = Math.log(beta / (1 - alpha))
  const pairs = safeWins + safeLosses
  const decision: SprtResult['decision'] = logLikelihoodRatio <= lowerBound
    ? 'reject'
    : logLikelihoodRatio >= upperBound && pairs >= minPairs
      ? 'accept'
      : 'continue'
  return { decision, wins: safeWins, losses: safeLosses, logLikelihoodRatio, upperBound, lowerBound }
}
