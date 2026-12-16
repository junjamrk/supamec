import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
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
  type WorkspacePermission,
} from './adapter.ts'
import {
  assertDeterministicCanaryProbe,
  assertNoNestedSandbox,
  buildCodexSandboxSpec,
  defaultBinaryResolver,
  runDeterministicCanaryProbe,
  type SandboxBinaryResolver,
  type SandboxCommandRunner,
} from './sandbox.ts'

export type CodexSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export interface CodexRuntimeAdapterOptions {
  id?: string
  defaultCommand?: string
  rpcTimeoutMs?: number
  spawnFn?: CodexSpawnFn
  binaryResolver?: SandboxBinaryResolver
  probeRunner?: SandboxCommandRunner
}

interface PendingRpc {
  method: string
  resolve: (result: Record<string, unknown>) => void
  reject: (err: Error) => void
  onSuccess?: (result: Record<string, unknown>) => void
  timer: NodeJS.Timeout
}

interface CodexTokenUsage {
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  totalTokens: number
}

interface CodexSessionState {
  handle: RuntimeSessionHandle
  child: ChildProcess
  queue: AsyncEventQueue<RuntimeEvent>
  pendingRpcs: Map<number, PendingRpc>
  nextRpcId: number
  stdoutBuf: string
  stdoutDecoder: StringDecoder
  cwd: string
  sandboxMode: 'read-only' | 'workspace-write'
  approvalPolicy: 'never' | 'on-request' | 'on-failure' | 'untrusted'
  model: string | undefined
  serverTurnId: string | undefined
  itemToolNames: Map<string, string>
  finalText: string
  lastTurnUsage: CodexTokenUsage | null
  usedTokens: number
  tempDir?: string
  timeoutTimer?: NodeJS.Timeout
  aborted: boolean
  disposed: boolean
  exitedEmitted: boolean
}

function resolveCodexApprovalPolicy(
  permission?: WorkspacePermission,
): 'never' | 'on-request' | 'on-failure' | 'untrusted' {
  if (permission === 'ask') return 'on-request'
  if (permission === 'auto_review') return 'on-failure'
  return 'never'
}

