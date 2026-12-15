import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { RuntimeSensitivity, SandboxTier, WorkspacePermission } from '../adapter.ts'
import { RuntimeSandboxError } from '../sandbox-error.ts'
import {
  assertNotPrivateBrain,
  assertSensitivityAllowed,
  canonicalizePath,
  dedupePaths,
  defaultBinaryResolver,
  defaultSandboxCommandRunner,
  isPathInside,
  sanitizeChildEnv,
  type SandboxBinaryResolver,
  type SandboxCommandRunner,
} from './env.ts'
import { buildHomeReadBlocklist, buildSeatbeltProfile } from './seatbelt.ts'

export interface SandboxRlimitOptions {
  maxCpuSeconds?: number
  maxMemoryMb?: number
  maxProcs?: number
  maxOpenFiles?: number
}

export interface LinuxBwrapSandboxSpec {
  bwrapBinary: string
  args: string[]
  env: Record<string, string>
  blockedDirs: string[]
  rlimits: Required<SandboxRlimitOptions>
  unshareNet: boolean
  udsProxySocketPath?: string
  socatBridgePort?: number
}

export interface SrtSettingsConfig {
  network: {
    allowedDomains: string[]
    deniedDomains: string[]
    allowLocalBinding: boolean
  }
  filesystem: {
    denyRead: string[]
    allowWrite: string[]
    denyWrite: string[]
  }
}

export interface SrtSandboxSpec {
  srtBinary: string
  settings: SrtSettingsConfig
  settingsJson: string
  env: Record<string, string>
  blockedDirs: string[]
}

export interface RunSandboxedCommandOptions {
  cwd: string
  command: string
  args?: readonly string[]
  homeDir?: string
  workBrainDir?: string
  isolatedHomeDir?: string
  sessionTmpDir?: string
  extraAllowRead?: readonly string[]
  extraDenyRead?: readonly string[]
  readOnly?: boolean
  writableRoots?: readonly string[]
  allowNetwork?: boolean
  allowLoopback?: boolean
  loopbackProxyPort?: number
  udsProxySocketPath?: string
  caCertPath?: string
  egressSessionToken?: string
  envAllowlist?: Readonly<Record<string, string>>
  baseEnv?: NodeJS.ProcessEnv
  maxSensitivity?: RuntimeSensitivity
  runtimeId?: string
  timeoutMs?: number
  rlimits?: SandboxRlimitOptions
  binaryResolver?: SandboxBinaryResolver
  commandRunner?: SandboxCommandRunner
  platform?: NodeJS.Platform
}

export interface RunSandboxedCommandResult {
  ok: boolean
  exitCode: number | null
  stdout: string
  stderr: string
  sandbox: 'seatbelt' | 'bwrap'
  command: string
  args: string[]
}

export function buildSrtSandboxConfig(opts: {
  cwd: string
  homeDir?: string
  workBrainDir?: string
  extraReadAllowlist?: readonly string[]
  extraDenyRead?: readonly string[]
  isolatedDomainExclusions?: readonly string[]
  extraDeniedDomains?: readonly string[]
  allowWrite?: boolean
  sandboxTier?: SandboxTier
  workspacePermission?: WorkspacePermission
  sessionTmpDir?: string
  writableRoots?: readonly string[]
  runtimeId?: string
} = { cwd: process.cwd() }): { settings: SrtSettingsConfig; blockedDirs: string[] } {
  const runtimeId = opts.runtimeId ?? 'pty'
  const blocklist = buildHomeReadBlocklist({
    homeDir: opts.homeDir,
    cwd: opts.cwd,
    workBrainDir: opts.workBrainDir,
    extraReadAllowlist: opts.extraReadAllowlist,
    runtimeId,
    sandboxTier: opts.sandboxTier ?? 'srt',
  })

  const denyRead = dedupePaths([
    ...blocklist.blockedDirs,
    ...(opts.extraDenyRead ?? []),
  ])

  const effectiveAllowWrite =
    opts.allowWrite !== undefined
      ? opts.allowWrite
      : opts.workspacePermission === 'read_only' || opts.sandboxTier === 'seatbelt_ro'
        ? false
        : opts.sandboxTier === 'seatbelt_rw' || opts.workspacePermission === 'accept_edits'

  const writeCandidates: string[] = []
  if (effectiveAllowWrite) {
    writeCandidates.push(opts.cwd)
    if (blocklist.workBrainDir) {
      writeCandidates.push(blocklist.workBrainDir)
    }
    if (opts.sessionTmpDir) {
      assertNotPrivateBrain(opts.sessionTmpDir, runtimeId, opts.sandboxTier ?? 'srt')
      writeCandidates.push(opts.sessionTmpDir)
    }
    if (opts.writableRoots) {
      for (const root of opts.writableRoots) {
        assertNotPrivateBrain(root, runtimeId, opts.sandboxTier ?? 'srt')
        writeCandidates.push(root)
      }
    }
  }
  const allowWrite = dedupePaths(writeCandidates)

  const denyWriteCandidates = blocklist.blockedDirs.filter((dir) => {
    if (
      effectiveAllowWrite &&
      blocklist.workBrainDir &&
      (dir === resolve(blocklist.mecDir) || dir === canonicalizePath(blocklist.mecDir))
    ) {
      return false
    }
    return true
  })

  const settings: SrtSettingsConfig = {
    network: {
      allowedDomains: [],
      deniedDomains: [
        ...new Set([
          ...(opts.isolatedDomainExclusions ?? []),
          ...(opts.extraDeniedDomains ?? []),
        ]),
      ],
      allowLocalBinding: false,
    },
    filesystem: {
      denyRead,
      allowWrite,
      denyWrite: dedupePaths([...denyWriteCandidates, blocklist.privateBrainDir]),
    },
  }

  return { settings, blockedDirs: blocklist.blockedDirs }
}

