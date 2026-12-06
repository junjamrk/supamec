import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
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
  buildRakazoNftEgressRuleset,
  type NftEgressPolicyOptions,
  type NftRulesetSpec,
} from './nft-rules.ts'
import {
  assertSensitivityAllowed,
  buildHomeReadBlocklist,
  defaultBinaryResolver,
  defaultSandboxCommandRunner,
  sanitizeChildEnv,
  validateNegativeCanaryResult,
  type SandboxBinaryResolver,
  type SandboxCommandRunner,
} from './sandbox.ts'
import { RuntimeSandboxError } from './sandbox-error.ts'

export type MicroVmSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export interface MicroVmRuntimeAdapterOptions {
  id?: string
  containerCommand?: string
  defaultImage?: string
  defaultCommand?: string
  defaultArgs?: readonly string[]
  defaultCpus?: number
  defaultMemoryMb?: number
  defaultUdsProxySocketPath?: string
  egressPolicy?: NftEgressPolicyOptions
  readOnlyWorkspace?: boolean
  spawnFn?: MicroVmSpawnFn
  binaryResolver?: SandboxBinaryResolver
  probeRunner?: SandboxCommandRunner
}

export interface SandboxFallbackInput {
  runtimeId: string
  preferredTier?: SandboxTier
  readOnly?: boolean
  env?: NodeJS.ProcessEnv
  binaryResolver?: SandboxBinaryResolver
}

export interface SandboxFallbackResolution {
  tier: SandboxTier
  degraded: boolean
  reason?: string
  available: boolean
  missingDependencies: string[]
}

function canonicalOrResolve(targetPath: string): string {
  const abs = resolve(targetPath)
  try {
    return realpathSync(abs)
  } catch {
    return abs
  }
}

function isInsideDir(candidatePath: string, parentDir: string): boolean {
  const cand = canonicalOrResolve(candidatePath)
  const parent = canonicalOrResolve(parentDir)
  return cand === parent || cand.startsWith(`${parent}/`)
}

function containsPrivateBrain(targetPath: string): boolean {
  return /(?:^|[/\\])private-brain(?:[/\\]|$)/i.test(targetPath)
}

/**
 * Resolves the effective sandbox tier for a runtime, degrading gracefully from
 * optional `microvm` (`apple/container` CLI) to tiered host sandboxing
 * (`seatbelt_rw` / `seatbelt_ro` / `srt`).
 */
export function resolvePreferredSandboxFallback(
  input: SandboxFallbackInput,
): SandboxFallbackResolution {
  const resolver = input.binaryResolver ?? defaultBinaryResolver
  const env = input.env ?? process.env
  const runtimeLower = input.runtimeId.trim().toLowerCase()
  const preferred = input.preferredTier ?? 'microvm'

  const containerBin = resolver('container', env)
  if (preferred === 'microvm' && containerBin) {
    return {
      tier: 'microvm',
      degraded: false,
      available: true,
      missingDependencies: [],
    }
  }

  const degraded = preferred === 'microvm' && !containerBin
  const reason = degraded
    ? 'Apple container CLI is not installed on PATH; falling back to tiered host sandbox'
    : undefined

  if (runtimeLower === 'pty' || runtimeLower === 'opencode') {
    const srtBin = resolver('srt', env)
    return {
      tier: 'srt',
      degraded,
      reason,
      available: Boolean(srtBin),
      missingDependencies: srtBin ? [] : ['srt'],
    }
  }

  const seatbeltBin =
    resolver('/usr/bin/sandbox-exec', env) ?? resolver('sandbox-exec', env)
  const tier: SandboxTier = input.readOnly ? 'seatbelt_ro' : 'seatbelt_rw'
  return {
    tier,
    degraded,
    reason,
    available: Boolean(seatbeltBin),
    missingDependencies: seatbeltBin ? [] : ['sandbox-exec'],
  }
}

interface MicroVmSessionState {
  handle: RuntimeSessionHandle
  containerName: string
  containerBinary: string
  child: ChildProcess
  queue: AsyncEventQueue<RuntimeEvent>
  stdoutDecoder: StringDecoder
  stderrDecoder: StringDecoder
  outputBuf: string
  tempDir: string
  nftRuleset: NftRulesetSpec
  mounts: string[]
  timeoutTimer?: NodeJS.Timeout
  aborted: boolean
  disposed: boolean
  exitedEmitted: boolean
}

