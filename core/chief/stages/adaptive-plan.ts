import { precreateGenerateVerifyPair } from '../../harness/dag-scheduler.ts'
import { assignReadonlyHelpers, readonlyTask } from '../readonly-helpers.ts'
import { runConcurrentSubtasksWithSlowTailAbort } from '../loop-helpers.ts'
import type {
  AdaptivePlanResult,
  ChiefReadonlyHelperRunner,
  ChiefSwarmSubtask,
  PrecreatedDagPair,
  ReadonlyHelperFanoutSpec,
  SlowTailConvergenceResult,
  SwarmReadonlySubquery,
  TurnContextState,
} from '../stage-types.ts'
import { READONLY_WORKER_TOOLS_DENY } from '../tools/harness-tools.ts'

export { runConcurrentSubtasksWithSlowTailAbort }

/**
 * Retired `autoPrecreateOnMutatingMode` and hardcoded source-combination templates (`G2`).
 * The Lead Agent decides decomposition directly in its unified loop using orchestration `SKILL.md` playbooks.
 */
export interface AdaptivePlanInput {
  turn: TurnContextState
  precreateDag?: boolean
  slowTailAbortFraction?: number
}

export class AdaptivePlanStage {
  execute(input: AdaptivePlanInput): AdaptivePlanResult {
    const { turn } = input
    const mode = input.precreateDag === true ? 'generator_verifier_dag' : turn.intentClassification.mode
    const requiresVerification = input.precreateDag === true
      || (mode === 'generator_verifier_dag' && turn.intentClassification.requiresVerification)
    const slowTailAbortFraction = input.slowTailAbortFraction ?? 0.75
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

    const readonlyHelperSpec: ReadonlyHelperFanoutSpec = {
      enabled: mode === 'parallel_readonly_swarm',
      sandboxTier: 'seatbelt_ro',
      readOnly: true,
      toolsDeny: READONLY_WORKER_TOOLS_DENY,
      maxHelpers: Math.max(2, Math.min(16, turn.intentClassification.suggestedSubagentCount || 3)),
      noVerifierDagNode: true,
    }

    const fanoutReadonlyHelpers = async (opts: {
      subtasks?: readonly ChiefSwarmSubtask[]
      helperRunner?: ChiefReadonlyHelperRunner
      queries?: readonly SwarmReadonlySubquery[]
      reason?: string
      sources?: readonly string[]
      timeoutMs: number
      abortSignal?: AbortSignal
    }): Promise<SlowTailConvergenceResult> => {
      if (opts.subtasks && opts.subtasks.length > 0) {
        return runConcurrentSubtasksWithSlowTailAbort(opts.subtasks, {
          timeoutMs: opts.timeoutMs,
          abortSignal: opts.abortSignal,
          slowTailFraction: slowTailAbortFraction,
        })
      }
      if (opts.abortSignal?.aborted) {
        return runConcurrentSubtasksWithSlowTailAbort([], { timeoutMs: opts.timeoutMs })
      }
      if (opts.helperRunner) {
        const deadlineMs = Math.max(1, Math.floor(opts.timeoutMs * slowTailAbortFraction))
        const ctrl = new AbortController()
        const sources = opts.sources && opts.sources.length > 0 ? opts.sources : ['readonly_helper']
        let timer: NodeJS.Timeout | undefined
        let timedOut = false
        try {
          const out = await Promise.race([
            opts.helperRunner({
              reason: opts.reason ?? 'parallel_readonly_research',
              sources,
              timeoutMs: deadlineMs,
              signal: ctrl.signal,
            }),
            new Promise<null>((resolve) => {
              timer = setTimeout(() => {
                timedOut = true
                ctrl.abort('slow_tail_timeout')
                resolve(null)
              }, deadlineMs)
              timer.unref?.()
            }),
          ])
          if (out) {
            const timedOutSources = [...(out.timedOutSources ?? [])]
            const slowSourceLabel = timedOutSources.length > 0 ? `慢源超时已收敛: ${timedOutSources.join(', ')}` : undefined
            return {
              converged: true,
              timedOut: timedOutSources.length > 0,
              timedOutSources,
              ...(slowSourceLabel ? { slowSourceLabel, verificationBadge: 'slow_tail_converged' as const } : {}),
              evidenceSummaries: [
                ...(out.evidence.trim() ? [out.evidence.trim()] : []),
                ...(slowSourceLabel ? [`[${slowSourceLabel}]`] : []),
              ],
              citations: [...(out.citations ?? [])],
              completedCount: out.ok ? 1 : 0,
              totalCount: 1,
            }
          }
          const slowSourceLabel = `慢源超时已收敛: ${sources.join(', ')}`
          return {
            converged: true,
            timedOut,
            timedOutSources: [...sources],
            slowSourceLabel,
            verificationBadge: 'slow_tail_converged',
            evidenceSummaries: [`[${slowSourceLabel}]`],
            citations: [],
            completedCount: 0,
            totalCount: 1,
          }
        } finally {
          if (timer) clearTimeout(timer)
        }
      }

      const plannedQueries: SwarmReadonlySubquery[] = opts.queries && opts.queries.length > 0
        ? opts.queries.slice(0, readonlyHelperSpec.maxHelpers)
        : []
      if (plannedQueries.length === 0) {
        return runConcurrentSubtasksWithSlowTailAbort([], { timeoutMs: 0 })
      }
      const deadline = performance.now() + opts.timeoutMs * slowTailAbortFraction
      const assignments = await assignReadonlyHelpers(
        turn,
        plannedQueries,
        Math.max(1, Math.min(2_500, Math.floor(opts.timeoutMs * 0.20))),
        opts.abortSignal,
      )
      const remaining = Math.floor(deadline - performance.now())
      if (remaining < 1 || opts.abortSignal?.aborted || !assignments.length) {
        return runConcurrentSubtasksWithSlowTailAbort([], { timeoutMs: 0 })
      }
      return runConcurrentSubtasksWithSlowTailAbort(
        assignments.map(task => readonlyTask(turn, task, readonlyHelperSpec, remaining)),
        { timeoutMs: remaining, abortSignal: opts.abortSignal, slowTailFraction: 1, background: true },
      )
    }

    return {
      mode,
      requiresVerification,
      precreatedDag,
      readonlyHelperSpec,
      escalationPolicy: {
        maxEscalations: 1,
        minTokenRemainingRatio: 0.5,
        minTimeRemainingRatio: 0.5,
        slowTailAbortFraction,
      },
      ensureMutatingDag,
      fanoutReadonlyHelpers,
    }
  }
}
