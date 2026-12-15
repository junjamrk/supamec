import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import type { EgressBroker } from '../security/egress-broker.ts'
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
import { codexCanaryCacheKey, prepareCodexSandboxLaunch } from './codex-adapter/launch-spec.ts'
import {
  handleCodexInboundLine,
  rejectCodexPendingRpcs,
  sendCodexNotification,
  sendCodexRpc,
} from './codex-adapter/protocol.ts'
import type {
  CodexRuntimeAdapterOptions,
  CodexSessionState,
  CodexSpawnFn,
} from './codex-adapter/types.ts'
import {
  assertNoNestedSandbox,
  defaultBinaryResolver,
  runDeterministicCanaryProbe,
  type SandboxBinaryResolver,
  type SandboxCommandRunner,
} from './sandbox.ts'

export type { CodexRuntimeAdapterOptions, CodexSpawnFn } from './codex-adapter/types.ts'

export class CodexRuntimeAdapter implements RuntimeAdapter {
  readonly id: string
  private readonly defaultCommand: string
  private readonly rpcTimeoutMs: number
  private readonly spawnFn: CodexSpawnFn
  private readonly binaryResolver: SandboxBinaryResolver
  private readonly probeRunner: SandboxCommandRunner | undefined
  private readonly wrapWithSeatbelt: boolean
  private readonly platformOverride: NodeJS.Platform | undefined
  private defaultMcpServerUrl: string | undefined
  private egressBroker: EgressBroker | undefined
  private defaultProviderHost: string | undefined
  private defaultApiKeyVaultKey: string | undefined
  private readonly sessions = new Map<string, CodexSessionState>()
  private readonly verifiedCanaryKeys = new Map<string, number>()

  constructor(opts: CodexRuntimeAdapterOptions = {}) {
    this.id = opts.id ?? 'codex'
    this.defaultCommand = opts.defaultCommand ?? 'codex'
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? 15_000
    this.spawnFn = opts.spawnFn ?? ((cmd, args, options) => spawn(cmd, args, options))
    this.binaryResolver = opts.binaryResolver ?? defaultBinaryResolver
    this.probeRunner = opts.probeRunner
    this.wrapWithSeatbelt = opts.wrapWithSeatbelt ?? true
    this.platformOverride = opts.platform
    this.defaultMcpServerUrl = opts.mcpServerUrl ?? (opts.mcpPort ? `http://127.0.0.1:${opts.mcpPort}/mcp` : undefined)
    this.egressBroker = opts.egressBroker
    this.defaultProviderHost = opts.providerHost
    this.defaultApiKeyVaultKey = opts.apiKeyVaultKey
  }

  configureLoopbackMcpAndEgress(cfg: {
    mcpServerUrl?: string
    mcpPort?: number
    egressBroker?: EgressBroker
    providerHost?: string
    apiKeyVaultKey?: string
  }): void {
    if (cfg.mcpServerUrl) this.defaultMcpServerUrl = cfg.mcpServerUrl
    else if (cfg.mcpPort) this.defaultMcpServerUrl = `http://127.0.0.1:${cfg.mcpPort}/mcp`
    if (cfg.egressBroker) this.egressBroker = cfg.egressBroker
    if (cfg.providerHost) this.defaultProviderHost = cfg.providerHost
    if (cfg.apiKeyVaultKey) this.defaultApiKeyVaultKey = cfg.apiKeyVaultKey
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

  async probe(input: RuntimeProbeInput = {}): Promise<RuntimeProbeResult> {
    const tier: SandboxTier = input.sandboxTier ?? 'seatbelt_ro'
    assertNoNestedSandbox('codex', tier, input.env)

    const env = input.env ?? process.env
    const platform = this.platformOverride ?? process.platform
    const codexPath = this.binaryResolver(this.defaultCommand, env)

    const missingDependencies: string[] = []
    if (!codexPath) missingDependencies.push('codex')
    if (platform === 'darwin' && this.wrapWithSeatbelt) {
      const seatbeltPath =
        this.binaryResolver('/usr/bin/sandbox-exec', env) ?? this.binaryResolver('sandbox-exec', env)
      if (!seatbeltPath) missingDependencies.push('sandbox-exec')
    } else if (platform === 'linux') {
      if (!this.binaryResolver('bwrap', env)) missingDependencies.push('bwrap')
    }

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
      wrapWithSeatbelt: this.wrapWithSeatbelt,
      platform,
    })

