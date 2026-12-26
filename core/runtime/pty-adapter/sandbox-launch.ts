import { readMecEnv } from '../../bootstrap/legacy-compat.ts'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { normalizeWorkspacePermission, type RuntimeStartInput, type SandboxTier } from '../adapter.ts'
import { assertDeterministicCanaryProbe } from '../sandbox/probes.ts'
import { buildLinuxBwrapSandboxSpec, buildSrtSandboxSpec } from '../sandbox/srt-and-bwrap.ts'
import {
  buildLoopbackProxyEnvOverrides,
  sanitizeChildEnv,
  type SandboxBinaryResolver,
  type SandboxCommandRunner,
} from '../sandbox/env.ts'
import { buildSeatbeltEgressProfile } from '../sandbox/seatbelt.ts'
import { RuntimeSandboxError } from '../sandbox-error.ts'

export interface PtySandboxLauncher {
  cwd: string
  tempDir: string
  useSeatbeltEgress: boolean
  useLinuxBwrap: boolean
  buildSpawnForCmd: (
    cmd: string,
    args: readonly string[],
    envOverrides?: Record<string, string>,
  ) => { binary: string; args: string[]; env: Record<string, string> }
}

export function ptyCanaryCacheKey(
  tier: SandboxTier,
  cwd?: string,
  workBrainDir?: string,
  homeDir?: string,
): string {
  return `${tier}|${resolve(cwd ?? tmpdir())}|${workBrainDir ?? ''}|${homeDir ?? ''}`
}

