import type { AcpSessionState } from './types.ts'

export function sendAcpFrame(state: AcpSessionState, frame: Record<string, unknown>): void {
  const stdin = state.child.stdin
  if (!stdin || stdin.destroyed || !stdin.writable) {
    throw new Error('ACP child stdin is not writable')
  }
  stdin.write(`${JSON.stringify(frame)}\n`)
}

export function sendAcpNotification(
  state: AcpSessionState,
  method: string,
  params: Record<string, unknown>,
): void {
  sendAcpFrame(state, { jsonrpc: '2.0', method, params })
}

export function sendAcpRpc(
  state: AcpSessionState,
  defaultRpcTimeoutMs: number,
  method: string,
  params: Record<string, unknown>,
  onSuccess?: (result: Record<string, unknown>) => void,
  timeoutMsOverride?: number | null,
): Promise<Record<string, unknown>> {
  const effectiveTimeoutMs =
    timeoutMsOverride === undefined ? defaultRpcTimeoutMs : timeoutMsOverride
  return new Promise((resolvePromise, reject) => {
    const id = state.nextRpcId++
    const timer =
      effectiveTimeoutMs !== null && effectiveTimeoutMs > 0
        ? setTimeout(() => {
            state.pendingRpcs.delete(id)
            reject(new Error(`ACP RPC ${method} timed out after ${effectiveTimeoutMs}ms`))
          }, effectiveTimeoutMs)
        : null
    timer?.unref?.()

    state.pendingRpcs.set(id, {
      method,
      resolve: resolvePromise,
      reject,
      onSuccess,
      timer,
    })

    try {
      sendAcpFrame(state, { jsonrpc: '2.0', id, method, params })
    } catch (err) {
      if (timer) clearTimeout(timer)
      state.pendingRpcs.delete(id)
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

export function rejectAcpPendingRpcs(state: AcpSessionState, reason: string): void {
  for (const [id, pending] of state.pendingRpcs.entries()) {
    if (pending.timer) clearTimeout(pending.timer)
    pending.reject(new Error(`${pending.method}: ${reason}`))
    state.pendingRpcs.delete(id)
  }
}

export function handleAcpNotification(
  runtimeId: string,
  state: AcpSessionState,
  method: string,
  params: Record<string, unknown>,
): void {
  const { handle } = state
  const ts = new Date().toISOString()

  if (method === 'session/update') {
    const update =
      params.update && typeof params.update === 'object'
        ? (params.update as Record<string, unknown>)
        : params
    const kind = String(update.sessionUpdate ?? update.type ?? '')
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      const content =
        update.content && typeof update.content === 'object'
          ? (update.content as Record<string, unknown>)
          : null
      const text =
        (content && typeof content.text === 'string' && content.text) ||
        (typeof update.text === 'string' ? update.text : '')
      if (text) {
        state.queue.push({
          type: 'delta',
          sessionId: handle.sessionId,
          runId: handle.runId,
          runtimeId,
          ts,
          text,
          channel: kind === 'agent_thought_chunk' ? 'reasoning' : 'output',
        })
      }
    } else if (kind === 'tool_call') {
      state.queue.push({
        type: 'tool_call',
        sessionId: handle.sessionId,
        runId: handle.runId,
        runtimeId,
        ts,
        toolName: String(update.title ?? update.toolName ?? update.kind ?? 'tool'),
        callId: typeof update.toolCallId === 'string' ? update.toolCallId : undefined,
        input: update.rawInput ?? update.input,
      })
    } else if (kind === 'tool_call_update') {
      const status = String(update.status ?? '')
      if (status === 'completed' || status === 'failed') {
        state.queue.push({
          type: 'tool_result',
          sessionId: handle.sessionId,
          runId: handle.runId,
          runtimeId,
          ts,
          toolName: String(update.title ?? update.toolName ?? 'tool'),
          callId: typeof update.toolCallId === 'string' ? update.toolCallId : undefined,
          output: update.rawOutput ?? update.content,
          isError: status === 'failed',
        })
      }
    }
    return
  }

  if (method === 'delta' && typeof params.text === 'string') {
    state.queue.push({
      type: 'delta',
      sessionId: handle.sessionId,
      runId: handle.runId,
      runtimeId,
      ts,
      text: params.text,
      channel: params.channel === 'reasoning' ? 'reasoning' : 'output',
    })
  }
}

export function handleAcpInboundLine(runtimeId: string, state: AcpSessionState, line: string): void {
  let msg: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(line)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    msg = parsed as Record<string, unknown>
  } catch {
    return
  }

  if (msg.id !== undefined && msg.method === undefined) {
    const reqId = Number(msg.id)
    const pending = state.pendingRpcs.get(reqId)
    if (!pending) return
    if (pending.timer) clearTimeout(pending.timer)
    state.pendingRpcs.delete(reqId)
    if (msg.error && typeof msg.error === 'object') {
      const errObj = msg.error as Record<string, unknown>
      pending.reject(
        new Error(typeof errObj.message === 'string' ? errObj.message : JSON.stringify(errObj)),
      )
    } else {
      const res =
        msg.result && typeof msg.result === 'object'
          ? (msg.result as Record<string, unknown>)
          : {}
      try {
        pending.onSuccess?.(res)
      } finally {
        pending.resolve(res)
      }
    }
    return
  }

  // Fail-closed response to any server-initiated permission request
  if (msg.id !== undefined && typeof msg.method === 'string') {
    try {
      sendAcpFrame(state, {
        jsonrpc: '2.0',
        id: msg.id,
        result: { outcome: { outcome: 'cancelled' } },
      })
    } catch {
      // ignore
    }
    return
  }

  if (typeof msg.method === 'string') {
    const params =
      msg.params && typeof msg.params === 'object'
        ? (msg.params as Record<string, unknown>)
        : {}
    handleAcpNotification(runtimeId, state, msg.method, params)
  }
}
