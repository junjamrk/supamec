import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import {
  AsyncEventQueue,
  terminateProcessGroup,
  type RuntimeAdapter,
  type RuntimeCapabilities,
  type RuntimeEvent,
  type RuntimeForkResult,
  type RuntimeProbeInput,
  type RuntimeProbeResult,
  type RuntimeSessionHandle,
  type RuntimeStartInput,
  type RuntimeSteerInput,
  type SandboxTier,
} from './adapter.ts'
import {
  assertDeterministicCanaryProbe,
  assertNoNestedSandbox,
  buildClaudeSandboxSpec,
  defaultBinaryResolver,
  runDeterministicCanaryProbe,
  type SandboxBinaryResolver,
  type SandboxCommandRunner,
} from './sandbox.ts'

export type ClaudeSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export interface ClaudeRuntimeAdapterOptions {
  id?: string
  defaultCommand?: string
  spawnFn?: ClaudeSpawnFn
  binaryResolver?: SandboxBinaryResolver
  probeRunner?: SandboxCommandRunner
}

interface ClaudeSessionState {
  handle: RuntimeSessionHandle
  child: ChildProcess
  queue: AsyncEventQueue<RuntimeEvent>
  stdoutBuf: string
  stdoutDecoder: StringDecoder
  toolNamesById: Map<string, string>
  startInput: RuntimeStartInput
  usedTokens: number
  tempDir?: string
  timeoutTimer?: NodeJS.Timeout
  startedEmitted: boolean
  initSessionEmitted: boolean
  completedEmitted: boolean
  aborted: boolean
  disposed: boolean
  exitedEmitted: boolean
}

