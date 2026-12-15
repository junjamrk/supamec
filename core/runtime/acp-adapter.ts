import { readMecEnv } from '../bootstrap/legacy-compat.ts'
import { spawn, type ChildProcess } from 'node:child_process'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { buildAcpLaunchSpec } from './acp-adapter/launch-spec.ts'
import {
  handleAcpInboundLine,
  rejectAcpPendingRpcs,
  sendAcpNotification,
  sendAcpRpc,
} from './acp-adapter/protocol.ts'
import type {
  AcpRuntimeAdapterOptions,
  AcpSessionState,
  SpawnProcessFn,
} from './acp-adapter/types.ts'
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
  type RuntimeSwitchModelResult,
  type SandboxTier,
} from './adapter.ts'
import {
  assertDeterministicCanaryProbe,
  assertSensitivityAllowed,
  defaultBinaryResolver,
  runDeterministicCanaryProbe,
  type SandboxBinaryResolver,
  type SandboxCommandRunner,
} from './sandbox.ts'
import { RuntimeSandboxError } from './sandbox-error.ts'

export type { AcpRuntimeAdapterOptions, SpawnProcessFn } from './acp-adapter/types.ts'

export class AcpRuntimeAdapter implements RuntimeAdapter {
  readonly id: string
  private readonly defaultCommand: string | undefined
  private readonly defaultArgs: readonly string[]
  private readonly rpcTimeoutMs: number
  private readonly spawnFn: SpawnProcessFn
  private readonly binaryResolver: SandboxBinaryResolver
  private readonly probeRunner: SandboxCommandRunner | undefined
  private readonly wrapWithSeatbelt: boolean
  private readonly platformOverride: NodeJS.Platform | undefined
  private readonly sessions = new Map<string, AcpSessionState>()
  private readonly verifiedCanaryKeys = new Map<string, number>()

  constructor(opts: AcpRuntimeAdapterOptions = {}) {
    this.id = opts.id ?? 'acp'
    this.defaultCommand = opts.defaultCommand
    this.defaultArgs = opts.defaultArgs ?? []
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? 15_000
    this.spawnFn = opts.spawnFn ?? ((cmd, args, options) => spawn(cmd, args, options))
    this.binaryResolver = opts.binaryResolver ?? defaultBinaryResolver
    this.probeRunner = opts.probeRunner
    this.wrapWithSeatbelt = opts.wrapWithSeatbelt ?? true
    this.platformOverride = opts.platform
  }

  capabilities(): RuntimeCapabilities {
    return {
      supportsHotModelSwitch: true,
      supportsPendingOnIdleModelSwitch: true,
      supportsNativeFork: false,
      supportsLiveSteer: true,
      supportsSteer: true,
      supportsAskMode: true,
      supportsTokenUsage: true,
      supportedWorkspacePermissions: ['read_only', 'accept_edits', 'ask'],
      defaultSandboxTier: 'seatbelt_ro',
      supportedSandboxTiers: ['seatbelt_ro', 'seatbelt_egress', 'seatbelt_rw', 'srt'],
      supportsStreaming: true,
    }
  }

  private canaryCacheKey(tier: SandboxTier, cwd?: string, workBrainDir?: string, homeDir?: string): string {
    return `${tier}|${resolve(cwd ?? tmpdir())}|${workBrainDir ?? ''}|${homeDir ?? ''}`
  }

