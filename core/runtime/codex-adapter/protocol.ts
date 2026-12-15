import type { WorkspacePermission } from '../adapter.ts'
import type { CodexSessionState, CodexTokenUsage } from './types.ts'

export function resolveCodexApprovalPolicy(
  permission?: WorkspacePermission,
): 'never' | 'on-request' | 'on-failure' | 'untrusted' {
  if (permission === 'ask') return 'on-request'
  if (permission === 'auto_review') return 'on-failure'
  return 'never'
}

export function parseCodexUsage(rawUsage: unknown): CodexTokenUsage | null {
  if (!rawUsage || typeof rawUsage !== 'object' || Array.isArray(rawUsage)) return null
  const u = rawUsage as Record<string, unknown>
  const nested =
    u.last && typeof u.last === 'object'
      ? (u.last as Record<string, unknown>)
      : u.total && typeof u.total === 'object'
        ? (u.total as Record<string, unknown>)
        : u
  const num = (k: string): number => {
    const v = nested[k]
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0
  }
  const inputTokens = num('inputTokens') || num('input_tokens')
  const cachedInputTokens = num('cachedInputTokens') || num('cached_input_tokens')
  const outputTokens = num('outputTokens') || num('output_tokens')
  const explicitTotal = num('totalTokens') || num('total_tokens')
  const totalTokens = explicitTotal || (inputTokens + cachedInputTokens + outputTokens)
  if (inputTokens === 0 && cachedInputTokens === 0 && outputTokens === 0 && totalTokens === 0) {
    return null
  }
  return { inputTokens, cachedInputTokens, outputTokens, totalTokens }
}

export function sendCodexFrame(state: CodexSessionState, frame: Record<string, unknown>): void {
  const stdin = state.child.stdin
  if (!stdin || stdin.destroyed || !stdin.writable) {
    throw new Error('Codex app-server stdin is not writable')
  }
  stdin.write(`${JSON.stringify(frame)}\n`)
}

export function sendCodexNotification(
  state: CodexSessionState,
  method: string,
  params: Record<string, unknown>,
): void {
  sendCodexFrame(state, { jsonrpc: '2.0', method, params })
}