export async function preparePtySandboxLaunch(opts: {
  runtimeId: string
  input: RuntimeStartInput
  platform: NodeJS.Platform
  binaryResolver: SandboxBinaryResolver
  probeRunner?: SandboxCommandRunner
  verifiedCanaryKeys: Map<string, number>
}): Promise<PtySandboxLauncher> {
  const { runtimeId, input, platform, binaryResolver, probeRunner, verifiedCanaryKeys } = opts
  const cwd = resolve(input.worktreePath ?? input.cwd)
  const tempDir = mkdtempSync(join(tmpdir(), 'aiu-pty-srt-'))
  const sessionHomeDir = input.isolatedHomeDir ? resolve(input.isolatedHomeDir) : join(tempDir, 'home')
  const sessionTmpDir = input.sessionTmpDir ? resolve(input.sessionTmpDir) : join(tempDir, 'tmp')
  mkdirSync(sessionHomeDir, { recursive: true, mode: 0o700 })
  mkdirSync(sessionTmpDir, { recursive: true, mode: 0o700 })

  const egressSessionToken =
    input.egressSessionToken ??
    readMecEnv(input.envAllowlist, 'MEC_SESSION_TOKEN') ??
    readMecEnv(input.envAllowlist, 'MEC_MCP_SESSION_TOKEN')
  const hasSrt = Boolean(binaryResolver('srt', input.baseEnv))
  const useSeatbeltEgress = input.sandboxTier === 'seatbelt_egress' && platform === 'darwin'
  const useLinuxBwrap = platform === 'linux' && (input.sandboxTier === 'seatbelt_egress' || !hasSrt)

  let srtSpec: ReturnType<typeof buildSrtSandboxSpec> | null = null
  let bwrapBaseEnv: Record<string, string> | null = null
  let seatbeltProfile: string | null = null
  let seatbeltEnv: Record<string, string> | null = null
  let wrapperBinary: string
  let settingsPath: string | null = null

  const normalizedPerm = normalizeWorkspacePermission(input.workspacePermission)
  try {
    if (useSeatbeltEgress) {
      const sbBin = binaryResolver('/usr/bin/sandbox-exec', input.baseEnv) ?? binaryResolver('sandbox-exec', input.baseEnv)
      if (!sbBin) throw new RuntimeSandboxError('sandbox_unavailable', { runtimeId, tier: input.sandboxTier, detail: 'macOS sandbox-exec binary is unavailable' })
      const readOnly = normalizedPerm !== 'accept_edits'
      seatbeltProfile = buildSeatbeltEgressProfile({
        cwd, homeDir: input.homeDir, isolatedHomeDir: sessionHomeDir, workBrainDir: input.workBrainDir,
        caCertPath: input.caCertPath, extraAllowRead: input.extraReadAllowlist, readOnly,
        writableRoots: !readOnly ? [cwd, sessionHomeDir, ...(input.workBrainDir ? [input.workBrainDir] : [])] : [],
        sessionTmpDir, udsProxySocketPath: input.udsProxySocketPath, loopbackProxyPort: input.loopbackProxyPort,
      })
      seatbeltEnv = sanitizeChildEnv({
        baseEnv: input.baseEnv, envAllowlist: input.envAllowlist, isolatedHomeDir: sessionHomeDir, sessionTmpDir,
        udsProxySocketPath: input.udsProxySocketPath, loopbackProxyPort: input.loopbackProxyPort, caCertPath: input.caCertPath,
        egressSessionToken, runtimeId, tier: input.sandboxTier,
      })
      wrapperBinary = sbBin
    } else if (useLinuxBwrap) {
      if (!binaryResolver('bwrap', input.baseEnv)) {
        throw new RuntimeSandboxError('sandbox_unavailable', {
          runtimeId,
          tier: 'srt',
          detail: 'Neither srt nor Linux bwrap is installed on PATH (fail-closed)',
        })
      }
      const probeBwrap = buildLinuxBwrapSandboxSpec({
        cwd,
        command: '/bin/true',
        homeDir: input.homeDir,
        workBrainDir: input.workBrainDir,
        isolatedHomeDir: sessionHomeDir,
        sessionTmpDir,
        udsProxySocketPath: input.udsProxySocketPath,
        loopbackProxyPort: input.loopbackProxyPort,
        caCertPath: input.caCertPath,
        egressSessionToken,
        extraReadAllowlist: input.extraReadAllowlist,
        readOnly: normalizedPerm !== 'accept_edits',
        maxSensitivity: input.maxSensitivity,
        runtimeId,
        envAllowlist: input.envAllowlist,
        baseEnv: input.baseEnv,
        binaryResolver,
      })
      wrapperBinary = probeBwrap.bwrapBinary
      bwrapBaseEnv = probeBwrap.env
    } else {
      // Always fail-closed if srt is absent on PATH
      srtSpec = buildSrtSandboxSpec({
        cwd,
        homeDir: input.homeDir,
        workBrainDir: input.workBrainDir,
        extraReadAllowlist: input.extraReadAllowlist,
        allowWrite: normalizedPerm === 'accept_edits',
        sandboxTier: 'srt',
        workspacePermission: normalizedPerm,
        isolatedHomeDir: sessionHomeDir,
        sessionTmpDir,
        udsProxySocketPath: input.udsProxySocketPath,
        maxSensitivity: input.maxSensitivity,
        runtimeId,
        envAllowlist: input.envAllowlist,
        baseEnv: input.baseEnv,
        binaryResolver,
      })
      srtSpec.env = {
        ...srtSpec.env,
        ...buildLoopbackProxyEnvOverrides({
          loopbackProxyPort: input.loopbackProxyPort,
          caCertPath: input.caCertPath,
          egressSessionToken,
          udsProxySocketPath: input.udsProxySocketPath,
          runtimeId,
          tier: 'srt',
        }),
      }
      wrapperBinary = srtSpec.srtBinary
    }

    const cacheKey = ptyCanaryCacheKey(input.sandboxTier, cwd, input.workBrainDir, input.homeDir)
    const recentAt = verifiedCanaryKeys.get(cacheKey)
    const canaryFresh = recentAt !== undefined && Date.now() - recentAt < 30_000

    if (!input.skipCanary && !canaryFresh) {
      await assertDeterministicCanaryProbe({
        runtimeId: (useLinuxBwrap || useSeatbeltEgress) ? 'acp' : runtimeId,
        sandboxTier: useSeatbeltEgress ? 'seatbelt_egress' : (useLinuxBwrap ? 'seatbelt_ro' : 'srt'),
        cwd,
        workBrainDir: input.workBrainDir,
        homeDir: input.homeDir,
        env: input.baseEnv,
        runner: probeRunner,
        binaryResolver,
        loopbackProxyPort: input.loopbackProxyPort,
        caCertPath: input.caCertPath,
        platform,
      })
      verifiedCanaryKeys.set(cacheKey, Date.now())
    }
  } catch (err) {
    rmSync(tempDir, { recursive: true, force: true })
    throw err
  }

  if (srtSpec) {
    settingsPath = join(tempDir, 'srt-settings.json')
    writeFileSync(settingsPath, srtSpec.settingsJson, { encoding: 'utf8', mode: 0o600 })
  }

  const buildSpawnForCmd = (cmd: string, args: readonly string[], envOverrides: Record<string, string> = {}) => {
    if (useSeatbeltEgress && seatbeltProfile) {
      return { binary: wrapperBinary, args: ['-p', seatbeltProfile, cmd, ...args], env: { ...(seatbeltEnv ?? {}), ...envOverrides } }
    }
    if (useLinuxBwrap) {
      const spec = buildLinuxBwrapSandboxSpec({
        cwd,
        command: cmd,
        args,
        homeDir: input.homeDir,
        workBrainDir: input.workBrainDir,
        isolatedHomeDir: sessionHomeDir,
        sessionTmpDir,
        udsProxySocketPath: input.udsProxySocketPath,
        loopbackProxyPort: input.loopbackProxyPort,
        caCertPath: input.caCertPath,
        egressSessionToken,
        extraReadAllowlist: input.extraReadAllowlist,
        readOnly: normalizedPerm !== 'accept_edits',
        maxSensitivity: input.maxSensitivity,
        runtimeId,
        envAllowlist: { ...(input.envAllowlist ?? {}), ...envOverrides },
        baseEnv: input.baseEnv,
        binaryResolver,
      })
      return { binary: spec.bwrapBinary, args: spec.args, env: { ...spec.env, ...envOverrides } }
    }
    return {
      binary: wrapperBinary,
      args: ['--settings', settingsPath!, '--', cmd, ...args],
      env: { ...(srtSpec?.env ?? bwrapBaseEnv ?? {}), ...envOverrides },
    }
  }

  return {
    cwd,
    tempDir,
    useSeatbeltEgress,
    useLinuxBwrap,
    buildSpawnForCmd,
  }
}
