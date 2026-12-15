import { z } from 'zod'
import { precreateGenerateVerifyPair } from '../../harness/dag-scheduler.ts'
import { containsAnyAsciiWord, containsAnyPhrase } from '../lexicon-match.ts'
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

const swarmSubqueriesSchema = z.object({
  queries: z.array(z.object({
    source: z.string().trim().min(1).max(60),
    prompt: z.string().trim().min(1).max(400),
  })).min(2).max(3),
})

export function routeReadonlySwarmSourcesDeterministically(
  question: string,
  toolNames: readonly string[],
  maxHelpers = 3,
): SwarmReadonlySubquery[] {
  const q = question.slice(0, 500)
  const qLower = q.toLowerCase()
  const toolSet = new Set(toolNames)
  const candidates: SwarmReadonlySubquery[] = []

  const hasCodeTools = [...toolSet].some(
    (n) => n === 'file_read' || n.startsWith('repo_') || n.startsWith('code_') || n.startsWith('git_'),
  )
  const hasKbTools = toolSet.has('query_kb') || toolSet.has('query_knowledge_base') || toolSet.has('memory_search')
  const hasLoopTools = [...toolSet].some((n) =>
    containsAnyPhrase(n.toLowerCase(), ['loop', 'obligation', 'desk', 'event']),
  )
  const hasExternalRead = [...toolSet].some((n) => {
    const nl = n.toLowerCase()
    return nl.endsWith('_read') || containsAnyPhrase(nl, ['github', 'research', 'digest', 'search_web'])
  })

  if (
    hasKbTools ||
    containsAnyPhrase(qLower, ['文档', '知识', '历史', '复盘', '方案', '结论']) ||
    containsAnyAsciiWord(qLower, ['kb', 'memory', 'doc'])
  ) {
    candidates.push({
      source: 'kb',
      prompt: `[Read-Only Slice: Knowledge & Claims] Retrieve verified pages, active claims, and historical decisions relevant to: ${q}`,
    })
  }
  if (
    hasCodeTools &&
    (containsAnyPhrase(qLower, ['代码', '仓库', '实现', '模块', '分支', '提交', '单测']) ||
      containsAnyAsciiWord(qLower, ['repo', 'code', 'pr', 'mr', 'diff', 'commit']))
  ) {
    candidates.push({
      source: 'repository',
      prompt: `[Read-Only Slice: Repository & Git] Inspect repository symbols, recent commits, and source definitions relevant to: ${q}`,
    })
  }
  if (
    hasLoopTools ||
    containsAnyPhrase(qLower, ['进展', '进度', '待办', '风险', '状态', '项目']) ||
    containsAnyAsciiWord(qLower, ['status', 'progress', 'blocker', 'loop'])
  ) {
    candidates.push({
      source: 'obligations_and_events',
      prompt: `[Read-Only Slice: Loops & Timeline Events] Gather open loops, pending commitments, and recent timeline events for: ${q}`,
    })
  }
  if (hasExternalRead) {
    candidates.push({
      source: 'cross_system_sources',
      prompt: `[Read-Only Slice: External SoR] Check connected read-only channels/documents/metrics for: ${q}`,
    })
  }

  if (candidates.length < 2) {
    if (!candidates.some(c => c.source === 'kb')) {
      candidates.push({ source: 'kb', prompt: `[Read-Only Slice: Knowledge Base] Search active claims and pages for: ${q}` })
    }
    if (!candidates.some(c => c.source === 'obligations_and_events')) {
      candidates.push({ source: 'events', prompt: `[Read-Only Slice: Recent Events & Loops] Search recent events and open loops for: ${q}` })
    }
    if (candidates.length < 2) {
      candidates.push({ source: 'synthesis_context', prompt: `[Read-Only Slice: Cross-Verification] Verify supporting evidence and counter-facts for: ${q}` })
    }
  }

  return candidates.slice(0, Math.max(2, Math.min(3, maxHelpers)))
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
      const fallback = routeReadonlySwarmSourcesDeterministically(
        turn.question,
        turn.turnTools.filter(t => t.readOnly !== false).map(t => t.name),
        cap,
      )
      const sens = turn.getTurnSensitivity()
      if (!turn.triageModel || (sens === 'l4' && !turn.isTriageFirstParty)) {
        return fallback
      }
      const budgetMs = Math.max(300, Math.min(2_500, opts.timeoutMs ?? 2_000))
      const instructions = [
        `Decompose the user research question into 2 to ${cap} independent read-only sub-queries across distinct evidence sources (e.g. kb, repository, events, metrics).`,
        'Return strict JSON: {"queries":[{"source":"...","prompt":"..."}]}.',
      ].join('\n')
      try {
        const model = turn.triageModel
        const parsed = await Promise.race<z.infer<typeof swarmSubqueriesSchema> | null>([
          (async () => {
            if ('generate' in model && typeof model.generate === 'function') {
              return await model.generate({
                purpose: 'classify',
                promptVersion: 'swarm-decompose-v1',
                sensitivity: sens,
                instructions,
                context: turn.question.slice(0, 1_000),
                schemaName: 'SwarmReadonlySubqueries',
                output: swarmSubqueriesSchema,
              })
            }
            if ('turn' in model && typeof model.turn === 'function') {
              const resp = await model.turn({
                instructions,
                messages: [{ role: 'user', content: turn.question.slice(0, 1_000) }],
                tools: [],
                sensitivity: sens,
                timeoutMs: budgetMs,
              })
              const firstBrace = resp.text.indexOf('{')
              const lastBrace = resp.text.lastIndexOf('}')
              if (firstBrace === -1 || lastBrace <= firstBrace) return null
              const safe = swarmSubqueriesSchema.safeParse(
                JSON.parse(resp.text.slice(firstBrace, lastBrace + 1)),
              )
              return safe.success ? safe.data : null
            }
            return null
          })(),
          new Promise<null>((resolve) => {
            const t = setTimeout(() => resolve(null), budgetMs)
            t.unref?.()
          }),
        ])
        if (parsed && parsed.queries.length >= 2) {
          return parsed.queries.slice(0, cap)
        }
      } catch {
        // Fallback to deterministic source router
      }
      return fallback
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
        : ((opts.sources && opts.sources.length > 0 ? opts.sources : ['kb', 'events'])
            .slice(0, Math.min(readonlyHelperSpec.maxHelpers, Math.max(1, opts.sources?.length ?? 2)))
            .map(src => ({
              source: src,
              prompt: `Read-only research for source '${src}': ${turn.question.slice(0, 600)}`,
            })))
      if (!turn.harness.hasExecutionBackend()) {
        return {
          converged: true,
          timedOut: false,
          timedOutSources: [],
          evidenceSummaries: [],
          citations: [],
          completedCount: 0,
          totalCount: 0,
        }
      }
      const subtasks: ChiefSwarmSubtask[] = plannedQueries.map((qItem, idx) => ({
        id: `ro_helper_${idx + 1}`,
        sourceLabel: qItem.source,
        run: async (signal) => {
          if (signal.aborted) return { ok: false, summary: '' }
          const spawned = await turn.harness.spawn({
            runId: turn.runId,
            parentSessionId: turn.sessionId,
            source: 'agent',
            mode: 'single',
            role: readonlyHelperSpec.workerRoles[idx % readonlyHelperSpec.workerRoles.length] ?? 'researcher',
            sandboxTier: 'seatbelt_ro',
            readOnly: true,
            toolsDeny: [...readonlyHelperSpec.toolsDeny],
            taintTags: [...turn.turnTaintTags],
            maxSensitivity: turn.getTurnSensitivity(),
            prompt: qItem.prompt,
            autoStart: true,
            postResultToBoard: true,
          })
          const child = spawned.sessions[0]
          if (!child) return { ok: false, summary: '' }
          const waitBudget = Math.max(50, Math.floor(opts.timeoutMs * slowTailAbortFraction))
          const idle = await turn.harness.waitForSessionIdle(child.sessionId, waitBudget)
          if (!idle || signal.aborted) {
            await turn.harness.interruptSession(child.sessionId, 'slow_tail_timeout').catch(() => {})
            throw new Error(`slow_tail_timeout:${qItem.source}`)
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
