import { spawn, type ChildProcess } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import {
  AsyncEventQueue,
  terminateProcessGroup,
  type RuntimeAdapter,
  type RuntimeCapabilities,
  type RuntimeEvent,
  type RuntimeProbeInput,
  type RuntimeProbeResult,
  type RuntimeSessionHandle,
  type RuntimeStartInput,
  type RuntimeSteerInput,
  type SandboxTier,
} from './adapter.ts'
import {
  defaultBinaryResolver,
  runDeterministicCanaryProbe,
  type SandboxBinaryResolver,
  type SandboxCommandRunner,
} from './sandbox.ts'
import { RuntimeSandboxError } from './sandbox-error.ts'
import { NATIVE_PTY_PYTHON_HELPER } from './pty-adapter/python-helper.ts'
import { preparePtySandboxLaunch, ptyCanaryCacheKey } from './pty-adapter/sandbox-launch.ts'
import {
  defaultNodePtyLoader,
  type NodePtyLoader,
  type NodePtyProcess,
  type PtyRuntimeAdapterOptions,
  type PtySessionState,
  type PtySpawnFn,
} from './pty-adapter/types.ts'

export {
  type NodePtyLoader,
  type NodePtyModule,
  type NodePtyProcess,
  type PtyRuntimeAdapterOptions,
  type PtySpawnFn,
} from './pty-adapter/types.ts'

export class PtyRuntimeAdapter implements RuntimeAdapter {
  readonly id: string
  private readonly defaultCommand: string
  private readonly defaultArgs: readonly string[]
  private readonly defaultCols: number
  private readonly defaultRows: number
  private readonly nodePtyLoader: NodePtyLoader
  private readonly spawnFn: PtySpawnFn
  private readonly binaryResolver: SandboxBinaryResolver
  private readonly probeRunner: SandboxCommandRunner | undefined
  private readonly platformOverride: NodeJS.Platform | undefined
  private readonly sessions = new Map<string, PtySessionState>()
  private readonly verifiedCanaryKeys = new Map<string, number>()

  constructor(opts: PtyRuntimeAdapterOptions = {}) {
    this.id = opts.id ?? 'pty'
    this.defaultCommand = opts.defaultCommand ?? 'opencode'
    this.defaultArgs = opts.defaultArgs ?? []
    this.defaultCols = opts.defaultCols ?? 80
    this.defaultRows = opts.defaultRows ?? 24
    this.nodePtyLoader = opts.nodePtyLoader ?? defaultNodePtyLoader
    this.spawnFn = opts.spawnFn ?? ((cmd, args, options) => spawn(cmd, args, options))
    this.binaryResolver = opts.binaryResolver ?? defaultBinaryResolver
    this.probeRunner = opts.probeRunner
    this.platformOverride = opts.platform
  }

  capabilities(): RuntimeCapabilities {
    return {
      supportsHotModelSwitch: false,
      supportsPendingOnIdleModelSwitch: false,
      supportsNativeFork: false,
      supportsLiveSteer: true,
      supportsSteer: true,
      supportsAskMode: false,
      supportsTokenUsage: false,
      supportedWorkspacePermissions: ['read_only', 'accept_edits', 'ask'],
      defaultSandboxTier: 'srt',
      supportedSandboxTiers: ['srt', 'seatbelt_egress'],
      supportsStreaming: true,
    }
  }

