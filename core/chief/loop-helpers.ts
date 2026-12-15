import { resolveToolReplayPolicy, type HarnessLoopTool } from '../harness/agent-loop.ts'
import type { ChatModelPort, ChatTurnRequest } from '../model/aiu-gateway.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'
import { extractMatchedOwnerRuleReminder } from './context-assembler.ts'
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
  },
): Promise<SlowTailConvergenceResult> {
  if (subtasks.length === 0) {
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
  const slowSourceLabel = effectiveTimedOut ? `慢源超时已收敛: ${timedOutSources.join(', ')}` : undefined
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

function injectEphemeralMatchedRuleReminder(req: ChatTurnRequest): ChatTurnRequest {
  const reminder = extractMatchedOwnerRuleReminder(req.instructions)
  if (!reminder || req.messages.length === 0) return req
  let lastUserIdx = -1
  for (let i = req.messages.length - 1; i >= 0; i -= 1) {
    if (req.messages[i]?.role === 'user') {
      lastUserIdx = i
      break
    }
  }
  if (lastUserIdx === -1) return req
  const target = req.messages[lastUserIdx]!
  if (target.role !== 'user' || target.content.includes('<system-reminder>')) return req
  const nextMessages = [...req.messages]
  nextMessages[lastUserIdx] = {
    role: 'user',
    content: `${target.content}\n\n<system-reminder>\n${reminder}\nThis owner-verified policy rule supersedes conflicting surface signals or heuristics whenever its condition matches.\n</system-reminder>`,
  }
  return { ...req, messages: nextMessages }
}

export function createChiefLoopModelPort(
  model: ChatModelPort,
  effectiveModel: string,
  onChunk?: ChiefAskInput['onChunk'],
): ChatModelPort {
  return {
    model: effectiveModel,
    turn: req => model.turn(injectEphemeralMatchedRuleReminder(req)),
    ...(typeof model.streamTurn === 'function'
      ? {
          streamTurn: async function *(this: void, req: ChatTurnRequest) {
            for await (const chunk of model.streamTurn!(injectEphemeralMatchedRuleReminder(req))) {
              if (onChunk && chunk.type === 'reasoning_delta') await onChunk(chunk)
              yield chunk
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
  return turn.turnTools.map((tool, idx) => ({
    name: tool.name,
    description: tool.description,
    parameters: turn.turnToolSpecs[idx]!.parameters,
    replay: resolveToolReplayPolicy(tool),
    ...(tool.name === 'query_knowledge_base' && hasCanonicalQueryKb ? { hiddenFromModel: true } : {}),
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
        return { ok: false, error: 'Invalid tool arguments', issues: validated.error.issues.slice(0, 5) }
      }
      try {
        const result = await tool.execute(validated.data, turn.resolvedCtx)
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
  }))
}