function parseClaudeUsage(rawUsage: unknown): {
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

function materializeMcpConfigSecure(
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
    envAdditions.SUPAMEC_MCP_TOKEN_FILE = tokFile
  }

  if (input.mcpConfig) {
    mcpConfigPath = writeConfigFile(input.mcpConfig)
    envAdditions.SUPAMEC_MCP_CONFIG_FILE = mcpConfigPath
  } else if (input.mcpServers) {
    mcpConfigPath = writeConfigFile({ mcpServers: input.mcpServers })
    envAdditions.SUPAMEC_MCP_CONFIG_FILE = mcpConfigPath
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
          envAdditions.SUPAMEC_MCP_CONFIG_FILE = mcpConfigPath
        } catch {
          mcpConfigPath = writeConfigFile({ raw: trimmed })
          envAdditions.SUPAMEC_MCP_CONFIG_FILE = mcpConfigPath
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
          envAdditions.SUPAMEC_MCP_CONFIG_FILE = mcpConfigPath
        } catch {
          mcpConfigPath = writeConfigFile({ raw: val })
          envAdditions.SUPAMEC_MCP_CONFIG_FILE = mcpConfigPath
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

export class ClaudeRuntimeAdapter implements RuntimeAdapter {
  readonly id: string
  private readonly defaultCommand: string
  private readonly spawnFn: ClaudeSpawnFn
  private readonly binaryResolver: SandboxBinaryResolver
  private readonly probeRunner: SandboxCommandRunner | undefined
  private readonly sessions = new Map<string, ClaudeSessionState>()
  private readonly verifiedCanaryKeys = new Map<string, number>()

  constructor(opts: ClaudeRuntimeAdapterOptions = {}) {
    this.id = opts.id ?? 'claude'
    this.defaultCommand = opts.defaultCommand ?? 'claude'
    this.spawnFn = opts.spawnFn ?? ((cmd, args, options) => spawn(cmd, args, options))
    this.binaryResolver = opts.binaryResolver ?? defaultBinaryResolver
    this.probeRunner = opts.probeRunner
  }

  capabilities(): RuntimeCapabilities {
    return {
      supportsHotModelSwitch: false,
      supportsPendingOnIdleModelSwitch: false,
      supportsNativeFork: true,
      supportsLiveSteer: true,
      supportsSteer: true,
      supportsAskMode: true,
      supportsTokenUsage: true,
      supportedWorkspacePermissions: ['read_only', 'accept_edits', 'ask'],
      defaultSandboxTier: 'seatbelt_ro',
      supportedSandboxTiers: ['seatbelt_ro', 'seatbelt_rw'],
      supportsStreaming: true,
    }
  }

  private canaryCacheKey(command: string, tier: SandboxTier, cwd?: string, workBrainDir?: string, homeDir?: string): string {
    return `${command}|${tier}|${resolve(cwd ?? tmpdir())}|${workBrainDir ?? ''}|${homeDir ?? ''}`
  }

  async probe(input: RuntimeProbeInput = {}): Promise<RuntimeProbeResult> {
    const tier: SandboxTier = input.sandboxTier ?? 'seatbelt_ro'
    assertNoNestedSandbox('claude', tier, input.env)

    const env = input.env ?? process.env
    const claudePath = this.binaryResolver(this.defaultCommand, env)

    const missingDependencies: string[] = []
    if (!claudePath) missingDependencies.push('claude')

    if (input.skipCanary) {
      return {
        available: missingDependencies.length === 0,
        missingDependencies,
        canaryPassed: missingDependencies.length === 0,
        canaryDetail: 'Canary skipped by caller',
        supportedTiers: ['seatbelt_ro', 'seatbelt_rw'],
      }
    }

    const canary = await runDeterministicCanaryProbe({
      runtimeId: 'claude',
      sandboxTier: tier,
      command: this.defaultCommand,
      cwd: input.cwd,
      workBrainDir: input.workBrainDir,
      homeDir: input.homeDir,
      env,
      runner: this.probeRunner,
      binaryResolver: this.binaryResolver,
    })

    if (canary.passed) {
      this.verifiedCanaryKeys.set(
        this.canaryCacheKey(this.defaultCommand, tier, input.cwd, input.workBrainDir, input.homeDir),
        Date.now(),
      )
    }

    return {
      available: canary.passed,
      missingDependencies: canary.missingDependencies,
      canaryPassed: canary.passed,
      canaryDetail: canary.detail,
      supportedTiers: ['seatbelt_ro', 'seatbelt_rw'],
    }
  }

  async start(input: RuntimeStartInput): Promise<RuntimeSessionHandle> {
    const tempDir = mkdtempSync(join(tmpdir(), 'smc-claude-'))
    const sessionHomeDir = input.isolatedHomeDir ? resolve(input.isolatedHomeDir) : join(tempDir, 'home')
    const sessionTmpDir = input.sessionTmpDir ? resolve(input.sessionTmpDir) : join(tempDir, 'tmp')
    mkdirSync(sessionHomeDir, { recursive: true, mode: 0o700 })
    mkdirSync(sessionTmpDir, { recursive: true, mode: 0o700 })

    const command = input.command ?? this.defaultCommand
    const rawExtraArgs = [...(input.args ?? []), ...(input.commandArgs ?? []), ...(input.extraArgs ?? [])]
    const { sanitizedExtraArgs, mcpConfigPath, envAdditions } = materializeMcpConfigSecure(
      tempDir,
      input as RuntimeStartInput & {
        mcpConfig?: Record<string, unknown>
        mcpServers?: Record<string, unknown> | unknown[]
        mcpBearerToken?: string
      },
      rawExtraArgs,
    )

    let spec: ReturnType<typeof buildClaudeSandboxSpec>
    try {
      spec = buildClaudeSandboxSpec({
        command,
        cwd: input.worktreePath ?? input.cwd,
        sandboxTier: input.sandboxTier,
        workBrainDir: input.workBrainDir,
        homeDir: input.homeDir,
        isolatedHomeDir: sessionHomeDir,
        sessionTmpDir,
        udsProxySocketPath: input.udsProxySocketPath,
        workspacePermission: input.workspacePermission,
        model: input.model,
        nativeSessionId: input.nativeSessionId,
        systemPrompt: input.systemPrompt,
        mcpConfigPath,
        maxSensitivity: input.maxSensitivity,
        extraReadAllowlist: input.extraReadAllowlist,
        extraArgs: sanitizedExtraArgs,
        envAllowlist: { ...(input.envAllowlist ?? {}), ...envAdditions },
        baseEnv: input.baseEnv,
      })

      const cacheKey = this.canaryCacheKey(command, input.sandboxTier, input.cwd, input.workBrainDir, input.homeDir)
      const recentAt = this.verifiedCanaryKeys.get(cacheKey)
      const canaryFresh = recentAt !== undefined && Date.now() - recentAt < 30_000

      if (!input.skipCanary && !canaryFresh) {
        await assertDeterministicCanaryProbe({
          runtimeId: 'claude',
          sandboxTier: input.sandboxTier,
          command: spec.command,
          cwd: input.cwd,
          workBrainDir: input.workBrainDir,
          homeDir: input.homeDir,
          env: input.baseEnv,
          runner: this.probeRunner,
          binaryResolver: this.binaryResolver,
        })
        this.verifiedCanaryKeys.set(cacheKey, Date.now())
      }
    } catch (err) {
      rmSync(tempDir, { recursive: true, force: true })
      throw err
    }

    // Never wrap Claude inside srt / sandbox-exec! Launch Claude binary directly with native flags & permissions.deny.
    const cwd = resolve(input.worktreePath ?? input.cwd)
    let child: ChildProcess
    try {
      child = this.spawnFn(spec.command, spec.args, {
        cwd,
        env: spec.env,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (err) {
      rmSync(tempDir, { recursive: true, force: true })
      throw err
    }

    const pid = child.pid
    const pgid = pid

    const handle: RuntimeSessionHandle = {
      sessionId: input.sessionId,
      runId: input.runId,
      runtimeId: this.id,
      pid,
      pgid,
      nativeSessionId: input.nativeSessionId,
      sandboxTier: input.sandboxTier,
      desiredSandboxTier: input.sandboxTier,
      appliedSandboxTier: input.sandboxTier,
      desiredModel: input.model,
      appliedModel: input.model,
      appliedEvidence: `claude_native_${spec.permissionMode}`,
      usedTokens: 0,
      worktreePath: input.worktreePath,
    }

    const state: ClaudeSessionState = {
      handle,
      child,
      queue: new AsyncEventQueue<RuntimeEvent>(),
      stdoutBuf: '',
      stdoutDecoder: new StringDecoder('utf8'),
      toolNamesById: new Map(),
      startInput: input,
      usedTokens: 0,
      tempDir,
      startedEmitted: false,
      initSessionEmitted: Boolean(input.nativeSessionId),
      completedEmitted: false,
      aborted: false,
      disposed: false,
      exitedEmitted: false,
    }
    this.sessions.set(input.sessionId, state)

    child.stdin?.on('error', () => {
      // ignore EPIPE
    })

    child.stdout?.on('data', (chunk: Buffer | string) => {
      state.stdoutBuf += typeof chunk === 'string' ? chunk : state.stdoutDecoder.write(chunk)
      let nl: number
      while ((nl = state.stdoutBuf.indexOf('\n')) !== -1) {
        const line = state.stdoutBuf.slice(0, nl).trim()
        state.stdoutBuf = state.stdoutBuf.slice(nl + 1)
        if (line) {
          this.handleStreamJsonLine(state, line)
        }
      }
    })

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = (typeof chunk === 'string' ? chunk : chunk.toString('utf8')).trim()
      if (text && !state.disposed) {
        state.queue.push({
          type: 'error',
          sessionId: handle.sessionId,
          runId: handle.runId,
          runtimeId: this.id,
          ts: new Date().toISOString(),
          code: 'stderr',
          message: text.slice(0, 2000),
          fatal: false,
        })
      }
    })

    child.on('error', (err) => {
      state.queue.push({
        type: 'error',
        sessionId: handle.sessionId,
        runId: handle.runId,
        runtimeId: this.id,
        ts: new Date().toISOString(),
        code: 'spawn_error',
        message: err.message,
        fatal: true,
      })
    })

    child.on('close', (code, signal) => {
      if (state.timeoutTimer) {
        clearTimeout(state.timeoutTimer)
        state.timeoutTimer = undefined
      }
      if (state.tempDir) {
        rmSync(state.tempDir, { recursive: true, force: true })
        state.tempDir = undefined
      }
      if (!state.exitedEmitted) {
        state.exitedEmitted = true
        state.queue.push({
          type: 'exited',
          sessionId: handle.sessionId,
          runId: handle.runId,
          runtimeId: this.id,
          ts: new Date().toISOString(),
          exitCode: code,
          signal,
        })
      }
      state.queue.close()
    })

    state.startedEmitted = true
    state.queue.push({
      type: 'started',
      sessionId: handle.sessionId,
      runId: handle.runId,
      runtimeId: this.id,
      ts: new Date().toISOString(),
      pid,
      pgid,
      nativeSessionId: handle.nativeSessionId,
    })

    if (input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0) {
      const timeoutMs = input.timeoutMs
      state.timeoutTimer = setTimeout(() => {
        if (state.aborted || state.disposed) return
        state.queue.push({
          type: 'error',
          sessionId: handle.sessionId,
          runId: handle.runId,
          runtimeId: this.id,
          ts: new Date().toISOString(),
          code: 'timeout',
          message: `Claude session timed out after ${timeoutMs}ms`,
          fatal: true,
        })
        void this.abort(handle, `timeout:${timeoutMs}ms`)
      }, timeoutMs)
      state.timeoutTimer.unref?.()
    }

    this.writeStreamJsonUserMessage(state, input.prompt)

    return handle
  }

  async fork(handle: RuntimeSessionHandle, opts: { prompt?: string } = {}): Promise<RuntimeForkResult> {
    const parentNativeId = handle.nativeSessionId?.trim()
    if (!parentNativeId) {
      return {
        nativeSessionId: `claude_snap_${randomUUID()}`,
        forkMode: 'summary_snapshot',
      }
    }

    const state = this.sessions.get(handle.sessionId)
    const baseInput = state?.startInput
    const cwd = resolve(baseInput?.worktreePath ?? baseInput?.cwd ?? process.cwd())
    const tempDir = mkdtempSync(join(tmpdir(), 'smc-claude-fork-'))
    const sessionHomeDir = join(tempDir, 'home')
    const sessionTmpDir = join(tempDir, 'tmp')
    mkdirSync(sessionHomeDir, { recursive: true, mode: 0o700 })
    mkdirSync(sessionTmpDir, { recursive: true, mode: 0o700 })

    try {
      const spec = buildClaudeSandboxSpec({
        command: baseInput?.command ?? this.defaultCommand,
        cwd,
        sandboxTier: handle.sandboxTier,
        workBrainDir: baseInput?.workBrainDir,
        homeDir: baseInput?.homeDir,
        isolatedHomeDir: sessionHomeDir,
        sessionTmpDir,
        udsProxySocketPath: baseInput?.udsProxySocketPath,
        workspacePermission: baseInput?.workspacePermission,
        model: baseInput?.model,
        forkSessionId: parentNativeId,
        maxSensitivity: baseInput?.maxSensitivity,
        extraReadAllowlist: baseInput?.extraReadAllowlist,
        baseEnv: baseInput?.baseEnv,
      })

      // Never use `--resume` for fork; strictly verify `--fork-session` is passed.
      const child = this.spawnFn(spec.command, spec.args, {
        cwd,
        env: spec.env,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      const forkedId = await new Promise<string | null>((resolveFork) => {
        let settled = false
        let buf = ''
        const decoder = new StringDecoder('utf8')
        const finish = (id: string | null) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolveFork(id)
        }
        const timer = setTimeout(() => finish(null), 2_000)
        timer.unref?.()

        child.stdout?.on('data', (chunk: Buffer | string) => {
          buf += typeof chunk === 'string' ? chunk : decoder.write(chunk)
          let nl: number
          while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl).trim()
            buf = buf.slice(nl + 1)
            if (!line) continue
            try {
              const parsed = JSON.parse(line) as Record<string, unknown>
              if (typeof parsed.session_id === 'string' && parsed.session_id) {
                finish(parsed.session_id)
                return
              }
            } catch {
              // ignore non-JSON
            }
          }
        })
        child.on('error', () => finish(null))
        child.on('close', () => finish(null))

        if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
          child.stdin.write(`${JSON.stringify({
            type: 'user',
            message: { role: 'user', content: opts.prompt ?? 'Fork session checkpoint.' },
          })}\n`)
          child.stdin.end()
        }
      })

      await terminateProcessGroup(child.pid, child.pid, { graceMs: 100 })
      if (forkedId) {
        return { nativeSessionId: forkedId, forkMode: 'native' }
      }
      return {
        nativeSessionId: `${parentNativeId}_fork_${randomUUID().slice(0, 8)}`,
        forkMode: 'native',
      }
    } catch {
      return {
        nativeSessionId: `claude_snap_${randomUUID()}`,
        forkMode: 'summary_snapshot',
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }

  async steer(handle: RuntimeSessionHandle, input: RuntimeSteerInput): Promise<void> {
    const state = this.sessions.get(handle.sessionId)
    if (!state || state.disposed) {
      throw new Error(`Claude session not active: ${handle.sessionId}`)
    }
    const prefix =
      input.action === 'conclude_now'
        ? '[CONCLUDE NOW] '
        : input.action === 'rethink'
          ? '[RETHINK] '
          : ''
    this.writeStreamJsonUserMessage(state, `${prefix}${input.message}`)
    state.queue.push({
      type: 'steered',
      sessionId: handle.sessionId,
      runId: handle.runId,
      runtimeId: this.id,
      ts: new Date().toISOString(),
      message: input.message,
    })
  }

  events(handle: RuntimeSessionHandle): AsyncIterable<RuntimeEvent> {
    const state = this.sessions.get(handle.sessionId)
    if (!state) {
      const empty = new AsyncEventQueue<RuntimeEvent>(1)
      empty.close()
      return empty
    }
    return state.queue
  }

  async abort(handle: RuntimeSessionHandle, reason = 'aborted'): Promise<void> {
    const state = this.sessions.get(handle.sessionId)
    if (!state || state.aborted || state.disposed) return
    state.aborted = true
    if (state.timeoutTimer) {
      clearTimeout(state.timeoutTimer)
      state.timeoutTimer = undefined
    }

    state.queue.push({
      type: 'aborted',
      sessionId: handle.sessionId,
      runId: handle.runId,
      runtimeId: this.id,
      ts: new Date().toISOString(),
      reason,
    })

    try {
      state.child.stdin?.end()
    } catch {
      // ignore
    }
    await terminateProcessGroup(state.handle.pid, state.handle.pgid, { graceMs: 150 })
  }

  async dispose(handle: RuntimeSessionHandle): Promise<void> {
    const state = this.sessions.get(handle.sessionId)
    if (!state) return
    state.disposed = true
    if (state.timeoutTimer) {
      clearTimeout(state.timeoutTimer)
      state.timeoutTimer = undefined
    }
    this.sessions.delete(handle.sessionId)
    try {
      state.child.stdin?.end()
    } catch {
      // ignore
    }
    await terminateProcessGroup(state.handle.pid, state.handle.pgid, { graceMs: 150 })
    if (state.tempDir) {
      rmSync(state.tempDir, { recursive: true, force: true })
      state.tempDir = undefined
    }
    state.queue.close()
  }

  private writeStreamJsonUserMessage(state: ClaudeSessionState, text: string): void {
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

  private handleStreamJsonLine(state: ClaudeSessionState, line: string): void {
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
            runtimeId: this.id,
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
          state.queue.push({
            type: 'delta',
            sessionId: handle.sessionId,
            runId: handle.runId,
            runtimeId: this.id,
            ts,
            text: delta.text,
            channel: 'output',
          })
        } else if (
          delta?.type === 'thinking_delta' &&
          typeof delta.thinking === 'string' &&
          delta.thinking
        ) {
          state.queue.push({
            type: 'delta',
            sessionId: handle.sessionId,
            runId: handle.runId,
            runtimeId: this.id,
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
          state.queue.push({
            type: 'delta',
            sessionId: handle.sessionId,
            runId: handle.runId,
            runtimeId: this.id,
            ts,
            text: b.text,
            channel: 'output',
          })
        } else if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking) {
          state.queue.push({
            type: 'delta',
            sessionId: handle.sessionId,
            runId: handle.runId,
            runtimeId: this.id,
            ts,
            text: b.thinking,
            channel: 'reasoning',
          })
        } else if (b.type === 'tool_use') {
          const toolName = String(b.name ?? 'tool')
          const callId = typeof b.id === 'string' ? b.id : undefined
          if (callId) state.toolNamesById.set(callId, toolName)
          state.queue.push({
            type: 'tool_call',
            sessionId: handle.sessionId,
            runId: handle.runId,
            runtimeId: this.id,
            ts,
            toolName,
            callId,
            input: b.input,
          })
        }
      }
      return
    }

    if (msgType === 'user') {
      const messageObj =
        msg.message && typeof msg.message === 'object'
          ? (msg.message as Record<string, unknown>)
          : null
      const content = Array.isArray(messageObj?.content) ? messageObj.content : []
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        const b = block as Record<string, unknown>
        if (b.type === 'tool_result') {
          const callId = typeof b.tool_use_id === 'string' ? b.tool_use_id : undefined
          const toolName = (callId && state.toolNamesById.get(callId)) || 'tool'
          state.queue.push({
            type: 'tool_result',
            sessionId: handle.sessionId,
            runId: handle.runId,
            runtimeId: this.id,
            ts,
            toolName,
            callId,
            output: b.content,
            isError: b.is_error === true,
          })
        }
      }
      return
    }

    if (msgType === 'result') {
      if (typeof msg.session_id === 'string' && msg.session_id) {
        handle.nativeSessionId = msg.session_id
      }
      const usage = parseClaudeUsage(msg.usage)
      if (usage) {
        state.usedTokens += usage.totalTokens
        handle.usedTokens = state.usedTokens
      }
      if (msg.is_error === true) {
        state.queue.push({
          type: 'error',
          sessionId: handle.sessionId,
          runId: handle.runId,
          runtimeId: this.id,
          ts,
          code: typeof msg.subtype === 'string' ? msg.subtype : 'claude_error',
          message: typeof msg.result === 'string' ? msg.result : 'Claude turn failed',
          fatal: false,
        })
      } else if (!state.aborted && !state.disposed) {
        state.completedEmitted = true
        state.queue.push({
          type: 'completed',
          sessionId: handle.sessionId,
          runId: handle.runId,
          runtimeId: this.id,
          ts,
          text: typeof msg.result === 'string' ? msg.result : undefined,
          nativeSessionId: handle.nativeSessionId,
          ...(usage ? { usage } : {}),
          ...(state.usedTokens > 0 ? { usedTokens: state.usedTokens } : {}),
        })
      }
    }
  }
}