  async probe(input: RuntimeProbeInput = {}): Promise<RuntimeProbeResult> {
    const tier: SandboxTier = input.sandboxTier ?? 'srt'
    const env = input.env ?? process.env
    const platform = this.platformOverride ?? process.platform
    const srtBinary = this.binaryResolver('srt', env)
    const seatbeltBinary = platform === 'darwin'
      ? (this.binaryResolver('/usr/bin/sandbox-exec', env) ?? this.binaryResolver('sandbox-exec', env))
      : null
    const bwrapBinary = platform === 'linux' ? this.binaryResolver('bwrap', env) : null
    const supportedTiers: SandboxTier[] = []
    if (srtBinary || bwrapBinary) supportedTiers.push('srt')
    if (seatbeltBinary || bwrapBinary) supportedTiers.push('seatbelt_egress')

    if (tier === 'seatbelt_egress') {
      if (!seatbeltBinary && !bwrapBinary) {
        return { available: false, missingDependencies: [platform === 'darwin' ? 'sandbox-exec' : 'bwrap'], canaryPassed: false, canaryDetail: 'seatbelt_egress sandbox binary missing', supportedTiers }
      }
      if (input.skipCanary) return { available: true, missingDependencies: [], canaryPassed: true, canaryDetail: 'Canary skipped by caller', supportedTiers }
      const canary = await runDeterministicCanaryProbe({ runtimeId: this.id, sandboxTier: 'seatbelt_egress', cwd: input.cwd, workBrainDir: input.workBrainDir, homeDir: input.homeDir, env, runner: this.probeRunner, binaryResolver: this.binaryResolver, platform })
      if (canary.passed) this.verifiedCanaryKeys.set(ptyCanaryCacheKey(tier, input.cwd, input.workBrainDir, input.homeDir), Date.now())
      return { available: canary.passed, missingDependencies: canary.missingDependencies, canaryPassed: canary.passed, canaryDetail: canary.detail, supportedTiers }
    }

    if (!srtBinary && !bwrapBinary) {
      return {
        available: false,
        missingDependencies: ['srt'],
        canaryPassed: false,
        canaryDetail: 'srt (@anthropic-ai/sandbox-runtime) is not installed on PATH (fail-closed)',
        supportedTiers: seatbeltBinary ? ['srt', 'seatbelt_egress'] : ['srt'],
      }
    }

    if (input.skipCanary) {
      return {
        available: true,
        missingDependencies: [],
        canaryPassed: true,
        canaryDetail: 'Canary skipped by caller',
        supportedTiers,
      }
    }

    const canary = await runDeterministicCanaryProbe({
      runtimeId: !srtBinary && bwrapBinary ? 'acp' : this.id,
      sandboxTier: !srtBinary && bwrapBinary ? 'seatbelt_ro' : tier,
      cwd: input.cwd,
      workBrainDir: input.workBrainDir,
      homeDir: input.homeDir,
      env,
      runner: this.probeRunner,
      binaryResolver: this.binaryResolver,
      platform,
    })

    if (canary.passed) {
      this.verifiedCanaryKeys.set(
        ptyCanaryCacheKey(tier, input.cwd, input.workBrainDir, input.homeDir),
        Date.now(),
      )
    }

    return {
      available: canary.passed,
      missingDependencies: canary.missingDependencies,
      canaryPassed: canary.passed,
      canaryDetail: canary.detail,
      supportedTiers,
    }
  }

