import { resolveToolReplayPolicy, type HarnessLoopTool } from '../harness/agent-loop.ts'
import { shelveChiefTools } from '../harness/chief-spec.ts'
import type { ChatModelPort, ChatTurnRequest, ChatTurnResponse, ToolCallItem } from '../ports.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'
import { FIND_TOOL, findTools, shelfCall, shelfTools, toolDefinition, USE_TOOL } from '../tools/tool-shelf.ts'
import type {
  ChiefAskInput,
  ChiefMeterSnapshot,
  TurnContextState,
} from './stage-types.ts'
import { collectToolGrounding, toContractGroundingReceipts } from './tools.ts'

export function formatTailMeter(m: ChiefMeterSnapshot): string {
  return `[meter turn=${m.turns}/${m.maxTurns} | tokens in=${m.inputTokens} cached=${m.cachedInputTokens} out=${m.outputTokens} total=${m.totalTokens}/${m.maxTotalTokens} | elapsed=${m.elapsedMs}/${m.timeoutMs}ms]`
}

export function truncateToolOutput(raw: string, maxChars: number): string {
  return raw.length <= maxChars ? raw : `${raw.slice(0, maxChars)}\n…[truncated ${raw.length - maxChars} chars]`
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
}): HarnessLoopTool[] {
  const { turn, now, hasCanonicalQueryKb, getActiveTurn, recentToolFailures, failedCallsAndFixes } = params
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
