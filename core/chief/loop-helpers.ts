import { resolveToolReplayPolicy, type HarnessLoopTool } from '../harness/agent-loop.ts'
import { shelveChiefTools } from '../harness/chief-spec.ts'
import type { ChatModelPort, ChatTurnRequest, ChatTurnResponse, ToolCallItem } from '../ports.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'
import { FIND_TOOL, findTools, shelfCall, shelfTools, toolDefinition, USE_TOOL } from '../tools/tool-shelf.ts'
import type {
  ChiefAskInput,
  ChiefMeterSnapshot,
  ChiefSwarmSubtask,
  SlowTailConvergenceResult,
  TurnContextState,
} from './stage-types.ts'
import { collectToolGrounding, toContractGroundingReceipts } from './tools.ts'

export function isEmptyToolResult(raw: unknown): boolean {
  if (raw == null) return true
  if (typeof raw === 'string') return raw.trim().length === 0
  if (typeof raw !== 'object' || Array.isArray(raw)) return false
  const obj = raw as Record<string, unknown>
  if (obj.ok === false || obj.found === false) return true
  if (typeof obj.count === 'number' && obj.count === 0) return true
  for (const k of ['items', 'hits', 'matches', 'results'] as const) {
    if (Array.isArray(obj[k])) return obj[k].length === 0
  }
  return false
}

export function formatTailMeter(m: ChiefMeterSnapshot): string {
  return `[meter turn=${m.turns}/${m.maxTurns} | tokens in=${m.inputTokens} cached=${m.cachedInputTokens} out=${m.outputTokens} total=${m.totalTokens}/${m.maxTotalTokens} | elapsed=${m.elapsedMs}/${m.timeoutMs}ms]`
}

export function truncateToolOutput(raw: string, maxChars: number): string {
  return raw.length <= maxChars ? raw : `${raw.slice(0, maxChars)}\n…[truncated ${raw.length - maxChars} chars]`
}