  private armSessionTimeout(state: PtySessionState, handle: RuntimeSessionHandle, timeoutMs?: number): void {
    if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      state.timeoutTimer = setTimeout(() => {
        if (state.aborted || state.disposed) return
        state.queue.push({
          type: 'error',
          sessionId: handle.sessionId,
          runId: handle.runId,
          runtimeId: this.id,
          ts: new Date().toISOString(),
          code: 'timeout',
          message: `PTY session timed out after ${timeoutMs}ms`,
          fatal: true,
        })
        void this.abort(handle, `timeout:${timeoutMs}ms`)
      }, timeoutMs)
      state.timeoutTimer.unref?.()
    }
  }

  private handleSessionExit(state: PtySessionState, handle: RuntimeSessionHandle, code: number | null, signal: string | number | null | undefined): void {
    if (state.timeoutTimer) {
      clearTimeout(state.timeoutTimer)
      state.timeoutTimer = undefined
    }
    rmSync(state.tempDir, { recursive: true, force: true })
    if (!state.aborted && !state.disposed && code === 0) {
      state.queue.push({
        type: 'completed',
        sessionId: handle.sessionId,
        runId: handle.runId,
        runtimeId: this.id,
        ts: new Date().toISOString(),
        text: state.outputBuf || undefined,
        nativeSessionId: handle.nativeSessionId,
      })
    } else if (!state.aborted && !state.disposed && code !== 0) {
      state.queue.push({
        type: 'error',
        sessionId: handle.sessionId,
        runId: handle.runId,
        runtimeId: this.id,
        ts: new Date().toISOString(),
        code: 'nonzero_exit',
        message: `PTY process exited with code ${String(code)}`,
        fatal: false,
      })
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
        signal: signal !== undefined && signal !== null ? String(signal) : null,
      })
    }
    state.queue.close()
  }

  async start(input: RuntimeStartInput): Promise<RuntimeSessionHandle> {
    if (input.sandboxTier !== 'srt' && input.sandboxTier !== 'seatbelt_egress') {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId: this.id,
        tier: input.sandboxTier,
        detail: `PTY/opencode escape hatch MUST run under srt or seatbelt_egress tier (received ${input.sandboxTier})`,
      })
    }

    const platform = this.platformOverride ?? process.platform
    const launcher = await preparePtySandboxLaunch({
      runtimeId: this.id,
      input,
      platform,
      binaryResolver: this.binaryResolver,
      probeRunner: this.probeRunner,
      verifiedCanaryKeys: this.verifiedCanaryKeys,
    })
    const { cwd, tempDir, useSeatbeltEgress, useLinuxBwrap, buildSpawnForCmd } = launcher

    const targetCommand = input.command ?? this.defaultCommand
    const targetArgs = [
      ...this.defaultArgs,
      ...(input.args ?? []),
      ...(input.commandArgs ?? []),
      ...(input.extraArgs ?? []),
    ]

    const nodePty = await this.nodePtyLoader()
    const nativeSessionId = input.nativeSessionId ?? `pty_${input.sessionId}`

    if (nodePty) {
      const built = buildSpawnForCmd(targetCommand, targetArgs)
      let ptyProcess: NodePtyProcess
      try {
        ptyProcess = nodePty.spawn(built.binary, built.args, {
          name: 'xterm-256color',
          cols: this.defaultCols,
          rows: this.defaultRows,
          cwd,
          env: built.env,
        })
      } catch (err) {
        rmSync(tempDir, { recursive: true, force: true })
        throw err
      }

      const handle: RuntimeSessionHandle = {
        sessionId: input.sessionId,
        runId: input.runId,
        runtimeId: this.id,
        pid: ptyProcess.pid,
        pgid: ptyProcess.pid,
        nativeSessionId,
        sandboxTier: input.sandboxTier,
        desiredSandboxTier: input.sandboxTier,
        appliedSandboxTier: input.sandboxTier,
        desiredModel: input.model,
        appliedModel: input.model,
        appliedEvidence: useSeatbeltEgress ? 'node_pty_seatbelt_egress' : (useLinuxBwrap ? 'node_pty_bwrap' : 'node_pty_srt'),
        worktreePath: input.worktreePath,
      }

      const state: PtySessionState = {
        transport: 'node_pty',
        handle,
        ptyProcess,
        queue: new AsyncEventQueue<RuntimeEvent>(),
        stdoutDecoder: new StringDecoder('utf8'),
        stderrDecoder: new StringDecoder('utf8'),
        outputBuf: '',
        tempDir,
        aborted: false,
        disposed: false,
        exitedEmitted: false,
      }
      this.sessions.set(input.sessionId, state)

      ptyProcess.onData((data: string) => {
        if (!data) return
        state.outputBuf += data
        state.queue.push({
          type: 'delta',
          sessionId: handle.sessionId,
          runId: handle.runId,
          runtimeId: this.id,
          ts: new Date().toISOString(),
          text: data,
          channel: 'output',
        })
      })

      ptyProcess.onExit(({ exitCode, signal }) => {
        this.handleSessionExit(state, handle, exitCode, signal)
      })

      state.queue.push({
        type: 'started',
        sessionId: handle.sessionId,
        runId: handle.runId,
        runtimeId: this.id,
        ts: new Date().toISOString(),
        pid: ptyProcess.pid,
        pgid: ptyProcess.pid,
        nativeSessionId,
      })

      this.armSessionTimeout(state, handle, input.timeoutMs)

      if (input.prompt) {
        ptyProcess.write(`${input.prompt}\n`)
      }

      return handle
    }

    // Native macOS PTY fallback (python3 pty.openpty helper or /usr/bin/script) inside srt,
    // or direct srt child if neither helper binary is permitted by binaryResolver.
    const pythonBin = this.binaryResolver('python3', input.baseEnv)
    const scriptBin =
      this.binaryResolver('/usr/bin/script', input.baseEnv) ?? this.binaryResolver('script', input.baseEnv)

    let wrappedCmdArgs: string[]
    let transport: PtySessionState['transport'] = 'pipe'
    let winsizePath: string | undefined
    const extraPtyEnv: Record<string, string> = {}

    if (pythonBin) {
      transport = 'native_pty'
      winsizePath = join(tempDir, 'pty-winsize')
      writeFileSync(winsizePath, `${this.defaultRows} ${this.defaultCols}\n`, { encoding: 'utf8', mode: 0o600 })
      extraPtyEnv.COLUMNS = String(this.defaultCols)
      extraPtyEnv.LINES = String(this.defaultRows)
      extraPtyEnv.MEC_PTY_WINSIZE_FILE = winsizePath
      wrappedCmdArgs = [pythonBin, '-c', NATIVE_PTY_PYTHON_HELPER, targetCommand, ...targetArgs]
    } else if (process.platform === 'darwin' && scriptBin) {
      transport = 'native_pty'
      wrappedCmdArgs = [
        '/bin/sh',
        '-c',
        `cat <&0 | ${scriptBin} -q /dev/null "$@"`,
        'aiu-pty-script',
        targetCommand,
        ...targetArgs,
      ]
    } else {
      wrappedCmdArgs = [targetCommand, ...targetArgs]
    }

    const builtFallback = buildSpawnForCmd(wrappedCmdArgs[0]!, wrappedCmdArgs.slice(1), extraPtyEnv)

    let child: ChildProcess
    try {
      child = this.spawnFn(builtFallback.binary, builtFallback.args, {
        cwd,
        env: builtFallback.env,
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
      nativeSessionId,
      sandboxTier: input.sandboxTier,
      desiredSandboxTier: input.sandboxTier,
      appliedSandboxTier: input.sandboxTier,
      desiredModel: input.model,
      appliedModel: input.model,
      appliedEvidence:
        useSeatbeltEgress
          ? (transport === 'native_pty' ? 'native_pty_seatbelt_egress' : 'seatbelt_egress_pipe')
          : useLinuxBwrap
            ? (transport === 'native_pty' ? 'native_pty_bwrap' : 'bwrap_pipe')
            : (transport === 'native_pty' ? 'native_pty_srt' : 'srt_pipe'),
      worktreePath: input.worktreePath,
    }

    const state: PtySessionState = {
      transport,
      handle,
      child,
      winsizePath,
      queue: new AsyncEventQueue<RuntimeEvent>(),
      stdoutDecoder: new StringDecoder('utf8'),
      stderrDecoder: new StringDecoder('utf8'),
      outputBuf: '',
      tempDir,
      aborted: false,
      disposed: false,
      exitedEmitted: false,
    }
    this.sessions.set(input.sessionId, state)

    child.stdin?.on('error', () => {
      // ignore EPIPE
    })

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : state.stdoutDecoder.write(chunk)
      if (!text) return
      state.outputBuf += text
      state.queue.push({
        type: 'delta',
        sessionId: handle.sessionId,
        runId: handle.runId,
        runtimeId: this.id,
        ts: new Date().toISOString(),
        text,
        channel: 'output',
      })
    })

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : state.stderrDecoder.write(chunk)
      if (!text) return
      state.queue.push({
        type: 'delta',
        sessionId: handle.sessionId,
        runId: handle.runId,
        runtimeId: this.id,
        ts: new Date().toISOString(),
        text,
        channel: 'output',
      })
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
      this.handleSessionExit(state, handle, code, signal)
    })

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

    this.armSessionTimeout(state, handle, input.timeoutMs)

    if (input.prompt) {
      const stdin = child.stdin
      if (stdin && !stdin.destroyed && stdin.writable) {
        stdin.write(`${input.prompt}\n`)
      }
    }

    return handle
  }

  async resize(handle: RuntimeSessionHandle, cols: number, rows: number): Promise<void> {
    const state = this.sessions.get(handle.sessionId)
    if (!state || state.disposed) {
      throw new Error(`PTY session not active: ${handle.sessionId}`)
    }
    const safeCols = Math.max(1, Math.floor(cols))
    const safeRows = Math.max(1, Math.floor(rows))
    if (state.ptyProcess) {
      state.ptyProcess.resize(safeCols, safeRows)
      return
    }
    if (state.winsizePath) {
      writeFileSync(state.winsizePath, `${safeRows} ${safeCols}\n`, { encoding: 'utf8', mode: 0o600 })
      if (state.handle.pid) {
        try {
          process.kill(-state.handle.pid, 'SIGWINCH')
        } catch {
          try {
            process.kill(state.handle.pid, 'SIGWINCH')
          } catch {
            // ignore
          }
        }
      }
    }
  }

  async sendEof(handle: RuntimeSessionHandle): Promise<void> {
    const state = this.sessions.get(handle.sessionId)
    if (!state || state.disposed) return
    if (state.ptyProcess) {
      state.ptyProcess.write('\x04')
      return
    }
    try {
      state.child?.stdin?.end()
    } catch {
      // ignore
    }
  }

  async steer(handle: RuntimeSessionHandle, input: RuntimeSteerInput): Promise<void> {
    const state = this.sessions.get(handle.sessionId)
    if (!state || state.disposed) {
      throw new Error(`PTY session not active: ${handle.sessionId}`)
    }
    const prefix =
      input.action === 'conclude_now'
        ? '[CONCLUDE NOW] '
        : input.action === 'rethink'
          ? '[RETHINK] '
          : ''
    const line = `${prefix}${input.message}\n`
    if (state.ptyProcess) {
      state.ptyProcess.write(line)
    } else {
      const stdin = state.child?.stdin
      if (!stdin || stdin.destroyed || !stdin.writable) {
        throw new Error('PTY child stdin is not writable')
      }
      stdin.write(line)
    }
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

    if (state.ptyProcess) {
      try {
        state.ptyProcess.kill('SIGTERM')
      } catch {
        // ignore
      }
      return
    }

    try {
      state.child?.stdin?.end()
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
    if (state.ptyProcess) {
      try {
        state.ptyProcess.kill('SIGTERM')
      } catch {
        // ignore
      }
      rmSync(state.tempDir, { recursive: true, force: true })
      state.queue.close()
      return
    }
    try {
      state.child?.stdin?.end()
    } catch {
      // ignore
    }
    await terminateProcessGroup(state.handle.pid, state.handle.pgid, { graceMs: 150 })
    rmSync(state.tempDir, { recursive: true, force: true })
    state.queue.close()
  }
}
