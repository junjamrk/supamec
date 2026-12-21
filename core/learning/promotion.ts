import { canAdjustPreference, canTrainRule, judgeEvidence } from '../evidence/outcome.ts'
import type { LearningArtifactRecord } from './artifacts.ts'
import {
  runPairedCounterfactualReplay, toReplayCase,
  type CounterfactualRunner, type PairedReplayResult, type ReplayCase,
} from './replay.ts'
import { runSprt, type SprtConfig, type SprtResult } from './sprt.ts'
import type { LearningLedger } from './store.ts'
import type { SkillPromotionGateResult } from './skill-gate.ts'

/** Three checks that cannot all come from the same run, the same file or the same claim. */
export const MIN_INDEPENDENT_MACHINE_SOURCES = 3
/** Owner behaviour is thinner evidence, so it may only move preferences, and never alone. */
export const MIN_PREFERENCE_SOURCES = 2

export interface PromotionGateResult {
  promoted: boolean
  reason: string
  independentSources: string[]
  replay: PairedReplayResult | null
  sprt: SprtResult | null
}

export interface PromotionGateInput {
  ledger: LearningLedger
  artifact: LearningArtifactRecord
  /** Re-runs a recorded task with and without the candidate. Required for everything but preferences. */
  run?: CounterfactualRunner
  /** Defaults to the recorded inputs of the tasks that justified the artifact. */
  cases?: readonly ReplayCase[]
  skillGate?: SkillPromotionGateResult
  sprt?: SprtConfig
  maxCases?: number
  nowMs?: number
}

function sourceTaskCases(input: PromotionGateInput): ReplayCase[] {
  if (input.cases) return [...input.cases]
  const cases: ReplayCase[] = []
  for (const taskId of input.artifact.sourceTasks) {
    const task = input.ledger.getTask(input.artifact.owner, taskId)
    if (task) cases.push(toReplayCase(task))
  }
  return cases
}

/**
 * The only way a candidate becomes active: independent machine evidence, a real paired
 * counterfactual replay on recorded inputs, and an SPRT that clears its bound. Anything
 * missing is a refusal, never an assumption of success.
 */
export async function runPromotionGate(input: PromotionGateInput): Promise<PromotionGateResult> {
  const { artifact, ledger } = input
  const owner = artifact.owner
  const tasks = artifact.sourceTasks
    .map(taskId => ledger.getTask(owner, taskId))
    .filter((task): task is NonNullable<typeof task> => task !== null)

  const finish = (result: PromotionGateResult): PromotionGateResult => {
    ledger.recordGateResult(owner, artifact.artifactId, {
      promoted: result.promoted, reason: result.reason, sources: result.independentSources,
      ...(result.replay ? { replay: result.replay } : {}),
      ...(result.sprt ? { sprt: result.sprt } : {}),
      checkedAt: input.nowMs ?? Date.now(),
    }, input.nowMs)
    return result
  }

  if (artifact.kind === 'preference') {
    const sources = new Set<string>()
    for (const task of tasks) {
      for (const row of ledger.evidenceForTask(owner, task.taskId)) {
        if (canAdjustPreference(judgeEvidence([row.evidence]))) sources.add(row.source)
      }
    }
    const independentSources = [...sources].sort()
    return finish({
      promoted: independentSources.length >= MIN_PREFERENCE_SOURCES,
      reason: independentSources.length >= MIN_PREFERENCE_SOURCES
        ? `preference supported by ${independentSources.length} source(s)`
        : `needs ${MIN_PREFERENCE_SOURCES} behaviour or machine sources, found ${independentSources.length}`,
      independentSources, replay: null, sprt: null,
    })
  }

  const trainable = tasks.filter(task =>
    canTrainRule(judgeEvidence(ledger.evidenceForTask(owner, task.taskId).map(row => row.evidence))))
  const independentSources = ledger.independentMachineSources(owner, trainable.map(task => task.taskId))
  if (independentSources.length < MIN_INDEPENDENT_MACHINE_SOURCES) {
    return finish({
      promoted: false,
      reason: `needs ${MIN_INDEPENDENT_MACHINE_SOURCES} independent machine sources, found ${independentSources.length}`,
      independentSources, replay: null, sprt: null,
    })
  }
  if (!input.run) {
    return finish({ promoted: false, reason: 'no counterfactual replay runner available', independentSources, replay: null, sprt: null })
  }

  const cases = sourceTaskCases(input)
  if (cases.length === 0) {
    return finish({ promoted: false, reason: 'no recorded inputs to replay', independentSources, replay: null, sprt: null })
  }
  const replay = await runPairedCounterfactualReplay({
    cases, run: input.run, ...(input.maxCases !== undefined ? { maxCases: input.maxCases } : {}),
  })
  if (replay.wins + replay.losses === 0) {
    return finish({ promoted: false, reason: 'replay produced no decidable pairs', independentSources, replay, sprt: null })
  }
  const sprt = runSprt(replay.wins, replay.losses, input.sprt)
  if ((artifact.kind === 'rule' || artifact.kind === 'skill') && replay.losses > 0) {
    return finish({ promoted: false, reason: `${artifact.kind} regressed ${replay.losses} replayed task(s)`, independentSources, replay, sprt })
  }
  const skill = input.skillGate
  if (skill) {
    const matches = skill.cases?.length === replay.cases.length && replay.cases.every((pair, index) => {
      const other = skill.cases?.[index]
      return other?.taskId === pair.taskId && other.withPassed === pair.withPassed && other.withoutPassed === pair.withoutPassed
    })
    if (!skill.passed || skill.sprt?.decision !== 'accept' || skill.losses || !matches) {
      return finish({ promoted: false, reason: skill.passed ? 'Skill and rule replay disagree' : skill.reason,
        independentSources, replay, sprt })
    }
  }
  return finish({
    promoted: sprt.decision === 'accept',
    reason: `sprt ${sprt.decision} (wins=${replay.wins} losses=${replay.losses} llr=${sprt.logLikelihoodRatio.toFixed(2)} bound=${sprt.upperBound.toFixed(2)})`,
    independentSources, replay, sprt,
  })
}
