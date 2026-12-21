import { judgeEvidence, type OutcomeEvidence } from '../evidence/outcome.ts'
import type { LearningTaskRecord } from './store.ts'

export type ReplayArm = 'with' | 'without'

export interface ReplayCase {
  taskId: string
  taskKind: string
  audience: string
  input: Record<string, unknown>
}

/**
 * Re-runs one recorded task with or without the candidate artifact and returns whatever
 * evidence the host could gather. Returning no machine evidence is a valid answer and
 * makes the pair abstain rather than count.
 */
export type CounterfactualRunner = (
  arm: ReplayArm,
  task: ReplayCase,
) => Promise<readonly OutcomeEvidence[]> | readonly OutcomeEvidence[]

export interface PairedCaseResult {
  taskId: string
  taskKind: string
  withPassed: boolean | null
  withoutPassed: boolean | null
  outcome: 'win' | 'loss' | 'tie' | 'abstain'
}

export interface PairedReplayResult {
  cases: PairedCaseResult[]
  wins: number
  losses: number
  ties: number
  abstentions: number
  /** Per task kind, so a candidate that helps one kind and hurts another is visible. */
  byKind: Record<string, { wins: number, losses: number, ties: number, abstentions: number }>
}

export function toReplayCase(task: LearningTaskRecord): ReplayCase {
  return { taskId: task.taskId, taskKind: task.taskKind, audience: task.audience, input: task.input }
}

/** Machine evidence decides; behaviour and claims cannot settle a counterfactual. */
function passedByMachine(evidence: readonly OutcomeEvidence[]): boolean | null {
  const verdict = judgeEvidence(evidence)
  if (verdict.state === 'verified') return true
  if (verdict.state === 'failed') return false
  return null
}

export async function runPairedCounterfactualReplay(opts: {
  cases: readonly ReplayCase[]
  run: CounterfactualRunner
  maxCases?: number
}): Promise<PairedReplayResult> {
  const limit = Math.max(1, Math.trunc(opts.maxCases ?? 50))
  const result: PairedReplayResult = { cases: [], wins: 0, losses: 0, ties: 0, abstentions: 0, byKind: Object.create(null) }
  const seen = new Set<string>()
  for (const task of opts.cases.slice(0, limit)) {
    if (seen.has(task.taskId)) continue
    seen.add(task.taskId)
    // Run the baseline arm first so a candidate cannot observe its own earlier pass.
    const withoutPassed = passedByMachine(await opts.run('without', task))
    const withPassed = passedByMachine(await opts.run('with', task))
    const outcome: PairedCaseResult['outcome'] = withPassed === null || withoutPassed === null
      ? 'abstain'
      : withPassed === withoutPassed
        ? 'tie'
        : withPassed
          ? 'win'
          : 'loss'
    result.cases.push({ taskId: task.taskId, taskKind: task.taskKind, withPassed, withoutPassed, outcome })
    const bucket = result.byKind[task.taskKind] ??= { wins: 0, losses: 0, ties: 0, abstentions: 0 }
    if (outcome === 'win') { result.wins++; bucket.wins++ }
    else if (outcome === 'loss') { result.losses++; bucket.losses++ }
    else if (outcome === 'tie') { result.ties++; bucket.ties++ }
    else { result.abstentions++; bucket.abstentions++ }
  }
  return result
}
