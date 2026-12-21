import { precreateGenerateVerifyPair } from '../../harness/dag-scheduler.ts'
import { findHelperSpec, listHelperSpecs } from '../../harness/helper-spec.ts'
import { ownerChoice } from '../owner-decision.ts'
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

// Source labels and helper instructions are supplied by the host. A choice
// cannot create a tool, a permission, a prompt, or a destination.
const readonlySources = [
  {
    id: 'kb', description: 'Knowledge pages, claims and prior decisions',
    accepts: (name: string) => ['query_kb', 'query_knowledge_base', 'memory_search', 'memory_read', 'memory_grep'].includes(name),
  },
  {
    id: 'events', description: 'Open obligations, recent events and thread history',
    accepts: (name: string) => ['list_obligations', 'search_events', 'get_entity_status', 'get_thread'].includes(name),
  },
  {
    id: 'repository', description: 'Repository history, files and source definitions',
    accepts: (name: string) => name === 'file_read' || ['repo_', 'code_', 'git_'].some(prefix => name.startsWith(prefix)),
  },
  {
    id: 'external', description: 'Connected read-only sources, documents and metrics',
    accepts: (name: string) => ['search_web', 'research', 'digest'].includes(name) || name.startsWith('github_'),
  },
]

function sourceCombinations(turn: TurnContextState, cap: number) {
  const tools = turn.turnTools.filter(tool => tool.readOnly === true)
  const sources = readonlySources.filter(source => tools.some(tool => source.accepts(tool.name)))
  const choices = new Map<string, typeof sources>()
  function add(group: typeof sources, available: typeof sources) {
    if (group.length >= 2) choices.set(group.map(source => source.id).join('+'), group)
    if (group.length < cap) {
      for (const [index, next] of available.entries()) add([...group, next], available.slice(index + 1))
    }
  }
  add([], sources)
  return choices
}

// With no planning model, an explicit owner directive can still be executed
// if there is exactly one permitted combination. Never infer a source or
// fall back to this branch after an unavailable decision.
function directedResearch(turn: TurnContextState): boolean {
  if (turn.caller !== 'owner' || turn.resolvedCtx.origin !== 'owner_local' ||
      turn.getTurnSensitivity() !== 'normal' || turn.intentClassification.status !== 'planned') return false
  const request = turn.question.trim().toLowerCase()
  let body = request
  if (request.startsWith('请')) body = request.slice(1).trimStart()
  if (request.startsWith('please') && !request.charAt(6).trim()) body = request.slice(6).trimStart()
  let directive = ''
  for (const character of body) {
    if ('，,:：。.!！、\n'.includes(character)) break
    directive += character
  }
  return [
    '跨系统调研', '跨来源调研', '多来源调研', '跨平台调研', '跨系统调查',
    'research across systems', 'research across sources', 'cross-source research', 'cross-system research',
  ].includes(directive.trimEnd())
}

export interface AdaptivePlanInput {
  turn: TurnContextState
  precreateDag?: boolean
  autoPrecreateOnMutatingMode?: boolean
  slowTailAbortFraction?: number
}

