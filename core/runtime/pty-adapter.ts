import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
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
  assertDeterministicCanaryProbe,
  buildSrtSandboxSpec,
  defaultBinaryResolver,
  runDeterministicCanaryProbe,
  type SandboxBinaryResolver,
  type SandboxCommandRunner,
} from './sandbox.ts'
import { RuntimeSandboxError } from './sandbox-error.ts'

export type PtySpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export interface PtyRuntimeAdapterOptions {
  id?: string
  defaultCommand?: string
  defaultArgs?: readonly string[]
  spawnFn?: PtySpawnFn
  binaryResolver?: SandboxBinaryResolver
  probeRunner?: SandboxCommandRunner
}

interface PtySessionState {
  handle: RuntimeSessionHandle
  child: ChildProcess
  queue: AsyncEventQueue<RuntimeEvent>
  stdoutDecoder: StringDecoder
  stderrDecoder: StringDecoder
  outputBuf: string
  tempDir: string
  timeoutTimer?: NodeJS.Timeout
  aborted: boolean
  disposed: boolean
  exitedEmitted: boolean
}

export class PtyRuntimeAdapter implements RuntimeAdapter {
  readonly id: string
  private readonly defaultCommand: string
  private readonly defaultArgs: readonly string[]
  private readonly spawnFn: PtySpawnFn
  private readonly binaryResolver: SandboxBinaryResolver
  private readonly probeRunner: SandboxCommandRunner | undefined
  private readonly sessions = new Map<string, PtySessionState>()

  constructor(opts: PtyRuntimeAdapterOptions = {}) {
    this.id = opts.id ?? 'pty'
    this.defaultCommand = opts.defaultCommand ?? 'opencode'
    this.defaultArgs = opts.defaultArgs ?? []
    this.spawnFn = opts.spawnFn ?? ((cmd, args, options) => spawn(cmd, args, options))
    this.binaryResolver = opts.binaryResolver ?? defaultBinaryResolver
    this.probeRunner = opts.probeRunner
  }

  capabilities(): RuntimeCapabilities {
    return {
      supportsHotModelSwitch: false,
      supportsNativeFork: false,
      supportedWorkspacePermissions: ['read_only', 'accept_edits', 'ask'],
      defaultSandboxTier: 'srt',
      supportedSandboxTiers: ['srt'],
      supportsStreaming: true,
      supportsSteer: true,
      supportsPendingOnIdleModelSwitch: false,
    }
  }

  async probe(input: RuntimeProbeInput = {}): Promise<RuntimeProbeResult> {
    const tier: SandboxTier = input.sandboxTier ?? 'srt'
    const env = input.env ?? process.env
    const srtBinary = this.binaryResolver('srt', env)

    if (!srtBinary) {
      return {
        available: false,
        missingDependencies: ['srt'],
        canaryPassed: false,
        canaryDetail: 'srt (@anthropic-ai/sandbox-runtime) is not installed on PATH (fail-closed)',
        supportedTiers: ['srt'],
      }
    }

    if (input.skipCanary) {
      return {
        available: true,
        missingDependencies: [],
        canaryPassed: true,
        canaryDetail: 'Canary skipped by caller',
        supportedTiers: ['srt'],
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
      supportedTiers: ['srt'],
    }
  }

  async start(input: RuntimeStartInput): Promise<RuntimeSessionHandle> {
    if (input.sandboxTier !== 'srt') {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId: this.id,
        tier: input.sandboxTier,
        detail: `PTY/opencode escape hatch MUST run under srt tier (received ${input.sandboxTier})`,
      })
    }

    const cwd = resolve(input.worktreePath ?? input.cwd)
    const tempDir = mkdtempSync(join(tmpdir(), 'aiu-pty-srt-'))
    const sessionHomeDir = input.isolatedHomeDir ? resolve(input.isolatedHomeDir) : join(tempDir, 'home')
    const sessionTmpDir = input.sessionTmpDir ? resolve(input.sessionTmpDir) : join(tempDir, 'tmp')
    mkdirSync(sessionHomeDir, { recursive: true, mode: 0o700 })
    mkdirSync(sessionTmpDir, { recursive: true, mode: 0o700 })

