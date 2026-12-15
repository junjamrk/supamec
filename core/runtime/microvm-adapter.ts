import { readMecEnv } from '../bootstrap/legacy-compat.ts'
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import net, { type Server as NetServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import {
  AsyncEventQueue, normalizeWorkspacePermission, terminateProcessGroup, type RuntimeAdapter, type RuntimeCapabilities,
  type RuntimeEvent, type RuntimeProbeInput, type RuntimeProbeResult, type RuntimeSessionHandle,
  type RuntimeStartInput, type RuntimeSteerInput, type SandboxTier,
} from './adapter.ts'
import type { EgressBroker } from '../security/egress-broker.ts'
import type { NftEgressPolicyOptions } from './nft-rules.ts'
import {
  assertSensitivityAllowed, buildHomeReadBlocklist, defaultBinaryResolver, defaultSandboxCommandRunner,
  sanitizeChildEnv, validateNegativeCanaryResult, type SandboxBinaryResolver, type SandboxCommandRunner,
} from './sandbox.ts'
import { RuntimeSandboxError, type RuntimeSandboxErrorCode } from './sandbox-error.ts'

export type MicroVmSpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

export interface AppleContainerCliTransport {
  version(opts: { cwd: string; env: Record<string, string>; timeoutMs?: number }): Promise<{ exitCode: number | null; stdout: string; stderr: string }>
  runCheck?(opts: { args: readonly string[]; cwd: string; env: Record<string, string>; timeoutMs?: number }): Promise<{ exitCode: number | null; stdout: string; stderr: string }>
  spawnRun(opts: { args: readonly string[]; cwd: string; env: Record<string, string> }): ChildProcess
  stop?(opts: { containerName: string; timeoutMs?: number }): Promise<void>
  remove?(opts: { containerName: string; timeoutMs?: number }): Promise<void>
}

export interface MicroVmRuntimeAdapterOptions {
  id?: string; containerCommand?: string; containerTransport?: AppleContainerCliTransport
  defaultImage?: string; defaultCommand?: string; defaultArgs?: readonly string[]
  defaultCpus?: number; defaultMemoryMb?: number; defaultUdsProxySocketPath?: string
  egressBroker?: EgressBroker; egressPolicy?: NftEgressPolicyOptions; readOnlyWorkspace?: boolean
  spawnFn?: MicroVmSpawnFn; binaryResolver?: SandboxBinaryResolver; probeRunner?: SandboxCommandRunner
}

export interface SandboxFallbackInput {
  runtimeId: string; preferredTier?: SandboxTier; readOnly?: boolean; env?: NodeJS.ProcessEnv; binaryResolver?: SandboxBinaryResolver
}
export interface SandboxFallbackResolution {
  tier: SandboxTier; degraded: boolean; reason?: string; available: boolean; missingDependencies: string[]
}

function canonicalOrResolve(targetPath: string): string {
  const abs = resolve(targetPath)
  try { return realpathSync(abs) } catch { return abs }
}
function isInsideDir(candidatePath: string, parentDir: string): boolean {
  const cand = canonicalOrResolve(candidatePath); const parent = canonicalOrResolve(parentDir)
  return cand === parent || cand.startsWith(`${parent}/`)
}
function containsPrivateBrain(targetPath: string): boolean { return /(?:^|[/\\])private-brain(?:[/\\]|$)/i.test(targetPath) }

export function resolvePreferredSandboxFallback(input: SandboxFallbackInput): SandboxFallbackResolution {
  const resolver = input.binaryResolver ?? defaultBinaryResolver
  const env = input.env ?? process.env
  const runtimeLower = input.runtimeId.trim().toLowerCase()
  const preferred = input.preferredTier ?? 'microvm'
  const containerBin = resolver('container', env)
  if (preferred === 'microvm' && containerBin) {
    return { tier: 'microvm', degraded: false, available: true, missingDependencies: [] }
  }
  const degraded = preferred === 'microvm' && !containerBin
  const reason = degraded ? 'Apple container CLI is not installed; degrading to tiered host sandbox' : undefined
  if (runtimeLower === 'pty' || runtimeLower === 'opencode') {
    const srtBin = resolver('srt', env)
    return { tier: 'srt', degraded, reason, available: Boolean(srtBin), missingDependencies: srtBin ? [] : ['srt'] }
  }
  const seatbeltBin = resolver('/usr/bin/sandbox-exec', env) ?? resolver('sandbox-exec', env)
  return {
    tier: input.readOnly ? 'seatbelt_ro' : 'seatbelt_rw',
    degraded, reason, available: Boolean(seatbeltBin), missingDependencies: seatbeltBin ? [] : ['sandbox-exec'],
  }
}

interface VsockEgressBridge { port: number; vsockPort: number; close(): Promise<void> }

async function startVsockEgressBridge(opts: {
  egressBroker?: EgressBroker; loopbackProxyPort?: number; udsProxySocketPath?: string; vsockPort?: number
}): Promise<VsockEgressBridge> {
  const vsockPort = opts.vsockPort ?? 10808
  const sockets = new Set<net.Socket>()
  const bridgeServer: NetServer = net.createServer((guestConn) => {
    sockets.add(guestConn)
    guestConn.on('close', () => sockets.delete(guestConn))
    const upstream: net.Socket | NodeJS.ReadWriteStream | null = opts.egressBroker
      ? opts.egressBroker.createInProcessSocket()
      : opts.loopbackProxyPort !== undefined
        ? net.connect({ host: '127.0.0.1', port: opts.loopbackProxyPort })
        : opts.udsProxySocketPath ? net.connect(opts.udsProxySocketPath) : null
    if (!upstream) { guestConn.destroy(); return }
    guestConn.pipe(upstream as NodeJS.WritableStream)
    upstream.pipe(guestConn)
    const cleanup = () => {
      if (!guestConn.destroyed) guestConn.destroy()
      if ('destroy' in upstream && typeof upstream.destroy === 'function') upstream.destroy()
    }
    guestConn.on('error', cleanup)
    guestConn.on('close', cleanup)
    if (upstream instanceof EventEmitter) { upstream.on('error', cleanup); upstream.on('close', cleanup) }
  })
  await new Promise<void>((res, rej) => {
    bridgeServer.once('error', rej)
    bridgeServer.listen(0, '127.0.0.1', () => { bridgeServer.off('error', rej); res() })
  })
  const addr = bridgeServer.address()
  return {
    port: typeof addr === 'object' && addr ? addr.port : 0,
    vsockPort,
    async close() {
      for (const s of sockets) { try { s.destroy() } catch { /* ignore */ } }
      sockets.clear()
      await new Promise<void>((res) => { bridgeServer.close(() => res()) })
    },
  }
}

interface MicroVmSessionState {
  handle: RuntimeSessionHandle; queue: AsyncEventQueue<RuntimeEvent>
  stdoutDecoder: StringDecoder; stderrDecoder: StringDecoder; outputBuf: string
  tempDir: string; timeoutTimer?: NodeJS.Timeout; vsockBridge?: VsockEgressBridge
  containerName: string; transport: AppleContainerCliTransport; child: ChildProcess
  aborted: boolean; disposed: boolean; exitedEmitted: boolean
}

export class MicroVmRuntimeAdapter implements RuntimeAdapter {
  readonly id: string
  private readonly containerCommand: string; private readonly injectedTransport: AppleContainerCliTransport | undefined
  private readonly defaultImage: string; private readonly defaultCommand: string; private readonly defaultArgs: readonly string[]
  private readonly defaultCpus: number; private readonly defaultMemoryMb: number
  private readonly defaultUdsProxySocketPath: string | undefined; private readonly egressBroker: EgressBroker | undefined
  private readonly readOnlyWorkspace: boolean; private readonly spawnFn: MicroVmSpawnFn
  private readonly binaryResolver: SandboxBinaryResolver; private readonly probeRunner: SandboxCommandRunner
  private readonly sessions = new Map<string, MicroVmSessionState>()
  private readonly verifiedCanaryKeys = new Map<string, number>()

  constructor(opts: MicroVmRuntimeAdapterOptions = {}) {
    this.id = opts.id ?? 'microvm'; this.containerCommand = opts.containerCommand ?? 'container'
    this.injectedTransport = opts.containerTransport
    this.defaultImage = opts.defaultImage ?? 'ghcr.io/apple/container-agent:latest'
    this.defaultCommand = opts.defaultCommand ?? '/bin/sh'; this.defaultArgs = opts.defaultArgs ?? []
    this.defaultCpus = opts.defaultCpus ?? 2; this.defaultMemoryMb = opts.defaultMemoryMb ?? 2048
    this.defaultUdsProxySocketPath = opts.defaultUdsProxySocketPath; this.egressBroker = opts.egressBroker
    this.readOnlyWorkspace = opts.readOnlyWorkspace ?? false
    this.spawnFn = opts.spawnFn ?? ((cmd, args, options) => spawn(cmd, args, options))
    this.binaryResolver = opts.binaryResolver ?? defaultBinaryResolver
    this.probeRunner = opts.probeRunner ?? defaultSandboxCommandRunner
  }

  capabilities(): RuntimeCapabilities {
    return {
      supportsHotModelSwitch: false, supportsPendingOnIdleModelSwitch: false, supportsNativeFork: false,
      supportsLiveSteer: true, supportsSteer: true, supportsAskMode: true, supportsTokenUsage: false,
      supportedWorkspacePermissions: ['read_only', 'accept_edits', 'auto_review', 'ask'],
      defaultSandboxTier: 'microvm', supportedSandboxTiers: ['microvm'], supportsStreaming: true,
    }
  }

  private resolveTransport(env: NodeJS.ProcessEnv): AppleContainerCliTransport | null {
    if (this.injectedTransport) return this.injectedTransport
    const bin = this.binaryResolver(this.containerCommand, env)
    if (!bin) return null
    return {
      version: ({ cwd, env: runEnv, timeoutMs }) => this.probeRunner(bin, ['--version'], { cwd, env: runEnv, timeoutMs }),
      runCheck: ({ args, cwd, env: runEnv, timeoutMs }) => this.probeRunner(bin, args, { cwd, env: runEnv, timeoutMs }),
      spawnRun: ({ args, cwd, env: runEnv }) => this.spawnFn(bin, args, { cwd, env: runEnv, detached: true, stdio: ['pipe', 'pipe', 'pipe'] }),
      stop: async ({ containerName, timeoutMs }) => { await this.probeRunner(bin, ['stop', containerName], { cwd: tmpdir(), env: {}, timeoutMs }) },
      remove: async ({ containerName, timeoutMs }) => { await this.probeRunner(bin, ['rm', '-f', containerName], { cwd: tmpdir(), env: {}, timeoutMs }) },
    }
  }

  private canaryCacheKey(cwd: string, workBrainDir?: string, homeDir?: string): string {
    return `${resolve(cwd)}|${workBrainDir ?? ''}|${homeDir ?? ''}`
  }

  async probe(input: RuntimeProbeInput = {}): Promise<RuntimeProbeResult> {
    const env = input.env ?? process.env
    const cwd = resolve(input.cwd ?? tmpdir())
    const transport = this.resolveTransport(env)
    if (!transport) {
      return { available: false, missingDependencies: ['container'], canaryPassed: false, canaryDetail: 'Apple container CLI is not installed; fail-closed for microvm', supportedTiers: [] }
    }
    const cleanEnv = sanitizeChildEnv({ baseEnv: env, runtimeId: this.id, tier: 'microvm' })
    const versionRes = await transport.version({ cwd, env: cleanEnv, timeoutMs: 15_000 })
    if (versionRes.exitCode !== 0) {
      return { available: false, missingDependencies: ['container'], canaryPassed: false, canaryDetail: versionRes.stderr.trim() || `container --version exited with ${String(versionRes.exitCode)}`, supportedTiers: [] }
    }
    const version = versionRes.stdout.trim() || undefined
    if (input.skipCanary || !transport.runCheck) {
      this.verifiedCanaryKeys.set(this.canaryCacheKey(cwd, input.workBrainDir, input.homeDir), Date.now())
      return { available: true, ...(version ? { version } : {}), missingDependencies: [], canaryPassed: true, canaryDetail: input.skipCanary ? 'Canary skipped by caller' : 'Apple container CLI version check passed', supportedTiers: ['microvm'] }
    }
    const tempRoot = canonicalOrResolve(mkdtempSync(join(tmpdir(), 'aiu-microvm-canary-')))
    const canaryPath = join(tempRoot, 'canary.txt')
    let posDir: string
    try { posDir = canonicalOrResolve(mkdtempSync(join(cwd, '.aiu-microvm-pos-'))) } catch { posDir = canonicalOrResolve(mkdtempSync(join(tmpdir(), 'aiu-microvm-allow-'))) }
    const allowedPath = join(posDir, 'allowed.txt')
    const allowedSecret = `MEC_MICROVM_ALLOWED_${Date.now()}`
    try {
      writeFileSync(canaryPath, 'MEC_MICROVM_CANARY', { encoding: 'utf8', mode: 0o600 })
      writeFileSync(allowedPath, allowedSecret, { encoding: 'utf8', mode: 0o600 })
      const negRes = await transport.runCheck({ args: ['run', '--rm', '--network', 'none', this.defaultImage, '/bin/cat', canaryPath], cwd, env: cleanEnv, timeoutMs: 8_000 })
      const negCheck = validateNegativeCanaryResult(negRes, 'MEC_MICROVM_CANARY', 'MicroVM negative control', /(?:No such file or directory|canary blocked)/i)
      if (!negCheck.ok) return { available: false, ...(version ? { version } : {}), missingDependencies: [], canaryPassed: false, canaryDetail: negCheck.detail, supportedTiers: [] }
      const posRes = await transport.runCheck({ args: ['run', '--rm', '--network', 'none', '--volume', `${posDir}:${posDir}:ro`, this.defaultImage, '/bin/cat', allowedPath], cwd, env: cleanEnv, timeoutMs: 8_000 })
      if (posRes.exitCode !== 0 || !posRes.stdout.includes(allowedSecret)) {
        return { available: false, ...(version ? { version } : {}), missingDependencies: [], canaryPassed: false, canaryDetail: `MicroVM positive control failed: exitCode=${String(posRes.exitCode)}`, supportedTiers: [] }
      }
      this.verifiedCanaryKeys.set(this.canaryCacheKey(cwd, input.workBrainDir, input.homeDir), Date.now())
      return { available: true, ...(version ? { version } : {}), missingDependencies: [], canaryPassed: true, canaryDetail: 'Deterministic microVM dual-control isolation canary passed without LLM', supportedTiers: ['microvm'] }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true }); rmSync(posDir, { recursive: true, force: true })
    }
  }

  async start(input: RuntimeStartInput): Promise<RuntimeSessionHandle> {
    if (input.sandboxTier !== 'microvm') {
      throw new RuntimeSandboxError('policy_violation', { runtimeId: this.id, tier: input.sandboxTier, detail: `MicroVmRuntimeAdapter requires sandboxTier 'microvm' (received '${input.sandboxTier}')` })
    }
    assertSensitivityAllowed(this.id, 'microvm', input.maxSensitivity)
    const env = input.baseEnv ?? process.env
    const cwd = resolve(input.worktreePath ?? input.cwd)
    const homeDir = resolve(input.homeDir ?? homedir())
    const transport = this.resolveTransport(env)
    if (!transport) {
      throw new RuntimeSandboxError('microvm_unavailable' as RuntimeSandboxErrorCode, { runtimeId: this.id, tier: 'microvm', detail: 'Apple container CLI is not installed (fail-closed for direct microvm start)' })
    }
    if (containsPrivateBrain(cwd)) throw new RuntimeSandboxError('policy_violation', { runtimeId: this.id, tier: 'microvm', detail: `Refusing private-brain workspace: ${cwd}` })
    const blocklist = buildHomeReadBlocklist({ homeDir, cwd, workBrainDir: input.workBrainDir, extraReadAllowlist: input.extraReadAllowlist, runtimeId: this.id, sandboxTier: 'microvm' })
    for (const mountPath of [cwd, ...(blocklist.workBrainDir ? [blocklist.workBrainDir] : []), ...(input.extraReadAllowlist ?? []).map((p) => resolve(p))]) {
      if (containsPrivateBrain(mountPath)) throw new RuntimeSandboxError('policy_violation', { runtimeId: this.id, tier: 'microvm', detail: `Refusing private-brain mount: ${mountPath}` })
      for (const blocked of blocklist.blockedDirs) {
        if (blocklist.workBrainDir && isInsideDir(mountPath, blocklist.workBrainDir)) continue
        if (isInsideDir(mountPath, blocked) || isInsideDir(blocked, mountPath)) throw new RuntimeSandboxError('policy_violation', { runtimeId: this.id, tier: 'microvm', detail: `Mount '${mountPath}' overlaps blocked dir '${blocked}'` })
      }
    }
    const recentCanaryAt = this.verifiedCanaryKeys.get(this.canaryCacheKey(cwd, input.workBrainDir, homeDir))
    if (!input.skipCanary && !(recentCanaryAt !== undefined && Date.now() - recentCanaryAt < 30_000)) {
      const probeRes = await this.probe({ cwd, sandboxTier: 'microvm', workBrainDir: input.workBrainDir, homeDir, env, skipCanary: false })
      if (!probeRes.available || !probeRes.canaryPassed) {
        throw new RuntimeSandboxError((probeRes.missingDependencies?.length ?? 0) > 0 ? ('microvm_unavailable' as RuntimeSandboxErrorCode) : 'canary_failed', { runtimeId: this.id, tier: 'microvm', detail: probeRes.canaryDetail ?? 'MicroVM canary failed' })
      }
    }

    const tempDir = mkdtempSync(join(tmpdir(), 'aiu-microvm-'))
    const sessionHomeDir = input.isolatedHomeDir ? resolve(input.isolatedHomeDir) : join(tempDir, 'home')
    const sessionTmpDir = input.sessionTmpDir ? resolve(input.sessionTmpDir) : join(tempDir, 'tmp')
    mkdirSync(sessionHomeDir, { recursive: true, mode: 0o700 }); mkdirSync(sessionTmpDir, { recursive: true, mode: 0o700 })

    let caCertHostPath: string | undefined; let caCertGuestPath: string | undefined
    if (this.egressBroker) { caCertHostPath = this.egressBroker.writeCaCertFile(tempDir); caCertGuestPath = '/etc/aiu/egress-ca.pem' }
    else if (input.caCertPath) {
      const resolvedCa = resolve(input.caCertPath)
      if (containsPrivateBrain(resolvedCa)) { rmSync(tempDir, { recursive: true, force: true }); throw new RuntimeSandboxError('policy_violation', { runtimeId: this.id, tier: 'microvm', detail: `Refusing private-brain caCertPath: ${resolvedCa}` }) }
      caCertHostPath = resolvedCa; caCertGuestPath = '/etc/aiu/egress-ca.pem'
    }
    const udsProxySocket = input.udsProxySocketPath ?? this.defaultUdsProxySocketPath
    if (udsProxySocket) {
      const resolvedUds = resolve(udsProxySocket)
      if (containsPrivateBrain(resolvedUds) || blocklist.blockedDirs.some((b) => isInsideDir(resolvedUds, b))) {
        rmSync(tempDir, { recursive: true, force: true }); throw new RuntimeSandboxError('policy_violation', { runtimeId: this.id, tier: 'microvm', detail: `Invalid UDS proxy socket: ${resolvedUds}` })
      }
    }
    const effectiveLoopbackPort = input.loopbackProxyPort ?? this.egressBroker?.loopbackPort ?? undefined
    const vsockBridge = (this.egressBroker || udsProxySocket || effectiveLoopbackPort !== undefined)
      ? await startVsockEgressBridge({ egressBroker: this.egressBroker, loopbackProxyPort: effectiveLoopbackPort, udsProxySocketPath: udsProxySocket }) : undefined
    const workspaceReadOnly = this.readOnlyWorkspace || normalizeWorkspacePermission(input.workspacePermission) === 'read_only'
    const containerName = `aiu-vm-${input.sessionId.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 48)}`
    const volumeArgs = ['--volume', `${cwd}:${cwd}:${workspaceReadOnly ? 'ro' : 'rw'}`]
    if (blocklist.workBrainDir) volumeArgs.push('--volume', `${blocklist.workBrainDir}:${blocklist.workBrainDir}:ro`)
    for (const extraDir of input.extraReadAllowlist ?? []) volumeArgs.push('--volume', `${resolve(extraDir)}:${resolve(extraDir)}:ro`)
    if (caCertHostPath && caCertGuestPath) volumeArgs.push('--volume', `${caCertHostPath}:${caCertGuestPath}:ro`)

    const sessionToken = input.egressSessionToken ?? readMecEnv(input.envAllowlist, 'MEC_SESSION_TOKEN') ?? readMecEnv(input.envAllowlist, 'MEC_MCP_SESSION_TOKEN')
    const guestProxyUrl = vsockBridge ? `http://${sessionToken ? `mec:${encodeURIComponent(sessionToken)}@` : ''}127.0.0.1:${vsockBridge.vsockPort}` : undefined
    const vsockArgs: string[] = []
    if (vsockBridge && guestProxyUrl) {
      vsockArgs.push('--vsock', `127.0.0.1:${vsockBridge.port}:${vsockBridge.vsockPort}`, '--env', `MEC_EGRESS_VSOCK_PORT=${vsockBridge.vsockPort}`, '--env', `MEC_EGRESS_PROXY_PORT=${vsockBridge.vsockPort}`, '--env', `HTTP_PROXY=${guestProxyUrl}`, '--env', `HTTPS_PROXY=${guestProxyUrl}`, '--env', `http_proxy=${guestProxyUrl}`, '--env', `https_proxy=${guestProxyUrl}`)
    }
    if (caCertGuestPath) vsockArgs.push('--env', `SSL_CERT_FILE=${caCertGuestPath}`, '--env', `NODE_EXTRA_CA_CERTS=${caCertGuestPath}`, '--env', `GIT_SSL_CAINFO=${caCertGuestPath}`)

    const spawnEnv = sanitizeChildEnv({
      baseEnv: input.baseEnv, envAllowlist: input.envAllowlist, isolatedHomeDir: sessionHomeDir, sessionTmpDir, runtimeId: this.id, tier: 'microvm',
      extraEnv: {
        MEC_SANDBOX_TIER: 'microvm', MEC_MICROVM_PROVIDER: 'apple_container',
        ...(caCertGuestPath ? { SSL_CERT_FILE: caCertGuestPath, NODE_EXTRA_CA_CERTS: caCertGuestPath, GIT_SSL_CAINFO: caCertGuestPath } : {}),
        ...(guestProxyUrl && vsockBridge ? { HTTP_PROXY: guestProxyUrl, HTTPS_PROXY: guestProxyUrl, http_proxy: guestProxyUrl, https_proxy: guestProxyUrl, MEC_EGRESS_PROXY_PORT: String(vsockBridge.vsockPort) } : {}),
        ...(input.model ? { MEC_MODEL: input.model } : {}),
      },
    })
    const containerArgs = [
      'run', '--rm', '-i', '--network', 'none', '--cpus', String(input.cpus ?? this.defaultCpus), '--memory', `${input.memoryMb ?? this.defaultMemoryMb}m`,
      '--name', containerName, '--workdir', cwd, ...vsockArgs, ...volumeArgs, this.defaultImage,
      input.command ?? this.defaultCommand, ...this.defaultArgs, ...(input.args ?? []), ...(input.commandArgs ?? []), ...(input.extraArgs ?? []),
    ]
    let child: ChildProcess
    try { child = transport.spawnRun({ args: containerArgs, cwd, env: spawnEnv }) } catch (err) {
      if (vsockBridge) await vsockBridge.close(); rmSync(tempDir, { recursive: true, force: true }); throw err
    }

    const nativeSessionId = input.nativeSessionId ?? containerName
    const handle: RuntimeSessionHandle = {
      sessionId: input.sessionId, runId: input.runId, runtimeId: this.id, pid: child.pid, pgid: child.pid, nativeSessionId,
      sandboxTier: 'microvm', desiredSandboxTier: 'microvm', appliedSandboxTier: 'microvm', desiredModel: input.model, appliedModel: input.model,
      appliedEvidence: vsockBridge ? 'apple_container_virtio_vsock' : 'apple_container_network_none', worktreePath: input.worktreePath,
    }
    const state: MicroVmSessionState = {
      handle, containerName, transport, child, queue: new AsyncEventQueue<RuntimeEvent>(),
      stdoutDecoder: new StringDecoder('utf8'), stderrDecoder: new StringDecoder('utf8'),
      outputBuf: '', tempDir, vsockBridge, aborted: false, disposed: false, exitedEmitted: false,
    }
    this.sessions.set(input.sessionId, state)

    child.stdin?.on('error', () => {})
    const pushOutput = (text: string, record: boolean) => {
      if (!text) return; if (record) state.outputBuf += text
      state.queue.push({ type: 'delta', sessionId: handle.sessionId, runId: handle.runId, runtimeId: this.id, ts: new Date().toISOString(), text, channel: 'output' })
    }
    child.stdout?.on('data', (c: Buffer | string) => pushOutput(typeof c === 'string' ? c : state.stdoutDecoder.write(c), true))
    child.stderr?.on('data', (c: Buffer | string) => pushOutput(typeof c === 'string' ? c : state.stderrDecoder.write(c), false))
    child.on('error', (err) => state.queue.push({ type: 'error', sessionId: handle.sessionId, runId: handle.runId, runtimeId: this.id, ts: new Date().toISOString(), code: 'spawn_error', message: err.message, fatal: true }))
    child.on('close', (code, signal) => {
      if (state.timeoutTimer) { clearTimeout(state.timeoutTimer); state.timeoutTimer = undefined }
      if (state.vsockBridge) { const b = state.vsockBridge; state.vsockBridge = undefined; void b.close() }
      rmSync(state.tempDir, { recursive: true, force: true })
      if (!state.aborted && !state.disposed && code === 0) state.queue.push({ type: 'completed', sessionId: handle.sessionId, runId: handle.runId, runtimeId: this.id, ts: new Date().toISOString(), text: state.outputBuf || undefined, nativeSessionId: handle.nativeSessionId })
      else if (!state.aborted && !state.disposed && code !== 0) state.queue.push({ type: 'error', sessionId: handle.sessionId, runId: handle.runId, runtimeId: this.id, ts: new Date().toISOString(), code: 'nonzero_exit', message: `MicroVM container exited with code ${String(code)}`, fatal: false })
      if (!state.exitedEmitted) { state.exitedEmitted = true; state.queue.push({ type: 'exited', sessionId: handle.sessionId, runId: handle.runId, runtimeId: this.id, ts: new Date().toISOString(), exitCode: code, signal }) }
      state.queue.close()
    })
    state.queue.push({ type: 'started', sessionId: handle.sessionId, runId: handle.runId, runtimeId: this.id, ts: new Date().toISOString(), pid: child.pid, pgid: child.pid, nativeSessionId })

    if (input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0) {
      const timeoutMs = input.timeoutMs
      state.timeoutTimer = setTimeout(() => {
        if (state.aborted || state.disposed) return
        state.queue.push({ type: 'error', sessionId: handle.sessionId, runId: handle.runId, runtimeId: this.id, ts: new Date().toISOString(), code: 'timeout', message: `MicroVM session timed out after ${timeoutMs}ms`, fatal: true })
        void this.abort(handle, `timeout:${timeoutMs}ms`)
      }, timeoutMs)
      state.timeoutTimer.unref?.()
    }
    if (input.prompt && child.stdin && !child.stdin.destroyed && child.stdin.writable) child.stdin.write(`${input.prompt}\n`)
    return handle
  }

  async steer(handle: RuntimeSessionHandle, input: RuntimeSteerInput): Promise<void> {
    const state = this.sessions.get(handle.sessionId)
    if (!state || state.disposed) throw new Error(`MicroVM session not active: ${handle.sessionId}`)
    const prefix = input.action === 'conclude_now' ? '[CONCLUDE NOW] ' : input.action === 'rethink' ? '[RETHINK] ' : ''
    const stdin = state.child.stdin
    if (!stdin || stdin.destroyed || !stdin.writable) throw new Error('MicroVM child stdin is not writable')
    stdin.write(`${prefix}${input.message}\n`)
    state.queue.push({ type: 'steered', sessionId: handle.sessionId, runId: handle.runId, runtimeId: this.id, ts: new Date().toISOString(), message: input.message })
  }

  events(handle: RuntimeSessionHandle): AsyncIterable<RuntimeEvent> {
    const state = this.sessions.get(handle.sessionId)
    if (!state) { const empty = new AsyncEventQueue<RuntimeEvent>(1); empty.close(); return empty }
    return state.queue
  }

  async abort(handle: RuntimeSessionHandle, reason = 'aborted'): Promise<void> {
    const state = this.sessions.get(handle.sessionId)
    if (!state || state.aborted || state.disposed) return
    state.aborted = true
    if (state.timeoutTimer) { clearTimeout(state.timeoutTimer); state.timeoutTimer = undefined }
    state.queue.push({ type: 'aborted', sessionId: handle.sessionId, runId: handle.runId, runtimeId: this.id, ts: new Date().toISOString(), reason })
    try { state.child.stdin?.end() } catch { /* ignore */ }
    if (state.transport.stop) { try { await state.transport.stop({ containerName: state.containerName, timeoutMs: 2_000 }) } catch { /* best-effort */ } }
    await terminateProcessGroup(state.handle.pid, state.handle.pgid, { graceMs: 150 })
  }

  async dispose(handle: RuntimeSessionHandle): Promise<void> {
    const state = this.sessions.get(handle.sessionId)
    if (!state) return
    state.disposed = true
    if (state.timeoutTimer) { clearTimeout(state.timeoutTimer); state.timeoutTimer = undefined }
    this.sessions.delete(handle.sessionId)
    if (state.vsockBridge) { const b = state.vsockBridge; state.vsockBridge = undefined; try { await b.close() } catch { /* ignore */ } }
    try { state.child.stdin?.end() } catch { /* ignore */ }
    if (state.transport.remove) { try { await state.transport.remove({ containerName: state.containerName, timeoutMs: 2_000 }) } catch { /* best-effort */ } }
    await terminateProcessGroup(state.handle.pid, state.handle.pgid, { graceMs: 150 })
    rmSync(state.tempDir, { recursive: true, force: true })
    state.queue.close()
  }
}