export function buildSrtSandboxSpec(opts: {
  cwd: string
  homeDir?: string
  workBrainDir?: string
  extraReadAllowlist?: readonly string[]
  extraDenyRead?: readonly string[]
  isolatedDomainExclusions?: readonly string[]
  extraDeniedDomains?: readonly string[]
  allowWrite?: boolean
  sandboxTier?: SandboxTier
  workspacePermission?: WorkspacePermission
  isolatedHomeDir?: string
  sessionTmpDir?: string
  udsProxySocketPath?: string
  writableRoots?: readonly string[]
  maxSensitivity?: RuntimeSensitivity
  runtimeId?: string
  envAllowlist?: Readonly<Record<string, string>>
  baseEnv?: NodeJS.ProcessEnv
  binaryResolver?: SandboxBinaryResolver
}): SrtSandboxSpec {
  const runtimeId = opts.runtimeId ?? 'pty'
  assertSensitivityAllowed(runtimeId, 'srt', opts.maxSensitivity)

  const resolver = opts.binaryResolver ?? defaultBinaryResolver
  const srtBinary = resolver('srt', opts.baseEnv)
  if (!srtBinary) {
    throw new RuntimeSandboxError('sandbox_unavailable', {
      runtimeId,
      tier: 'srt',
      detail: 'srt (@anthropic-ai/sandbox-runtime) binary is not installed on PATH',
    })
  }

  const { settings, blockedDirs } = buildSrtSandboxConfig({
    cwd: opts.cwd,
    homeDir: opts.homeDir,
    workBrainDir: opts.workBrainDir,
    extraReadAllowlist: opts.extraReadAllowlist,
    extraDenyRead: opts.extraDenyRead,
    isolatedDomainExclusions: opts.isolatedDomainExclusions,
    extraDeniedDomains: opts.extraDeniedDomains,
    allowWrite: opts.allowWrite,
    sandboxTier: opts.sandboxTier,
    workspacePermission: opts.workspacePermission,
    sessionTmpDir: opts.sessionTmpDir,
    writableRoots: opts.writableRoots,
    runtimeId,
  })

  const env = sanitizeChildEnv({
    baseEnv: opts.baseEnv,
    envAllowlist: opts.envAllowlist,
    isolatedHomeDir: opts.isolatedHomeDir,
    sessionTmpDir: opts.sessionTmpDir,
    udsProxySocketPath: opts.udsProxySocketPath,
    extraEnv: {
      SRT_ACTIVE: '1',
      MEC_SANDBOX_WRAPPER: 'srt',
    },
    runtimeId,
    tier: 'srt',
  })

  return {
    srtBinary,
    settings,
    settingsJson: JSON.stringify(settings),
    env,
    blockedDirs,
  }
}

