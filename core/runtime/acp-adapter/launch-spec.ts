import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { normalizeWorkspacePermission, type RuntimeStartInput } from '../adapter.ts'
import {
  buildLinuxBwrapSandboxSpec,
  buildLoopbackProxyEnvOverrides,
  buildSeatbeltProfile,
  buildSrtSandboxSpec,
  sanitizeChildEnv,
  type SandboxBinaryResolver,
} from '../sandbox.ts'
import { buildSeatbeltEgressProfile } from '../sandbox/seatbelt.ts'
import { RuntimeSandboxError } from '../sandbox-error.ts'

export interface AcpLaunchSpec {
  cwd: string
  tempDir: string
  spawnCmd: string
  spawnArgs: string[]
  spawnEnv: Record<string, string>
  appliedEvidence: string
}

export function buildAcpLaunchSpec(opts: {
  runtimeId: string
  input: RuntimeStartInput
  targetCmd: string
  targetArgs: string[]
  platform: NodeJS.Platform
  wrapWithSeatbelt: boolean
  egressSessionToken?: string
  binaryResolver: SandboxBinaryResolver
}): AcpLaunchSpec {
  const { runtimeId, input, targetCmd, targetArgs, platform, wrapWithSeatbelt, egressSessionToken, binaryResolver } = opts
  const cwd = resolve(input.worktreePath ?? input.cwd)

  const tempDir = mkdtempSync(join(tmpdir(), 'aiu-acp-'))
  const sessionHomeDir = input.isolatedHomeDir ? resolve(input.isolatedHomeDir) : join(tempDir, 'home')
  const sessionTmpDir = input.sessionTmpDir ? resolve(input.sessionTmpDir) : join(tempDir, 'tmp')
  mkdirSync(sessionHomeDir, { recursive: true, mode: 0o700 })
  mkdirSync(sessionTmpDir, { recursive: true, mode: 0o700 })

  let spawnCmd = targetCmd
  let spawnArgs = targetArgs
  let spawnEnv: Record<string, string>
  let appliedEvidence: string
  const normalizedPerm = normalizeWorkspacePermission(input.workspacePermission)
  const isReadOnly =
    input.sandboxTier === 'seatbelt_ro' || normalizedPerm === 'read_only'
  const allowWrite =
    !isReadOnly &&
    (input.sandboxTier === 'seatbelt_rw' || input.sandboxTier === 'seatbelt_egress' || normalizedPerm === 'accept_edits')

  if (input.sandboxTier === 'srt') {
    const srtSpec = buildSrtSandboxSpec({
      cwd,
      homeDir: input.homeDir,
      workBrainDir: input.workBrainDir,
      extraReadAllowlist: input.extraReadAllowlist,
      allowWrite,
      sandboxTier: input.sandboxTier,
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
    const settingsPath = join(tempDir, 'srt-settings.json')
    writeFileSync(settingsPath, srtSpec.settingsJson, { encoding: 'utf8', mode: 0o600 })
    spawnCmd = srtSpec.srtBinary
    spawnArgs = ['--settings', settingsPath, '--', targetCmd, ...targetArgs]
    spawnEnv = {
      ...srtSpec.env,
      ...buildLoopbackProxyEnvOverrides({
        loopbackProxyPort: input.loopbackProxyPort,
        caCertPath: input.caCertPath,
        egressSessionToken,
        udsProxySocketPath: input.udsProxySocketPath,
        runtimeId,
        tier: input.sandboxTier,
      }),
    }
    appliedEvidence = 'acp_srt_sandbox'
  } else if (platform === 'linux') {
    try {
      const bwrapSpec = buildLinuxBwrapSandboxSpec({
        cwd,
        command: targetCmd,
        args: targetArgs,
        homeDir: input.homeDir,
        workBrainDir: input.workBrainDir,
        isolatedHomeDir: sessionHomeDir,
        sessionTmpDir,
        udsProxySocketPath: input.udsProxySocketPath,
        loopbackProxyPort: input.loopbackProxyPort,
        caCertPath: input.caCertPath,
        egressSessionToken,
        extraReadAllowlist: input.extraReadAllowlist,
        readOnly: isReadOnly,
        maxSensitivity: input.maxSensitivity,
        runtimeId,
        envAllowlist: input.envAllowlist,
        baseEnv: input.baseEnv,
        binaryResolver,
      })
      spawnCmd = bwrapSpec.bwrapBinary
      spawnArgs = bwrapSpec.args
      spawnEnv = bwrapSpec.env
      appliedEvidence = 'acp_bwrap_sandbox'
    } catch (err) {
      rmSync(tempDir, { recursive: true, force: true })
      throw err
    }
  } else {
    spawnEnv = sanitizeChildEnv({
      baseEnv: input.baseEnv,
      envAllowlist: input.envAllowlist,
      isolatedHomeDir: sessionHomeDir,
      sessionTmpDir,
      udsProxySocketPath: input.udsProxySocketPath,
      loopbackProxyPort: input.loopbackProxyPort,
      caCertPath: input.caCertPath,
      egressSessionToken,
      runtimeId,
      tier: input.sandboxTier,
    })
    if (platform === 'darwin' && wrapWithSeatbelt) {
      const seatbeltPath =
        binaryResolver('/usr/bin/sandbox-exec', input.baseEnv) ??
        binaryResolver('sandbox-exec', input.baseEnv)
      if (!seatbeltPath) {
        rmSync(tempDir, { recursive: true, force: true })
        throw new RuntimeSandboxError('sandbox_unavailable', {
          runtimeId,
          tier: input.sandboxTier,
          detail: 'macOS sandbox-exec binary is unavailable',
        })
      }
      const profile = input.sandboxTier === 'seatbelt_egress'
        ? buildSeatbeltEgressProfile({
            cwd,
            homeDir: input.homeDir,
            isolatedHomeDir: sessionHomeDir,
            workBrainDir: input.workBrainDir,
            caCertPath: input.caCertPath,
            extraAllowRead: input.extraReadAllowlist,
            readOnly: isReadOnly,
            writableRoots: allowWrite ? [cwd, sessionHomeDir, ...(input.workBrainDir ? [input.workBrainDir] : [])] : [],
            sessionTmpDir,
            udsProxySocketPath: input.udsProxySocketPath,
            loopbackProxyPort: input.loopbackProxyPort,
          })
        : buildSeatbeltProfile({
            cwd,
            homeDir: input.homeDir,
            isolatedHomeDir: sessionHomeDir,
            workBrainDir: input.workBrainDir,
            caCertPath: input.caCertPath,
            extraAllowRead: input.extraReadAllowlist,
            readOnly: isReadOnly,
            writableRoots: !isReadOnly ? [cwd, sessionHomeDir, ...(input.workBrainDir ? [input.workBrainDir] : [])] : [],
            sessionTmpDir,
            udsProxySocketPath: input.udsProxySocketPath,
            loopbackProxyPort: input.loopbackProxyPort,
          })
      spawnCmd = seatbeltPath
      spawnArgs = ['-p', profile, targetCmd, ...targetArgs]
      appliedEvidence = input.sandboxTier === 'seatbelt_egress' ? 'acp_seatbelt_egress_sandbox' : 'acp_seatbelt_sandbox'
    } else if (platform === 'darwin' && !wrapWithSeatbelt) {
      appliedEvidence = 'acp_direct'
    } else {
      rmSync(tempDir, { recursive: true, force: true })
      throw new RuntimeSandboxError('sandbox_unavailable', {
        runtimeId,
        tier: input.sandboxTier,
        detail: `No OS sandbox available for ACP on platform '${platform}'`,
      })
    }
  }

  return {
    cwd,
    tempDir,
    spawnCmd,
    spawnArgs,
    spawnEnv,
    appliedEvidence,
  }
}
