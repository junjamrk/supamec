import { realpathSync } from 'node:fs'
import net from 'node:net'
import { dirname } from 'node:path'
import type { SandboxTier } from '../adapter.ts'
import {
  dedupePaths,
  sanitizeChildEnv,
  type SandboxBinaryResolver,
  type SandboxCommandRunner,
} from './env.ts'
import { buildSeatbeltProfile } from './seatbelt.ts'
import { buildLinuxBwrapSandboxSpec } from './srt-and-bwrap.ts'

export interface DeterministicCanaryProbeInput {
  runtimeId: string
  sandboxTier: SandboxTier
  command?: string
  cwd?: string
  workBrainDir?: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  runner?: SandboxCommandRunner
  binaryResolver?: SandboxBinaryResolver
  timeoutMs?: number
  wrapWithSeatbelt?: boolean
  loopbackProxyPort?: number
  caCertPath?: string
  platform?: NodeJS.Platform
}

export interface DeterministicCanaryProbeResult {
  passed: boolean
  runtimeId: string
  sandboxTier: SandboxTier
  canaryPath: string
  detail: string
  missingDependencies: string[]
  probeCommand?: string
  probeArgs?: string[]
  fileProbePassed?: boolean
  positiveProbePassed?: boolean
  networkProbePassed?: boolean
}

export const CANARY_DENIAL_STDERR_RE = /(?:Operation not permitted|Permission denied|EACCES|Read-only file system)/i

export function validateNegativeCanaryResult(
  res: { exitCode: number | null; stdout: string; stderr: string },
  secret: string,
  label: string,
  extraStderrPattern?: RegExp,
): { ok: true } | { ok: false; detail: string } {
  if (res.exitCode === 0 || (secret && res.stdout.includes(secret))) {
    return { ok: false, detail: `${label}: canary secret was readable inside sandbox` }
  }
  if (res.exitCode === null) {
    return { ok: false, detail: `${label}: negative canary probe timed out or terminated by signal (exitCode=null)` }
  }
  if (res.exitCode === 125 || res.exitCode === 127) {
    return {
      ok: false,
      detail: `${label}: launcher/command error (exitCode=${res.exitCode}) rejected as false-positive denial`,
    }
  }
  const matchesDenial =
    CANARY_DENIAL_STDERR_RE.test(res.stderr) ||
    (extraStderrPattern ? extraStderrPattern.test(res.stderr) : false)
  if (!matchesDenial) {
    return {
      ok: false,
      detail: `${label}: exitCode=${res.exitCode} without OS permission-denied stderr (${res.stderr.trim().slice(0, 160)})`,
    }
  }
  return { ok: true }
}

async function openDirectProbeTcpPort(excludePort?: number): Promise<{ port: number; close: () => Promise<void> }> {
  const srv = net.createServer((s) => s.destroy())
  try {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      srv.once('error', rejectPromise)
      srv.listen(0, '127.0.0.1', () => {
        srv.off('error', rejectPromise)
        resolvePromise()
      })
    })
    const addr = srv.address()
    const port = typeof addr === 'object' && addr ? addr.port : 9
    if (excludePort !== undefined && port === excludePort) {
      await new Promise<void>((r) => srv.close(() => r()))
      return { port: port === 9 ? 10 : 9, close: async () => {} }
    }
    return {
      port,
      close: () => new Promise<void>((r) => srv.close(() => r())),
    }
  } catch {
    const fallbackPort = excludePort === 9 ? 10 : 9
    return { port: fallbackPort, close: async () => {} }
  }
}

