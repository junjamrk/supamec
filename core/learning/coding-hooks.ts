import type { CodingExecutorHooks, CodingTask } from '../harness/coding-evidence.ts'
import { compileContextPack } from '../knowledge/context-pack.ts'
import { SHARED_AUDIENCE } from './artifacts.ts'
import type { LearningService } from './service.ts'

const CODE_CHANGE = 'code_change'

/** Same subject the evidence chain stamps on a turn, so evidence and task line up. */
const taskIdOf = (task: Pick<CodingTask, 'runId' | 'sessionId'>) => `harness:${task.runId}/${task.sessionId}`

/**
 * Closes the coding loop for the learner: before a turn, compile the active playbook into the
 * worktree and record which artifacts the agent saw; after it, fold the host-observed evidence
 * into that task's verdict. Only those verdicts can later promote or retire an artifact.
 */
export function learningCodingHooks(learning: LearningService): Pick<CodingExecutorHooks, 'prepareWorkspace' | 'onTurnEvidence'> {
  return {
    prepareWorkspace(worktreePath, task) {
      const pack = compileContextPack({
        task: { kind: CODE_CHANGE, audience: SHARED_AUDIENCE, goal: task.prompt },
        worktreePath, ledger: learning.ledger, owner: task.owner,
      })
      learning.ledger.recordTask({
        owner: task.owner, taskId: taskIdOf(task), taskKind: CODE_CHANGE, audience: SHARED_AUDIENCE,
        input: { prompt: task.prompt, role: task.role }, exposedArtifactIds: pack.includedArtifactIds,
      })
    },
    onTurnEvidence(task, evidence) {
      const taskId = taskIdOf(task)
      if (learning.ledger.getTask(task.owner, taskId)) learning.recordEvidence(task.owner, taskId, evidence)
    },
  }
}
