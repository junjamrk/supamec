import type { LearningLedger } from './store.ts'

/**
 * Thompson sampling over which model, agent or runtime to route a task kind to.
 *
 * The posterior counts only machine-verified outcomes: a run that merely finished is not a
 * win. Unseen arms keep the uniform prior, so a new runtime still gets tried.
 */
export interface ArmPosterior {
  arm: string
  wins: number
  losses: number
  /** Posterior mean of Beta(1 + wins, 1 + losses). */
  mean: number
  sample: number
}

export interface ArmChoice {
  arm: string
  posteriors: ArmPosterior[]
}

function standardNormal(random: () => number): number {
  let u = random()
  while (u <= 0) u = random()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random())
}

/** Marsaglia-Tsang, valid for shape >= 1, which Beta(1 + n, 1 + m) always satisfies. */
function sampleGamma(shape: number, random: () => number): number {
  const d = shape - 1 / 3
  const c = 1 / Math.sqrt(9 * d)
  for (let attempt = 0; attempt < 64; attempt++) {
    const x = standardNormal(random)
    const v = (1 + c * x) ** 3
    if (v <= 0) continue
    const u = random()
    if (u > 0 && Math.log(u) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v
  }
  return d
}

export function sampleBeta(alpha: number, beta: number, random: () => number): number {
  const x = sampleGamma(Math.max(1, alpha), random)
  const y = sampleGamma(Math.max(1, beta), random)
  return x + y === 0 ? 0.5 : x / (x + y)
}

export function chooseArm(input: {
  arms: readonly string[]
  stats: ReadonlyMap<string, { wins: number, losses: number }>
  random?: () => number
}): ArmChoice {
  const random = input.random ?? Math.random
  const arms = [...new Set(input.arms)].sort()
  if (arms.length === 0) throw new RangeError('Routing needs at least one arm')
  const posteriors = arms.map((arm) => {
    const { wins = 0, losses = 0 } = input.stats.get(arm) ?? {}
    return {
      arm, wins, losses,
      mean: (1 + wins) / (2 + wins + losses),
      sample: sampleBeta(1 + wins, 1 + losses, random),
    }
  })
  const best = posteriors.reduce((a, b) => (b.sample > a.sample ? b : a))
  return { arm: best.arm, posteriors }
}

/** Routing decision for one task kind, derived from the ledger on every call. */
export function selectRoutingArm(input: {
  ledger: LearningLedger
  owner: string
  taskKind: string
  arms: readonly string[]
  random?: () => number
}): ArmChoice {
  return chooseArm({
    arms: input.arms,
    stats: input.ledger.armStats(input.owner, input.taskKind),
    ...(input.random ? { random: input.random } : {}),
  })
}