function parseCodexUsage(rawUsage: unknown): CodexTokenUsage | null {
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

export class CodexRuntimeAdapter implements RuntimeAdapter {
  readonly id: string
  private readonly defaultCommand: string
  private readonly rpcTimeoutMs: number
  private readonly spawnFn: CodexSpawnFn
  private readonly binaryResolver: SandboxBinaryResolver
  private readonly probeRunner: SandboxCommandRunner | undefined
  private readonly sessions = new Map<string, CodexSessionState>()
  private readonly verifiedCanaryKeys = new Map<string, number>()

  constructor(opts: CodexRuntimeAdapterOptions = {}) {
    this.id = opts.id ?? 'codex'
    this.defaultCommand = opts.defaultCommand ?? 'codex'
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? 15_000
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
      supportedWorkspacePermissions: ['read_only', 'accept_edits', 'auto_review', 'ask'],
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
    assertNoNestedSandbox('codex', tier, input.env)

    const env = input.env ?? process.env
    const codexPath = this.binaryResolver(this.defaultCommand, env)

    const missingDependencies: string[] = []
    if (!codexPath) missingDependencies.push('codex')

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
      runtimeId: 'codex',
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
    const cwd = resolve(input.worktreePath ?? input.cwd)
    const tempDir = mkdtempSync(join(tmpdir(), 'smc-codex-'))
    const sessionHomeDir = input.isolatedHomeDir ? resolve(input.isolatedHomeDir) : join(tempDir, 'home')
    const sessionTmpDir = input.sessionTmpDir ? resolve(input.sessionTmpDir) : join(tempDir, 'tmp')
    mkdirSync(sessionHomeDir, { recursive: true, mode: 0o700 })
    mkdirSync(sessionTmpDir, { recursive: true, mode: 0o700 })

    const command = input.command ?? this.defaultCommand
    const approvalPolicy = resolveCodexApprovalPolicy(input.workspacePermission)

    let spec: ReturnType<typeof buildCodexSandboxSpec>
    try {
      spec = buildCodexSandboxSpec({
        command,
        cwd,
        sandboxTier: input.sandboxTier,
        workBrainDir: input.workBrainDir,
        homeDir: input.homeDir,
        codexHomeDir: input.codexHomeDir,
        isolatedHomeDir: sessionHomeDir,
        sessionTmpDir,
        udsProxySocketPath: input.udsProxySocketPath,
        workspacePermission: input.workspacePermission,
        model: input.model,
        maxSensitivity: input.maxSensitivity,
        extraReadAllowlist: input.extraReadAllowlist,
        extraArgs: [
          ...(input.args ?? []),
          ...(input.commandArgs ?? []),
          'app-server',
          '--stdio',
          ...(input.extraArgs ?? []),
        ],
        envAllowlist: input.envAllowlist,
        baseEnv: input.baseEnv,
      })

      const cacheKey = this.canaryCacheKey(command, input.sandboxTier, cwd, input.workBrainDir, input.homeDir)
      const recentAt = this.verifiedCanaryKeys.get(cacheKey)
      const canaryFresh = recentAt !== undefined && Date.now() - recentAt < 30_000

      if (!input.skipCanary && !canaryFresh) {
        await assertDeterministicCanaryProbe({
          runtimeId: 'codex',
          sandboxTier: input.sandboxTier,
          command: spec.command,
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

    // Never wrap Codex inside srt / sandbox-exec! Launch codex app-server natively.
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
      appliedEvidence: `codex_app_server_${spec.sandboxMode}_${approvalPolicy}`,
      usedTokens: 0,
      worktreePath: input.worktreePath,
    }

    const state: CodexSessionState = {
      handle,
      child,
      queue: new AsyncEventQueue<RuntimeEvent>(),
      pendingRpcs: new Map(),
      nextRpcId: 1,
      stdoutBuf: '',
      stdoutDecoder: new StringDecoder('utf8'),
      cwd,
      sandboxMode: spec.sandboxMode,
      approvalPolicy,
      model: input.model,
      serverTurnId: undefined,
      itemToolNames: new Map(),
      finalText: '',
      lastTurnUsage: null,
      usedTokens: 0,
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
      this.rejectPendingRpcs(state, `codex app-server error: ${err.message}`)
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
      this.rejectPendingRpcs(state, `codex app-server exited (code=${String(code)})`)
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
        clientInfo: { name: 'supamec-core', version: '2.0.0' },
        capabilities: null,
      })
      this.sendNotification(state, 'initialized', {})

      let threadId = input.nativeSessionId?.trim() || ''
      if (threadId) {
        try {
          await this.sendRpc(state, 'thread/resume', {
            threadId,
            cwd,
          })
        } catch {
          threadId = ''
        }
      }

      if (!threadId) {
        const started = await this.sendRpc(state, 'thread/start', {
          cwd,
          sandbox: spec.sandboxMode,
          approvalPolicy,
          ...(input.model ? { model: input.model } : {}),
          ...(input.systemPrompt ? { developerInstructions: input.systemPrompt } : {}),
        })
        const threadObj =
          started.thread && typeof started.thread === 'object'
            ? (started.thread as Record<string, unknown>)
            : {}
        threadId =
          (typeof started.threadId === 'string' && started.threadId) ||
          (typeof threadObj.id === 'string' && threadObj.id) ||
          `codex_${input.sessionId}`
      }

      handle.nativeSessionId = threadId
      state.queue.push({
        type: 'started',
        sessionId: handle.sessionId,
        runId: handle.runId,
        runtimeId: this.id,
        ts: new Date().toISOString(),
        pid,
        pgid,
        nativeSessionId: threadId,
      })

      state.finalText = ''
      state.lastTurnUsage = null
      await this.sendRpc(
        state,
        'turn/start',
        {
          threadId,
          cwd,
          approvalPolicy,
          ...(input.model ? { model: input.model } : {}),
          input: [{ type: 'text', text: input.prompt, text_elements: [] }],
        },
        (turnRes) => {
          const turnObj =
            turnRes.turn && typeof turnRes.turn === 'object'
              ? (turnRes.turn as Record<string, unknown>)
              : {}
          const serverTurnId =
            (typeof turnRes.turnId === 'string' && turnRes.turnId) ||
            (typeof turnObj.id === 'string' && turnObj.id) ||
            undefined
          if (serverTurnId) {
            state.serverTurnId = serverTurnId
          }
        },
      )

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
            message: `Codex session timed out after ${timeoutMs}ms`,
            fatal: true,
          })
          void this.abort(handle, `timeout:${timeoutMs}ms`)
        }, timeoutMs)
        state.timeoutTimer.unref?.()
      }

      return handle
    } catch (err) {
      await this.dispose(handle)
      throw err
    }
  }

  async fork(handle: RuntimeSessionHandle, opts: { prompt?: string } = {}): Promise<RuntimeForkResult> {
    const parentThreadId = handle.nativeSessionId?.trim()
    const state = this.sessions.get(handle.sessionId)
    if (!parentThreadId || !state || state.disposed) {
      return {
        nativeSessionId: `codex_snap_${randomUUID()}`,
        forkMode: 'summary_snapshot',
      }
    }

    try {
      // Strictly use `thread/fork` for native fork (NEVER `thread/resume`)
      const res = await this.sendRpc(state, 'thread/fork', {
        threadId: parentThreadId,
        cwd: state.cwd,
        sandbox: state.sandboxMode,
        approvalPolicy: state.approvalPolicy,
        ...(state.model ? { model: state.model } : {}),
        ...(opts.prompt ? { prompt: opts.prompt } : {}),
      })
      const threadObj =
        res.thread && typeof res.thread === 'object'
          ? (res.thread as Record<string, unknown>)
          : {}
      const forkedId =
        (typeof res.threadId === 'string' && res.threadId) ||
        (typeof threadObj.id === 'string' && threadObj.id) ||
        undefined
      if (forkedId) {
        return { nativeSessionId: forkedId, forkMode: 'native' }
      }
    } catch {
      // Honest fallback to summary_snapshot if server doesn't support thread/fork
    }

    return {
      nativeSessionId: `codex_snap_${randomUUID()}`,
      forkMode: 'summary_snapshot',
    }
  }

  async steer(handle: RuntimeSessionHandle, input: RuntimeSteerInput): Promise<void> {
    const state = this.sessions.get(handle.sessionId)
    if (!state || state.disposed) {
      throw new Error(`Codex session not active: ${handle.sessionId}`)
    }
    const threadId = state.handle.nativeSessionId
    if (!threadId) {
      throw new Error(`Codex session has no nativeSessionId/threadId: ${handle.sessionId}`)
    }

    const prefix =
      input.action === 'conclude_now'
        ? '[CONCLUDE NOW] '
        : input.action === 'rethink'
          ? '[RETHINK] '
          : ''
    const text = `${prefix}${input.message}`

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

    const startFreshTurn = async () => {
      state.finalText = ''
      state.lastTurnUsage = null
      await this.sendRpc(
        state,
        'turn/start',
        {
          threadId,
          cwd: state.cwd,
          approvalPolicy: state.approvalPolicy,
          ...(state.model ? { model: state.model } : {}),
          input: [{ type: 'text', text, text_elements: [] }],
        },
        (turnRes) => {
          const turnObj =
            turnRes.turn && typeof turnRes.turn === 'object'
              ? (turnRes.turn as Record<string, unknown>)
              : {}
          state.serverTurnId =
            (typeof turnRes.turnId === 'string' && turnRes.turnId) ||
            (typeof turnObj.id === 'string' && turnObj.id) ||
            state.serverTurnId
          pushSteered()
        },
      )
    }

    if (state.serverTurnId) {
      try {
        await this.sendRpc(
          state,
          'turn/steer',
          {
            threadId,
            expectedTurnId: state.serverTurnId,
            input: [{ type: 'text', text, text_elements: [] }],
          },
          pushSteered,
        )
      } catch {
        await startFreshTurn()
      }
    } else {
      await startFreshTurn()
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

    if (!reason.startsWith('timeout:') && state.handle.nativeSessionId && state.serverTurnId) {
      try {
        await this.sendRpc(
          state,
          'turn/interrupt',
          {
            threadId: state.handle.nativeSessionId,
            turnId: state.serverTurnId,
          },
          undefined,
          Math.min(this.rpcTimeoutMs, 250),
        )
      } catch {
        // ignore if already closing or hung
      }
    }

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
    this.rejectPendingRpcs(state, 'Codex session disposed')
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

  private sendFrame(state: CodexSessionState, frame: Record<string, unknown>): void {
    const stdin = state.child.stdin
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new Error('Codex app-server stdin is not writable')
    }
    stdin.write(`${JSON.stringify(frame)}\n`)
  }

  private sendNotification(
    state: CodexSessionState,
    method: string,
    params: Record<string, unknown>,
  ): void {
    this.sendFrame(state, { jsonrpc: '2.0', method, params })
  }

  private sendRpc(
    state: CodexSessionState,
    method: string,
    params: Record<string, unknown>,
    onSuccess?: (result: Record<string, unknown>) => void,
    timeoutMsOverride?: number,
  ): Promise<Record<string, unknown>> {
    const rpcTimeoutMs = timeoutMsOverride ?? this.rpcTimeoutMs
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
        this.sendFrame(state, { jsonrpc: '2.0', id, method, params })
      } catch (err) {
        clearTimeout(timer)
        state.pendingRpcs.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private rejectPendingRpcs(state: CodexSessionState, reason: string): void {
    for (const [id, pending] of state.pendingRpcs.entries()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(`${pending.method}: ${reason}`))
      state.pendingRpcs.delete(id)
    }
  }

  private handleInboundLine(state: CodexSessionState, line: string): void {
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
        this.sendFrame(state, {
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
      this.handleNotification(state, msg.method, params)
    }
  }

  private recordUsage(state: CodexSessionState, rawUsage: unknown): CodexTokenUsage | null {
    const parsed = parseCodexUsage(rawUsage)
    if (!parsed) return null
    state.lastTurnUsage = parsed
    state.usedTokens += parsed.totalTokens
    state.handle.usedTokens = state.usedTokens
    return parsed
  }

  private handleNotification(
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
          runtimeId: this.id,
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
          runtimeId: this.id,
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
          runtimeId: this.id,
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
        this.recordUsage(state, item.usage)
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
        state.queue.push({
          type: 'tool_result',
          sessionId: handle.sessionId,
          runId: handle.runId,
          runtimeId: this.id,
          ts,
          toolName,
          callId,
          output: item.aggregatedOutput ?? item.result,
          isError: exitCode !== 0 || item.isError === true,
        })
      }
      return
    }

    if (method === 'turn/completed') {
      const turnObj =
        params.turn && typeof params.turn === 'object'
          ? (params.turn as Record<string, unknown>)
          : {}
      const turnUsage = this.recordUsage(state, turnObj.usage ?? params.usage)
      const status = String(turnObj.status ?? 'completed').toLowerCase()
      const completedText = state.finalText
      state.serverTurnId = undefined
      state.finalText = ''
      if (status === 'failed') {
        const errObj =
          turnObj.error && typeof turnObj.error === 'object'
            ? (turnObj.error as Record<string, unknown>)
            : null
        state.queue.push({
          type: 'error',
          sessionId: handle.sessionId,
          runId: handle.runId,
          runtimeId: this.id,
          ts,
          code: 'turn_failed',
          message:
            (errObj && typeof errObj.message === 'string' && errObj.message) ||
            'Codex turn failed',
          fatal: false,
        })
      } else if (status === 'interrupted') {
        if (!state.aborted) {
          state.aborted = true
          state.queue.push({
            type: 'aborted',
            sessionId: handle.sessionId,
            runId: handle.runId,
            runtimeId: this.id,
            ts,
            reason: 'turn_interrupted',
          })
        }
      } else if (!state.aborted && !state.disposed) {
        const effectiveUsage = turnUsage ?? state.lastTurnUsage
        state.queue.push({
          type: 'completed',
          sessionId: handle.sessionId,
          runId: handle.runId,
          runtimeId: this.id,
          ts,
          text: completedText || undefined,
          nativeSessionId: handle.nativeSessionId,
          ...(effectiveUsage ? { usage: effectiveUsage } : {}),
          ...(state.usedTokens > 0 ? { usedTokens: state.usedTokens } : {}),
        })
      }
      state.lastTurnUsage = null
      return
    }

    if (method === 'error') {
      state.queue.push({
        type: 'error',
        sessionId: handle.sessionId,
        runId: handle.runId,
        runtimeId: this.id,
        ts,
        code: typeof params.code === 'string' ? params.code : 'codex_error',
        message: typeof params.message === 'string' ? params.message : JSON.stringify(params),
        fatal: false,
      })
    }
  }
}
