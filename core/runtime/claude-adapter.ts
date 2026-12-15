import { readMecEnv } from '../bootstrap/legacy-compat.ts'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { EgressBroker } from '../security/egress-broker.ts'
import {
  AsyncEventQueue,
  normalizeWorkspacePermission,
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
import { forkClaudeSession } from './claude-adapter/fork.ts'
import {
  handleClaudeStreamJsonLine,
  materializeMcpConfigSecure,
  writeStreamJsonUserMessage,
} from './claude-adapter/protocol.ts'
import type {
  ClaudeRuntimeAdapterOptions,
  ClaudeSessionState,
  ClaudeSpawnFn,
} from './claude-adapter/types.ts'
import {
  assertDeterministicCanaryProbe,
  assertNoNestedSandbox,
  buildClaudeSandboxSpec,
  buildLinuxBwrapSandboxSpec,
  defaultBinaryResolver,
  runDeterministicCanaryProbe,
  type SandboxBinaryResolver,
  type SandboxCommandRunner,
} from './sandbox.ts'
import { RuntimeSandboxError } from './sandbox-error.ts'

export type { ClaudeRuntimeAdapterOptions, ClaudeSpawnFn } from './claude-adapter/types.ts'

export class ClaudeRuntimeAdapter implements RuntimeAdapter {
  readonly id: string
  private readonly defaultCommand: string
  private readonly spawnFn: ClaudeSpawnFn
  private readonly binaryResolver: SandboxBinaryResolver
  private readonly probeRunner: SandboxCommandRunner | undefined
  private readonly wrapWithSeatbelt: boolean
  private readonly platformOverride: NodeJS.Platform | undefined
  private defaultMcpServerUrl: string | undefined
  private egressBroker: EgressBroker | undefined
  private defaultProviderHost: string | undefined
  private defaultApiKeyVaultKey: string | undefined
  private readonly sessions = new Map<string, ClaudeSessionState>()
  private readonly verifiedCanaryKeys = new Map<string, number>()

  constructor(opts: ClaudeRuntimeAdapterOptions = {}) {
    this.id = opts.id ?? 'claude'
    this.defaultCommand = opts.defaultCommand ?? 'claude'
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
    const platform = this.platformOverride ?? process.platform
    const claudePath = this.binaryResolver(this.defaultCommand, env)

    const missingDependencies: string[] = []
    if (!claudePath) missingDependencies.push('claude')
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
      runtimeId: 'claude',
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
    const tempDir = mkdtempSync(join(tmpdir(), 'aiu-claude-'))
    const sessionHomeDir = input.isolatedHomeDir ? resolve(input.isolatedHomeDir) : join(tempDir, 'home')
    const sessionTmpDir = input.sessionTmpDir ? resolve(input.sessionTmpDir) : join(tempDir, 'tmp')
    mkdirSync(sessionHomeDir, { recursive: true, mode: 0o700 })
    mkdirSync(sessionTmpDir, { recursive: true, mode: 0o700 })

    const command = input.command ?? this.defaultCommand
    const rawExtraArgs = [...(input.args ?? []), ...(input.commandArgs ?? []), ...(input.extraArgs ?? [])]
    const extInput = input as RuntimeStartInput & {
      mcpConfig?: Record<string, unknown>
      mcpServers?: Record<string, unknown> | unknown[]
      mcpBearerToken?: string
      mcpServerUrl?: string
      mcpPort?: number
      egressBroker?: EgressBroker
      providerHost?: string
      apiKeyVaultKey?: string
    }
    const egressSessionToken =
      input.egressSessionToken ??
      readMecEnv(input.envAllowlist, 'MEC_SESSION_TOKEN') ??
      readMecEnv(input.envAllowlist, 'MEC_MCP_SESSION_TOKEN')
    const mcpUrl = extInput.mcpServerUrl ?? (extInput.mcpPort ? `http://127.0.0.1:${extInput.mcpPort}/mcp` : this.defaultMcpServerUrl)
    const bearerToken = extInput.mcpBearerToken ?? egressSessionToken
    const hasExplicitMcp = Boolean(extInput.mcpConfig || extInput.mcpServers || rawExtraArgs.some(a => a === '--mcp-config' || a.startsWith('--mcp-config=')))
    const effectiveInput = mcpUrl && !hasExplicitMcp
      ? { ...extInput, mcpServers: { 'mec-core': { type: 'http', url: mcpUrl, ...(bearerToken ? { headers: { Authorization: `Bearer ${bearerToken}` } } : {}) } }, ...(bearerToken && !extInput.mcpBearerToken ? { mcpBearerToken: bearerToken } : {}) }
      : extInput
    const { sanitizedExtraArgs, mcpConfigPath, envAdditions } = materializeMcpConfigSecure(tempDir, effectiveInput, rawExtraArgs)

    const runtimeConfigFiles = [mcpConfigPath, envAdditions.MEC_MCP_TOKEN_FILE]
      .filter((path): path is string => path === join(tempDir, 'mcp-config.json') || path === join(tempDir, 'mcp-bearer-token'))
    const wrapWithSeatbelt = input.wrapWithSeatbelt ?? this.wrapWithSeatbelt
    const platform = this.platformOverride ?? process.platform
    const outerKernelSandbox = (platform === 'darwin' && wrapWithSeatbelt) || platform === 'linux'

    let spec: ReturnType<typeof buildClaudeSandboxSpec>
    let spawnCmd: string
    let spawnArgs: string[]
    let spawnEnv: Record<string, string>
    const cwd = resolve(input.worktreePath ?? input.cwd)

    try {
      spec = buildClaudeSandboxSpec({
        command,
        cwd,
        sandboxTier: input.sandboxTier,
        workBrainDir: input.workBrainDir,
        homeDir: input.homeDir,
        isolatedHomeDir: sessionHomeDir,
        sessionTmpDir,
        udsProxySocketPath: input.udsProxySocketPath,
        loopbackProxyPort: input.loopbackProxyPort,
        caCertPath: input.caCertPath,
        egressSessionToken,
        outerKernelSandbox,
        workspacePermission: normalizeWorkspacePermission(input.workspacePermission),
        model: input.model,
        nativeSessionId: input.nativeSessionId,
        systemPrompt: input.systemPrompt,
        mcpConfigPath,
        maxSensitivity: input.maxSensitivity,
        extraReadAllowlist: input.extraReadAllowlist,
        runtimeConfigFiles,
        extraArgs: sanitizedExtraArgs,
        envAllowlist: { ...(input.envAllowlist ?? {}), ...envAdditions },
        baseEnv: input.baseEnv,
      })

      const cacheKey = this.canaryCacheKey(command, input.sandboxTier, cwd, input.workBrainDir, input.homeDir)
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
          wrapWithSeatbelt,
          loopbackProxyPort: input.loopbackProxyPort,
          caCertPath: input.caCertPath,
          platform,
        })
        this.verifiedCanaryKeys.set(cacheKey, Date.now())
      }

      if (platform === 'linux') {
        const bwrapSpec = buildLinuxBwrapSandboxSpec({
          cwd,
          command: spec.command,
          args: spec.args,
          homeDir: input.homeDir,
          workBrainDir: input.workBrainDir,
          isolatedHomeDir: sessionHomeDir,
          sessionTmpDir,
          udsProxySocketPath: input.udsProxySocketPath,
          loopbackProxyPort: input.loopbackProxyPort,
          caCertPath: input.caCertPath,
          egressSessionToken,
          extraReadAllowlist: [...(input.extraReadAllowlist ?? []), ...runtimeConfigFiles],
          readOnly: input.sandboxTier === 'seatbelt_ro' || normalizeWorkspacePermission(input.workspacePermission) === 'read_only',
          maxSensitivity: input.maxSensitivity,
          runtimeId: this.id,
          envAllowlist: { ...(input.envAllowlist ?? {}), ...envAdditions },
          baseEnv: input.baseEnv,
          binaryResolver: this.binaryResolver,
        })
        spawnCmd = bwrapSpec.bwrapBinary
        spawnArgs = bwrapSpec.args
        spawnEnv = { ...spec.env, ...bwrapSpec.env }
      } else if (platform === 'darwin' && wrapWithSeatbelt) {
        const seatbeltPath =
          this.binaryResolver('/usr/bin/sandbox-exec', input.baseEnv) ??
          this.binaryResolver('sandbox-exec', input.baseEnv)
        if (!seatbeltPath) {
          throw new RuntimeSandboxError('sandbox_unavailable', {
            runtimeId: this.id,
            tier: input.sandboxTier,
            detail: 'macOS sandbox-exec binary is unavailable for Claude outer sandbox',
          })
        }
        spawnCmd = seatbeltPath
        spawnArgs = ['-p', spec.seatbeltProfile, spec.command, ...spec.args]
        spawnEnv = spec.env
      } else if (platform === 'darwin' && !wrapWithSeatbelt) {
        spawnCmd = spec.command
        spawnArgs = spec.args
        spawnEnv = spec.env
      } else {
        throw new RuntimeSandboxError('sandbox_unavailable', {
          runtimeId: this.id,
          tier: input.sandboxTier,
          detail: `No OS sandbox available for Claude on platform '${platform}'`,
        })
      }
      const placeholderApiKey = `mec-placeholder-anthropic-${input.sessionId}`
      spawnEnv.ANTHROPIC_API_KEY = placeholderApiKey
      if (bearerToken) spawnEnv.MEC_MCP_SESSION_TOKEN = bearerToken
      const broker = extInput.egressBroker ?? this.egressBroker
      if (broker) {
        const hostPattern = extInput.providerHost ?? this.defaultProviderHost ?? 'api.anthropic.com'
        const vaultKey = extInput.apiKeyVaultKey ?? this.defaultApiKeyVaultKey ?? 'ANTHROPIC_API_KEY'
        broker.registerCredentialRule({ id: `claude-x-api-key-${input.sessionId}`, hostPattern, vaultKey, placeholderValue: placeholderApiKey, sourceHeader: 'x-api-key', targetHeader: 'x-api-key', headerPrefix: '' })
        broker.registerCredentialRule({ id: `claude-auth-${input.sessionId}`, hostPattern, vaultKey, placeholderValue: placeholderApiKey, sourceHeader: 'authorization', targetHeader: 'authorization', headerPrefix: 'Bearer ' })
      }
    } catch (err) {
      rmSync(tempDir, { recursive: true, force: true })
      throw err
    }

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
      appliedEvidence:
        platform === 'linux'
          ? `claude_bwrap_${spec.permissionMode}`
          : wrapWithSeatbelt
            ? `claude_seatbelt_${spec.permissionMode}`
            : `claude_native_${spec.permissionMode}`,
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
      streamedOutputText: '',
      streamedReasoningText: '',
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
          handleClaudeStreamJsonLine(this.id, state, line)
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

    writeStreamJsonUserMessage(state, input.prompt)

    return handle
  }

  async fork(handle: RuntimeSessionHandle, opts: { prompt?: string } = {}): Promise<RuntimeForkResult> {
    const state = this.sessions.get(handle.sessionId)
    return forkClaudeSession({
      runtimeId: this.id,
      defaultCommand: this.defaultCommand,
      wrapWithSeatbelt: this.wrapWithSeatbelt,
      platformOverride: this.platformOverride,
      binaryResolver: this.binaryResolver,
      spawnFn: this.spawnFn,
      handle,
      baseInput: state?.startInput,
      prompt: opts.prompt,
    })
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
    writeStreamJsonUserMessage(state, `${prefix}${input.message}`)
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
}
