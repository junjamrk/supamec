import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RuntimeStartInput } from '../adapter.ts'
import type { ClaudeSessionState } from './types.ts'

export function parseClaudeUsage(rawUsage: unknown): {
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  totalTokens: number
} | null {
  if (!rawUsage || typeof rawUsage !== 'object' || Array.isArray(rawUsage)) return null
  const u = rawUsage as Record<string, unknown>
  const num = (k: string): number => {
    const v = u[k]
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0
  }
  const inputTokens = num('input_tokens') || num('inputTokens')
  const cachedInputTokens =
    (num('cache_read_input_tokens') + num('cache_creation_input_tokens')) || num('cachedInputTokens')
  const outputTokens = num('output_tokens') || num('outputTokens')
  const explicitTotal = num('total_tokens') || num('totalTokens')
  const totalTokens = explicitTotal || (inputTokens + cachedInputTokens + outputTokens)
  if (inputTokens === 0 && cachedInputTokens === 0 && outputTokens === 0 && totalTokens === 0) {
    return null
  }
  return { inputTokens, cachedInputTokens, outputTokens, totalTokens }
}

export function materializeMcpConfigSecure(
  tempDir: string,
  input: RuntimeStartInput & {
    mcpConfig?: Record<string, unknown>
    mcpServers?: Record<string, unknown> | unknown[]
    mcpBearerToken?: string
  },
  extraArgs: string[],
): { sanitizedExtraArgs: string[]; mcpConfigPath?: string; envAdditions: Record<string, string> } {
  const envAdditions: Record<string, string> = {}
  const sanitizedExtraArgs: string[] = []
  let mcpConfigPath: string | undefined

  const writeConfigFile = (obj: unknown): string => {
    const filePath = join(tempDir, 'mcp-config.json')
    writeFileSync(filePath, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 })
    chmodSync(filePath, 0o600)
    return filePath
  }

  if (input.mcpBearerToken && input.mcpBearerToken.trim().length > 0) {
    const tokFile = join(tempDir, 'mcp-bearer-token')
    writeFileSync(tokFile, input.mcpBearerToken.trim(), { encoding: 'utf8', mode: 0o600 })
    chmodSync(tokFile, 0o600)
    envAdditions.MEC_MCP_TOKEN_FILE = tokFile
  }

  if (input.mcpConfig) {
    mcpConfigPath = writeConfigFile(input.mcpConfig)
    envAdditions.MEC_MCP_CONFIG_FILE = mcpConfigPath
  } else if (input.mcpServers) {
    mcpConfigPath = writeConfigFile({ mcpServers: input.mcpServers })
    envAdditions.MEC_MCP_CONFIG_FILE = mcpConfigPath
  }

  for (let i = 0; i < extraArgs.length; i++) {
    const arg = extraArgs[i]!
    if (arg === '--mcp-config' && i + 1 < extraArgs.length) {
      const next = extraArgs[i + 1]!
      i++
      const trimmed = next.trim()
      if (trimmed.startsWith('{')) {
        try {
          mcpConfigPath = writeConfigFile(JSON.parse(trimmed))
          envAdditions.MEC_MCP_CONFIG_FILE = mcpConfigPath
        } catch {
          mcpConfigPath = writeConfigFile({ raw: trimmed })
          envAdditions.MEC_MCP_CONFIG_FILE = mcpConfigPath
        }
      } else {
        mcpConfigPath = trimmed
      }
      continue
    }
    if (arg.startsWith('--mcp-config=')) {
      const val = arg.slice('--mcp-config='.length).trim()
      if (val.startsWith('{')) {
        try {
          mcpConfigPath = writeConfigFile(JSON.parse(val))
          envAdditions.MEC_MCP_CONFIG_FILE = mcpConfigPath
        } catch {
          mcpConfigPath = writeConfigFile({ raw: val })
          envAdditions.MEC_MCP_CONFIG_FILE = mcpConfigPath
        }
      } else {
        mcpConfigPath = val
      }
      continue
    }
    sanitizedExtraArgs.push(arg)
  }

  return { sanitizedExtraArgs, mcpConfigPath, envAdditions }
}

export function writeStreamJsonUserMessage(state: ClaudeSessionState, text: string): void {
  const stdin = state.child.stdin
  if (!stdin || stdin.destroyed || !stdin.writable) {
    throw new Error('Claude stream-json stdin is not writable')
  }
  const payload = {
    type: 'user',
    message: {
      role: 'user',
      content: text,
    },
  }
  stdin.write(`${JSON.stringify(payload)}\n`)
}