export async function runConcurrentSubtasksWithSlowTailAbort(
  subtasks: readonly ChiefSwarmSubtask[],
  opts: {
    timeoutMs: number
    abortSignal?: AbortSignal
    slowTailFraction?: number
    background?: boolean
  },
): Promise<SlowTailConvergenceResult> {
  if (subtasks.length === 0 || opts.abortSignal?.aborted) {
    return {
      converged: true,
      timedOut: false,
      timedOutSources: [],
      evidenceSummaries: [],
      citations: [],
      completedCount: 0,
      totalCount: subtasks.length,
    }
  }

  const fraction = opts.slowTailFraction ?? 0.75
  const deadlineMs = Math.max(1, Math.floor(opts.timeoutMs * fraction))
  const settled = new Set<string>()
  const timedOutIds = new Set<string>()
  const controllers = new Map<string, AbortController>()
  const evidenceSummaries: string[] = []
  const citations = new Set<string>()
  let completedCount = 0

  const onParentAbort = () => {
    for (const ctrl of controllers.values()) ctrl.abort('parent_aborted')
  }
  if (opts.abortSignal?.aborted) onParentAbort()
  else opts.abortSignal?.addEventListener('abort', onParentAbort, { once: true })

  const tasksPromise = Promise.allSettled(
    subtasks.map(async (st) => {
      const ctrl = new AbortController()
      controllers.set(st.id, ctrl)
      try {
        const res = await st.run(ctrl.signal)
        settled.add(st.id)
        if (!ctrl.signal.aborted && !timedOutIds.has(st.id) && res.ok) {
          completedCount += 1
          if (res.summary.trim()) evidenceSummaries.push(`[${st.sourceLabel}] ${res.summary.trim()}`)
          for (const c of res.citations ?? []) if (c.trim()) citations.add(c.trim())
        }
      } catch {
        settled.add(st.id)
      }
    }),
  )

  let timer: NodeJS.Timeout | undefined
  let timedOut = false
  try {
    await Promise.race([
      tasksPromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true
          for (const st of subtasks) {
            if (!settled.has(st.id)) {
              timedOutIds.add(st.id)
              controllers.get(st.id)?.abort('slow_tail_timeout')
            }
          }
          resolve()
        }, deadlineMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
    opts.abortSignal?.removeEventListener('abort', onParentAbort)
  }

  const timedOutSources = subtasks.filter((s) => timedOutIds.has(s.id)).map((s) => s.sourceLabel)
  const effectiveTimedOut = timedOut && timedOutSources.length > 0
  const slowSourceLabel = effectiveTimedOut
    ? (opts.background ? '仍在后台调研：' : '慢源超时已收敛: ') + timedOutSources.join(', ')
    : undefined
  if (slowSourceLabel) {
    evidenceSummaries.push(`[${slowSourceLabel}]`)
  }
  return {
    converged: true,
    timedOut: effectiveTimedOut,
    timedOutSources,
    ...(slowSourceLabel ? { slowSourceLabel, verificationBadge: 'slow_tail_converged' as const } : {}),
    evidenceSummaries,
    citations: [...citations],
    completedCount,
    totalCount: subtasks.length,
  }
}

/** A looked-up tool is an ordinary call of that tool for the loop, its checks and its record. */
function directCall(call: ToolCallItem): ToolCallItem {
  if (call.name !== USE_TOOL) return call
  let args: unknown
  try { args = JSON.parse(call.argumentsJson) } catch { return call }
  const looked = shelfCall(call.name, args)
  return looked ? { ...call, name: looked.name, argumentsJson: JSON.stringify(looked.arguments) } : call
}

function directCalls(response: ChatTurnResponse): ChatTurnResponse {
  return { ...response, toolCalls: response.toolCalls.map(directCall) }
}

export function createChiefLoopModelPort(
  model: ChatModelPort,
  effectiveModel: string,
  onChunk?: ChiefAskInput['onChunk'],
): ChatModelPort {
  return {
    model: effectiveModel,
    turn: async req => directCalls(await model.turn(req)),
    ...(typeof model.streamTurn === 'function'
      ? {
          streamTurn: async function *(this: void, req: ChatTurnRequest) {
            for await (const chunk of model.streamTurn!(req)) {
              if (onChunk && chunk.type === 'reasoning_delta') await onChunk(chunk)
              if (chunk.type === 'tool_call') yield { ...chunk, call: directCall(chunk.call) }
              else if (chunk.type === 'done' && chunk.response) yield { ...chunk, response: directCalls(chunk.response) }
              else yield chunk
            }
          },
        }
      : {}),
  }
}

export function buildChiefLoopTools(params: {
  turn: TurnContextState
  now: () => number
  hasCanonicalQueryKb: boolean
  getActiveTurn: () => number
  recentToolFailures: Map<string, { tool: string; error: string }>
  failedCallsAndFixes: Array<{ tool: string; error: string; fix?: string }>
  onToolObserved: (toolName: string, isNonEmptySuccess: boolean) => void
}): HarnessLoopTool[] {
  const { turn, now, hasCanonicalQueryKb, getActiveTurn, recentToolFailures, failedCallsAndFixes, onToolObserved } = params
  const hasCanonicalDelegation = turn.turnTools.some(t => t.name === 'invoke_subagent')
  const specByName = new Map(turn.turnToolSpecs.map(s => [s.name, s]))
  const { carried, shelf } = shelveChiefTools(turn.dispatch.spec, turn.turnTools)
  const lookup: HarnessLoopTool[] = shelfTools(shelf).map(tool => ({
    ...tool, replay: 'safe',
    // A call that names a tool has become a call of that tool before the loop sees it.
    execute: args => Promise.resolve(tool.name === FIND_TOOL ? findTools(shelf, args) : { ok: false, error: 'Give the name of the tool to run' }),
  }))
  return [...turn.turnTools.map((tool, idx): HarnessLoopTool => ({
    name: tool.name,
    description: tool.description,
    parameters: specByName.get(tool.name)?.parameters ?? turn.turnToolSpecs[idx]?.parameters ?? { type: 'object', properties: {} },
    replay: resolveToolReplayPolicy(tool),
    ...(!carried.includes(tool) || (tool.name === 'query_knowledge_base' && hasCanonicalQueryKb) || (tool.name === 'harness_spawn' && hasCanonicalDelegation) ? { hiddenFromModel: true } : {}),
    execute: async (toolArgs, toolCtx) => {
      const t0 = now()
      const activeTurn = getActiveTurn()
      const validated = tool.inputSchema.safeParse(toolArgs ?? {})
      if (!validated.success) {
        turn.recordedCallIds.add(toolCtx.toolCallId)
        turn.rehydratedCallIds.add(toolCtx.toolCallId)
        turn.toolCalls.push({
          turn: activeTurn, name: tool.name, args: toolArgs ?? {}, ok: false,
          elapsedMs: Math.max(0, now() - t0), summary: 'invalid args',
        })
        return { ok: false, error: 'Invalid tool arguments', issues: validated.error.issues.slice(0, 5),
          ...(shelf.includes(tool) ? { definition: toolDefinition(tool) } : {}) }
      }
      try {
        const result = await tool.execute(validated.data, { ...turn.resolvedCtx, ...(toolCtx.signal && { signal: toolCtx.signal }) })
        collectToolGrounding(tool.name, result, turn.citedObligations, turn.citedEntityKeys, turn.citedEventRefs)
        if (turn.toolRegistry instanceof UnifiedToolPlane) {
          const extracted = turn.toolRegistry.extractGroundingReceipts(tool.name, validated.data, result)
          if (extracted.length > 0) {
            turn.groundingReceipts.push(...toContractGroundingReceipts(
              extracted, turn.citedEntityKeys, turn.citedEventRefs, turn.citedDecisionRefs,
            ))
          }
        }
        const serialized = JSON.stringify(result)
        const resultObj = result && typeof result === 'object' && !Array.isArray(result)
          ? result as Record<string, unknown>
          : null
        const resultOk = resultObj?.ok !== false
        const failSummary = resultObj ? String(resultObj.reason ?? resultObj.error ?? 'failed').slice(0, 120) : 'failed'
        if (!resultOk) {
          recentToolFailures.set(tool.name, { tool: tool.name, error: failSummary })
        } else {
          const prevFail = recentToolFailures.get(tool.name)
          if (prevFail) {
            failedCallsAndFixes.push({
              tool: tool.name, error: prevFail.error, fix: `succeeded with ${JSON.stringify(validated.data).slice(0, 140)}`,
            })
            recentToolFailures.delete(tool.name)
          }
          if (turn.groundingReceipts.every(r => r.ref !== tool.name)) {
            const refHint = resultObj && typeof resultObj.idempotencyKey === 'string'
              ? `draft:${resultObj.idempotencyKey}`
              : tool.name
            turn.groundingReceipts.push({ kind: 'local_tool', ref: refHint, summary: `${tool.name} ok` })
          }
        }
        onToolObserved(tool.name, resultOk && !isEmptyToolResult(result))
        turn.recordedCallIds.add(toolCtx.toolCallId)
        turn.rehydratedCallIds.add(toolCtx.toolCallId)
        turn.toolCalls.push({
          turn: activeTurn, name: tool.name, args: validated.data, ok: resultOk,
          elapsedMs: Math.max(0, now() - t0), summary: resultOk ? `ok (${serialized.length} chars)` : failSummary,
        })
        return result
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error)
        recentToolFailures.set(tool.name, { tool: tool.name, error: errMsg.slice(0, 140) })
        onToolObserved(tool.name, false)
        turn.recordedCallIds.add(toolCtx.toolCallId)
        turn.rehydratedCallIds.add(toolCtx.toolCallId)
        turn.toolCalls.push({
          turn: activeTurn, name: tool.name, args: validated.data, ok: false,
          elapsedMs: Math.max(0, now() - t0), summary: errMsg.slice(0, 120),
        })
        return { ok: false, error: errMsg }
      }
    },
  })), ...lookup]
}