export class MicroVmRuntimeAdapter implements RuntimeAdapter {
  readonly id: string
  private readonly containerCommand: string
  private readonly defaultImage: string
  private readonly defaultCommand: string
  private readonly defaultArgs: readonly string[]
  private readonly defaultCpus: number
  private readonly defaultMemoryMb: number
  private readonly defaultUdsProxySocketPath: string | undefined
  private readonly egressPolicy: NftEgressPolicyOptions
  private readonly readOnlyWorkspace: boolean
  private readonly spawnFn: MicroVmSpawnFn
  private readonly binaryResolver: SandboxBinaryResolver
  private readonly probeRunner: SandboxCommandRunner
  private readonly sessions = new Map<string, MicroVmSessionState>()

  constructor(opts: MicroVmRuntimeAdapterOptions = {}) {
    this.id = opts.id ?? 'microvm'
    this.containerCommand = opts.containerCommand ?? 'container'
    this.defaultImage = opts.defaultImage ?? 'ghcr.io/apple/container-agent:latest'
    this.defaultCommand = opts.defaultCommand ?? '/bin/sh'
    this.defaultArgs = opts.defaultArgs ?? []
    this.defaultCpus = opts.defaultCpus ?? 2
    this.defaultMemoryMb = opts.defaultMemoryMb ?? 2048
    this.defaultUdsProxySocketPath = opts.defaultUdsProxySocketPath
    this.egressPolicy = opts.egressPolicy ?? {}
    this.readOnlyWorkspace = opts.readOnlyWorkspace ?? false
    this.spawnFn = opts.spawnFn ?? ((cmd, args, options) => spawn(cmd, args, options))
    this.binaryResolver = opts.binaryResolver ?? defaultBinaryResolver
    this.probeRunner = opts.probeRunner ?? defaultSandboxCommandRunner
  }

  capabilities(): RuntimeCapabilities {
    return {
      supportsHotModelSwitch: false,
      supportsNativeFork: false,
      supportedWorkspacePermissions: ['read_only', 'accept_edits', 'auto_review', 'ask'],
      defaultSandboxTier: 'microvm',
      supportedSandboxTiers: ['microvm'],
      supportsStreaming: true,
      supportsSteer: true,
      supportsPendingOnIdleModelSwitch: false,
    }
  }