export function buildRlimitShellPrefix(rlimits: SandboxRlimitOptions = {}): {
  rlimits: Required<SandboxRlimitOptions>
  ulimitSnippet: string
} {
  const normalized: Required<SandboxRlimitOptions> = {
    maxCpuSeconds: Math.max(1, Math.floor(rlimits.maxCpuSeconds ?? 300)),
    maxMemoryMb: Math.max(64, Math.floor(rlimits.maxMemoryMb ?? 2048)),
    maxProcs: Math.max(8, Math.floor(rlimits.maxProcs ?? 64)),
    maxOpenFiles: Math.max(64, Math.floor(rlimits.maxOpenFiles ?? 1024)),
  }
  const memKb = normalized.maxMemoryMb * 1024
  // Use portable POSIX/Linux ulimit guards (ignore unsupported flags like -v/-u on BSD/macOS cleanly if needed)
  const ulimitSnippet =
    `ulimit -t ${normalized.maxCpuSeconds} 2>/dev/null || true; `
    + `ulimit -v ${memKb} 2>/dev/null || true; `
    + `ulimit -u ${normalized.maxProcs} 2>/dev/null || true; `
    + `ulimit -n ${normalized.maxOpenFiles} 2>/dev/null || true; `
    + 'exec "$@"'
  return { rlimits: normalized, ulimitSnippet }
}

export function buildLinuxBwrapSandboxSpec(opts: {
  cwd: string
  command: string
  args?: readonly string[]
  homeDir?: string
  workBrainDir?: string
  isolatedHomeDir?: string
  sessionTmpDir?: string
  udsProxySocketPath?: string
  loopbackProxyPort?: number
  caCertPath?: string
  egressSessionToken?: string
  socatBridgePort?: number
  requireSocatBridge?: boolean
  extraReadAllowlist?: readonly string[]
  readOnly?: boolean
  rlimits?: SandboxRlimitOptions
  maxSensitivity?: RuntimeSensitivity
  runtimeId?: string
  envAllowlist?: Readonly<Record<string, string>>
  baseEnv?: NodeJS.ProcessEnv
  binaryResolver?: SandboxBinaryResolver
}): LinuxBwrapSandboxSpec {
  const runtimeId = opts.runtimeId ?? 'bwrap'
  const tier: SandboxTier = opts.readOnly ? 'seatbelt_ro' : 'seatbelt_rw'
  assertSensitivityAllowed(runtimeId, tier, opts.maxSensitivity)
  assertNotPrivateBrain(opts.cwd, runtimeId, tier)

  const resolver = opts.binaryResolver ?? defaultBinaryResolver
  const bwrapBinary = resolver('bwrap', opts.baseEnv)
  if (!bwrapBinary) {
    throw new RuntimeSandboxError('missing_dependency', {
      runtimeId,
      tier,
      detail: 'Linux bubblewrap (bwrap) binary is not installed on PATH',
    })
  }

  const blocklist = buildHomeReadBlocklist({
    homeDir: opts.homeDir,
    cwd: opts.cwd,
    workBrainDir: opts.workBrainDir,
    extraReadAllowlist: opts.extraReadAllowlist,
    runtimeId,
    sandboxTier: tier,
  })

  const cwd = resolve(opts.cwd)
  for (const blocked of blocklist.blockedDirs) {
    if (isPathInside(cwd, blocked)) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId,
        tier,
        detail: `Workspace '${cwd}' overlaps blocked sensitive directory '${blocked}'`,
      })
    }
  }

  const { rlimits, ulimitSnippet } = buildRlimitShellPrefix(opts.rlimits)
  const bwrapArgs: string[] = [
    '--unshare-all',
    '--unshare-net',
    '--die-with-parent',
    '--new-session',
    '--ro-bind', '/usr', '/usr',
    '--ro-bind-try', '/lib', '/lib',
    '--ro-bind-try', '/lib64', '/lib64',
    '--ro-bind', '/bin', '/bin',
    '--ro-bind-try', '/sbin', '/sbin',
    '--ro-bind-try', '/etc', '/etc',
    '--proc', '/proc',
    '--dev', '/dev',
    '--tmpfs', '/tmp',
    '--chdir', cwd,
    opts.readOnly ? '--ro-bind' : '--bind', cwd, cwd,
  ]

  if (opts.sessionTmpDir) {
    assertNotPrivateBrain(opts.sessionTmpDir, runtimeId, tier)
    const tmpDirAbs = resolve(opts.sessionTmpDir)
    bwrapArgs.push('--bind', tmpDirAbs, tmpDirAbs)
  }
  if (opts.isolatedHomeDir) {
    assertNotPrivateBrain(opts.isolatedHomeDir, runtimeId, tier)
    const isoHomeAbs = resolve(opts.isolatedHomeDir)
    bwrapArgs.push('--bind', isoHomeAbs, isoHomeAbs)
  }
  if (blocklist.workBrainDir) {
    bwrapArgs.push('--ro-bind', blocklist.workBrainDir, blocklist.workBrainDir)
  }
  if (opts.caCertPath) {
    assertNotPrivateBrain(opts.caCertPath, runtimeId, tier)
    const caAbs = resolve(opts.caCertPath)
    bwrapArgs.push('--ro-bind', caAbs, caAbs)
  }
  for (const extra of opts.extraReadAllowlist ?? []) {
    const absExtra = resolve(extra)
    assertNotPrivateBrain(absExtra, runtimeId, tier)
    bwrapArgs.push('--ro-bind', absExtra, absExtra)
  }

  let udsAbs: string | undefined
  let socatBridgePort: number | undefined
  let shellPrefix = ulimitSnippet
  let proxyPortForEnv = opts.loopbackProxyPort

  if (opts.udsProxySocketPath) {
    assertNotPrivateBrain(opts.udsProxySocketPath, runtimeId, tier)
    udsAbs = resolve(opts.udsProxySocketPath)
    bwrapArgs.push('--bind', udsAbs, udsAbs)
    const socatBin = resolver('socat', opts.baseEnv)
    if (opts.requireSocatBridge && !socatBin) {
      throw new RuntimeSandboxError('missing_dependency', {
        runtimeId,
        tier,
        detail: 'socat is required to bridge UDS egress proxy inside bwrap --unshare-net',
      })
    }
    if (socatBin) {
      socatBridgePort = opts.socatBridgePort ?? 18080
      proxyPortForEnv = socatBridgePort
      const quotedSocat = `'${socatBin.replace(/'/g, `'\\''`)}'`
      const quotedUds = `'${udsAbs.replace(/'/g, `'\\''`)}'`
      shellPrefix =
        `${quotedSocat} TCP-LISTEN:${socatBridgePort},bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:${quotedUds} >/dev/null 2>&1 & `
        + 'MEC_SOCAT_PID=$!; '
        + 'trap \'kill "$MEC_SOCAT_PID" 2>/dev/null || true\' EXIT; '
        + ulimitSnippet
    }
  }

  bwrapArgs.push(
    '--',
    '/bin/sh',
    '-c',
    shellPrefix,
    'aiu-rlimit',
    opts.command,
    ...(opts.args ?? []),
  )

  const env = sanitizeChildEnv({
    baseEnv: opts.baseEnv,
    envAllowlist: opts.envAllowlist,
    isolatedHomeDir: opts.isolatedHomeDir,
    sessionTmpDir: opts.sessionTmpDir,
    udsProxySocketPath: udsAbs,
    loopbackProxyPort: proxyPortForEnv,
    caCertPath: opts.caCertPath,
    egressSessionToken: opts.egressSessionToken,
    runtimeId,
    tier,
  })

  return {
    bwrapBinary,
    args: bwrapArgs,
    env,
    blockedDirs: blocklist.blockedDirs,
    rlimits,
    unshareNet: true,
    ...(udsAbs ? { udsProxySocketPath: udsAbs } : {}),
    ...(socatBridgePort !== undefined ? { socatBridgePort } : {}),
  }
}

