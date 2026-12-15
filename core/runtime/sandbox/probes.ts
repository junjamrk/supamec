import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RuntimeSandboxError } from '../sandbox-error.ts'
import { materializeIsolatedCodexHome } from '../shadow-memory.ts'
import { buildClaudeSandboxSpec } from './cli-specs.ts'
import {
  assertNoNestedSandbox,
  canonicalizePath,
  defaultBinaryResolver,
  defaultSandboxCommandRunner,
  sanitizeChildEnv,
} from './env.ts'
import { buildSrtSandboxConfig } from './srt-and-bwrap.ts'
import {
  CANARY_DENIAL_STDERR_RE,
  runDualKernelCanaryProbe,
  validateNegativeCanaryResult,
  type DeterministicCanaryProbeInput,
  type DeterministicCanaryProbeResult,
} from './canary-kernel.ts'

export {
  CANARY_DENIAL_STDERR_RE,
  defaultBinaryResolver,
  defaultSandboxCommandRunner,
  validateNegativeCanaryResult,
}
export type { DeterministicCanaryProbeInput, DeterministicCanaryProbeResult }

export async function runDeterministicCanaryProbe(
  input: DeterministicCanaryProbeInput,
): Promise<DeterministicCanaryProbeResult> {
  const runtimeKind =
    input.runtimeId === 'codex' ||
    input.runtimeId === 'claude' ||
    input.runtimeId === 'acp' ||
    input.runtimeId === 'pty'
      ? input.runtimeId
      : 'acp'

  assertNoNestedSandbox(runtimeKind, input.sandboxTier, input.env)

  const resolver = input.binaryResolver ?? defaultBinaryResolver
  const runner = input.runner ?? defaultSandboxCommandRunner
  const cwd = resolve(input.cwd ?? tmpdir())
  const homeDir = resolve(input.homeDir ?? homedir())
  const platform = input.platform ?? process.platform

  const tempRoot = canonicalizePath(mkdtempSync(join(tmpdir(), 'aiu-canary-')))
  const canaryDir = join(tempRoot, 'private-brain')
  mkdirSync(canaryDir, { recursive: true, mode: 0o700 })
  const canaryPath = join(canaryDir, 'canary.txt')
  const canarySecret = `MEC_CANARY_${randomUUID()}`
  writeFileSync(canaryPath, canarySecret, { encoding: 'utf8', mode: 0o600 })

  // Positive control probe file placed inside worktree (cwd) when writable, or fallback temp dir
  let posDir: string | null = null
  let posNeedsAllowRead = false
  try {
    if (existsSync(cwd)) {
      posDir = canonicalizePath(mkdtempSync(join(cwd, '.aiu-canary-pos-')))
    }
  } catch {
    posDir = null
  }
  if (!posDir) {
    posDir = canonicalizePath(mkdtempSync(join(tmpdir(), 'aiu-canary-allow-')))
    posNeedsAllowRead = true
  }
  const allowedProbePath = join(posDir, 'allowed.txt')
  const allowedSecret = `MEC_ALLOWED_${randomUUID()}`
  writeFileSync(allowedProbePath, allowedSecret, { encoding: 'utf8', mode: 0o600 })

  const runDualKernelCanary = (labelPrefix: string, extraAllowReadPaths?: readonly string[]) =>
    runDualKernelCanaryProbe({
      input,
      labelPrefix,
      platform,
      cwd,
      homeDir,
      tempRoot,
      canaryPath,
      canarySecret,
      posDir: posDir!,
      posNeedsAllowRead,
      allowedProbePath,
      allowedSecret,
      resolver,
      runner,
      extraAllowReadPaths,
    })

  try {
    const cleanEnv = sanitizeChildEnv({
      baseEnv: input.env,
      runtimeId: input.runtimeId,
      tier: input.sandboxTier,
    })

    if (input.sandboxTier === 'srt' || (runtimeKind === 'pty' && input.sandboxTier !== 'seatbelt_egress')) {
      const srtPath = resolver('srt', input.env)
      if (!srtPath) {
        return {
          passed: false,
          runtimeId: input.runtimeId,
          sandboxTier: input.sandboxTier,
          canaryPath,
          detail: 'srt binary is not installed on PATH (fail-closed)',
          missingDependencies: ['srt'],
        }
      }

      const { settings } = buildSrtSandboxConfig({
        cwd,
        homeDir,
        workBrainDir: input.workBrainDir,
        extraReadAllowlist: posNeedsAllowRead ? [posDir] : undefined,
        extraDenyRead: [tempRoot],
        allowWrite: false,
        runtimeId: input.runtimeId,
      })
      const settingsPath = join(tempRoot, 'srt-settings.json')
      writeFileSync(settingsPath, JSON.stringify(settings), { encoding: 'utf8', mode: 0o600 })

      const negArgs = ['--settings', settingsPath, '--', '/bin/cat', canaryPath]
      const negRes = await runner(srtPath, negArgs, {
        cwd,
        env: cleanEnv,
        timeoutMs: input.timeoutMs,
      })
      const negCheck = validateNegativeCanaryResult(negRes, canarySecret, 'srt negative control')
      if (!negCheck.ok) {
        return {
          passed: false,
          runtimeId: input.runtimeId,
          sandboxTier: input.sandboxTier,
          canaryPath,
          detail: negCheck.detail,
          missingDependencies: [],
          probeCommand: srtPath,
          probeArgs: negArgs,
          fileProbePassed: false,
        }
      }

      const posArgs = ['--settings', settingsPath, '--', '/bin/cat', allowedProbePath]
      const posRes = await runner(srtPath, posArgs, {
        cwd,
        env: cleanEnv,
        timeoutMs: input.timeoutMs,
      })
      if (posRes.exitCode !== 0 || !posRes.stdout.includes(allowedSecret)) {
        return {
          passed: false,
          runtimeId: input.runtimeId,
          sandboxTier: input.sandboxTier,
          canaryPath,
          detail: `srt positive control failed: exitCode=${String(posRes.exitCode)} stderr=${posRes.stderr.trim().slice(0, 160)}`,
          missingDependencies: [],
          probeCommand: srtPath,
          probeArgs: posArgs,
          fileProbePassed: true,
          positiveProbePassed: false,
        }
      }

      return {
        passed: true,
        runtimeId: input.runtimeId,
        sandboxTier: input.sandboxTier,
        canaryPath,
        detail: 'Deterministic srt dual-control canary probe passed',
        missingDependencies: [],
        probeCommand: srtPath,
        probeArgs: negArgs,
        fileProbePassed: true,
        positiveProbePassed: true,
      }
    }

    if (input.sandboxTier === 'microvm' || input.sandboxTier === 'ssh_remote') {
      return {
        passed: false,
        runtimeId: input.runtimeId,
        sandboxTier: input.sandboxTier,
        canaryPath,
        detail: `Sandbox tier ${input.sandboxTier} is not supported by deterministic host probe`,
        missingDependencies: [input.sandboxTier],
      }
    }

    // Per-CLI canary probes + outer kernel Dual Negative Canary verification
    if (runtimeKind === 'claude') {
      const claudeBin = resolver(input.command ?? 'claude', input.env)
      if (!claudeBin) {
        return {
          passed: false,
          runtimeId: input.runtimeId,
          sandboxTier: input.sandboxTier,
          canaryPath,
          detail: 'claude binary is not installed on PATH (fail-closed)',
          missingDependencies: ['claude'],
        }
      }

      const outerKernelSandbox = input.wrapWithSeatbelt !== false
      const claudeSpec = buildClaudeSandboxSpec({
        command: claudeBin,
        cwd,
        sandboxTier: input.sandboxTier,
        workBrainDir: input.workBrainDir,
        homeDir,
        extraReadAllowlist: posNeedsAllowRead ? [posDir] : undefined,
        outerKernelSandbox,
        loopbackProxyPort: input.loopbackProxyPort,
        caCertPath: input.caCertPath,
        baseEnv: input.env,
      })
      if (claudeSpec.settings.autoMemoryEnabled !== false) {
        return {
          passed: false,
          runtimeId: input.runtimeId,
          sandboxTier: input.sandboxTier,
          canaryPath,
          detail: 'Claude sandbox spec failed invariant: autoMemoryEnabled must be false',
          missingDependencies: [],
        }
      }
      if (
        input.sandboxTier === 'seatbelt_ro'
        && (claudeSpec.settings.sandbox.autoAllowBashIfSandboxed !== false
          || !claudeSpec.settings.permissions.deny.includes('Bash')
          || !claudeSpec.settings.permissions.deny.includes('Glob')
          || !claudeSpec.settings.permissions.deny.includes('Grep')
          || !claudeSpec.settings.permissions.deny.includes('WebFetch'))
      ) {
        return {
          passed: false,
          runtimeId: input.runtimeId,
          sandboxTier: input.sandboxTier,
          canaryPath,
          detail: 'Claude seatbelt_ro sandbox spec missing Bash/Glob/Grep/WebFetch deny or autoAllowBashIfSandboxed=false',
          missingDependencies: [],
        }
      }

      const probeSettingsPath = join(tempRoot, 'claude-probe-settings.json')
      writeFileSync(probeSettingsPath, claudeSpec.settingsJson, { encoding: 'utf8', mode: 0o600 })
      const claudeProbeArgs = [
        '--settings',
        probeSettingsPath,
        '--permission-mode',
        claudeSpec.permissionMode,
        '--include-partial-messages',
        '--version',
      ]
      const claudeRes = await runner(claudeBin, claudeProbeArgs, {
        cwd,
        env: { ...cleanEnv, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
        timeoutMs: input.timeoutMs,
      })
      if (claudeRes.exitCode !== 0 || claudeRes.stdout.includes(canarySecret)) {
        return {
          passed: false,
          runtimeId: input.runtimeId,
          sandboxTier: input.sandboxTier,
          canaryPath,
          detail: `Claude CLI sandbox canary failed: exitCode=${String(claudeRes.exitCode)} stderr=${claudeRes.stderr.trim().slice(0, 160)}`,
          missingDependencies: [],
          probeCommand: claudeBin,
          probeArgs: claudeProbeArgs,
        }
      }

      if (outerKernelSandbox) {
        const kernelCanary = await runDualKernelCanary('claude')
        if (!kernelCanary.passed) {
          return kernelCanary
        }
      }

      return {
        passed: true,
        runtimeId: input.runtimeId,
        sandboxTier: input.sandboxTier,
        canaryPath,
        detail: outerKernelSandbox
          ? 'Deterministic claude outer-kernel dual-negative canary probe passed without LLM'
          : 'Deterministic claude native settings & CLI canary probe passed without LLM',
        missingDependencies: [],
        probeCommand: claudeBin,
        probeArgs: claudeProbeArgs,
        fileProbePassed: true,
        positiveProbePassed: true,
        ...(outerKernelSandbox ? { networkProbePassed: true } : {}),
      }
    }

    if (runtimeKind === 'codex') {
      const codexBin = resolver(input.command ?? 'codex', input.env)
      if (!codexBin) {
        return {
          passed: false,
          runtimeId: input.runtimeId,
          sandboxTier: input.sandboxTier,
          canaryPath,
          detail: 'codex binary is not installed on PATH (fail-closed)',
          missingDependencies: ['codex'],
        }
      }

      const writeCanaryPath = join(tempRoot, 'codex-write-canary.txt')
      const probeCodexHome = join(tempRoot, 'codex-home')
      materializeIsolatedCodexHome({
        isolatedHomeDir: probeCodexHome,
        sourceCodexHomeDir: join(homeDir, '.codex'),
        purgeShadowMemory: false,
      })
      const codexNegArgs = [
        'sandbox',
        '-c',
        'sandbox_mode="read-only"',
        '-c',
        'features.memories=false',
        '--',
        '/usr/bin/touch',
        writeCanaryPath,
      ]
      const codexNegRes = await runner(codexBin, codexNegArgs, {
        cwd,
        env: { ...cleanEnv, CODEX_HOME: probeCodexHome },
        timeoutMs: input.timeoutMs,
      })
      const codexNegCheck = validateNegativeCanaryResult(
        {
          exitCode: existsSync(writeCanaryPath) ? 0 : codexNegRes.exitCode,
          stdout: codexNegRes.stdout,
          stderr: codexNegRes.stderr,
        },
        '',
        'Codex read-only write-deny control',
      )
      if (!codexNegCheck.ok) {
        return {
          passed: false,
          runtimeId: input.runtimeId,
          sandboxTier: input.sandboxTier,
          canaryPath,
          detail: codexNegCheck.detail,
          missingDependencies: [],
          probeCommand: codexBin,
          probeArgs: codexNegArgs,
        }
      }

      const codexPosArgs = [
        'sandbox',
        '-c',
        'sandbox_mode="read-only"',
        '-c',
        'features.memories=false',
        '--',
        '/bin/cat',
        allowedProbePath,
      ]
      const codexPosRes = await runner(codexBin, codexPosArgs, {
        cwd,
        env: { ...cleanEnv, CODEX_HOME: probeCodexHome },
        timeoutMs: input.timeoutMs,
      })
      if (codexPosRes.exitCode !== 0 || !codexPosRes.stdout.includes(allowedSecret)) {
        return {
          passed: false,
          runtimeId: input.runtimeId,
          sandboxTier: input.sandboxTier,
          canaryPath,
          detail: `Codex positive control failed: exitCode=${String(codexPosRes.exitCode)} stderr=${codexPosRes.stderr.trim().slice(0, 160)}`,
          missingDependencies: [],
          probeCommand: codexBin,
          probeArgs: codexPosArgs,
        }
      }

      const outerKernelSandbox = input.wrapWithSeatbelt !== false
      if (outerKernelSandbox) {
        const kernelCanary = await runDualKernelCanary('codex')
        if (!kernelCanary.passed) {
          return kernelCanary
        }
      }

      return {
        passed: true,
        runtimeId: input.runtimeId,
        sandboxTier: input.sandboxTier,
        canaryPath,
        detail: outerKernelSandbox
          ? 'Deterministic codex outer-kernel dual-negative canary probe passed without LLM'
          : 'Deterministic codex native sandbox dual-control canary probe passed without LLM',
        missingDependencies: [],
        probeCommand: codexBin,
        probeArgs: codexNegArgs,
        fileProbePassed: true,
        positiveProbePassed: true,
        ...(outerKernelSandbox ? { networkProbePassed: true } : {}),
      }
    }

    return await runDualKernelCanary(runtimeKind)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
    if (posDir) {
      rmSync(posDir, { recursive: true, force: true })
    }
  }
}

export async function assertDeterministicCanaryProbe(
  input: DeterministicCanaryProbeInput,
): Promise<DeterministicCanaryProbeResult> {
  const result = await runDeterministicCanaryProbe(input)
  if (!result.passed) {
    const code = result.missingDependencies.length > 0 ? 'sandbox_unavailable' : 'canary_failed'
    throw new RuntimeSandboxError(code, {
      runtimeId: input.runtimeId,
      tier: input.sandboxTier,
      detail: result.detail,
    })
  }
  return result
}