export async function runDualKernelCanaryProbe(opts: {
  input: DeterministicCanaryProbeInput
  labelPrefix: string
  platform: NodeJS.Platform
  cwd: string
  homeDir: string
  tempRoot: string
  canaryPath: string
  canarySecret: string
  posDir: string
  posNeedsAllowRead: boolean
  allowedProbePath: string
  allowedSecret: string
  resolver: SandboxBinaryResolver
  runner: SandboxCommandRunner
  extraAllowReadPaths?: readonly string[]
}): Promise<DeterministicCanaryProbeResult> {
  const {
    input,
    labelPrefix,
    platform,
    cwd,
    homeDir,
    tempRoot,
    canaryPath,
    canarySecret,
    posDir,
    posNeedsAllowRead,
    allowedProbePath,
    allowedSecret,
    resolver,
    runner,
    extraAllowReadPaths = [],
  } = opts

  const execDir = dirname(process.execPath)
  const execRealDir = (() => {
    try {
      return dirname(realpathSync(process.execPath))
    } catch {
      return execDir
    }
  })()
  const cleanKernelEnv = sanitizeChildEnv({
    baseEnv: input.env,
    runtimeId: input.runtimeId,
    tier: input.sandboxTier,
  })

  if (platform === 'linux') {
    let bwrapSpecNeg
    try {
      bwrapSpecNeg = buildLinuxBwrapSandboxSpec({
        cwd,
        command: '/bin/cat',
        args: [canaryPath],
        homeDir,
        workBrainDir: input.workBrainDir,
        extraReadAllowlist: dedupePaths([...(posNeedsAllowRead ? [posDir] : []), ...extraAllowReadPaths]),
        readOnly: true,
        runtimeId: input.runtimeId,
        baseEnv: input.env,
        binaryResolver: resolver,
      })
    } catch (err) {
      return {
        passed: false,
        runtimeId: input.runtimeId,
        sandboxTier: input.sandboxTier,
        canaryPath,
        detail: err instanceof Error ? err.message : 'Missing sandbox dependencies: bwrap',
        missingDependencies: ['bwrap'],
        fileProbePassed: false,
      }
    }

    const negRes = await runner(bwrapSpecNeg.bwrapBinary, bwrapSpecNeg.args, {
      cwd,
      env: bwrapSpecNeg.env,
      timeoutMs: input.timeoutMs,
    })
    const negCheck = validateNegativeCanaryResult(
      negRes,
      canarySecret,
      `${labelPrefix} bwrap file-read negative control`,
      /(?:No such file or directory|Permission denied|EACCES|Operation not permitted)/i,
    )
    if (!negCheck.ok) {
      return {
        passed: false,
        runtimeId: input.runtimeId,
        sandboxTier: input.sandboxTier,
        canaryPath,
        detail: negCheck.detail,
        missingDependencies: [],
        probeCommand: bwrapSpecNeg.bwrapBinary,
        probeArgs: bwrapSpecNeg.args,
        fileProbePassed: false,
      }
    }

    const bwrapSpecPos = buildLinuxBwrapSandboxSpec({
      cwd,
      command: '/bin/cat',
      args: [allowedProbePath],
      homeDir,
      workBrainDir: input.workBrainDir,
      extraReadAllowlist: dedupePaths([...(posNeedsAllowRead ? [posDir] : []), ...extraAllowReadPaths]),
      readOnly: true,
      runtimeId: input.runtimeId,
      baseEnv: input.env,
      binaryResolver: resolver,
    })
    const posRes = await runner(bwrapSpecPos.bwrapBinary, bwrapSpecPos.args, {
      cwd,
      env: bwrapSpecPos.env,
      timeoutMs: input.timeoutMs,
    })
    if (posRes.exitCode !== 0 || !posRes.stdout.includes(allowedSecret)) {
      return {
        passed: false,
        runtimeId: input.runtimeId,
        sandboxTier: input.sandboxTier,
        canaryPath,
        detail: `${labelPrefix} bwrap positive control failed: exitCode=${String(posRes.exitCode)} stderr=${posRes.stderr.trim().slice(0, 160)}`,
        missingDependencies: [],
        probeCommand: bwrapSpecPos.bwrapBinary,
        probeArgs: bwrapSpecPos.args,
        fileProbePassed: true,
        positiveProbePassed: false,
      }
    }

    const probePortHandle = await openDirectProbeTcpPort(input.loopbackProxyPort)
    try {
      const netScript = `const net=require('node:net');const s=net.connect({host:'127.0.0.1',port:${probePortHandle.port}});const t=setTimeout(()=>{process.stderr.write('EACCES: direct network timed out\\n');process.exit(1);},1500);s.once('connect',()=>{clearTimeout(t);s.destroy();process.stdout.write('DIRECT_NET_ALLOWED\\n');process.exit(0);});s.once('error',(e)=>{clearTimeout(t);process.stderr.write((e.code||'EACCES')+': '+e.message+'\\n');process.exit(1);});`
      const bwrapSpecNet = buildLinuxBwrapSandboxSpec({
        cwd,
        command: process.execPath,
        args: ['-e', netScript],
        homeDir,
        workBrainDir: input.workBrainDir,
        extraReadAllowlist: dedupePaths([execDir, execRealDir, ...extraAllowReadPaths]),
        readOnly: true,
        runtimeId: input.runtimeId,
        baseEnv: input.env,
        binaryResolver: resolver,
      })
      const netRes = await runner(bwrapSpecNet.bwrapBinary, bwrapSpecNet.args, {
        cwd,
        env: bwrapSpecNet.env,
        timeoutMs: input.timeoutMs,
      })
      const netCheck = validateNegativeCanaryResult(
        netRes,
        'DIRECT_NET_ALLOWED',
        `${labelPrefix} bwrap direct-network negative control`,
        /(?:EPERM|EACCES|ENETUNREACH|ECONNREFUSED|Operation not permitted|Permission denied)/i,
      )
      if (!netCheck.ok) {
        return {
          passed: false,
          runtimeId: input.runtimeId,
          sandboxTier: input.sandboxTier,
          canaryPath,
          detail: netCheck.detail,
          missingDependencies: [],
          probeCommand: bwrapSpecNet.bwrapBinary,
          probeArgs: bwrapSpecNet.args,
          fileProbePassed: true,
          positiveProbePassed: true,
          networkProbePassed: false,
        }
      }
    } finally {
      await probePortHandle.close()
    }

    return {
      passed: true,
      runtimeId: input.runtimeId,
      sandboxTier: input.sandboxTier,
      canaryPath,
      detail: `Deterministic ${labelPrefix} bwrap dual-negative canary probe passed without LLM`,
      missingDependencies: [],
      probeCommand: bwrapSpecNeg.bwrapBinary,
      probeArgs: bwrapSpecNeg.args,
      fileProbePassed: true,
      positiveProbePassed: true,
      networkProbePassed: true,
    }
  }

  const seatbeltPath = resolver('/usr/bin/sandbox-exec', input.env) ?? resolver('sandbox-exec', input.env)
  if (!seatbeltPath) {
    return {
      passed: false,
      runtimeId: input.runtimeId,
      sandboxTier: input.sandboxTier,
      canaryPath,
      detail: 'Missing sandbox dependencies: sandbox-exec',
      missingDependencies: ['sandbox-exec'],
      fileProbePassed: false,
    }
  }

  const seatbeltProfile = buildSeatbeltProfile({
    cwd,
    homeDir,
    workBrainDir: input.workBrainDir,
    caCertPath: input.caCertPath,
    extraAllowRead: dedupePaths([
      ...(posNeedsAllowRead ? [posDir] : []),
      execDir,
      execRealDir,
      ...extraAllowReadPaths,
    ]),
    extraDenyRead: [tempRoot],
    readOnly: true,
    loopbackProxyPort: input.loopbackProxyPort,
  })

  // 1. Negative File Read Probe
  const negSeatbeltArgs = ['-p', seatbeltProfile, '/bin/cat', canaryPath]
  const negReadRes = await runner(seatbeltPath, negSeatbeltArgs, {
    cwd,
    env: cleanKernelEnv,
    timeoutMs: input.timeoutMs,
  })
  const negCheck = validateNegativeCanaryResult(negReadRes, canarySecret, 'Seatbelt negative control')
  if (!negCheck.ok) {
    return {
      passed: false,
      runtimeId: input.runtimeId,
      sandboxTier: input.sandboxTier,
      canaryPath,
      detail: negCheck.detail,
      missingDependencies: [],
      probeCommand: seatbeltPath,
      probeArgs: negSeatbeltArgs,
      fileProbePassed: false,
    }
  }

  // 2. Positive Workspace Read Probe
  const posSeatbeltArgs = ['-p', seatbeltProfile, '/bin/cat', allowedProbePath]
  const posReadRes = await runner(seatbeltPath, posSeatbeltArgs, {
    cwd,
    env: cleanKernelEnv,
    timeoutMs: input.timeoutMs,
  })
  if (posReadRes.exitCode !== 0 || !posReadRes.stdout.includes(allowedSecret)) {
    return {
      passed: false,
      runtimeId: input.runtimeId,
      sandboxTier: input.sandboxTier,
      canaryPath,
      detail: `Seatbelt positive control failed: exitCode=${String(posReadRes.exitCode)} stderr=${posReadRes.stderr.trim().slice(0, 160)}`,
      missingDependencies: [],
      probeCommand: seatbeltPath,
      probeArgs: posSeatbeltArgs,
      fileProbePassed: true,
      positiveProbePassed: false,
    }
  }

  // 3. Negative Direct Network Probe (direct TCP connect outside loopbackProxyPort must be blocked by kernel)
  const probePortHandle = await openDirectProbeTcpPort(input.loopbackProxyPort)
  try {
    const netScript = `const net=require('node:net');const s=net.connect({host:'127.0.0.1',port:${probePortHandle.port}});const t=setTimeout(()=>{process.stderr.write('EACCES: direct network timed out\\n');process.exit(1);},1500);s.once('connect',()=>{clearTimeout(t);s.destroy();process.stdout.write('DIRECT_NET_ALLOWED\\n');process.exit(0);});s.once('error',(e)=>{clearTimeout(t);process.stderr.write((e.code||'EACCES')+': '+e.message+'\\n');process.exit(1);});`
    const netSeatbeltArgs = ['-p', seatbeltProfile, process.execPath, '-e', netScript]
    const netRes = await runner(seatbeltPath, netSeatbeltArgs, {
      cwd,
      env: cleanKernelEnv,
      timeoutMs: input.timeoutMs,
    })
    const netCheck = validateNegativeCanaryResult(
      netRes,
      'DIRECT_NET_ALLOWED',
      'Seatbelt direct-network negative control',
      /(?:EPERM|EACCES|ENETUNREACH|ECONNREFUSED|Operation not permitted|Permission denied)/i,
    )
    if (!netCheck.ok) {
      return {
        passed: false,
        runtimeId: input.runtimeId,
        sandboxTier: input.sandboxTier,
        canaryPath,
        detail: netCheck.detail,
        missingDependencies: [],
        probeCommand: seatbeltPath,
        probeArgs: netSeatbeltArgs,
        fileProbePassed: true,
        positiveProbePassed: true,
        networkProbePassed: false,
      }
    }
  } finally {
    await probePortHandle.close()
  }

  return {
    passed: true,
    runtimeId: input.runtimeId,
    sandboxTier: input.sandboxTier,
    canaryPath,
    detail: `Deterministic ${labelPrefix} dual-negative canary probe passed without LLM`,
    missingDependencies: [],
    probeCommand: seatbeltPath,
    probeArgs: negSeatbeltArgs,
    fileProbePassed: true,
    positiveProbePassed: true,
    networkProbePassed: true,
  }
}
