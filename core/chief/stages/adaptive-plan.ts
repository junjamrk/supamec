import { precreateGenerateVerifyPair } from '../../harness/dag-scheduler.ts'
import type { AdaptivePlanResult, PrecreatedDagPair, TurnContextState } from '../stage-types.ts'

/**
 * Retired `autoPrecreateOnMutatingMode` and hardcoded source-combination templates (`G2`).
 * The Lead Agent decides decomposition directly in its unified loop using orchestration `SKILL.md` playbooks.
 */
export interface AdaptivePlanInput {
  turn: TurnContextState
  precreateDag?: boolean
}

export class AdaptivePlanStage {
  execute(input: AdaptivePlanInput): AdaptivePlanResult {
    const { turn } = input
    let precreatedDag: PrecreatedDagPair | null = null

    const ensureMutatingDag = (): PrecreatedDagPair | null => {
      if (precreatedDag) return precreatedDag
      const existingTasks = turn.durableStore.listTasks(turn.runId)
      if (existingTasks.length > 0) return null
      const pair = precreateGenerateVerifyPair(turn.harness.dagScheduler, {
        runId: turn.runId,
        sessionId: turn.sessionId,
        generateTaskId: `task_generate_${turn.runId}`,
        verifyTaskId: `task_verify_${turn.runId}`,
        generateTitle: `Generate: ${turn.question.slice(0, 80)}`,
        generateDescription: `Execute mutating/irreversible deliverable for turn ${turn.sessionId}`,
        generateRequiredRole: 'generator',
        verifyTitle: `Verify: ${turn.question.slice(0, 80)}`,
        verifyDescription: `Independent verifier required (verifierSessionId !== claimedBySessionId) for run ${turn.runId}`,
        verifyRequiredRole: turn.intentClassification.verifierRole ?? 'verifier',
        generateRequiresVerification: false,
      })
      precreatedDag = { generateTask: pair.generateTask, verifyTask: pair.verifyTask }
      return precreatedDag
    }

    if (input.precreateDag === true) {
      ensureMutatingDag()
    }

    return { precreatedDag, ensureMutatingDag }
  }
}