  async probe(input: RuntimeProbeInput = {}): Promise<RuntimeProbeResult> {
    const tier: SandboxTier = input.sandboxTier ?? 'seatbelt_ro'
    const env = input.env ?? process.env
    const platform = this.platformOverride ?? process.platform
    const hasSrt = Boolean(this.binaryResolver('srt', env))
    const hasSeatbelt =
      platform === 'darwin' &&
      Boolean(this.binaryResolver('/usr/bin/sandbox-exec', env) ?? this.binaryResolver('sandbox-exec', env))
    const hasBwrap = platform === 'linux' && Boolean(this.binaryResolver('bwrap', env))

    const supportedTiers: SandboxTier[] = []
    if (hasSeatbelt || hasBwrap) {
      supportedTiers.push('seatbelt_ro', 'seatbelt_egress', 'seatbelt_rw')
    }
    if (hasSrt) {
      supportedTiers.push('srt')
    }

    if (input.skipCanary) {
      const missingDependencies: string[] = []
      if (tier === 'srt' && !hasSrt) missingDependencies.push('srt')
      if (tier === 'seatbelt_ro' || tier === 'seatbelt_egress' || tier === 'seatbelt_rw') {
        if (platform === 'linux' && !hasBwrap) missingDependencies.push('bwrap')
        else if (platform === 'darwin' && !hasSeatbelt) missingDependencies.push('sandbox-exec')
        else if (platform !== 'linux' && platform !== 'darwin') missingDependencies.push('sandbox')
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
      wrapWithSeatbelt: this.wrapWithSeatbelt,
      platform,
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

    const targetCmd =
      input.command ??
      this.defaultCommand ??
      readMecEnv(input.envAllowlist, 'MEC_ACP_COMMAND') ??
      readMecEnv(input.baseEnv, 'MEC_ACP_COMMAND')
    if (!targetCmd) {
      throw new RuntimeSandboxError('missing_dependency', {
        runtimeId: this.id,
        tier: input.sandboxTier,
        detail: 'ACP adapter requires input.command or defaultCommand',
      })
    }

    const wrapWithSeatbelt = input.wrapWithSeatbelt ?? this.wrapWithSeatbelt
    const platform = this.platformOverride ?? process.platform
    const egressSessionToken =
      input.egressSessionToken ??
      readMecEnv(input.envAllowlist, 'MEC_SESSION_TOKEN') ??
      readMecEnv(input.envAllowlist, 'MEC_MCP_SESSION_TOKEN')

    const cacheKey = this.canaryCacheKey(input.sandboxTier, input.cwd, input.workBrainDir, input.homeDir)
    const recentAt = this.verifiedCanaryKeys.get(cacheKey)
    const canaryFresh = recentAt !== undefined && Date.now() - recentAt < 30_000

    if (!input.skipCanary && !canaryFresh) {
      await assertDeterministicCanaryProbe({
        runtimeId: this.id,
        sandboxTier: input.sandboxTier,
        cwd: input.cwd,
        workBrainDir: input.workBrainDir,
        homeDir: input.homeDir,
        env: input.baseEnv,
        runner: this.probeRunner,
        binaryResolver: this.binaryResolver,
        wrapWithSeatbelt,
        loopbackProxyPort: input.loopbackProxyPort,
        caCertPath: input.caCertPath,
        platform,
      })
      this.verifiedCanaryKeys.set(cacheKey, Date.now())
    }

    const targetArgs = [
      ...this.defaultArgs,
      ...(input.args ?? []),
      ...(input.commandArgs ?? []),
      ...(input.extraArgs ?? []),
    ]
    const launch = buildAcpLaunchSpec({
      runtimeId: this.id,
      input,
      targetCmd,
      targetArgs,
      platform,
      wrapWithSeatbelt,
      egressSessionToken,
      binaryResolver: this.binaryResolver,
    })
    const { cwd, tempDir, spawnCmd, spawnArgs, spawnEnv, appliedEvidence } = launch

    let child: ChildProcess
    try {
      child = this.spawnFn(spawnCmd, spawnArgs, {
        cwd,
        env: spawnEnv,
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
      appliedEvidence,
      usedTokens: 0,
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
      promptTimeoutMs: input.timeoutMs ?? input.budget?.timeoutMs,
      systemPrompt: input.systemPrompt,
      usedTokens: 0,
      turnInFlight: false,
      pendingModelSwitch: null,
      appliedModel: input.model,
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
          handleAcpInboundLine(this.id, state, line)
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
      rejectAcpPendingRpcs(state, `ACP process error: ${err.message}`)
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
      rejectAcpPendingRpcs(state, `ACP process exited (code=${String(code)})`)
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
      await sendAcpRpc(state, this.rpcTimeoutMs, 'initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'mec-core', version: '2.0.0' },
      })

      const maybeMcpServers = (input as RuntimeStartInput & { mcpServers?: unknown[] }).mcpServers
      const mcpServers = Array.isArray(maybeMcpServers) ? maybeMcpServers : []
      let nativeSessionId = input.nativeSessionId
      if (nativeSessionId) {
        try {
          const loaded = await sendAcpRpc(state, this.rpcTimeoutMs, 'session/load', {
            sessionId: nativeSessionId,
            cwd,
            mcpServers,
          })
          if (typeof loaded.sessionId === 'string' && loaded.sessionId) {
            nativeSessionId = loaded.sessionId
          }
        } catch {
          nativeSessionId = undefined
        }
      }

      if (!nativeSessionId) {
        const created = await sendAcpRpc(state, this.rpcTimeoutMs, 'session/new', {
          cwd,
          mcpServers,
          ...(input.model ? { model: input.model } : {}),
          ...(input.systemPrompt ? { systemPrompt: input.systemPrompt, developerInstructions: input.systemPrompt } : {}),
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
            message: `ACP session timed out after ${timeoutMs}ms`,
            fatal: true,
          })
          void this.abort(handle, `timeout:${timeoutMs}ms`)
        }, timeoutMs)
        state.timeoutTimer.unref?.()
      }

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
    state.turnInFlight = true
    state.completedEmitted = false
    try {
      await sendAcpRpc(
        state,
        this.rpcTimeoutMs,
        'session/prompt',
        {
          sessionId: state.handle.nativeSessionId,
          prompt: [{ type: 'text', text }],
          ...(state.systemPrompt ? { systemPrompt: state.systemPrompt } : {}),
        },
        (res) => {
          state.turnInFlight = false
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
        // Decouple session/prompt timeout (input.timeoutMs) from fast control rpcTimeoutMs
        state.promptTimeoutMs && state.promptTimeoutMs > 0 ? state.promptTimeoutMs : null,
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
    } finally {
      state.turnInFlight = false
      if (state.pendingModelSwitch && !state.aborted && !state.disposed) {
        const nextModel = state.pendingModelSwitch
        state.pendingModelSwitch = null
        try {
          await this.applyModelSwitch(state, nextModel)
        } catch (err) {
          if (!state.aborted && !state.disposed) {
            state.queue.push({
              type: 'error',
              sessionId: state.handle.sessionId,
              runId: state.handle.runId,
              runtimeId: this.id,
              ts: new Date().toISOString(),
              code: 'model_switch_failed',
              message: err instanceof Error ? err.message : String(err),
              fatal: false,
            })
          }
        }
      }
    }
  }

  private async applyModelSwitch(state: AcpSessionState, model: string): Promise<string> {
    let evidence = 'acp_session_set_model'
    try {
      await sendAcpRpc(state, this.rpcTimeoutMs, 'session/set_model', {
        sessionId: state.handle.nativeSessionId,
        modelId: model,
        model,
      })
    } catch {
      await sendAcpRpc(state, this.rpcTimeoutMs, 'session/set_config_option', {
        sessionId: state.handle.nativeSessionId,
        configId: 'model',
        value: model,
      })
      evidence = 'acp_session_set_config_option'
    }
    state.appliedModel = model
    state.handle.desiredModel = model
    state.handle.appliedModel = model
    state.handle.appliedEvidence = evidence
    state.queue.push({
      type: 'model_switched',
      sessionId: state.handle.sessionId,
      runId: state.handle.runId,
      runtimeId: this.id,
      ts: new Date().toISOString(),
      model,
      status: 'applied',
      evidence,
    })
    return evidence
  }

  async switchModel(handle: RuntimeSessionHandle, model: string): Promise<RuntimeSwitchModelResult> {
    const state = this.requireSession(handle.sessionId)
    state.handle.desiredModel = model
    if (state.turnInFlight) {
      state.pendingModelSwitch = model
      state.handle.appliedEvidence = 'acp_mid_turn_deferred'
      state.queue.push({
        type: 'model_switched',
        sessionId: handle.sessionId,
        runId: handle.runId,
        runtimeId: this.id,
        ts: new Date().toISOString(),
        model,
        status: 'pending_on_idle',
        evidence: 'acp_mid_turn_deferred',
      })
      return {
        status: 'pending_on_idle',
        desiredModel: model,
        appliedModel: state.appliedModel,
        evidence: 'acp_mid_turn_deferred',
      }
    }
    const evidence = await this.applyModelSwitch(state, model)
    return {
      status: 'applied',
      desiredModel: model,
      appliedModel: model,
      evidence,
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
      await sendAcpRpc(
        state,
        this.rpcTimeoutMs,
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
      state.completedEmitted = false
      await sendAcpRpc(
        state,
        this.rpcTimeoutMs,
        'session/prompt',
        {
          sessionId: state.handle.nativeSessionId,
          prompt: [{ type: 'text', text }],
        },
        (res) => {
          pushSteered()
          if (!state.completedEmitted && !state.aborted && !state.disposed) {
            state.completedEmitted = true
            state.queue.push({
              type: 'completed',
              sessionId: handle.sessionId,
              runId: handle.runId,
              runtimeId: this.id,
              ts: new Date().toISOString(),
              text: typeof res.text === 'string' ? res.text : undefined,
              nativeSessionId: state.handle.nativeSessionId,
            })
          }
        },
        state.promptTimeoutMs && state.promptTimeoutMs > 0 ? state.promptTimeoutMs : null,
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
    if (state.timeoutTimer) {
      clearTimeout(state.timeoutTimer)
      state.timeoutTimer = undefined
    }

    try {
      sendAcpNotification(state, 'session/cancel', {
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
    if (state.timeoutTimer) {
      clearTimeout(state.timeoutTimer)
      state.timeoutTimer = undefined
    }
    this.sessions.delete(handle.sessionId)
    rejectAcpPendingRpcs(state, 'ACP session disposed')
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
}