export async function runSandboxedCommand(
  opts: RunSandboxedCommandOptions,
): Promise<RunSandboxedCommandResult> {
  if (!opts.command || opts.command.includes('\0')) {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: opts.runtimeId ?? 'sandbox-command',
      tier: opts.readOnly ? 'seatbelt_ro' : 'seatbelt_rw',
      detail: 'Invalid command for runSandboxedCommand',
    })
  }
  const runtimeId = opts.runtimeId ?? 'sandbox-command'
  const readOnly = opts.readOnly === true
  const tier: SandboxTier = readOnly ? 'seatbelt_ro' : 'seatbelt_rw'
  assertSensitivityAllowed(runtimeId, tier, opts.maxSensitivity)
  assertNotPrivateBrain(opts.cwd, runtimeId, tier)

  const cwdReal = canonicalizePath(resolve(opts.cwd))
  const ownedTmpDir = opts.sessionTmpDir ? null : mkdtempSync(join(tmpdir(), 'aiu-sb-cmd-'))
  const sessionTmpDir = opts.sessionTmpDir ? resolve(opts.sessionTmpDir) : ownedTmpDir!
  const platform = opts.platform ?? process.platform
  const resolver = opts.binaryResolver ?? defaultBinaryResolver
  const runner = opts.commandRunner ?? defaultSandboxCommandRunner

  try {
    if (platform === 'darwin') {
      const seatbeltBin =
        resolver('/usr/bin/sandbox-exec', opts.baseEnv) ?? resolver('sandbox-exec', opts.baseEnv)
      if (!seatbeltBin) {
        throw new RuntimeSandboxError('sandbox_unavailable', {
          runtimeId,
          tier,
          detail: 'macOS sandbox-exec binary is unavailable (fail-closed; zero env_only fallback)',
        })
      }

      const execDir = dirname(process.execPath)
      const execRealDir = (() => {
        try {
          return dirname(realpathSync(process.execPath))
        } catch {
          return execDir
        }
      })()
      const extraAllowRead = dedupePaths([
        cwdReal,
        execDir,
        execRealDir,
        ...(opts.extraAllowRead ?? []),
      ])

      const profile = buildSeatbeltProfile({
        cwd: cwdReal,
        homeDir: opts.homeDir,
        isolatedHomeDir: opts.isolatedHomeDir,
        workBrainDir: opts.workBrainDir,
        caCertPath: opts.caCertPath,
        extraDenyRead: opts.extraDenyRead,
        extraAllowRead,
        readOnly,
        writableRoots: readOnly ? [] : (opts.writableRoots ?? [cwdReal]),
        sessionTmpDir,
        udsProxySocketPath: opts.udsProxySocketPath,
        loopbackProxyPort: opts.loopbackProxyPort,
        allowLoopback: opts.allowLoopback,
        allowNetwork: opts.allowNetwork,
      })
      const profilePath = join(sessionTmpDir, 'command.sb')
      writeFileSync(profilePath, profile, { encoding: 'utf8', mode: 0o600 })

      const env = sanitizeChildEnv({
        baseEnv: opts.baseEnv,
        envAllowlist: opts.envAllowlist,
        isolatedHomeDir: opts.isolatedHomeDir,
        sessionTmpDir,
        udsProxySocketPath: opts.udsProxySocketPath,
        loopbackProxyPort: opts.loopbackProxyPort,
        caCertPath: opts.caCertPath,
        egressSessionToken: opts.egressSessionToken,
        extraEnv: {
          GIT_TERMINAL_PROMPT: '0',
        },
        runtimeId,
        tier,
      })

      const execArgs = ['-f', profilePath, opts.command, ...(opts.args ?? [])]
      const res = await runner(seatbeltBin, execArgs, {
        cwd: cwdReal,
        env,
        timeoutMs: opts.timeoutMs,
      })
      if (
        !opts.commandRunner
        && res.exitCode === 71
        && /sandbox_apply:\s*Operation not permitted/i.test(res.stderr)
      ) {
        throw new RuntimeSandboxError('sandbox_unavailable', {
          runtimeId,
          tier,
          detail: 'sandbox-exec failed with nested sandbox_apply Operation not permitted (fail-closed; zero env_only fallback)',
        })
      }
      return {
        ok: res.exitCode === 0,
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        sandbox: 'seatbelt',
        command: seatbeltBin,
        args: execArgs,
      }
    }

    if (platform === 'linux') {
      const bwrapSpec = buildLinuxBwrapSandboxSpec({
        cwd: cwdReal,
        command: opts.command,
        args: opts.args,
        homeDir: opts.homeDir,
        workBrainDir: opts.workBrainDir,
        isolatedHomeDir: opts.isolatedHomeDir,
        sessionTmpDir,
        udsProxySocketPath: opts.udsProxySocketPath,
        loopbackProxyPort: opts.loopbackProxyPort,
        caCertPath: opts.caCertPath,
        egressSessionToken: opts.egressSessionToken,
        extraReadAllowlist: opts.extraAllowRead,
        readOnly,
        rlimits: opts.rlimits,
        maxSensitivity: opts.maxSensitivity,
        runtimeId,
        envAllowlist: opts.envAllowlist,
        baseEnv: opts.baseEnv,
        binaryResolver: resolver,
      })
      const env = {
        ...bwrapSpec.env,
        GIT_TERMINAL_PROMPT: '0',
      }
      const res = await runner(bwrapSpec.bwrapBinary, bwrapSpec.args, {
        cwd: cwdReal,
        env,
        timeoutMs: opts.timeoutMs,
      })
      return {
        ok: res.exitCode === 0,
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        sandbox: 'bwrap',
        command: bwrapSpec.bwrapBinary,
        args: bwrapSpec.args,
      }
    }

    throw new RuntimeSandboxError('sandbox_unavailable', {
      runtimeId,
      tier,
      detail: `No OS sandbox available for platform '${platform}' (fail-closed; zero env_only fallback)`,
    })
  } finally {
    if (ownedTmpDir) {
      rmSync(ownedTmpDir, { recursive: true, force: true })
    }
  }
}
