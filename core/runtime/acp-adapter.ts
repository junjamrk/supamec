import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import {
  AsyncEventQueue,
  terminateProcessGroup,
  type RuntimeAdapter,
  type RuntimeEvent,
  type RuntimeProbeInput,
  type RuntimeProbeResult,
  type RuntimeSessionHandle,
  type RuntimeStartInput,
  type RuntimeSteerInput,
  type SandboxTier,
} from './adapter.ts'
import {
  assertDeterministicCanaryProbe,
  assertSensitivityAllowed,
  buildSeatbeltProfile,
  buildSrtSandboxSpec,
  defaultBinaryResolver,
  runDeterministicCanaryProbe,
  sanitizeChildEnv,
  type SandboxBinaryResolver,
  type SandboxCommandRunner,
} from './sandbox.ts'
import { RuntimeSandboxError } from './sandbox-error.ts'

export type SpawnProcessFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export interface AcpRuntimeAdapterOptions {
  id?: string
  defaultCommand?: string
  defaultArgs?: readonly string[]
  rpcTimeoutMs?: number
  spawnFn?: SpawnProcessFn
  binaryResolver?: SandboxBinaryResolver
  probeRunner?: SandboxCommandRunner
  wrapWithSeatbelt?: boolean
}

interface PendingRpc {
  method: string
  resolve: (result: Record<string, unknown>) => void
  reject: (err: Error) => void
  onSuccess?: (result: Record<string, unknown>) => void
  timer: NodeJS.Timeout
}

interface AcpSessionState {
  handle: RuntimeSessionHandle
  child: ChildProcess
  queue: AsyncEventQueue<RuntimeEvent>
  pendingRpcs: Map<number, PendingRpc>
  nextRpcId: number
  stdoutBuf: string
  stdoutDecoder: StringDecoder
  tempDir?: string
  aborted: boolean
  disposed: boolean
  completedEmitted: boolean
  exitedEmitted: boolean
}

export class AcpRuntimeAdapter implements RuntimeAdapter {
  readonly id: string
  private readonly defaultCommand: string | undefined
  private readonly defaultArgs: readonly string[]
  private readonly rpcTimeoutMs: number
  private readonly spawnFn: SpawnProcessFn
  private readonly binaryResolver: SandboxBinaryResolver
  private readonly probeRunner: SandboxCommandRunner | undefined
  private readonly wrapWithSeatbelt: boolean
  private readonly sessions = new Map<string, AcpSessionState>()

  constructor(opts: AcpRuntimeAdapterOptions = {}) {
    this.id = opts.id ?? 'acp'
    this.defaultCommand = opts.defaultCommand
    this.defaultArgs = opts.defaultArgs ?? []
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? 15_000
    this.spawnFn = opts.spawnFn ?? ((cmd, args, options) => spawn(cmd, args, options))
    this.binaryResolver = opts.binaryResolver ?? defaultBinaryResolver
    this.probeRunner = opts.probeRunner
    this.wrapWithSeatbelt = opts.wrapWithSeatbelt ?? true
  }

  async probe(input: RuntimeProbeInput = {}): Promise<RuntimeProbeResult> {
    const tier: SandboxTier = input.sandboxTier ?? 'seatbelt_ro'
    const env = input.env ?? process.env
    const hasSrt = Boolean(this.binaryResolver('srt', env))
    const hasSeatbelt = Boolean(
      this.binaryResolver('/usr/bin/sandbox-exec', env) ?? this.binaryResolver('sandbox-exec', env),
    )

    const supportedTiers: SandboxTier[] = []
    if (hasSeatbelt) {
      supportedTiers.push('seatbelt_ro', 'seatbelt_rw')
    }
    if (hasSrt) {
      supportedTiers.push('srt')
    }

    if (input.skipCanary) {
      const missingDependencies: string[] = []
      if (tier === 'srt' && !hasSrt) missingDependencies.push('srt')
      if ((tier === 'seatbelt_ro' || tier === 'seatbelt_rw') && !hasSeatbelt) {
        missingDependencies.push('sandbox-exec')
      }
      return {
        available: missingDependencies.length === 0,
        missingDependencies,
        canaryPassed: missingDependencies.length === 0,
        canaryDetail: 'Canary skipped by caller',
        supportedTiers,
      }
    }

    const canary = await runDeterministicCanaryProbe({
      runtimeId: this.id,
      sandboxTier: tier,
      cwd: input.cwd,
      workBrainDir: input.workBrainDir,
      homeDir: input.homeDir,
      env,
      runner: this.probeRunner,
      binaryResolver: this.binaryResolver,
    })

    return {
      available: canary.passed,
      missingDependencies: canary.missingDependencies,
      canaryPassed: canary.passed,
      canaryDetail: canary.detail,
      supportedTiers,
    }
  }