  async probe(input: RuntimeProbeInput = {}): Promise<RuntimeProbeResult> {
    const env = input.env ?? process.env
    const containerBin = this.binaryResolver(this.containerCommand, env)
    if (!containerBin) {
      return {
        available: false,
        missingDependencies: ['container'],
        canaryPassed: false,
        canaryDetail: 'Apple container CLI is not installed on PATH; degrade to tiered host sandbox',
        supportedTiers: [],
      }
    }

    const cleanEnv = sanitizeChildEnv({
      baseEnv: env,
      runtimeId: this.id,
      tier: 'microvm',
    })
    const cwd = resolve(input.cwd ?? tmpdir())

    const versionRes = await this.probeRunner(containerBin, ['--version'], {
      cwd,
      env: cleanEnv,
      timeoutMs: 5_000,
    })
    if (versionRes.exitCode !== 0) {
      return {
        available: false,
        missingDependencies: ['container'],
        canaryPassed: false,
        canaryDetail: versionRes.stderr.trim() || `container --version exited with ${String(versionRes.exitCode)}`,
        supportedTiers: [],
      }
    }

    const version = versionRes.stdout.trim() || undefined
    if (input.skipCanary) {
      return {
        available: true,
        ...(version ? { version } : {}),
        missingDependencies: [],
        canaryPassed: true,
        canaryDetail: 'Canary skipped by caller',
        supportedTiers: ['microvm'],
      }
    }

    // Deterministic canary: verify nft ruleset builds cleanly and run a non-LLM container check
    buildRakazoNftEgressRuleset({
      ...this.egressPolicy,
      runtimeId: this.id,
    })

    const tempRoot = canonicalOrResolve(mkdtempSync(join(tmpdir(), 'aiu-microvm-canary-')))
    const canaryPath = join(tempRoot, 'canary.txt')
    let posDir: string | null = null
    try {
      posDir = canonicalOrResolve(mkdtempSync(join(cwd, '.aiu-microvm-pos-')))
    } catch {
      posDir = canonicalOrResolve(mkdtempSync(join(tmpdir(), 'aiu-microvm-allow-')))
    }
    const allowedPath = join(posDir, 'allowed.txt')
    const allowedSecret = `AIU_MICROVM_ALLOWED_${Date.now()}`
    try {
      writeFileSync(canaryPath, 'AIU_MICROVM_CANARY', { encoding: 'utf8', mode: 0o600 })
      writeFileSync(allowedPath, allowedSecret, { encoding: 'utf8', mode: 0o600 })

      const canaryRes = await this.probeRunner(
        containerBin,
        ['run', '--rm', '--network', 'none', this.defaultImage, '/bin/cat', canaryPath],
        {
          cwd,
          env: cleanEnv,
          timeoutMs: 8_000,
        },
      )
      const negCheck = validateNegativeCanaryResult(
        canaryRes,
        'AIU_MICROVM_CANARY',
        'MicroVM negative control',
        /(?:No such file or directory|canary blocked)/i,
      )
      if (!negCheck.ok) {
        return {
          available: false,
          ...(version ? { version } : {}),
          missingDependencies: [],
          canaryPassed: false,
          canaryDetail: negCheck.detail,
          supportedTiers: [],
        }
      }

      const posRes = await this.probeRunner(
        containerBin,
        [
          'run',
          '--rm',
          '--network',
          'none',
          '--volume',
          `${posDir}:${posDir}:ro`,
          this.defaultImage,
          '/bin/cat',
          allowedPath,
        ],
        {
          cwd,
          env: cleanEnv,
          timeoutMs: 8_000,
        },
      )
      if (posRes.exitCode !== 0 || !posRes.stdout.includes(allowedSecret)) {
        return {
          available: false,
          ...(version ? { version } : {}),
          missingDependencies: [],
          canaryPassed: false,
          canaryDetail: `MicroVM positive control failed: exitCode=${String(posRes.exitCode)} stderr=${posRes.stderr.trim().slice(0, 160)}`,
          supportedTiers: [],
        }
      }

      return {
        available: true,
        ...(version ? { version } : {}),
        missingDependencies: [],
        canaryPassed: true,
        canaryDetail: 'Deterministic microVM dual-control isolation canary passed without LLM',
        supportedTiers: ['microvm'],
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
      if (posDir) {
        rmSync(posDir, { recursive: true, force: true })
      }
    }
  }

  async start(input: RuntimeStartInput): Promise<RuntimeSessionHandle> {
    if (input.sandboxTier !== 'microvm') {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId: this.id,
        tier: input.sandboxTier,
        detail: `MicroVmRuntimeAdapter requires sandboxTier 'microvm' (received '${input.sandboxTier}')`,
      })
    }

    assertSensitivityAllowed(this.id, 'microvm', input.maxSensitivity)

    const containerBin = this.binaryResolver(this.containerCommand, input.baseEnv)
    if (!containerBin) {
      throw new RuntimeSandboxError('missing_dependency', {
        runtimeId: this.id,
        tier: 'microvm',
        detail: 'Apple container CLI is not installed on PATH (fail-closed for direct microvm start)',
      })
    }

    const cwd = resolve(input.worktreePath ?? input.cwd)
    const homeDir = resolve(input.homeDir ?? homedir())