    if (canary.passed) {
      this.verifiedCanaryKeys.set(
        codexCanaryCacheKey(this.defaultCommand, tier, input.cwd, input.workBrainDir, input.homeDir),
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
    const launch = await prepareCodexSandboxLaunch({
      runtimeId: this.id,
      input,
      defaultCommand: this.defaultCommand,
      defaultWrapWithSeatbelt: this.wrapWithSeatbelt,
      platformOverride: this.platformOverride,
      defaultMcpServerUrl: this.defaultMcpServerUrl,
      defaultEgressBroker: this.egressBroker,
      defaultProviderHost: this.defaultProviderHost,
      defaultApiKeyVaultKey: this.defaultApiKeyVaultKey,
      binaryResolver: this.binaryResolver,
      probeRunner: this.probeRunner,
      verifiedCanaryKeys: this.verifiedCanaryKeys,
    })
    const { cwd, tempDir, approvalPolicy, wrapWithSeatbelt, platform, spec, spawnCmd, spawnArgs, spawnEnv, bearerToken, extInput } = launch

    let child: ChildProcess
    try {
      child = this.spawnFn(spawnCmd, spawnArgs, {
        cwd,
        env: spawnEnv,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const placeholderApiKey = `mec-placeholder-openai-${input.sessionId}`
      spawnEnv.OPENAI_API_KEY = placeholderApiKey
      if (bearerToken) spawnEnv.MEC_MCP_SESSION_TOKEN = bearerToken
      const broker = extInput.egressBroker ?? this.egressBroker
      if (broker) {
        const hostPattern = extInput.providerHost ?? this.defaultProviderHost ?? 'api.openai.com'
        const vaultKey = extInput.apiKeyVaultKey ?? this.defaultApiKeyVaultKey ?? 'OPENAI_API_KEY'
        broker.registerCredentialRule({ id: `codex-auth-${input.sessionId}`, hostPattern, vaultKey, placeholderValue: placeholderApiKey, sourceHeader: 'authorization', targetHeader: 'authorization', headerPrefix: 'Bearer ' })
      }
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
      appliedEvidence:
        platform === 'linux'
          ? `codex_bwrap_${spec.sandboxMode}_${approvalPolicy}`
          : wrapWithSeatbelt
            ? `codex_seatbelt_${spec.sandboxMode}_${approvalPolicy}`
            : `codex_app_server_${spec.sandboxMode}_${approvalPolicy}`,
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
      rpcSandboxMode: spec.innerSandboxMode,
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
          handleCodexInboundLine(this.id, state, line)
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
      rejectCodexPendingRpcs(state, `codex app-server error: ${err.message}`)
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
      rejectCodexPendingRpcs(state, `codex app-server exited (code=${String(code)})`)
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
      await sendCodexRpc(state, this.rpcTimeoutMs, 'initialize', {
        clientInfo: { name: 'mec-core', version: '2.0.0' },
        capabilities: null,
      })
      sendCodexNotification(state, 'initialized', {})

      let threadId = input.nativeSessionId?.trim() || ''
      if (threadId) {
        try {
          await sendCodexRpc(state, this.rpcTimeoutMs, 'thread/resume', {
            threadId,
            cwd,
          })
        } catch {
          threadId = ''
        }
      }

      if (!threadId) {
        const started = await sendCodexRpc(state, this.rpcTimeoutMs, 'thread/start', {
          cwd,
          sandbox: state.rpcSandboxMode,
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
      await sendCodexRpc(
        state,
        this.rpcTimeoutMs,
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
      const res = await sendCodexRpc(state, this.rpcTimeoutMs, 'thread/fork', {
        threadId: parentThreadId,
        cwd: state.cwd,
        sandbox: state.rpcSandboxMode,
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
      await sendCodexRpc(
        state,
        this.rpcTimeoutMs,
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
        await sendCodexRpc(
          state,
          this.rpcTimeoutMs,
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
        await sendCodexRpc(
          state,
          this.rpcTimeoutMs,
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
    rejectCodexPendingRpcs(state, 'Codex session disposed')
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
}