export function sendCodexRpc(
  state: CodexSessionState,
  defaultRpcTimeoutMs: number,
  method: string,
  params: Record<string, unknown>,
  onSuccess?: (result: Record<string, unknown>) => void,
  timeoutMsOverride?: number,
): Promise<Record<string, unknown>> {
  const rpcTimeoutMs = timeoutMsOverride ?? defaultRpcTimeoutMs
  return new Promise((resolvePromise, reject) => {
    const id = state.nextRpcId++
    const timer = setTimeout(() => {
      state.pendingRpcs.delete(id)
      reject(new Error(`Codex app-server RPC ${method} timed out after ${rpcTimeoutMs}ms`))
    }, rpcTimeoutMs)
    timer.unref?.()

    state.pendingRpcs.set(id, {
      method,
      resolve: resolvePromise,
      reject,
      onSuccess,
      timer,
    })

    try {
      sendCodexFrame(state, { jsonrpc: '2.0', id, method, params })
    } catch (err) {
      clearTimeout(timer)
      state.pendingRpcs.delete(id)
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

export function rejectCodexPendingRpcs(state: CodexSessionState, reason: string): void {
  for (const [id, pending] of state.pendingRpcs.entries()) {
    clearTimeout(pending.timer)
    pending.reject(new Error(`${pending.method}: ${reason}`))
    state.pendingRpcs.delete(id)
  }
}

function recordCodexUsage(state: CodexSessionState, rawUsage: unknown): CodexTokenUsage | null {
  const parsed = parseCodexUsage(rawUsage)
  if (!parsed) return null
  state.lastTurnUsage = parsed
  state.usedTokens += parsed.totalTokens
  state.handle.usedTokens = state.usedTokens
  return parsed
}

export function handleCodexNotification(
  runtimeId: string,
  state: CodexSessionState,
  method: string,
  params: Record<string, unknown>,
): void {
  const { handle } = state
  const ts = new Date().toISOString()

  if (method === 'thread/tokenUsage/updated') {
    const usage = parseCodexUsage(params.tokenUsage ?? params.usage ?? params)
    if (usage) {
      state.lastTurnUsage = usage
      // `thread/tokenUsage/updated` reports cumulative thread usage when `total` is present, or turn usage when `last` is present
      if (params.tokenUsage && typeof params.tokenUsage === 'object' && 'total' in params.tokenUsage) {
        const totalUsage = parseCodexUsage((params.tokenUsage as Record<string, unknown>).total)
        if (totalUsage) {
          state.usedTokens = Math.max(state.usedTokens, totalUsage.totalTokens)
          handle.usedTokens = state.usedTokens
        }
      } else {
        state.usedTokens += usage.totalTokens
        handle.usedTokens = state.usedTokens
      }
    }
    return
  }

  if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
    const delta = typeof params.delta === 'string' ? params.delta : ''
    if (delta) {
      state.queue.push({
        type: 'delta',
        sessionId: handle.sessionId,
        runId: handle.runId,
        runtimeId,
        ts,
        text: delta,
        channel: 'reasoning',
      })
    }
    return
  }

  if (method === 'item/agentMessage/delta') {
    const delta = typeof params.delta === 'string' ? params.delta : ''
    if (delta) {
      state.finalText += delta
      state.queue.push({
        type: 'delta',
        sessionId: handle.sessionId,
        runId: handle.runId,
        runtimeId,
        ts,
        text: delta,
        channel: 'output',
      })
    }
    return
  }

  if (method === 'item/started') {
    const item =
      params.item && typeof params.item === 'object'
        ? (params.item as Record<string, unknown>)
        : null
    if (!item) return
    const itemType = String(item.type ?? '')
    const callId = typeof item.id === 'string' ? item.id : undefined
    if (
      itemType === 'commandExecution' ||
      itemType === 'command_execution' ||
      itemType === 'mcpToolCall' ||
      itemType === 'webSearch' ||
      itemType === 'fileChange'
    ) {
      const toolName =
        itemType === 'commandExecution' || itemType === 'command_execution'
          ? 'shell'
          : itemType === 'mcpToolCall'
            ? String(item.tool ?? item.server ?? 'mcp')
            : itemType === 'webSearch'
              ? 'web_search'
              : 'file_change'
      if (callId) state.itemToolNames.set(callId, toolName)
      state.queue.push({
        type: 'tool_call',
        sessionId: handle.sessionId,
        runId: handle.runId,
        runtimeId,
        ts,
        toolName,
        callId,
        input: item.command ?? item.arguments ?? item.query,
      })
    }
    return
  }

  if (method === 'item/completed') {
    const item =
      params.item && typeof params.item === 'object'
        ? (params.item as Record<string, unknown>)
        : null
    if (!item) return
    if (item.usage) {
      recordCodexUsage(state, item.usage)
    }
    const itemType = String(item.type ?? '')
    const callId = typeof item.id === 'string' ? item.id : undefined
    if (itemType === 'agentMessage' || itemType === 'agent_message') {
      if (typeof item.text === 'string' && item.text) {
        state.finalText = item.text
      }
    } else if (
      itemType === 'commandExecution' ||
      itemType === 'command_execution' ||
      itemType === 'mcpToolCall' ||
      itemType === 'fileChange'
    ) {
      const toolName =
        (callId && state.itemToolNames.get(callId)) ||
        (itemType === 'mcpToolCall'
          ? String(item.tool ?? 'mcp')
          : itemType === 'fileChange'
            ? 'file_change'
            : 'shell')
      const exitCode = typeof item.exitCode === 'number' ? item.exitCode : 0
      state.queue.push({ type: 'tool_result', sessionId: handle.sessionId, runId: handle.runId, runtimeId, ts, toolName, callId, output: item.aggregatedOutput ?? item.result, isError: exitCode !== 0 || item.isError === true })
    }
    return
  }

  if (method === 'turn/completed') {
    const turnObj = params.turn && typeof params.turn === 'object' ? (params.turn as Record<string, unknown>) : {}
    const turnUsage = recordCodexUsage(state, turnObj.usage ?? params.usage)
    const status = String(turnObj.status ?? 'completed').toLowerCase()
    const completedText = state.finalText
    state.serverTurnId = undefined
    state.finalText = ''
    if (status === 'failed') {
      const errObj = turnObj.error && typeof turnObj.error === 'object' ? (turnObj.error as Record<string, unknown>) : null
      state.queue.push({ type: 'error', sessionId: handle.sessionId, runId: handle.runId, runtimeId, ts, code: 'turn_failed', message: (errObj && typeof errObj.message === 'string' && errObj.message) || 'Codex turn failed', fatal: false })
    } else if (status === 'interrupted') {
      if (!state.aborted) {
        state.aborted = true
        state.queue.push({ type: 'aborted', sessionId: handle.sessionId, runId: handle.runId, runtimeId, ts, reason: 'turn_interrupted' })
      }
    } else if (!state.aborted && !state.disposed) {
      const effectiveUsage = turnUsage ?? state.lastTurnUsage
      state.queue.push({ type: 'completed', sessionId: handle.sessionId, runId: handle.runId, runtimeId, ts, text: completedText || undefined, nativeSessionId: handle.nativeSessionId, ...(effectiveUsage ? { usage: effectiveUsage } : {}), ...(state.usedTokens > 0 ? { usedTokens: state.usedTokens } : {}) })
    }
    state.lastTurnUsage = null
    return
  }

  if (method === 'error') {
    state.queue.push({ type: 'error', sessionId: handle.sessionId, runId: handle.runId, runtimeId, ts, code: typeof params.code === 'string' ? params.code : 'codex_error', message: typeof params.message === 'string' ? params.message : JSON.stringify(params), fatal: false })
  }
}

export function handleCodexInboundLine(runtimeId: string, state: CodexSessionState, line: string): void {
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
    clearTimeout(pending.timer)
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

  // Fail-closed: auto-decline server-initiated approval requests
  if (msg.id !== undefined && typeof msg.method === 'string') {
    try {
      sendCodexFrame(state, {
        jsonrpc: '2.0',
        id: msg.id,
        result: { decision: 'decline' },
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
    handleCodexNotification(runtimeId, state, msg.method, params)
  }
}
