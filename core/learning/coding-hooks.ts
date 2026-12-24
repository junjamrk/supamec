import type { CodingExecutorHooks, CodingTask } from '../harness/coding-evidence.ts'
import { compileContextPack, removeContextPack } from '../knowledge/context-pack.ts'
import { SHARED_AUDIENCE } from './artifacts.ts'
import type { LearningService } from './service.ts'

const CODE_CHANGE = 'code_change'

/** Same subject the evidence chain stamps on a turn, so evidence and task line up. */
const taskIdOf = (task: Pick<CodingTask, 'runId' | 'sessionId'>) => `harness:${task.runId}/${task.sessionId}`

/**
 * Closes the coding loop for the learner (`G8`, `I8`): before a turn, compile the active playbook into
 * the worktree and record which artifacts the agent saw; after it, fold the host-observed evidence
 * into that task's verdict. The workflow itself is recorded once, by the runner that saw its steps.
 */
export function learningCodingHooks(
  learning: LearningService,
): Pick<CodingExecutorHooks, 'prepareWorkspace' | 'cleanWorkspace' | 'onTurnEvidence'> {
  return {
    prepareWorkspace(worktreePath, task) {
      const tid = taskIdOf(task)
      const pack = compileContextPack({
        task: { kind: CODE_CHANGE, audience: SHARED_AUDIENCE, goal: task.prompt },
        worktreePath, ledger: learning.ledger, owner: task.owner,
      })
      learning.ledger.recordTask({
        owner: task.owner, taskId: tid, taskKind: CODE_CHANGE, audience: SHARED_AUDIENCE,
        input: { prompt: task.prompt, role: task.role }, exposedArtifactIds: pack.includedArtifactIds,
      })
    },
    cleanWorkspace(worktreePath, owner) {
      removeContextPack(worktreePath, learning.ledger, owner)
    },
    onTurnEvidence(task, evidence) {
      const taskId = taskIdOf(task)
      if (learning.ledger.getTask(task.owner, taskId)) learning.recordEvidence(task.owner, taskId, evidence)
    },
  }
}
