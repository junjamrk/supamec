import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildLinuxBwrapSandboxSpec } from '../runtime/sandbox/srt-and-bwrap.ts'
import { buildSeatbeltProfile } from '../runtime/sandbox/seatbelt.ts'
import { defaultBinaryResolver, sanitizeChildEnv, type SandboxBinaryResolver } from '../runtime/sandbox/env.ts'
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'
import type { SkillScriptCommandRunner, SkillSummary } from './types.ts'

function probeSeatbeltUsable(sandboxExecPath: string): boolean {
  const probe = spawnSync(sandboxExecPath, ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return probe.status === 0
}

export function executeSandboxedSkillScript(params: {
  summary: SkillSummary
  safe: { fullPath: string; relPath: string }
  args?: readonly string[]
  timeoutMs?: number
  commandRunner?: SkillScriptCommandRunner
  binaryResolver?: SandboxBinaryResolver
}): {
  ok: boolean
  exitCode: number
  stdout: string
  stderr: string
  relPath: string
  sandbox: 'seatbelt' | 'bwrap'
} {
  const { summary, safe } = params
  if (!safe.relPath.startsWith('scripts/')) {
    throw new Error(`Skill script must reside under scripts/: '${safe.relPath}'`)
  }
  const st = statSync(safe.fullPath)
  if (!st.isFile()) {
    throw new Error(`Skill script is not a file: ${safe.relPath}`)
  }
  const skillDirReal = realpathSync(summary.dir)
  const timeoutMs = Math.max(500, Math.min(60_000, Math.floor(params.timeoutMs ?? 15_000)))
  const sandboxTmp = mkdtempSync(join(tmpdir(), 'aiu-skill-sb-'))
  try {
    const env = {
      ...sanitizeChildEnv({
        baseEnv: process.env,
        sessionTmpDir: sandboxTmp,
        runtimeId: `skill:${summary.name}`,
        tier: 'seatbelt_ro',
      }),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    }
    const isExecutable = (st.mode & 0o111) !== 0
    const baseCmd = isExecutable ? safe.fullPath : '/bin/sh'
    const baseArgs = isExecutable ? [...(params.args ?? [])] : [safe.fullPath, ...(params.args ?? [])]
    const resolver = params.binaryResolver ?? defaultBinaryResolver
    const runner = params.commandRunner

    if (process.platform === 'darwin') {
      const sandboxExec = resolver('/usr/bin/sandbox-exec', process.env)
      if (!sandboxExec) {
        throw new RuntimeSandboxError('sandbox_unavailable', {
          runtimeId: `skill:${summary.name}`,
          tier: 'seatbelt_ro',
          detail: '/usr/bin/sandbox-exec is unavailable; fail-closed without env_only fallback',
        })
      }
      const execRealDir = (() => {
        try {
          return dirname(realpathSync(process.execPath))
        } catch {
          return dirname(process.execPath)
        }
      })()
      const profile = buildSeatbeltProfile({
        extraAllowRead: [skillDirReal, dirname(process.execPath), execRealDir],
        readOnly: true,
        writableRoots: [],
        sessionTmpDir: sandboxTmp,
        allowNetwork: false,
      })
      const profilePath = join(sandboxTmp, 'skill.sb')
      writeFileSync(profilePath, profile, 'utf8')

      if (sandboxExec && probeSeatbeltUsable(sandboxExec)) {
        const execArgs = ['-f', profilePath, baseCmd, ...baseArgs]
        if (runner) {
          const runRes = runner(sandboxExec, execArgs, {
            cwd: skillDirReal,
            env,
            timeoutMs,
            sandbox: 'seatbelt',
            profilePath,
            profile,
          })
          return {
            ok: runRes.exitCode === 0,
            exitCode: runRes.exitCode,
            stdout: runRes.stdout,
            stderr: runRes.stderr,
            relPath: safe.relPath,
            sandbox: 'seatbelt',
          }
        }
        const res = spawnSync(sandboxExec, execArgs, {
          cwd: skillDirReal,
          env,
          encoding: 'utf8',
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        const exitCode = res.status ?? (res.error ? 1 : 0)
        return {
          ok: exitCode === 0 && !res.error,
          exitCode,
          stdout: res.stdout ?? '',
          stderr: res.error ? `${res.stderr ?? ''}\n${res.error.message}`.trim() : (res.stderr ?? ''),
          relPath: safe.relPath,
          sandbox: 'seatbelt',
        }
      }

      if (runner) {
        // Test-only injectable commandRunner seam exclusively for NESTED_SEATBELT environments.
        const runRes = runner(baseCmd, baseArgs, {
          cwd: skillDirReal,
          env,
          timeoutMs,
          sandbox: 'seatbelt',
          profilePath,
          profile,
        })
        return {
          ok: runRes.exitCode === 0,
          exitCode: runRes.exitCode,
          stdout: runRes.stdout,
          stderr: runRes.stderr,
          relPath: safe.relPath,
          sandbox: 'seatbelt',
        }
      }

      throw new RuntimeSandboxError('nested_sandbox_forbidden', {
        runtimeId: `skill:${summary.name}`,
        tier: 'seatbelt_ro',
        detail: 'macOS sandbox-exec failed (nested sandbox_apply denied); fail-closed without env_only fallback',
      })
    }

    if (process.platform === 'linux') {
      const bwrapSpec = buildLinuxBwrapSandboxSpec({
        cwd: skillDirReal,
        command: baseCmd,
        args: baseArgs,
        sessionTmpDir: sandboxTmp,
        readOnly: true,
        runtimeId: `skill:${summary.name}`,
        baseEnv: process.env,
        binaryResolver: resolver,
      })
      if (runner) {
        const runRes = runner(bwrapSpec.bwrapBinary, bwrapSpec.args, {
          cwd: skillDirReal,
          env: bwrapSpec.env,
          timeoutMs,
          sandbox: 'bwrap',
        })
        return { ok: runRes.exitCode === 0, exitCode: runRes.exitCode, stdout: runRes.stdout, stderr: runRes.stderr, relPath: safe.relPath, sandbox: 'bwrap' }
      }
      const res = spawnSync(bwrapSpec.bwrapBinary, bwrapSpec.args, {
        cwd: skillDirReal,
        env: bwrapSpec.env,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const exitCode = res.status ?? (res.error ? 1 : 0)
      return {
        ok: exitCode === 0 && !res.error,
        exitCode,
        stdout: res.stdout ?? '',
        stderr: res.error ? `${res.stderr ?? ''}\n${res.error.message}`.trim() : (res.stderr ?? ''),
        relPath: safe.relPath,
        sandbox: 'bwrap',
      }
    }

    throw new RuntimeSandboxError('sandbox_unavailable', {
      runtimeId: `skill:${summary.name}`,
      tier: 'seatbelt_ro',
      detail: `No OS sandbox available on platform '${process.platform}'; fail-closed without env_only fallback`,
    })
  } finally {
    rmSync(sandboxTmp, { recursive: true, force: true })
  }
}
