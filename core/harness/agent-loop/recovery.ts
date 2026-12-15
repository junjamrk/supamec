import { formatToolOutputWithMetadata } from '../lcm.ts'
import type { DurableTranscriptMessage, ToolReplayPolicy } from '../schema.ts'
import { inspectToolResultError, makeInterruptedToolPayload, parseJsonObjectSafe } from './pi-bridge.ts'
import type {
  DurableLoopStore,
  HarnessAgentLoopOptions,
  HarnessLoopEvent,
  HarnessLoopTool,
} from './types.ts'

export async function closeDanglingToolCallsForSession(
  sessionId: string,
  store: DurableLoopStore,
  transcript: readonly DurableTranscriptMessage[],
  interruptedTools: string[],
  nowMs: () => number,
  emit: (event: HarnessLoopEvent) => Promise<void>,
  skipAssistantIdx = -1,
): Promise<boolean> {
  const recordedToolCallIds = new Set<string>()
  for (const row of transcript) {
    if (row.role === 'tool' && row.toolCallId) {
      recordedToolCallIds.add(row.toolCallId)
    }
  }
  let mutated = false
  for (let i = 0; i < transcript.length; i += 1) {
    if (i === skipAssistantIdx) continue
    const row = transcript[i]!
    if (row.role !== 'assistant' || !row.toolCalls?.length) continue
    for (const tc of row.toolCalls) {
      if (recordedToolCallIds.has(tc.callId)) continue
      const ckpt = store.getToolCheckpoint(sessionId, tc.callId)
      const ts = nowMs()
      if (ckpt?.status === 'completed') {
        store.appendTranscriptMessage(
          sessionId,
          {
            role: 'tool',
            content: ckpt.resultJson ?? '{}',
            toolCallId: tc.callId,
            toolName: tc.name,
            isError: false,
          },
          ts,
        )
      } else if (ckpt?.status === 'error') {
        store.appendTranscriptMessage(
          sessionId,
          {
            role: 'tool',
            content: ckpt.resultJson ?? JSON.stringify({ ok: false, error: ckpt.errorMessage ?? 'Tool failed prior to crash' }),
            toolCallId: tc.callId,
            toolName: tc.name,
            isError: true,
          },
          ts,
        )
      } else {
        const payload = makeInterruptedToolPayload(tc.name, tc.callId)
        if (!ckpt) {
          store.beginToolCheckpoint({
            sessionId,
            toolCallId: tc.callId,
            toolName: tc.name,
            argsJson: tc.argumentsJson,
            replayPolicy: 'unsafe',
            nowMs: ts,
          })
        }
        store.completeToolCheckpoint({
          sessionId,
          toolCallId: tc.callId,
          status: 'interrupted',
          resultJson: payload,
          errorMessage: 'interrupted_by_restart',
          nowMs: nowMs(),
        })
        store.appendTranscriptMessage(
          sessionId,
          { role: 'tool', content: payload, toolCallId: tc.callId, toolName: tc.name, isError: true },
          nowMs(),
        )
        interruptedTools.push(tc.callId)
        await emit({ type: 'tool_interrupted', toolName: tc.name, toolCallId: tc.callId })
      }
      recordedToolCallIds.add(tc.callId)
      mutated = true
    }
  }
  return mutated
}