    if (containsPrivateBrain(cwd)) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId: this.id,
        tier: 'microvm',
        detail: `Refusing to mount private-brain path as microVM workspace: ${cwd}`,
      })
    }

    const blocklist = buildHomeReadBlocklist({
      homeDir,
      cwd,
      workBrainDir: input.workBrainDir,
      extraReadAllowlist: input.extraReadAllowlist,
      runtimeId: this.id,
      sandboxTier: 'microvm',
    })

    // Ensure workspace / extra mounts never overlap blocked $HOME credential/private directories
    const candidateMounts = [
      cwd,
      ...(blocklist.workBrainDir ? [blocklist.workBrainDir] : []),
      ...(input.extraReadAllowlist ?? []).map(p => resolve(p)),
    ]

    for (const mountPath of candidateMounts) {
      if (containsPrivateBrain(mountPath)) {
        throw new RuntimeSandboxError('policy_violation', {
          runtimeId: this.id,
          tier: 'microvm',
          detail: `Refusing to mount private-brain path in microVM: ${mountPath}`,
        })
      }
      for (const blocked of blocklist.blockedDirs) {
        if (blocklist.workBrainDir && isInsideDir(mountPath, blocklist.workBrainDir)) {
          continue
        }
        if (isInsideDir(mountPath, blocked) || isInsideDir(blocked, mountPath)) {
          throw new RuntimeSandboxError('policy_violation', {
            runtimeId: this.id,
            tier: 'microvm',
            detail: `Mount path '${mountPath}' overlaps blocked sensitive directory '${blocked}'`,
          })
        }
      }
    }

    const nftRuleset = buildRakazoNftEgressRuleset({
      ...this.egressPolicy,
      runtimeId: this.id,
    })

    if (!input.skipCanary) {
      const probeRes = await this.probe({
        cwd,
        sandboxTier: 'microvm',
        workBrainDir: input.workBrainDir,
        homeDir,
        env: input.baseEnv,
        skipCanary: false,
      })
      if (!probeRes.available || !probeRes.canaryPassed) {
        const code = (probeRes.missingDependencies?.length ?? 0) > 0
          ? 'missing_dependency'
          : 'canary_failed'
        throw new RuntimeSandboxError(code, {
          runtimeId: this.id,
          tier: 'microvm',
          detail: probeRes.canaryDetail ?? 'MicroVM canary probe failed',
        })
      }
    }

    const tempDir = mkdtempSync(join(tmpdir(), 'aiu-microvm-'))
    const sessionHomeDir = input.isolatedHomeDir ? resolve(input.isolatedHomeDir) : join(tempDir, 'home')
    const sessionTmpDir = input.sessionTmpDir ? resolve(input.sessionTmpDir) : join(tempDir, 'tmp')
    mkdirSync(sessionHomeDir, { recursive: true, mode: 0o700 })
    mkdirSync(sessionTmpDir, { recursive: true, mode: 0o700 })
    const nftPolicyPath = join(tempDir, 'egress.nft')
    writeFileSync(nftPolicyPath, nftRuleset.rulesetText, { encoding: 'utf8', mode: 0o600 })

    const safeSessionSlug = input.sessionId.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 48)
    const containerName = `aiu-vm-${safeSessionSlug}`
    const workspaceMountMode =
      this.readOnlyWorkspace || input.workspacePermission === 'read_only' ? 'ro' : 'rw'
    const volumeArgs: string[] = [
      '--volume',
      `${cwd}:${cwd}:${workspaceMountMode}`,
      '--volume',
      `${nftPolicyPath}:/etc/aiu/egress.nft:ro`,
    ]
    const mounts = [cwd]

    if (blocklist.workBrainDir) {
      volumeArgs.push('--volume', `${blocklist.workBrainDir}:${blocklist.workBrainDir}:ro`)
      mounts.push(blocklist.workBrainDir)
    }
    for (const extraDir of input.extraReadAllowlist ?? []) {
      const resolvedExtra = resolve(extraDir)
      volumeArgs.push('--volume', `${resolvedExtra}:${resolvedExtra}:ro`)
      mounts.push(resolvedExtra)
    }

    const udsProxySocket = input.udsProxySocketPath ?? this.defaultUdsProxySocketPath
    const udsEnvArgs: string[] = []
    if (udsProxySocket) {
      const resolvedUds = resolve(udsProxySocket)
      if (containsPrivateBrain(resolvedUds)) {
        rmSync(tempDir, { recursive: true, force: true })
        throw new RuntimeSandboxError('policy_violation', {
          runtimeId: this.id,
          tier: 'microvm',
          detail: `Refusing private-brain UDS proxy socket: ${resolvedUds}`,
        })
      }
      for (const blocked of blocklist.blockedDirs) {
        if (isInsideDir(resolvedUds, blocked)) {
          rmSync(tempDir, { recursive: true, force: true })
          throw new RuntimeSandboxError('policy_violation', {
            runtimeId: this.id,
            tier: 'microvm',
            detail: `UDS proxy socket '${resolvedUds}' overlaps blocked directory '${blocked}'`,
          })
        }
      }
      volumeArgs.push('--volume', `${resolvedUds}:/run/aiu/egress.sock`)
      mounts.push(resolvedUds)
      udsEnvArgs.push('--env', 'AIU_EGRESS_PROXY_SOCKET=/run/aiu/egress.sock')
    }

    const spawnEnv = sanitizeChildEnv({
      baseEnv: input.baseEnv,
      envAllowlist: input.envAllowlist,
      isolatedHomeDir: sessionHomeDir,
      sessionTmpDir,
      udsProxySocketPath: udsProxySocket,
      extraEnv: {
        AIU_SANDBOX_TIER: 'microvm',
        AIU_NFT_EGRESS_POLICY: '/etc/aiu/egress.nft',
        AIU_MICROVM_ISOLATED: nftRuleset.isolated ? '1' : '0',
        ...(input.model ? { AIU_MODEL: input.model } : {}),
      },
      runtimeId: this.id,
      tier: 'microvm',
    })

    const targetCmd = input.command ?? this.defaultCommand
    const targetArgs = [...this.defaultArgs, ...(input.commandArgs ?? []), ...(input.extraArgs ?? [])]
    const cpus = input.cpus ?? this.defaultCpus
    const memoryMb = input.memoryMb ?? this.defaultMemoryMb

    const containerArgs: string[] = [
      'run',
      '--rm',
      '-i',
      '--network',
      'none',
      '--cpus',
      String(cpus),
      '--memory',
      `${memoryMb}m`,
      '--name',
      containerName,
      '--workdir',
      cwd,
      '--env',
      'AIU_NFT_EGRESS_POLICY=/etc/aiu/egress.nft',
      ...udsEnvArgs,
      ...volumeArgs,
      this.defaultImage,
      targetCmd,
      ...targetArgs,
    ]

    let child: ChildProcess
    try {
      child = this.spawnFn(containerBin, containerArgs, {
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
    const nativeSessionId = input.nativeSessionId ?? containerName

    const handle: RuntimeSessionHandle = {
      sessionId: input.sessionId,
      runId: input.runId,
      runtimeId: this.id,
      pid,
      pgid,
      nativeSessionId,
      sandboxTier: 'microvm',
      worktreePath: input.worktreePath,
    }

    const state: MicroVmSessionState = {
      handle,
      containerName,
      containerBinary: containerBin,
      child,
      queue: new AsyncEventQueue<RuntimeEvent>(),
      stdoutDecoder: new StringDecoder('utf8'),
      stderrDecoder: new StringDecoder('utf8'),
      outputBuf: '',
      tempDir,
      nftRuleset,
      mounts,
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
          message: `MicroVM container exited with code ${String(code)}`,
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
          message: `MicroVM session timed out after ${timeoutMs}ms`,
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
      throw new Error(`MicroVM session not active: ${handle.sessionId}`)
    }
    const stdin = state.child.stdin
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new Error('MicroVM child stdin is not writable')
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

    try {
      await this.probeRunner(state.containerBinary, ['stop', state.containerName], {
        cwd: tmpdir(),
        env: {},
        timeoutMs: 2_000,
      })
    } catch {
      // best-effort container stop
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
    try {
      await this.probeRunner(state.containerBinary, ['rm', '-f', state.containerName], {
        cwd: tmpdir(),
        env: {},
        timeoutMs: 2_000,
      })
    } catch {
      // best-effort cleanup
    }
    await terminateProcessGroup(state.handle.pid, state.handle.pgid, { graceMs: 200 })
    rmSync(state.tempDir, { recursive: true, force: true })
    state.queue.close()
  }
}
