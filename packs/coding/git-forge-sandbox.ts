import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import {
  buildLinuxBwrapSandboxSpec,
  buildSeatbeltProfile,
  defaultBinaryResolver,
  RuntimeSandboxError,
  type SandboxBinaryResolver,
  sanitizeChildEnv,
} from '../../core/sdk/index.ts'
import type { SandboxTestResult, SyncSandboxCommandRunner } from './git-forge-types.ts'

const defaultSyncSandboxRunner: SyncSandboxCommandRunner = (command, args, opts) => {
  const res = spawnSync(command, [...args], {
    cwd: opts.cwd,
    env: opts.env,
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 60_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return {
    exitCode: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.error ? `${res.stderr ?? ''}\n${res.error.message}`.trim() : (res.stderr ?? ''),
    ...(res.error ? { error: res.error } : {}),
  }
}

function joinTmpDir(): string {
  return resolve(tmpdir(), 'aiu-forge-sb-')
}

export function runCommandInSanitizedSandbox(input: {
  cwd: string
  command: string
  args?: readonly string[]
  timeoutMs?: number
  readOnly?: boolean
  allowNetwork?: boolean
  commandRunner?: SyncSandboxCommandRunner
  binaryResolver?: SandboxBinaryResolver
  platform?: NodeJS.Platform
}): SandboxTestResult {
  const tier = input.readOnly ? 'seatbelt_ro' : 'seatbelt_rw'
  if (!input.command || input.command.includes('\0')) {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: 'coding-test-runner',
      tier,
      detail: 'Invalid command for runSandboxTests',
    })
  }
  const cwd = resolve(input.cwd)
  if (!existsSync(cwd)) {
    throw new Error(`Sandbox test cwd does not exist: ${cwd}`)
  }
  const cwdReal = realpathSync(cwd)
  if (/(?:^|[\\/])private-brain(?:$|[\\/])/iu.test(cwdReal)) {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: 'coding-test-runner',
      tier,
      detail: `Access to private-brain is strictly forbidden: '${cwdReal}'`,
    })
  }

  const sandboxTmp = mkdtempSync(joinTmpDir())
  const resolver = input.binaryResolver ?? defaultBinaryResolver
  const runner = input.commandRunner ?? defaultSyncSandboxRunner
  const platform = input.platform ?? process.platform

  try {
    if (platform === 'darwin') {
      const seatbeltBin =
        resolver('/usr/bin/sandbox-exec', process.env) ?? resolver('sandbox-exec', process.env)
      if (!seatbeltBin) {
        throw new RuntimeSandboxError('sandbox_unavailable', {
          runtimeId: 'coding-test-runner',
          tier,
          detail: 'macOS sandbox-exec binary is unavailable (fail-closed; zero unsandboxed fallback)',
        })
      }
      const env = {
        ...sanitizeChildEnv({
          baseEnv: process.env,
          sessionTmpDir: sandboxTmp,
          runtimeId: 'coding-test-runner',
          tier,
        }),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
      }
      const execRealDir = (() => {
        try {
          return dirname(realpathSync(process.execPath))
        } catch {
          return dirname(process.execPath)
        }
      })()
      const profile = buildSeatbeltProfile({
        cwd: cwdReal,
        extraAllowRead: [cwdReal, dirname(process.execPath), execRealDir],
        readOnly: input.readOnly ?? false,
        writableRoots: input.readOnly ? [] : [cwdReal],
        sessionTmpDir: sandboxTmp,
        allowNetwork: input.allowNetwork ?? false,
      })
      const profilePath = resolve(sandboxTmp, 'forge-test.sb')
      writeFileSync(profilePath, profile, { encoding: 'utf8', mode: 0o600 })
      const execArgs = ['-f', profilePath, input.command, ...(input.args ?? [])]
      const res = runner(seatbeltBin, execArgs, {
        cwd: cwdReal,
        env,
        timeoutMs: input.timeoutMs,
      })
      if (
        !input.commandRunner
        && (res.error || (res.exitCode === 71 && /sandbox_apply:\s*Operation not permitted/i.test(res.stderr)))
      ) {
        throw new RuntimeSandboxError('sandbox_unavailable', {
          runtimeId: 'coding-test-runner',
          tier,
          detail: 'sandbox-exec failed with nested sandbox_apply Operation not permitted (fail-closed; zero unsandboxed fallback)',
        })
      }
      const exitCode = res.exitCode ?? 1
      return {
        exitCode,
        passed: exitCode === 0 && !res.error,
        stdout: res.stdout,
        stderr: res.stderr,
      }
    }

    if (platform === 'linux') {
      const bwrapSpec = buildLinuxBwrapSandboxSpec({
        cwd: cwdReal,
        command: input.command,
        args: input.args,
        sessionTmpDir: sandboxTmp,
        readOnly: input.readOnly ?? false,
        runtimeId: 'coding-test-runner',
        baseEnv: process.env,
        binaryResolver: resolver,
      })
      const env = {
        ...bwrapSpec.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
      }
      const res = runner(bwrapSpec.bwrapBinary, bwrapSpec.args, {
        cwd: cwdReal,
        env,
        timeoutMs: input.timeoutMs,
      })
      const exitCode = res.exitCode ?? 1
      return {
        exitCode,
        passed: exitCode === 0 && !res.error,
        stdout: res.stdout,
        stderr: res.stderr,
      }
    }

    throw new RuntimeSandboxError('sandbox_unavailable', {
      runtimeId: 'coding-test-runner',
      tier,
      detail: `No OS sandbox available for platform '${platform}' (fail-closed; zero unsandboxed fallback)`,
    })
  } finally {
    rmSync(sandboxTmp, { recursive: true, force: true })
  }
}
