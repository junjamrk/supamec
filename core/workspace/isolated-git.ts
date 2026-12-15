import { execFileSync } from 'node:child_process'
import { sanitizeChildEnv } from '../runtime/sandbox/env.ts'

export function isolatedGitEnv(extra?: Record<string, string>): Record<string, string> {
  const safeExtra: Record<string, string> = {}
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (typeof value !== 'string') continue
      if (/(?:token|secret|key|password|auth|cookie|credential)/iu.test(key)) continue
      safeExtra[key] = value
    }
  }
  const clean = sanitizeChildEnv({
    baseEnv: process.env,
    envAllowlist: safeExtra,
    runtimeId: 'git-worktree',
    tier: 'seatbelt_rw',
  })
  return {
    ...clean,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  }
}

export function runIsolatedGit(
  cwd: string,
  args: readonly string[],
  opts: { allowExit1?: boolean; extraEnv?: Record<string, string> } = {},
): string {
  try {
    return execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], {
      encoding: 'utf8',
      env: isolatedGitEnv(opts.extraEnv),
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    })
  } catch (err) {
    if (opts.allowExit1 && err && typeof err === 'object' && 'status' in err && (err as { status?: number }).status === 1) {
      const stdout = (err as { stdout?: unknown }).stdout
      return typeof stdout === 'string' ? stdout : Buffer.isBuffer(stdout) ? stdout.toString('utf8') : ''
    }
    throw err
  }
}