    let srtSpec: ReturnType<typeof buildSrtSandboxSpec>
    try {
      // Always fail-closed if srt is absent on PATH
      srtSpec = buildSrtSandboxSpec({
        cwd,
        homeDir: input.homeDir,
        workBrainDir: input.workBrainDir,
        extraReadAllowlist: input.extraReadAllowlist,
        allowWrite: input.workspacePermission === 'accept_edits',
        sandboxTier: 'srt',
        workspacePermission: input.workspacePermission,
        isolatedHomeDir: sessionHomeDir,
        sessionTmpDir,
        udsProxySocketPath: input.udsProxySocketPath,
        maxSensitivity: input.maxSensitivity,
        runtimeId: this.id,
        envAllowlist: input.envAllowlist,
        baseEnv: input.baseEnv,
        binaryResolver: this.binaryResolver,
      })

      if (!input.skipCanary) {
        await assertDeterministicCanaryProbe({
          runtimeId: this.id,
          sandboxTier: 'srt',
          cwd,
          workBrainDir: input.workBrainDir,
          homeDir: input.homeDir,
          env: input.baseEnv,
          runner: this.probeRunner,
          binaryResolver: this.binaryResolver,
        })
      }
    } catch (err) {
      rmSync(tempDir, { recursive: true, force: true })
      throw err
    }

    const targetCommand = input.command ?? this.defaultCommand
    const targetArgs = [...this.defaultArgs, ...(input.commandArgs ?? []), ...(input.extraArgs ?? [])]

    const settingsPath = join(tempDir, 'srt-settings.json')
    writeFileSync(settingsPath, srtSpec.settingsJson, { encoding: 'utf8', mode: 0o600 })

    const spawnArgs = ['--settings', settingsPath, '--', targetCommand, ...targetArgs]

    let child: ChildProcess
    try {
      child = this.spawnFn(srtSpec.srtBinary, spawnArgs, {
        cwd,
        env: srtSpec.env,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (err) {
      rmSync(tempDir, { recursive: true, force: true })
      throw err
    }

    const pid = child.pid
    const pgid = pid
    const nativeSessionId = input.nativeSessionId ?? `pty_${input.sessionId}`

    const handle: RuntimeSessionHandle = {
      sessionId: input.sessionId,
      runId: input.runId,
      runtimeId: this.id,
      pid,
      pgid,
      nativeSessionId,
      sandboxTier: 'srt',
      worktreePath: input.worktreePath,
    }

    const state: PtySessionState = {
      handle,
      child,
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
          signal,
        })
      }
      state.queue.close()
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
          message: `PTY session timed out after ${timeoutMs}ms`,
          fatal: true,
        })
        void this.abort(handle, `timeout:${timeoutMs}ms`)
      }, timeoutMs)
      state.timeoutTimer.unref?.()
    }

    if (input.prompt) {
      const stdin = child.stdin
      if (stdin && !stdin.destroyed && stdin.writable) {
        stdin.write(`${input.prompt}\n`)
      }
    }

    return handle
  }

  async steer(handle: RuntimeSessionHandle, input: RuntimeSteerInput): Promise<void> {
    const state = this.sessions.get(handle.sessionId)
    if (!state || state.disposed) {
      throw new Error(`PTY session not active: ${handle.sessionId}`)
    }
    const stdin = state.child.stdin
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new Error('PTY child stdin is not writable')
    }
    const prefix =
      input.action === 'conclude_now'
        ? '[CONCLUDE NOW] '
        : input.action === 'rethink'
          ? '[RETHINK] '
          : ''
    stdin.write(`${prefix}${input.message}\n`)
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
    await terminateProcessGroup(state.handle.pid, state.handle.pgid, { graceMs: 200 })
    rmSync(state.tempDir, { recursive: true, force: true })
    state.queue.close()
  }
}
