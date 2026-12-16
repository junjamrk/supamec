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

export interface NodePtyProcess {
  readonly pid: number
  onData(listener: (data: string) => void): unknown
  onExit(listener: (ev: { exitCode: number; signal?: number }) => void): unknown
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
}

export interface NodePtyModule {
  spawn(
    file: string,
    args: string[] | string,
    options: {
      name?: string
      cols?: number
      rows?: number
      cwd?: string
      env?: Record<string, string | undefined>
    },
  ): NodePtyProcess
}

export type NodePtyLoader = () => Promise<NodePtyModule | null>

export interface PtyRuntimeAdapterOptions {
  id?: string
  defaultCommand?: string
  defaultArgs?: readonly string[]
  defaultCols?: number
  defaultRows?: number
  nodePtyLoader?: NodePtyLoader
  spawnFn?: PtySpawnFn
  binaryResolver?: SandboxBinaryResolver
  probeRunner?: SandboxCommandRunner
}

interface PtySessionState {
  transport: 'node_pty' | 'native_pty' | 'pipe'
  handle: RuntimeSessionHandle
  child?: ChildProcess
  ptyProcess?: NodePtyProcess
  winsizePath?: string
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

async function defaultNodePtyLoader(): Promise<NodePtyModule | null> {
  try {
    const pkgName = 'node-pty'
    const mod = await import(/* @vite-ignore */ pkgName) as unknown as NodePtyModule
    return mod && typeof mod.spawn === 'function' ? mod : null
  } catch {
    return null
  }
}

const NATIVE_PTY_PYTHON_HELPER = `
import fcntl, os, pty, select, signal, struct, sys, termios

cols = int(os.environ.get("COLUMNS", "80"))
rows = int(os.environ.get("LINES", "24"))
winsize_path = os.environ.get("SUPAMEC_PTY_WINSIZE_FILE", "")
master, slave = pty.openpty()

def apply_winsize(r, c):
  try:
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
  except OSError:
    pass

apply_winsize(rows, cols)

def on_winch(_signum, _frame):
  if winsize_path:
    try:
      with open(winsize_path, "r") as f:
        parts = f.read().strip().split()
        if len(parts) == 2:
          apply_winsize(int(parts[0]), int(parts[1]))
    except Exception:
      pass

signal.signal(signal.SIGWINCH, on_winch)

pid = os.fork()
if pid == 0:
  os.setsid()
  try:
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
  except OSError:
    pass
  os.dup2(slave, 0)
  os.dup2(slave, 1)
  os.dup2(slave, 2)
  os.close(master)
  os.close(slave)
  os.execvp(sys.argv[1], sys.argv[1:])

os.close(slave)
in_open = True
while True:
  rlist = [master] + ([0] if in_open else [])
  try:
    r, _, _ = select.select(rlist, [], [], 0.05)
  except InterruptedError:
    continue
  if master in r:
    try:
      data = os.read(master, 4096)
    except OSError:
      data = b""
    if not data:
      break
    os.write(1, data)
  if 0 in r:
    data = os.read(0, 4096)
    if not data:
      in_open = False
      try:
        os.write(master, b"\\x04")
      except OSError:
        pass
    else:
      os.write(master, data)
  wpid, status = os.waitpid(pid, os.WNOHANG)
  if wpid == pid:
    while True:
      try:
        data = os.read(master, 4096)
      except OSError:
        break
      if not data:
        break
      os.write(1, data)
    os.close(master)
    sys.exit(os.waitstatus_to_exitcode(status))
`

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
      supportedSandboxTiers: ['srt'],
      supportsStreaming: true,
    }
  }

  private canaryCacheKey(tier: SandboxTier, cwd?: string, workBrainDir?: string, homeDir?: string): string {
    return `${tier}|${resolve(cwd ?? tmpdir())}|${workBrainDir ?? ''}|${homeDir ?? ''}`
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

    if (canary.passed) {
      this.verifiedCanaryKeys.set(
        this.canaryCacheKey(tier, input.cwd, input.workBrainDir, input.homeDir),
        Date.now(),
      )
    }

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
    const tempDir = mkdtempSync(join(tmpdir(), 'smc-pty-srt-'))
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

      const cacheKey = this.canaryCacheKey('srt', cwd, input.workBrainDir, input.homeDir)
      const recentAt = this.verifiedCanaryKeys.get(cacheKey)
      const canaryFresh = recentAt !== undefined && Date.now() - recentAt < 30_000

      if (!input.skipCanary && !canaryFresh) {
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
        this.verifiedCanaryKeys.set(cacheKey, Date.now())
      }
    } catch (err) {
      rmSync(tempDir, { recursive: true, force: true })
      throw err
    }

    const targetCommand = input.command ?? this.defaultCommand
    const targetArgs = [
      ...this.defaultArgs,
      ...(input.args ?? []),
      ...(input.commandArgs ?? []),
      ...(input.extraArgs ?? []),
    ]

    const settingsPath = join(tempDir, 'srt-settings.json')
    writeFileSync(settingsPath, srtSpec.settingsJson, { encoding: 'utf8', mode: 0o600 })

    const nodePty = await this.nodePtyLoader()
    const nativeSessionId = input.nativeSessionId ?? `pty_${input.sessionId}`

    if (nodePty) {
      const spawnArgs = ['--settings', settingsPath, '--', targetCommand, ...targetArgs]
      let ptyProcess: NodePtyProcess
      try {
        ptyProcess = nodePty.spawn(srtSpec.srtBinary, spawnArgs, {
          name: 'xterm-256color',
          cols: this.defaultCols,
          rows: this.defaultRows,
          cwd,
          env: srtSpec.env,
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
        sandboxTier: 'srt',
        desiredSandboxTier: 'srt',
        appliedSandboxTier: 'srt',
        desiredModel: input.model,
        appliedModel: input.model,
        appliedEvidence: 'node_pty_srt',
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
        if (state.timeoutTimer) {
          clearTimeout(state.timeoutTimer)
          state.timeoutTimer = undefined
        }
        rmSync(state.tempDir, { recursive: true, force: true })
        if (!state.aborted && !state.disposed && exitCode === 0) {
          state.queue.push({
            type: 'completed',
            sessionId: handle.sessionId,
            runId: handle.runId,
            runtimeId: this.id,
            ts: new Date().toISOString(),
            text: state.outputBuf || undefined,
            nativeSessionId: handle.nativeSessionId,
          })
        } else if (!state.aborted && !state.disposed && exitCode !== 0) {
          state.queue.push({
            type: 'error',
            sessionId: handle.sessionId,
            runId: handle.runId,
            runtimeId: this.id,
            ts: new Date().toISOString(),
            code: 'nonzero_exit',
            message: `PTY process exited with code ${String(exitCode)}`,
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
            exitCode,
            signal: signal !== undefined ? String(signal) : null,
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
        pid: ptyProcess.pid,
        pgid: ptyProcess.pid,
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
    const childEnv = { ...srtSpec.env }

    if (pythonBin) {
      transport = 'native_pty'
      winsizePath = join(tempDir, 'pty-winsize')
      writeFileSync(winsizePath, `${this.defaultRows} ${this.defaultCols}\n`, { encoding: 'utf8', mode: 0o600 })
      childEnv.COLUMNS = String(this.defaultCols)
      childEnv.LINES = String(this.defaultRows)
      childEnv.SUPAMEC_PTY_WINSIZE_FILE = winsizePath
      wrappedCmdArgs = [pythonBin, '-c', NATIVE_PTY_PYTHON_HELPER, targetCommand, ...targetArgs]
    } else if (process.platform === 'darwin' && scriptBin) {
      transport = 'native_pty'
      wrappedCmdArgs = [
        '/bin/sh',
        '-c',
        `cat <&0 | ${scriptBin} -q /dev/null "$@"`,
        'smc-pty-script',
        targetCommand,
        ...targetArgs,
      ]
    } else {
      wrappedCmdArgs = [targetCommand, ...targetArgs]
    }

    const spawnArgs = ['--settings', settingsPath, '--', ...wrappedCmdArgs]

    let child: ChildProcess
    try {
      child = this.spawnFn(srtSpec.srtBinary, spawnArgs, {
        cwd,
        env: childEnv,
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
      sandboxTier: 'srt',
      desiredSandboxTier: 'srt',
      appliedSandboxTier: 'srt',
      desiredModel: input.model,
      appliedModel: input.model,
      appliedEvidence: transport === 'native_pty' ? 'native_pty_srt' : 'srt_pipe',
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