  async start(input: RuntimeStartInput): Promise<RuntimeSessionHandle> {
    assertSensitivityAllowed(this.id, input.sandboxTier, input.maxSensitivity)
    if (input.sandboxTier === 'microvm' || input.sandboxTier === 'ssh_remote') {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId: this.id,
        tier: input.sandboxTier,
        detail: `Unsupported sandboxTier ${input.sandboxTier} for ACP adapter`,
      })
    }

    const targetCmd = input.command ?? this.defaultCommand
    if (!targetCmd) {
      throw new RuntimeSandboxError('missing_dependency', {
        runtimeId: this.id,
        tier: input.sandboxTier,
        detail: 'ACP adapter requires input.command or defaultCommand',
      })
    }

    if (!input.skipCanary) {
      await assertDeterministicCanaryProbe({
        runtimeId: this.id,
        sandboxTier: input.sandboxTier,
        cwd: input.cwd,
        workBrainDir: input.workBrainDir,
        homeDir: input.homeDir,
        env: input.baseEnv,
        runner: this.probeRunner,
        binaryResolver: this.binaryResolver,
      })
    }

    const targetArgs = [...this.defaultArgs, ...(input.commandArgs ?? []), ...(input.extraArgs ?? [])]
    const cwd = resolve(input.worktreePath ?? input.cwd)

    let spawnCmd = targetCmd
    let spawnArgs = targetArgs
    let spawnEnv: Record<string, string>
    let tempDir: string | undefined

    if (input.sandboxTier === 'srt') {
      const srtSpec = buildSrtSandboxSpec({
        cwd,
        homeDir: input.homeDir,
        workBrainDir: input.workBrainDir,
        extraReadAllowlist: input.extraReadAllowlist,
        allowWrite: false,
        maxSensitivity: input.maxSensitivity,
        runtimeId: this.id,
        envAllowlist: input.envAllowlist,
        baseEnv: input.baseEnv,
        binaryResolver: this.binaryResolver,
      })
      tempDir = mkdtempSync(join(tmpdir(), 'aiu-acp-srt-'))
      const settingsPath = join(tempDir, 'srt-settings.json')
      writeFileSync(settingsPath, srtSpec.settingsJson, { encoding: 'utf8', mode: 0o600 })
      spawnCmd = srtSpec.srtBinary
      spawnArgs = ['--settings', settingsPath, '--', targetCmd, ...targetArgs]
      spawnEnv = srtSpec.env
    } else {
      spawnEnv = sanitizeChildEnv({
        baseEnv: input.baseEnv,
        envAllowlist: input.envAllowlist,
        runtimeId: this.id,
        tier: input.sandboxTier,
      })
      if (this.wrapWithSeatbelt) {
        const seatbeltPath =
          this.binaryResolver('/usr/bin/sandbox-exec', input.baseEnv) ??
          this.binaryResolver('sandbox-exec', input.baseEnv)
        if (!seatbeltPath) {
          throw new RuntimeSandboxError('sandbox_unavailable', {
            runtimeId: this.id,
            tier: input.sandboxTier,
            detail: 'macOS sandbox-exec binary is unavailable',
          })
        }
        const profile = buildSeatbeltProfile({
          homeDir: input.homeDir,
          workBrainDir: input.workBrainDir,
          extraAllowRead: input.extraReadAllowlist,
          readOnly: input.sandboxTier === 'seatbelt_ro',
          writableRoots:
            input.sandboxTier === 'seatbelt_rw'
              ? [cwd, ...(input.workBrainDir ? [input.workBrainDir] : [])]
              : [],
        })
        spawnCmd = seatbeltPath
        spawnArgs = ['-p', profile, targetCmd, ...targetArgs]
      }
    }

    const child = this.spawnFn(spawnCmd, spawnArgs, {
      cwd,
      env: spawnEnv,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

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
      worktreePath: input.worktreePath,
    }

    const state: AcpSessionState = {
      handle,
      child,
      queue: new AsyncEventQueue<RuntimeEvent>(),
      pendingRpcs: new Map(),
      nextRpcId: 1,
      stdoutBuf: '',
      stdoutDecoder: new StringDecoder('utf8'),
      tempDir,
      aborted: false,
      disposed: false,
      completedEmitted: false,
      exitedEmitted: false,
    }
    this.sessions.set(input.sessionId, state)

    child.stdin?.on('error', () => {
      // Ignore EPIPE when child exits
    })

    child.stdout?.on('data', (chunk: Buffer | string) => {
      state.stdoutBuf += typeof chunk === 'string' ? chunk : state.stdoutDecoder.write(chunk)
      let nl: number
      while ((nl = state.stdoutBuf.indexOf('\n')) !== -1) {
        const line = state.stdoutBuf.slice(0, nl).trim()
        state.stdoutBuf = state.stdoutBuf.slice(nl + 1)
        if (line) {
          this.handleInboundLine(state, line)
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
      this.rejectPendingRpcs(state, `ACP process error: ${err.message}`)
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
      this.rejectPendingRpcs(state, `ACP process exited (code=${String(code)})`)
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

    try {
      await this.sendRpc(state, 'initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'aiu-spy-core', version: '2.0.0' },
      })

      let nativeSessionId = input.nativeSessionId
      if (nativeSessionId) {
        try {
          const loaded = await this.sendRpc(state, 'session/load', {
            sessionId: nativeSessionId,
            cwd,
            mcpServers: [],
          })
          if (typeof loaded.sessionId === 'string' && loaded.sessionId) {
            nativeSessionId = loaded.sessionId
          }
        } catch {
          nativeSessionId = undefined
        }
      }

      if (!nativeSessionId) {
        const created = await this.sendRpc(state, 'session/new', {
          cwd,
          mcpServers: [],
          ...(input.model ? { model: input.model } : {}),
        })
        nativeSessionId =
          (typeof created.sessionId === 'string' && created.sessionId) ||
          (typeof created.id === 'string' && created.id) ||
          `acp_${input.sessionId}`
      }

      handle.nativeSessionId = nativeSessionId

      state.queue.push({
        type: 'started',
        sessionId: handle.sessionId,
        runId: handle.runId,
        runtimeId: this.id,
        ts: new Date().toISOString(),
        pid,
        pgid,
        nativeSessionId,
      })

      // Kick off the initial turn asynchronously so start() returns handle while events stream.
      void this.dispatchPromptTurn(state, input.prompt)

      return handle
    } catch (err) {
      await this.dispose(handle)
      throw err
    }
  }

  private async dispatchPromptTurn(state: AcpSessionState, text: string): Promise<void> {
    if (state.disposed || state.aborted) return
    try {
      await this.sendRpc(
        state,
        'session/prompt',
        {
          sessionId: state.handle.nativeSessionId,
          prompt: [{ type: 'text', text }],
        },
        (res) => {
          if (!state.completedEmitted && !state.aborted && !state.disposed) {
            state.completedEmitted = true
            state.queue.push({
              type: 'completed',
              sessionId: state.handle.sessionId,
              runId: state.handle.runId,
              runtimeId: this.id,
              ts: new Date().toISOString(),
              text: typeof res.text === 'string' ? res.text : undefined,
              nativeSessionId: state.handle.nativeSessionId,
            })
          }
        },
      )
    } catch (err) {
      if (!state.aborted && !state.disposed) {
        state.queue.push({
          type: 'error',
          sessionId: state.handle.sessionId,
          runId: state.handle.runId,
          runtimeId: this.id,
          ts: new Date().toISOString(),
          code: 'prompt_failed',
          message: err instanceof Error ? err.message : String(err),
          fatal: false,
        })
      }
    }
  }

  async steer(handle: RuntimeSessionHandle, input: RuntimeSteerInput): Promise<void> {
    const state = this.requireSession(handle.sessionId)
    const actionPrefix =
      input.action === 'conclude_now'
        ? '[CONCLUDE NOW] '
        : input.action === 'rethink'
          ? '[RETHINK] '
          : ''
    const text = `${actionPrefix}${input.message}`

    const pushSteered = () => {
      state.queue.push({
        type: 'steered',
        sessionId: handle.sessionId,
        runId: handle.runId,
        runtimeId: this.id,
        ts: new Date().toISOString(),
        message: input.message,
      })
    }

    try {
      await this.sendRpc(
        state,
        'session/steer',
        {
          sessionId: state.handle.nativeSessionId,
          action: input.action ?? 'steer',
          prompt: [{ type: 'text', text }],
          message: text,
        },
        pushSteered,
      )
    } catch {
      // Fallback to session/prompt for ACP servers without custom session/steer
      await this.sendRpc(
        state,
        'session/prompt',
        {
          sessionId: state.handle.nativeSessionId,
          prompt: [{ type: 'text', text }],
        },
        pushSteered,
      )
    }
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

    try {
      this.sendNotification(state, 'session/cancel', {
        sessionId: state.handle.nativeSessionId,
        reason,
      })
    } catch {
      // ignore if stdin closed
    }

    state.queue.push({
      type: 'aborted',
      sessionId: handle.sessionId,
      runId: handle.runId,
      runtimeId: this.id,
      ts: new Date().toISOString(),
      reason,
    })

    await terminateProcessGroup(state.handle.pid, state.handle.pgid, { graceMs: 150 })
  }

  async dispose(handle: RuntimeSessionHandle): Promise<void> {
    const state = this.sessions.get(handle.sessionId)
    if (!state) return
    state.disposed = true
    this.sessions.delete(handle.sessionId)
    this.rejectPendingRpcs(state, 'ACP session disposed')
    try {
      state.child.stdin?.end()
    } catch {
      // ignore
    }
    await terminateProcessGroup(state.handle.pid, state.handle.pgid, { graceMs: 200 })
    if (state.tempDir) {
      rmSync(state.tempDir, { recursive: true, force: true })
      state.tempDir = undefined
    }
    state.queue.close()
  }

  private requireSession(sessionId: string): AcpSessionState {
    const state = this.sessions.get(sessionId)
    if (!state || state.disposed) {
      throw new Error(`ACP session not active: ${sessionId}`)
    }
    return state
  }

  private sendFrame(state: AcpSessionState, frame: Record<string, unknown>): void {
    const stdin = state.child.stdin
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new Error('ACP child stdin is not writable')
    }
    stdin.write(`${JSON.stringify(frame)}\n`)
  }

  private sendNotification(
    state: AcpSessionState,
    method: string,
    params: Record<string, unknown>,
  ): void {
    this.sendFrame(state, { jsonrpc: '2.0', method, params })
  }

  private sendRpc(
    state: AcpSessionState,
    method: string,
    params: Record<string, unknown>,
    onSuccess?: (result: Record<string, unknown>) => void,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolvePromise, reject) => {
      const id = state.nextRpcId++
      const timer = setTimeout(() => {
        state.pendingRpcs.delete(id)
        reject(new Error(`ACP RPC ${method} timed out after ${this.rpcTimeoutMs}ms`))
      }, this.rpcTimeoutMs)
      timer.unref?.()

      state.pendingRpcs.set(id, {
        method,
        resolve: resolvePromise,
        reject,
        onSuccess,
        timer,
      })

      try {
        this.sendFrame(state, { jsonrpc: '2.0', id, method, params })
      } catch (err) {
        clearTimeout(timer)
        state.pendingRpcs.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private rejectPendingRpcs(state: AcpSessionState, reason: string): void {
    for (const [id, pending] of state.pendingRpcs.entries()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(`${pending.method}: ${reason}`))
      state.pendingRpcs.delete(id)
    }
  }

  private handleInboundLine(state: AcpSessionState, line: string): void {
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

    // Fail-closed response to any server-initiated permission request
    if (msg.id !== undefined && typeof msg.method === 'string') {
      try {
        this.sendFrame(state, {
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
      this.handleNotification(state, msg.method, params)
    }
  }

  private handleNotification(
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
            runtimeId: this.id,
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
          runtimeId: this.id,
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
            runtimeId: this.id,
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
        runtimeId: this.id,
        ts,
        text: params.text,
        channel: params.channel === 'reasoning' ? 'reasoning' : 'output',
      })
    }
  }
}