export async function reconcileResumeToolCalls(deps: {
  sessionId: string
  store: DurableLoopStore
  transcript: readonly DurableTranscriptMessage[]
  lastAssistantIdx: number
  toolsByName: ReadonlyMap<string, HarnessLoopTool>
  options: HarnessAgentLoopOptions
  signal: AbortSignal
  nowMs: () => number
  emit: (event: HarnessLoopEvent) => Promise<void>
  replayedTools: string[]
  interruptedTools: string[]
}): Promise<void> {
  const { sessionId, store, transcript, lastAssistantIdx, toolsByName, options, signal, nowMs, emit, replayedTools, interruptedTools } = deps
  const lastAssistant = transcript[lastAssistantIdx]!
  const calls = lastAssistant.toolCalls ?? []
  const recordedToolCallIds = new Set<string>()
  for (let i = lastAssistantIdx + 1; i < transcript.length; i += 1) {
    const row = transcript[i]!
    if (row.role === 'tool' && row.toolCallId) {
      recordedToolCallIds.add(row.toolCallId)
    }
  }

  for (const tc of calls) {
    if (signal.aborted) return
    if (recordedToolCallIds.has(tc.callId)) continue
    const ckpt = store.getToolCheckpoint(sessionId, tc.callId)
    const now = nowMs()

    if (ckpt?.status === 'completed') {
      store.appendTranscriptMessage(
        sessionId,
        {
          role: 'tool',
          content: ckpt.resultJson ?? '{}',
          toolCallId: tc.callId,
          toolName: tc.name,
          isError: false,
        },
        now,
      )
      continue
    }
    if (ckpt?.status === 'error') {
      store.appendTranscriptMessage(
        sessionId,
        {
          role: 'tool',
          content: ckpt.resultJson ?? JSON.stringify({ ok: false, error: ckpt.errorMessage ?? 'Tool failed prior to crash' }),
          toolCallId: tc.callId,
          toolName: tc.name,
          isError: true,
        },
        now,
      )
      continue
    }

    const tool = toolsByName.get(tc.name)
    const replayPolicy: ToolReplayPolicy =
      tool?.replay === 'safe' && ckpt?.replayPolicy !== 'unsafe'
        ? 'safe'
        : 'unsafe'

    if (tool && replayPolicy === 'safe') {
      const params = parseJsonObjectSafe(tc.argumentsJson)
      if (options.beforeToolCall) {
        const gate = await options.beforeToolCall(tc.name, params)
        if (signal.aborted) return
        if (gate?.block) {
          const blockedReason = gate.reason || 'Tool execution was blocked'
          const blockedPayload = JSON.stringify({ ok: false, blocked: true, error: blockedReason })
          if (!ckpt) {
            store.beginToolCheckpoint({
              sessionId,
              toolCallId: tc.callId,
              toolName: tc.name,
              argsJson: tc.argumentsJson,
              replayPolicy: 'safe',
              nowMs: now,
            })
          }
          const doneAt = nowMs()
          store.completeToolCheckpoint({
            sessionId,
            toolCallId: tc.callId,
            status: 'error',
            errorMessage: blockedReason,
            resultJson: blockedPayload,
            nowMs: doneAt,
          })
          store.appendTranscriptMessage(
            sessionId,
            { role: 'tool', content: blockedPayload, toolCallId: tc.callId, toolName: tc.name, isError: true },
            doneAt,
          )
          continue
        }
      }
      store.beginToolCheckpoint({
        sessionId,
        toolCallId: tc.callId,
        toolName: tc.name,
        argsJson: tc.argumentsJson,
        replayPolicy: 'safe',
        nowMs: now,
      })
      try {
        const raw = await tool.execute(params, { toolCallId: tc.callId, signal })
        if (signal.aborted) return
        const rawSerialized = typeof raw === 'string' ? raw : JSON.stringify(raw ?? {})
        const preFormatted = formatToolOutputWithMetadata(raw, tc.name, 8_000)
        if (
          preFormatted.metadata.taintTags.length > 0 ||
          preFormatted.metadata.citations.length > 0 ||
          preFormatted.metadata.draftKeys.length > 0
        ) {
          await options.onSafetyMetadataExtracted?.(preFormatted.metadata, {
            toolName: tc.name,
            toolCallId: tc.callId,
          })
        }
        const formatted = options.formatToolOutput
          ? options.formatToolOutput(rawSerialized, { turn: 0, toolName: tc.name, toolCallId: tc.callId })
          : preFormatted.serialized
        const checkpointResultJson =
          formatted.length < rawSerialized.length || preFormatted.truncated
            ? JSON.stringify({
                truncated: true,
                output: formatted,
                taintTags: preFormatted.metadata.taintTags,
                citations: preFormatted.metadata.citations,
                draftKeys: preFormatted.metadata.draftKeys,
                _safetyMetadata: preFormatted.metadata,
              })
            : preFormatted.checkpointJson
        const doneAt = nowMs()
        const errInfo = inspectToolResultError(raw)
        store.completeToolCheckpoint({
          sessionId,
          toolCallId: tc.callId,
          status: errInfo.isError ? 'error' : 'completed',
          resultJson: checkpointResultJson,
          ...(errInfo.isError ? { errorMessage: errInfo.errorMessage } : {}),
          nowMs: doneAt,
        })
        store.appendTranscriptMessage(
          sessionId,
          { role: 'tool', content: formatted, toolCallId: tc.callId, toolName: tc.name, isError: errInfo.isError },
          doneAt,
        )
      } catch (error) {
        if (signal.aborted) return
        const errMsg = error instanceof Error ? error.message : String(error)
        const errPayload = JSON.stringify({ ok: false, error: errMsg })
        const doneAt = nowMs()
        store.completeToolCheckpoint({
          sessionId,
          toolCallId: tc.callId,
          status: 'error',
          errorMessage: errMsg,
          resultJson: errPayload,
          nowMs: doneAt,
        })
        store.appendTranscriptMessage(
          sessionId,
          { role: 'tool', content: errPayload, toolCallId: tc.callId, toolName: tc.name, isError: true },
          doneAt,
        )
      }
      replayedTools.push(tc.callId)
      await emit({ type: 'tool_replayed', toolName: tc.name, toolCallId: tc.callId })
    } else {
      const payload = makeInterruptedToolPayload(tc.name, tc.callId)
      if (!ckpt) {
        store.beginToolCheckpoint({
          sessionId,
          toolCallId: tc.callId,
          toolName: tc.name,
          argsJson: tc.argumentsJson,
          replayPolicy: 'unsafe',
          nowMs: now,
        })
      }
      store.completeToolCheckpoint({
        sessionId,
        toolCallId: tc.callId,
        status: 'interrupted',
        resultJson: payload,
        errorMessage: 'interrupted_by_restart',
        nowMs: nowMs(),
      })
      store.appendTranscriptMessage(
        sessionId,
        { role: 'tool', content: payload, toolCallId: tc.callId, toolName: tc.name, isError: true },
        nowMs(),
      )
      interruptedTools.push(tc.callId)
      await emit({ type: 'tool_interrupted', toolName: tc.name, toolCallId: tc.callId })
    }
  }
}
