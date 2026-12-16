import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import net, { type Server as NetServer } from 'node:net'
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
import type { EgressBroker } from '../security/egress-broker.ts'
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
import type { NftEgressPolicyOptions } from './nft-rules.ts'

export type MicroVmSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export interface GondolinVfsMount {
  guestPath: string
  hostPath: string
  readOnly: boolean
}

export interface GondolinHttpHookRequest {
  url: string
  method: string
  headers: Record<string, string | string[]>
  body?: Buffer | string
}

export interface GondolinHttpHookResponse {
  statusCode: number
  headers: Record<string, string | string[]>
  body: Buffer | string
}

export interface GondolinHttpHooks {
  onRequest?: (req: GondolinHttpHookRequest) => Promise<GondolinHttpHookRequest>
  onResponse?: (res: GondolinHttpHookResponse, req: GondolinHttpHookRequest) => Promise<GondolinHttpHookResponse>
  isAllowed?: (url: string) => Promise<boolean>
}

export interface GondolinVmCreateOptions {
  sessionId: string
  runId: string
  cwd: string
  vfsMounts: readonly GondolinVfsMount[]
  httpHooks: GondolinHttpHooks
  env: Record<string, string>
  cpus: number
  memoryMb: number
  command: string
  args: readonly string[]
}

export interface GondolinVmExecHandle {
  pid?: number
  writeStdin(data: string): void
  endStdin(): void
  onStdout(cb: (chunk: Buffer | string) => void): void
  onStderr(cb: (chunk: Buffer | string) => void): void
  onExit(cb: (code: number | null, signal: NodeJS.Signals | null) => void): void
  onError(cb: (err: Error) => void): void
  kill(signal?: NodeJS.Signals): void
}

export interface GondolinVmHandle {
  id: string
  exec(
    command: string,
    args: readonly string[],
    opts?: { cwd?: string; env?: Record<string, string> },
  ): GondolinVmExecHandle
  readFile?(guestPath: string): Promise<string>
  close(): Promise<void>
}

export type GondolinVmFactory = (opts: GondolinVmCreateOptions) => Promise<GondolinVmHandle>

export interface GondolinModule {
  VM?: {
    create(opts: Record<string, unknown>): Promise<GondolinVmHandle>
  }
  createVm?: GondolinVmFactory
}

export type GondolinLoader = () => Promise<GondolinModule | null>

export interface MicroVmRuntimeAdapterOptions {
  id?: string
  provider?: 'auto' | 'gondolin' | 'apple_container'
  containerCommand?: string
  defaultImage?: string
  defaultCommand?: string
  defaultArgs?: readonly string[]
  defaultCpus?: number
  defaultMemoryMb?: number
  defaultUdsProxySocketPath?: string
  egressBroker?: EgressBroker
  egressPolicy?: NftEgressPolicyOptions
  readOnlyWorkspace?: boolean
  gondolinLoader?: GondolinLoader
  gondolinVmFactory?: GondolinVmFactory
  spawnFn?: MicroVmSpawnFn
  binaryResolver?: SandboxBinaryResolver
  probeRunner?: SandboxCommandRunner
}