export function handleClaudeStreamJsonLine(runtimeId: string, state: ClaudeSessionState, line: string): void {
  let msg: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(line)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    msg = parsed as Record<string, unknown>
  } catch {
    return
  }

  const { handle } = state
  const ts = new Date().toISOString()

  if (typeof msg.session_id === 'string' && msg.session_id && !handle.nativeSessionId) {
    handle.nativeSessionId = msg.session_id
  }

  const msgType = String(msg.type ?? '')

  if (msgType === 'system' && msg.subtype === 'init') {
    if (typeof msg.session_id === 'string' && msg.session_id) {
      handle.nativeSessionId = msg.session_id
      if (!state.initSessionEmitted) {
        state.initSessionEmitted = true
        state.queue.push({
          type: 'started',
          sessionId: handle.sessionId,
          runId: handle.runId,
          runtimeId,
          ts,
          pid: handle.pid,
          pgid: handle.pgid,
          nativeSessionId: msg.session_id,
        })
      }
    }
    return
  }

  if (msgType === 'stream_event') {
    const ev =
      msg.event && typeof msg.event === 'object'
        ? (msg.event as Record<string, unknown>)
        : null
    if (ev?.type === 'content_block_delta') {
      const delta =
        ev.delta && typeof ev.delta === 'object'
          ? (ev.delta as Record<string, unknown>)
          : null
      if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
        state.streamedOutputText += delta.text
        state.queue.push({
          type: 'delta',
          sessionId: handle.sessionId,
          runId: handle.runId,
          runtimeId,
          ts,
          text: delta.text,
          channel: 'output',
        })
      } else if (
        delta?.type === 'thinking_delta' &&
        typeof delta.thinking === 'string' &&
        delta.thinking
      ) {
        state.streamedReasoningText += delta.thinking
        state.queue.push({
          type: 'delta',
          sessionId: handle.sessionId,
          runId: handle.runId,
          runtimeId,
          ts,
          text: delta.thinking,
          channel: 'reasoning',
        })
      }
    }
    return
  }

  if (msgType === 'assistant') {
    const messageObj =
      msg.message && typeof msg.message === 'object'
        ? (msg.message as Record<string, unknown>)
        : null
    const content = Array.isArray(messageObj?.content) ? messageObj.content : []
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      const b = block as Record<string, unknown>
      if (b.type === 'text' && typeof b.text === 'string' && b.text) {
        let emitText: string | null = b.text
        if (state.streamedOutputText.length > 0) {
          if (
            b.text === state.streamedOutputText ||
            state.streamedOutputText.endsWith(b.text)
          ) {
            emitText = null
          } else if (b.text.startsWith(state.streamedOutputText)) {
            const remainder = b.text.slice(state.streamedOutputText.length)
            emitText = remainder.length > 0 ? remainder : null
          }
        }
        if (emitText) {
          state.queue.push({
            type: 'delta',
            sessionId: handle.sessionId,
            runId: handle.runId,
            runtimeId,
            ts,
            text: emitText,
            channel: 'output',
          })
        }
      } else if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking) {
        let emitThinking: string | null = b.thinking
        if (state.streamedReasoningText.length > 0) {
          if (
            b.thinking === state.streamedReasoningText ||
            state.streamedReasoningText.endsWith(b.thinking)
          ) {
            emitThinking = null
          } else if (b.thinking.startsWith(state.streamedReasoningText)) {
            const remainder = b.thinking.slice(state.streamedReasoningText.length)
            emitThinking = remainder.length > 0 ? remainder : null
          }
        }
        if (emitThinking) {
          state.queue.push({ type: 'delta', sessionId: handle.sessionId, runId: handle.runId, runtimeId, ts, text: emitThinking, channel: 'reasoning' })
        }
      } else if (b.type === 'tool_use') {
        const toolName = String(b.name ?? 'tool')
        const callId = typeof b.id === 'string' ? b.id : undefined
        if (callId) state.toolNamesById.set(callId, toolName)
        state.queue.push({ type: 'tool_call', sessionId: handle.sessionId, runId: handle.runId, runtimeId, ts, toolName, callId, input: b.input })
      }
    }
    state.streamedOutputText = ''
    state.streamedReasoningText = ''
    return
  }

  if (msgType === 'user') {
    const messageObj = msg.message && typeof msg.message === 'object' ? (msg.message as Record<string, unknown>) : null
    const content = Array.isArray(messageObj?.content) ? messageObj.content : []
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      const b = block as Record<string, unknown>
      if (b.type === 'tool_result') {
        const callId = typeof b.tool_use_id === 'string' ? b.tool_use_id : undefined
        const toolName = (callId && state.toolNamesById.get(callId)) || 'tool'
        state.queue.push({ type: 'tool_result', sessionId: handle.sessionId, runId: handle.runId, runtimeId, ts, toolName, callId, output: b.content, isError: b.is_error === true })
      }
    }
    return
  }

  if (msgType === 'result') {
    state.streamedOutputText = ''
    state.streamedReasoningText = ''
    if (typeof msg.session_id === 'string' && msg.session_id) handle.nativeSessionId = msg.session_id
    const usage = parseClaudeUsage(msg.usage)
    if (usage) {
      state.usedTokens += usage.totalTokens
      handle.usedTokens = state.usedTokens
    }
    if (msg.is_error === true) {
      state.queue.push({ type: 'error', sessionId: handle.sessionId, runId: handle.runId, runtimeId, ts, code: typeof msg.subtype === 'string' ? msg.subtype : 'claude_error', message: typeof msg.result === 'string' ? msg.result : 'Claude turn failed', fatal: false })
    } else if (!state.aborted && !state.disposed) {
      state.completedEmitted = true
      state.queue.push({ type: 'completed', sessionId: handle.sessionId, runId: handle.runId, runtimeId, ts, text: typeof msg.result === 'string' ? msg.result : undefined, nativeSessionId: handle.nativeSessionId, ...(usage ? { usage } : {}), ...(state.usedTokens > 0 ? { usedTokens: state.usedTokens } : {}) })
    }
  }
}
