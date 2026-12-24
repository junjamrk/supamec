import type { CodingExecutorHooks, CodingTask } from '../harness/coding-evidence.ts'
import type { ClaimsStore } from '../knowledge/claims-store.ts'
import { compileContextPack } from '../knowledge/context-pack.ts'
import { SHARED_AUDIENCE } from './artifacts.ts'
import type { LearningService } from './service.ts'

const CODE_CHANGE = 'code_change'

/** Same subject the evidence chain stamps on a turn, so evidence and task line up. */
const taskIdOf = (task: Pick<CodingTask, 'runId' | 'sessionId'>) => `harness:${task.runId}/${task.sessionId}`

/**
 * Closes the coding loop for the learner (`G8`, `I8`): before a turn, compile the active playbook into
 * the worktree and record which artifacts the agent saw; after it, fold the host-observed evidence
 * into that task's verdict AND emit a verified `harness_trajectory` learning signal when host diff +
 * host test re-run both pass (`exitCode === 0`).
 */
export function learningCodingHooks(
  learning: LearningService,
  opts: { claims?: ClaimsStore; resolveSessionToolsUsed?: (sessionId: string) => readonly string[] } = {},
): Pick<CodingExecutorHooks, 'prepareWorkspace' | 'onTurnEvidence'> {
  const taskMeta = new Map<string, { role: string; prompt: string }>()
  return {
    prepareWorkspace(worktreePath, task) {
      const tid = taskIdOf(task)
      if (taskMeta.size >= 512) {
        const oldest = taskMeta.keys().next().value
        if (oldest !== undefined) taskMeta.delete(oldest)
      }
      taskMeta.set(tid, { role: task.role, prompt: task.prompt })
      const pack = compileContextPack({
        task: { kind: CODE_CHANGE, audience: SHARED_AUDIENCE, goal: task.prompt },
        worktreePath, ledger: learning.ledger, owner: task.owner,
      })
      learning.ledger.recordTask({
        owner: task.owner, taskId: tid, taskKind: CODE_CHANGE, audience: SHARED_AUDIENCE,
        input: { prompt: task.prompt, role: task.role }, exposedArtifactIds: pack.includedArtifactIds,
      })
    },
    onTurnEvidence(task, evidence) {
      const taskId = taskIdOf(task)
      if (learning.ledger.getTask(task.owner, taskId)) learning.recordEvidence(task.owner, taskId, evidence)
      const meta = taskMeta.get(taskId)
      taskMeta.delete(taskId)
      const role = (task as Partial<CodingTask>).role ?? meta?.role ?? 'coder'
      const prompt = (task as Partial<CodingTask>).prompt ?? meta?.prompt ?? 'Apply verified code change and pass host tests'
      if (opts.claims) {
        const diffEv = evidence.find(e => e.kind === 'diff')
        const testEv = evidence.find(e => e.kind === 'test_run' && e.exitCode === 0)
        if (diffEv && testEv && diffEv.kind === 'diff' && testEv.kind === 'test_run') {
          const observedTools = opts.resolveSessionToolsUsed
            ? [...new Set(opts.resolveSessionToolsUsed(task.sessionId).filter(Boolean))]
            : []
          opts.claims.recordLearningSignal({
            owner: task.owner,
            kind: 'harness_trajectory',
            brain: 'work',
            sensitivity: 'normal',
            scopeKey: `coding:${role}`,
            payload: {
              runId: task.runId,
              sessionId: task.sessionId,
              goal: prompt.slice(0, 240),
              taskCategory: 'code_change',
              verified: true,
              verdict: 'verified',
              outcome: 'success',
              verifierReceipt: { passed: true, verifierId: 'host_facts_test_run', command: testEv.command },
              diffFiles: diffEv.files.slice(0, 10),
              steps: [
                'Apply scoped changes inside isolated worktree',
                `Verify host test command \`${testEv.command}\` exits 0`,
              ],
              toolsUsed: observedTools,
              stepCount: 2,
            },
          })
        }
      }
    },
  }
}