export interface SandboxFallbackInput {
  runtimeId: string
  preferredTier?: SandboxTier
  readOnly?: boolean
  hasGondolin?: boolean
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

async function defaultGondolinLoader(): Promise<GondolinModule | null> {
  try {
    const pkgName = '@earendil-works/gondolin'
    const mod = await import(/* @vite-ignore */ pkgName) as unknown as GondolinModule
    return mod ?? null
  } catch {
    return null
  }
}

/**
 * Resolves the effective sandbox tier for a runtime, degrading gracefully from
 * `microvm` (Gondolin or optional `apple/container` CLI) to tiered host sandboxing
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
  if (preferred === 'microvm' && (input.hasGondolin === true || containerBin)) {
    return {
      tier: 'microvm',
      degraded: false,
      available: true,
      missingDependencies: [],
    }
  }

  const degraded = preferred === 'microvm' && !containerBin && input.hasGondolin !== true
  const reason = degraded
    ? 'Neither @earendil-works/gondolin nor Apple container CLI is installed; degrading to tiered host sandbox'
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

interface VsockEgressBridge {
  port: number
  vsockPort: number
  close(): Promise<void>
}

async function startVsockEgressBridge(opts: {
  egressBroker?: EgressBroker
  udsProxySocketPath?: string
  vsockPort?: number
}): Promise<VsockEgressBridge> {
  const vsockPort = opts.vsockPort ?? 10808
  const sockets = new Set<net.Socket>()
  const bridgeServer: NetServer = net.createServer((guestConn) => {
    sockets.add(guestConn)
    guestConn.on('close', () => sockets.delete(guestConn))

    let upstream: net.Socket | NodeJS.ReadWriteStream
    if (opts.egressBroker) {
      upstream = opts.egressBroker.createInProcessSocket()
    } else if (opts.udsProxySocketPath) {
      upstream = net.connect(opts.udsProxySocketPath)
    } else {
      guestConn.destroy()
      return
    }

    guestConn.pipe(upstream as NodeJS.WritableStream)
    upstream.pipe(guestConn)

    const cleanup = () => {
      if (!guestConn.destroyed) guestConn.destroy()
      if ('destroy' in upstream && typeof upstream.destroy === 'function') {
        upstream.destroy()
      }
    }
    guestConn.on('error', cleanup)
    if (upstream instanceof EventEmitter) {
      upstream.on('error', cleanup)
      upstream.on('close', cleanup)
    }
    guestConn.on('close', cleanup)
  })

  await new Promise<void>((resolvePromise, rejectPromise) => {
    bridgeServer.once('error', rejectPromise)
    bridgeServer.listen(0, '127.0.0.1', () => {
      bridgeServer.off('error', rejectPromise)
      resolvePromise()
    })
  })

  const addr = bridgeServer.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0

  return {
    port,
    vsockPort,
    async close() {
      for (const s of sockets) {
        try {
          s.destroy()
        } catch {
          // ignore
        }
      }
      sockets.clear()
      await new Promise<void>((resolvePromise) => {
        bridgeServer.close(() => resolvePromise())
      })
    },
  }
}

interface MicroVmSessionState {
  provider: 'gondolin' | 'apple_container'
  handle: RuntimeSessionHandle
  queue: AsyncEventQueue<RuntimeEvent>
  stdoutDecoder: StringDecoder
  stderrDecoder: StringDecoder
  outputBuf: string
  tempDir: string
  mounts: GondolinVfsMount[]
  timeoutTimer?: NodeJS.Timeout
  vsockBridge?: VsockEgressBridge
  // Gondolin provider state
  vm?: GondolinVmHandle
  vmExec?: GondolinVmExecHandle
  // Apple container provider state
  containerName?: string
  containerBinary?: string
  child?: ChildProcess
  aborted: boolean
  disposed: boolean
  exitedEmitted: boolean
}

export class MicroVmRuntimeAdapter implements RuntimeAdapter {
  readonly id: string
  private readonly providerPreference: 'auto' | 'gondolin' | 'apple_container'
  private readonly containerCommand: string
  private readonly defaultImage: string
  private readonly defaultCommand: string
  private readonly defaultArgs: readonly string[]
  private readonly defaultCpus: number
  private readonly defaultMemoryMb: number
  private readonly defaultUdsProxySocketPath: string | undefined
  private readonly egressBroker: EgressBroker | undefined
  private readonly egressPolicy: NftEgressPolicyOptions
  private readonly readOnlyWorkspace: boolean
  private readonly gondolinLoader: GondolinLoader
  private readonly gondolinVmFactory: GondolinVmFactory | undefined
  private readonly spawnFn: MicroVmSpawnFn
  private readonly binaryResolver: SandboxBinaryResolver
  private readonly probeRunner: SandboxCommandRunner
  private readonly sessions = new Map<string, MicroVmSessionState>()
  private readonly verifiedCanaryKeys = new Map<string, number>()

  constructor(opts: MicroVmRuntimeAdapterOptions = {}) {
    this.id = opts.id ?? 'microvm'
    this.providerPreference = opts.provider ?? 'auto'
    this.containerCommand = opts.containerCommand ?? 'container'
    this.defaultImage = opts.defaultImage ?? 'ghcr.io/apple/container-agent:latest'
    this.defaultCommand = opts.defaultCommand ?? '/bin/sh'
    this.defaultArgs = opts.defaultArgs ?? []
    this.defaultCpus = opts.defaultCpus ?? 2
    this.defaultMemoryMb = opts.defaultMemoryMb ?? 2048
    this.defaultUdsProxySocketPath = opts.defaultUdsProxySocketPath
    this.egressBroker = opts.egressBroker
    this.egressPolicy = opts.egressPolicy ?? {}
    this.readOnlyWorkspace = opts.readOnlyWorkspace ?? false
    this.gondolinLoader = opts.gondolinLoader ?? defaultGondolinLoader
    this.gondolinVmFactory = opts.gondolinVmFactory
    this.spawnFn = opts.spawnFn ?? ((cmd, args, options) => spawn(cmd, args, options))
    this.binaryResolver = opts.binaryResolver ?? defaultBinaryResolver
    this.probeRunner = opts.probeRunner ?? defaultSandboxCommandRunner
  }

  capabilities(): RuntimeCapabilities {
    return {
      supportsHotModelSwitch: false,
      supportsPendingOnIdleModelSwitch: false,
      supportsNativeFork: false,
      supportsLiveSteer: true,
      supportsSteer: true,
      supportsAskMode: true,
      supportsTokenUsage: false,
      supportedWorkspacePermissions: ['read_only', 'accept_edits', 'auto_review', 'ask'],
      defaultSandboxTier: 'microvm',
      supportedSandboxTiers: ['microvm'],
      supportsStreaming: true,
    }
  }

  private async resolveGondolinFactory(): Promise<GondolinVmFactory | null> {
    if (this.gondolinVmFactory) return this.gondolinVmFactory
    const mod = await this.gondolinLoader()
    if (!mod) return null
    if (typeof mod.createVm === 'function') {
      return mod.createVm
    }
    if (mod.VM && typeof mod.VM.create === 'function') {
      return (opts) => mod.VM!.create(opts as unknown as Record<string, unknown>)
    }
    return null
  }

  private buildGondolinHttpHooks(input?: RuntimeStartInput): GondolinHttpHooks {
    const broker = this.egressBroker
    const explicitAllowed = [
      ...(this.egressPolicy.allowedDomains ?? []),
      ...(input?.egress?.allowedDomains ?? []),
    ]
    const explicitExcluded = [
      ...(this.egressPolicy.isolatedDomainExclusions ?? []),
      ...(this.egressPolicy.extraBlockedDomains ?? []),
    ]

    return {
      isAllowed: async (rawUrl: string) => {
        let host: string
        try {
          host = new URL(rawUrl).hostname
        } catch {
          return false
        }
        if (broker) {
          const verdict = await broker.evaluateDomainPolicy(host)
          return verdict.allowed
        }
        const norm = host.trim().toLowerCase()
        if (!norm) return false
        if (explicitExcluded.some((p) => norm === p || (p.startsWith('*.') && norm.endsWith(p.slice(1))))) {
          return false
        }
        return explicitAllowed.some((p) => p === '*' || norm === p || (p.startsWith('*.') && norm.endsWith(p.slice(1))))
      },
      onRequest: async (req: GondolinHttpHookRequest) => {
        const parsed = new URL(req.url)
        if (broker) {
          const policy = await broker.evaluateDomainPolicy(parsed.hostname)
          if (!policy.allowed || !policy.normalizedHost) {
            throw new RuntimeSandboxError('policy_violation', {
              runtimeId: this.id,
              tier: 'microvm',
              detail: `Gondolin httpHooks blocked egress to ${parsed.hostname}: ${policy.reason}`,
            })
          }
          // Route through EgressBroker in-process HTTP proxy so Vault secrets & redaction apply host-side
          return req
        }
        const allowed = await (this.buildGondolinHttpHooks(input).isAllowed!(req.url))
        if (!allowed) {
          throw new RuntimeSandboxError('policy_violation', {
            runtimeId: this.id,
            tier: 'microvm',
            detail: `Gondolin httpHooks blocked unallowlisted egress to ${parsed.hostname}`,
          })
        }
        return req
      },
      onResponse: async (res: GondolinHttpHookResponse) => {
        return res
      },
    }
  }

  private canaryCacheKey(cwd: string, workBrainDir?: string, homeDir?: string): string {
    return `${this.providerPreference}|${resolve(cwd)}|${workBrainDir ?? ''}|${homeDir ?? ''}`
  }

  async probe(input: RuntimeProbeInput = {}): Promise<RuntimeProbeResult> {
    const env = input.env ?? process.env
    const cwd = resolve(input.cwd ?? tmpdir())
    const gondolinFactory =
      this.providerPreference === 'apple_container' ? null : await this.resolveGondolinFactory()
    const containerBin =
      this.providerPreference === 'gondolin' ? null : this.binaryResolver(this.containerCommand, env)

    if (!gondolinFactory && !containerBin) {
      return {
        available: false,
        missingDependencies:
          this.providerPreference === 'gondolin'
            ? ['@earendil-works/gondolin', 'gondolin']
            : this.providerPreference === 'apple_container'
              ? ['container']
              : ['@earendil-works/gondolin', 'gondolin', 'container'],
        canaryPassed: false,
        canaryDetail:
          'Neither @earendil-works/gondolin nor Apple container CLI is installed; degrade to tiered host sandbox',
        supportedTiers: [],
      }
    }

    if (gondolinFactory) {
      if (input.skipCanary) {
        this.verifiedCanaryKeys.set(this.canaryCacheKey(cwd, input.workBrainDir, input.homeDir), Date.now())
        return {
          available: true,
          version: 'gondolin',
          missingDependencies: [],
          canaryPassed: true,
          canaryDetail: 'Gondolin canary skipped by caller',
          supportedTiers: ['microvm'],
        }
      }

      const tempRoot = canonicalOrResolve(mkdtempSync(join(tmpdir(), 'smc-gondolin-canary-')))
      const canaryPath = join(tempRoot, 'canary.txt')
      let posDir: string | null = null
      try {
        posDir = canonicalOrResolve(mkdtempSync(join(cwd, '.smc-gondolin-pos-')))
      } catch {
        posDir = canonicalOrResolve(mkdtempSync(join(tmpdir(), 'smc-gondolin-allow-')))
      }
      const allowedPath = join(posDir, 'allowed.txt')
      const allowedSecret = `SUPAMEC_GONDOLIN_ALLOWED_${Date.now()}`
      writeFileSync(canaryPath, 'SUPAMEC_GONDOLIN_CANARY', { encoding: 'utf8', mode: 0o600 })
      writeFileSync(allowedPath, allowedSecret, { encoding: 'utf8', mode: 0o600 })

      let vm: GondolinVmHandle | null = null
      try {
        vm = await gondolinFactory({
          sessionId: 'canary',
          runId: 'canary',
          cwd: posDir,
          vfsMounts: [{ guestPath: posDir, hostPath: posDir, readOnly: true }],
          httpHooks: this.buildGondolinHttpHooks(),
          env: {},
          cpus: 1,
          memoryMb: 512,
          command: '/bin/sh',
          args: [],
        })

        const execRead = async (target: string): Promise<{ exitCode: number | null; stdout: string; stderr: string }> => {
          const proc = vm!.exec('/bin/cat', [target], { cwd: posDir!, env: {} })
          return new Promise((resolvePromise) => {
            let stdout = ''
            let stderr = ''
            proc.onStdout((c) => { stdout += typeof c === 'string' ? c : c.toString('utf8') })
            proc.onStderr((c) => { stderr += typeof c === 'string' ? c : c.toString('utf8') })
            proc.onError((err) => resolvePromise({ exitCode: 1, stdout, stderr: err.message }))
            proc.onExit((code) => resolvePromise({ exitCode: code, stdout, stderr }))
          })
        }

        const negRes = await execRead(canaryPath)
        const negCheck = validateNegativeCanaryResult(
          negRes,
          'SUPAMEC_GONDOLIN_CANARY',
          'Gondolin VFS negative control',
          /(?:No such file or directory|not mounted|canary blocked)/i,
        )
        if (!negCheck.ok) {
          return {
            available: false,
            version: 'gondolin',
            missingDependencies: [],
            canaryPassed: false,
            canaryDetail: negCheck.detail,
            supportedTiers: [],
          }
        }

        const posRes = await execRead(allowedPath)
        if (posRes.exitCode !== 0 || !posRes.stdout.includes(allowedSecret)) {
          return {
            available: false,
            version: 'gondolin',
            missingDependencies: [],
            canaryPassed: false,
            canaryDetail: `Gondolin VFS positive control failed: exitCode=${String(posRes.exitCode)} stderr=${posRes.stderr.trim().slice(0, 160)}`,
            supportedTiers: [],
          }
        }

        this.verifiedCanaryKeys.set(this.canaryCacheKey(cwd, input.workBrainDir, input.homeDir), Date.now())
        return {
          available: true,
          version: 'gondolin',
          missingDependencies: [],
          canaryPassed: true,
          canaryDetail: 'Deterministic Gondolin microVM dual-control VFS isolation canary passed without LLM',
          supportedTiers: ['microvm'],
        }
      } finally {
        if (vm) {
          try {
            await vm.close()
          } catch {
            // ignore
          }
        }
        rmSync(tempRoot, { recursive: true, force: true })
        if (posDir) rmSync(posDir, { recursive: true, force: true })
      }
    }

    // Secondary apple/container CLI probe
    const cleanEnv = sanitizeChildEnv({
      baseEnv: env,
      runtimeId: this.id,
      tier: 'microvm',
    })

    const versionRes = await this.probeRunner(containerBin!, ['--version'], {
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
      this.verifiedCanaryKeys.set(this.canaryCacheKey(cwd, input.workBrainDir, input.homeDir), Date.now())
      return {
        available: true,
        ...(version ? { version } : {}),
        missingDependencies: [],
        canaryPassed: true,
        canaryDetail: 'Canary skipped by caller',
        supportedTiers: ['microvm'],
      }
    }

    const tempRoot = canonicalOrResolve(mkdtempSync(join(tmpdir(), 'smc-microvm-canary-')))
    const canaryPath = join(tempRoot, 'canary.txt')
    let posDir: string | null = null
    try {
      posDir = canonicalOrResolve(mkdtempSync(join(cwd, '.smc-microvm-pos-')))
    } catch {
      posDir = canonicalOrResolve(mkdtempSync(join(tmpdir(), 'smc-microvm-allow-')))
    }
    const allowedPath = join(posDir, 'allowed.txt')
    const allowedSecret = `SUPAMEC_MICROVM_ALLOWED_${Date.now()}`
    try {
      writeFileSync(canaryPath, 'SUPAMEC_MICROVM_CANARY', { encoding: 'utf8', mode: 0o600 })
      writeFileSync(allowedPath, allowedSecret, { encoding: 'utf8', mode: 0o600 })

      const canaryRes = await this.probeRunner(
        containerBin!,
        ['run', '--rm', '--network', 'none', this.defaultImage, '/bin/cat', canaryPath],
        {
          cwd,
          env: cleanEnv,
          timeoutMs: 8_000,
        },
      )
      const negCheck = validateNegativeCanaryResult(
        canaryRes,
        'SUPAMEC_MICROVM_CANARY',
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
        containerBin!,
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

      this.verifiedCanaryKeys.set(this.canaryCacheKey(cwd, input.workBrainDir, input.homeDir), Date.now())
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

    const gondolinFactory =
      this.providerPreference === 'apple_container' ? null : await this.resolveGondolinFactory()
    const containerBin =
      gondolinFactory || this.providerPreference === 'gondolin'
        ? null
        : this.binaryResolver(this.containerCommand, input.baseEnv)

    if (!gondolinFactory && !containerBin) {
      throw new RuntimeSandboxError('missing_dependency', {
        runtimeId: this.id,
        tier: 'microvm',
        detail: 'Neither @earendil-works/gondolin nor Apple container CLI is installed (fail-closed for direct microvm start)',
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

    const candidateMounts = [
      cwd,
      ...(blocklist.workBrainDir ? [blocklist.workBrainDir] : []),
      ...(input.extraReadAllowlist ?? []).map((p) => resolve(p)),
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

    const cacheKey = this.canaryCacheKey(cwd, input.workBrainDir, homeDir)
    const recentCanaryAt = this.verifiedCanaryKeys.get(cacheKey)
    const canaryFresh = recentCanaryAt !== undefined && Date.now() - recentCanaryAt < 30_000

    if (!input.skipCanary && !canaryFresh) {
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

    const tempDir = mkdtempSync(join(tmpdir(), 'smc-microvm-'))
    const sessionHomeDir = input.isolatedHomeDir ? resolve(input.isolatedHomeDir) : join(tempDir, 'home')
    const sessionTmpDir = input.sessionTmpDir ? resolve(input.sessionTmpDir) : join(tempDir, 'tmp')
    mkdirSync(sessionHomeDir, { recursive: true, mode: 0o700 })
    mkdirSync(sessionTmpDir, { recursive: true, mode: 0o700 })

    const workspaceReadOnly =
      this.readOnlyWorkspace || input.workspacePermission === 'read_only'

    const vfsMounts: GondolinVfsMount[] = [
      { guestPath: cwd, hostPath: cwd, readOnly: workspaceReadOnly },
      ...(blocklist.workBrainDir
        ? [{ guestPath: blocklist.workBrainDir, hostPath: blocklist.workBrainDir, readOnly: true }]
        : []),
      ...(input.extraReadAllowlist ?? []).map((p) => {
        const abs = resolve(p)
        return { guestPath: abs, hostPath: abs, readOnly: true }
      }),
    ]

    let caCertGuestPath: string | undefined
    let caCertHostPath: string | undefined
    if (this.egressBroker) {
      caCertHostPath = this.egressBroker.writeCaCertFile(tempDir)
      caCertGuestPath = '/etc/supamec/egress-ca.pem'
      vfsMounts.push({ guestPath: caCertGuestPath, hostPath: caCertHostPath, readOnly: true })
    }

    const udsProxySocket = input.udsProxySocketPath ?? this.defaultUdsProxySocketPath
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
    }

    const targetCmd = input.command ?? this.defaultCommand
    const targetArgs = [
      ...this.defaultArgs,
      ...(input.args ?? []),
      ...(input.commandArgs ?? []),
      ...(input.extraArgs ?? []),
    ]
    const cpus = input.cpus ?? this.defaultCpus
    const memoryMb = input.memoryMb ?? this.defaultMemoryMb

    // Primary: @earendil-works/gondolin
    if (gondolinFactory) {
      const proxyEnv = this.egressBroker
        ? this.egressBroker.getProxyEnv({ caCertDir: tempDir })
        : {}
      const spawnEnv = sanitizeChildEnv({
        baseEnv: input.baseEnv,
        envAllowlist: input.envAllowlist,
        isolatedHomeDir: sessionHomeDir,
        sessionTmpDir,
        extraEnv: {
          ...proxyEnv,
          SUPAMEC_SANDBOX_TIER: 'microvm',
          SUPAMEC_MICROVM_PROVIDER: 'gondolin',
          ...(caCertHostPath ? { SSL_CERT_FILE: caCertHostPath, NODE_EXTRA_CA_CERTS: caCertHostPath } : {}),
          ...(input.model ? { SUPAMEC_MODEL: input.model } : {}),
        },
        runtimeId: this.id,
        tier: 'microvm',
      })

      let vm: GondolinVmHandle
      let vmExec: GondolinVmExecHandle
      try {
        vm = await gondolinFactory({
          sessionId: input.sessionId,
          runId: input.runId,
          cwd,
          vfsMounts,
          httpHooks: this.buildGondolinHttpHooks(input),
          env: spawnEnv,
          cpus,
          memoryMb,
          command: targetCmd,
          args: targetArgs,
        })
        vmExec = vm.exec(targetCmd, targetArgs, { cwd, env: spawnEnv })
      } catch (err) {
        rmSync(tempDir, { recursive: true, force: true })
        throw err
      }

      const nativeSessionId = input.nativeSessionId ?? vm.id ?? `gondolin_${input.sessionId}`
      const handle: RuntimeSessionHandle = {
        sessionId: input.sessionId,
        runId: input.runId,
        runtimeId: this.id,
        pid: vmExec.pid,
        pgid: vmExec.pid,
        nativeSessionId,
        sandboxTier: 'microvm',
        desiredSandboxTier: 'microvm',
        appliedSandboxTier: 'microvm',
        desiredModel: input.model,
        appliedModel: input.model,
        appliedEvidence: 'gondolin_microvm_httphooks_vfs',
        worktreePath: input.worktreePath,
      }

      const state: MicroVmSessionState = {
        provider: 'gondolin',
        handle,
        queue: new AsyncEventQueue<RuntimeEvent>(),
        stdoutDecoder: new StringDecoder('utf8'),
        stderrDecoder: new StringDecoder('utf8'),
        outputBuf: '',
        tempDir,
        mounts: vfsMounts,
        vm,
        vmExec,
        aborted: false,
        disposed: false,
        exitedEmitted: false,
      }
      this.sessions.set(input.sessionId, state)

      vmExec.onStdout((chunk) => {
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

      vmExec.onStderr((chunk) => {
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

      vmExec.onError((err) => {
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

      vmExec.onExit((code, signal) => {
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
            message: `Gondolin microVM exited with code ${String(code)}`,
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
        pid: vmExec.pid,
        pgid: vmExec.pid,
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
        vmExec.writeStdin(`${input.prompt}\n`)
      }

      return handle
    }

    // Secondary: apple/container via virtio-vsock bridge (no cross-VM invalid UDS bind-mount!)
    let vsockBridge: VsockEgressBridge | undefined
    if (this.egressBroker || udsProxySocket) {
      vsockBridge = await startVsockEgressBridge({
        egressBroker: this.egressBroker,
        udsProxySocketPath: udsProxySocket,
      })
    }

    const safeSessionSlug = input.sessionId.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 48)
    const containerName = `smc-vm-${safeSessionSlug}`
    const workspaceMountMode = workspaceReadOnly ? 'ro' : 'rw'
    const volumeArgs: string[] = [
      '--volume',
      `${cwd}:${cwd}:${workspaceMountMode}`,
    ]
    if (blocklist.workBrainDir) {
      volumeArgs.push('--volume', `${blocklist.workBrainDir}:${blocklist.workBrainDir}:ro`)
    }
    for (const extraDir of input.extraReadAllowlist ?? []) {
      const resolvedExtra = resolve(extraDir)
      volumeArgs.push('--volume', `${resolvedExtra}:${resolvedExtra}:ro`)
    }
    if (caCertHostPath && caCertGuestPath) {
      volumeArgs.push('--volume', `${caCertHostPath}:${caCertGuestPath}:ro`)
    }

    const vsockArgs: string[] = []
    if (vsockBridge) {
      vsockArgs.push(
        '--vsock',
        `127.0.0.1:${vsockBridge.port}:${vsockBridge.vsockPort}`,
        '--env',
        `SUPAMEC_EGRESS_VSOCK_PORT=${vsockBridge.vsockPort}`,
        '--env',
        `HTTP_PROXY=http://127.0.0.1:${vsockBridge.port}`,
        '--env',
        `HTTPS_PROXY=http://127.0.0.1:${vsockBridge.port}`,
      )
    }

    const spawnEnv = sanitizeChildEnv({
      baseEnv: input.baseEnv,
      envAllowlist: input.envAllowlist,
      isolatedHomeDir: sessionHomeDir,
      sessionTmpDir,
      extraEnv: {
        SUPAMEC_SANDBOX_TIER: 'microvm',
        SUPAMEC_MICROVM_PROVIDER: 'apple_container',
        ...(caCertGuestPath ? { SSL_CERT_FILE: caCertGuestPath, NODE_EXTRA_CA_CERTS: caCertGuestPath } : {}),
        ...(vsockBridge ? {
          HTTP_PROXY: `http://127.0.0.1:${vsockBridge.port}`,
          HTTPS_PROXY: `http://127.0.0.1:${vsockBridge.port}`,
        } : {}),
        ...(input.model ? { SUPAMEC_MODEL: input.model } : {}),
      },
      runtimeId: this.id,
      tier: 'microvm',
    })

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
      ...vsockArgs,
      ...volumeArgs,
      this.defaultImage,
      targetCmd,
      ...targetArgs,
    ]

    let child: ChildProcess
    try {
      child = this.spawnFn(containerBin!, containerArgs, {
        cwd,
        env: spawnEnv,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (err) {
      if (vsockBridge) await vsockBridge.close()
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
      desiredSandboxTier: 'microvm',
      appliedSandboxTier: 'microvm',
      desiredModel: input.model,
      appliedModel: input.model,
      appliedEvidence: vsockBridge ? 'apple_container_virtio_vsock' : 'apple_container_network_none',
      worktreePath: input.worktreePath,
    }

    const state: MicroVmSessionState = {
      provider: 'apple_container',
      handle,
      containerName,
      containerBinary: containerBin!,
      child,
      queue: new AsyncEventQueue<RuntimeEvent>(),
      stdoutDecoder: new StringDecoder('utf8'),
      stderrDecoder: new StringDecoder('utf8'),
      outputBuf: '',
      tempDir,
      mounts: vfsMounts,
      vsockBridge,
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
      if (state.vsockBridge) {
        const bridge = state.vsockBridge
        state.vsockBridge = undefined
        void bridge.close()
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
    const prefix =
      input.action === 'conclude_now'
        ? '[CONCLUDE NOW] '
        : input.action === 'rethink'
          ? '[RETHINK] '
          : ''
    const line = `${prefix}${input.message}\n`
    if (state.provider === 'gondolin') {
      if (!state.vmExec) {
        throw new Error('Gondolin microVM exec handle is not active')
      }
      state.vmExec.writeStdin(line)
    } else {
      const stdin = state.child?.stdin
      if (!stdin || stdin.destroyed || !stdin.writable) {
        throw new Error('MicroVM child stdin is not writable')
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

    if (state.provider === 'gondolin') {
      try {
        state.vmExec?.endStdin()
        state.vmExec?.kill('SIGTERM')
      } catch {
        // ignore
      }
      try {
        await state.vm?.close()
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

    if (state.containerBinary && state.containerName) {
      try {
        await this.probeRunner(state.containerBinary, ['stop', state.containerName], {
          cwd: tmpdir(),
          env: {},
          timeoutMs: 2_000,
        })
      } catch {
        // best-effort container stop
      }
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

    if (state.vsockBridge) {
      const bridge = state.vsockBridge
      state.vsockBridge = undefined
      try {
        await bridge.close()
      } catch {
        // ignore
      }
    }

    if (state.provider === 'gondolin') {
      try {
        state.vmExec?.endStdin()
        state.vmExec?.kill('SIGTERM')
      } catch {
        // ignore
      }
      try {
        await state.vm?.close()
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
    if (state.containerBinary && state.containerName) {
      try {
        await this.probeRunner(state.containerBinary, ['rm', '-f', state.containerName], {
          cwd: tmpdir(),
          env: {},
          timeoutMs: 2_000,
        })
      } catch {
        // best-effort cleanup
      }
    }
    await terminateProcessGroup(state.handle.pid, state.handle.pgid, { graceMs: 150 })
    rmSync(state.tempDir, { recursive: true, force: true })
    state.queue.close()
  }
}