export class AdaptivePlanStage {
  execute(input: AdaptivePlanInput): AdaptivePlanResult {
    const { turn } = input
    const mode = turn.intentClassification.mode
    const requiresVerification = mode === 'generator_verifier_dag' && turn.intentClassification.requiresVerification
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

    if (mode === 'generator_verifier_dag' && (input.precreateDag === true || input.autoPrecreateOnMutatingMode === true)) {
      ensureMutatingDag()
    }

    const readonlyHelperSpec: ReadonlyHelperFanoutSpec = {
      enabled: mode === 'parallel_readonly_swarm',
      sandboxTier: 'seatbelt_ro',
      readOnly: true,
      toolsDeny: READONLY_WORKER_TOOLS_DENY,
      maxHelpers: Math.max(2, Math.min(4, turn.intentClassification.suggestedSubagentCount || 3)),
      workerRoles: mode === 'parallel_readonly_swarm'
        ? turn.harnessPlan.workerRoles
        : ['researcher', 'kb_reader'],
      noVerifierDagNode: true,
    }

    const deriveReadonlySubqueries = async (opts: { timeoutMs?: number } = {}): Promise<SwarmReadonlySubquery[]> => {
      const cap = Math.max(2, Math.min(3, readonlyHelperSpec.maxHelpers))
      if (!readonlyHelperSpec.enabled) return []
      const choices = sourceCombinations(turn, cap)
      if (!choices.size) return []
      const queries = (key: string) => (choices.get(key) ?? []).map(source => ({
        source: source.id,
        prompt: '[Read-Only Slice: ' + source.description + '] Find evidence for: ' + turn.question.slice(0, 500),
      }))
      if (!turn.triageModel) {
        const [only] = choices.keys()
        return choices.size === 1 && only && directedResearch(turn) ? queries(only) : []
      }
      const criteria = Object.fromEntries([...choices].map(([label, sources]) => [
        label, sources.map(source => source.description).join(' + '),
      ]))
      const decision = await ownerChoice({
        key: 'sources', rubricVersion: 'chief-sources-v1',
        instructions: 'Choose the smallest relevant combination of independent read-only sources for this question.',
        criteria: { none: 'No combination is appropriate. Keep the request in the main loop.', ...criteria },
        evidence: turn.question.slice(0, 1_000), model: turn.triageModel,
        sensitivity: turn.getTurnSensitivity(), firstParty: turn.isTriageFirstParty,
        timeoutMs: Math.max(300, Math.min(2_500, opts.timeoutMs ?? 2_000)), session: turn.sessionId,
      })
      return decision.status === 'answered' ? queries(decision.choice) : []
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
      // An empty selection must not fall through to invented default sources.
      if (opts.queries?.length === 0 || opts.abortSignal?.aborted) {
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
        : ((opts.sources ?? [])
            .slice(0, Math.min(readonlyHelperSpec.maxHelpers, Math.max(1, opts.sources?.length ?? 2)))
            .map(src => ({
              source: src,
              prompt: `Read-only research for source '${src}': ${turn.question.slice(0, 600)}`,
            })))
      const specs = listHelperSpecs(turn.durableStore, turn.resolvedCtx.owner)
      const launches = plannedQueries.map((query, idx) => {
        const role = readonlyHelperSpec.workerRoles[idx % readonlyHelperSpec.workerRoles.length] ?? 'researcher'
        const spec = findHelperSpec(specs, role)
        return { query, role, spec }
      }).filter(({ spec }) => turn.harness.hasExecutionBackend() || (spec && turn.harness.canLaunchRuntime(spec.runtimeId)))
      const subtasks: ChiefSwarmSubtask[] = launches.map(({ query, role, spec }, idx) => ({
        id: `ro_helper_${idx + 1}`,
        sourceLabel: query.source,
        run: async (signal) => {
          if (signal.aborted) return { ok: false, summary: '' }
          const spawned = await turn.harness.spawn({
            runId: turn.runId,
            parentSessionId: turn.sessionId,
            source: 'agent',
            mode: 'single',
            kind: 'helper',
            role,
            ...(spec ? { agentSpecId: spec.specId } : {}),
            sandboxTier: readonlyHelperSpec.sandboxTier,
            readOnly: readonlyHelperSpec.readOnly,
            toolsDeny: [...readonlyHelperSpec.toolsDeny],
            taintTags: [...turn.turnTaintTags],
            maxSensitivity: turn.getTurnSensitivity(),
            prompt: query.prompt,
            autoStart: true,
            postResultToBoard: true,
          })
          const child = spawned.sessions[0]
          if (!child) return { ok: false, summary: '' }
          const waitBudget = Math.max(50, Math.floor(opts.timeoutMs * slowTailAbortFraction))
          const idle = await turn.harness.waitForSessionIdle(child.sessionId, waitBudget)
          if (!idle || signal.aborted) {
            await turn.harness.interruptSession(child.sessionId, 'slow_tail_timeout').catch(() => {})
            throw new Error(`slow_tail_timeout:${query.source}`)
          }
          const latest = turn.durableStore.getSession(child.sessionId)
          return { ok: true, summary: latest?.summary ?? '' }
        },
      }))
      return runConcurrentSubtasksWithSlowTailAbort(subtasks, {
        timeoutMs: opts.timeoutMs,
        abortSignal: opts.abortSignal,
        slowTailFraction: slowTailAbortFraction,
      })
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
      deriveReadonlySubqueries,
      fanoutReadonlyHelpers,
    }
  }
}
