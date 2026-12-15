import { immutableSet } from '../../sdk/collections.ts'
import { canonicalMecEnv, matchesOwnerCredential, readMecEnv } from '../../bootstrap/legacy-compat.ts'
import { spawn } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { RuntimeSensitivity, SandboxTier } from '../adapter.ts'
import { RuntimeSandboxError } from '../sandbox-error.ts'

export const ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'TERM',
  'TMPDIR',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'http_proxy',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
  'GIT_SSL_CAINFO',
  'CURL_CA_BUNDLE',
  'REQUESTS_CA_BUNDLE',
  'CARGO_HTTP_CAINFO',
  'DENO_CERT',
  'MEC_EGRESS_PROXY_PORT',
  'MEC_EGRESS_PROXY_URL',
]

const ENV_ALLOWLIST_SET = immutableSet<string>(ENV_ALLOWLIST)

const ALWAYS_STRIPPED_ENV_KEY_PATTERNS: readonly RegExp[] = [
  /^MEC_CORE_TOKEN$/i,
  /^AIU_GATEWAY_/i,
  /^OPENAI_API_KEY$/i,
  /^ANTHROPIC_API_KEY$/i,
  /^SSH_AUTH_SOCK$/i,
  /^X_MEC_TOKEN$/i,
  /^MEC_API_TOKEN$/i,
  /^MEC_VAULT_/i,
  /^MEC_SECRET_/i,
  /^MEC_GATEWAY_/i,
  /^VAULT_/i,
  /^SUPERAGENT_VAULT_/i,
  /^KEYCHAIN_/i,
  /^TENANT_ACCESS_TOKEN$/i,
  /^USER_ACCESS_TOKEN$/i,
  /^APP_SECRET$/i,
  /^MEC_PRIVATE_BRAIN/i,
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^AWS_/i,
  /^[A-Z0-9_]+_(?:SECRET|TOKEN|API_KEY|COOKIE|PASSWORD|CREDENTIAL)$/i,
]

const HARD_BANNED_OVERRIDE_ENV_KEY_PATTERNS: readonly RegExp[] = [
  /^MEC_CORE_TOKEN$/i,
  /^AIU_GATEWAY_/i,
  /^OPENAI_API_KEY$/i,
  /^ANTHROPIC_API_KEY$/i,
  /^SSH_AUTH_SOCK$/i,
  /^X_MEC_TOKEN$/i,
  /^MEC_API_TOKEN$/i,
  /^MEC_VAULT_/i,
  /^MEC_SECRET_/i,
  /^MEC_GATEWAY_/i,
  /^VAULT_/i,
  /^SUPERAGENT_VAULT_/i,
  /^KEYCHAIN_/i,
  /^TENANT_ACCESS_TOKEN$/i,
  /^USER_ACCESS_TOKEN$/i,
  /^APP_SECRET$/i,
  /^MEC_PRIVATE_BRAIN/i,
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^AWS_/i,
  /^[A-Z0-9_]+_(?:SECRET|TOKEN|API_KEY|COOKIE|PASSWORD|CREDENTIAL)$/i,
]

const EXPLICIT_SCOPED_SESSION_TOKEN_KEYS = immutableSet<string>([
  'MEC_SESSION_TOKEN',
  'MEC_MCP_SESSION_TOKEN',
])

function isAllowedExplicitOverrideKey(
  key: string,
  val: string,
  baseEnv: NodeJS.ProcessEnv,
): boolean {
  if (EXPLICIT_SCOPED_SESSION_TOKEN_KEYS.has(key.toUpperCase())) {
    const trimmed = val.trim()
    if (!trimmed) return false
    return !matchesOwnerCredential(baseEnv, trimmed)
  }
  return !HARD_BANNED_OVERRIDE_ENV_KEY_PATTERNS.some((re) => re.test(key))
}

export type SandboxBinaryResolver = (binary: string, env?: NodeJS.ProcessEnv) => string | null

export type SandboxCommandRunner = (
  command: string,
  args: readonly string[],
  opts: { cwd: string; env: Record<string, string>; timeoutMs?: number },
) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>

export function canonicalizePath(targetPath: string): string {
  const abs = resolve(targetPath)
  if (existsSync(abs)) {
    try {
      return realpathSync(abs)
    } catch {
      return abs
    }
  }
  // Walk up until an existing ancestor is found so `/var/...` resolves to `/private/var/...`
  const parts: string[] = []
  let cur = abs
  while (!existsSync(cur)) {
    const parent = dirname(cur)
    if (parent === cur) {
      return abs
    }
    parts.unshift(basename(cur))
    cur = parent
  }
  try {
    return join(realpathSync(cur), ...parts)
  } catch {
    return abs
  }
}

export function dedupePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const p of paths) {
    const resolved = resolve(p)
    if (!seen.has(resolved)) {
      seen.add(resolved)
      out.push(resolved)
    }
    const canonical = canonicalizePath(resolved)
    if (!seen.has(canonical)) {
      seen.add(canonical)
      out.push(canonical)
    }
  }
  return out
}

export function isPathInside(candidatePath: string, parentDir: string): boolean {
  const cand = canonicalizePath(candidatePath)
  const parent = canonicalizePath(parentDir)
  return cand === parent || cand.startsWith(`${parent}/`)
}

export function containsPrivateBrainSegment(value: string): boolean {
  return /(?:^|[/\\])private-brain(?:[/\\]|$)/i.test(value)
}

export function assertNotPrivateBrain(targetPath: string, runtimeId: string, tier: SandboxTier): void {
  if (containsPrivateBrainSegment(targetPath)) {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId,
      tier,
      detail: `Access to private-brain is strictly forbidden for external runtime: ${targetPath}`,
    })
  }
}

export function defaultBinaryResolver(
  binary: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (!binary.trim()) return null
  if (binary.includes('/')) {
    try {
      accessSync(binary, fsConstants.X_OK)
      return binary
    } catch {
      return null
    }
  }
  const pathEnv = env.PATH ?? process.env.PATH ?? ''
  for (const dir of pathEnv.split(':')) {
    if (!dir) continue
    const candidate = join(dir, binary)
    try {
      accessSync(candidate, fsConstants.X_OK)
      return candidate
    } catch {
      // continue searching
    }
  }
  return null
}

export const defaultSandboxCommandRunner: SandboxCommandRunner = (command, args, opts) => {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timeoutMs = opts.timeoutMs ?? 8_000
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      resolvePromise({ exitCode: null, stdout, stderr: `${stderr}\nprobe timed out` })
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise({ exitCode: null, stdout, stderr: err.message })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise({ exitCode: code, stdout, stderr })
    })
  })
}

export function assertNoNestedSandbox(
  runtimeKind: 'codex' | 'claude' | 'acp' | 'pty',
  sandboxTier: SandboxTier,
  env?: NodeJS.ProcessEnv,
): void {
  if (runtimeKind !== 'codex' && runtimeKind !== 'claude') {
    return
  }
  if (sandboxTier === 'srt') {
    throw new RuntimeSandboxError('nested_sandbox_forbidden', {
      runtimeId: runtimeKind,
      tier: sandboxTier,
      detail: `${runtimeKind} must use native sandboxing ONLY; wrapping inside srt (sandbox-exec) is forbidden`,
    })
  }
  if (
    env &&
    (env.SRT_ACTIVE === '1' ||
      env.SANDBOX_RUNTIME === 'srt' ||
      readMecEnv(env, 'MEC_SANDBOX_WRAPPER') === 'srt')
  ) {
    throw new RuntimeSandboxError('nested_sandbox_forbidden', {
      runtimeId: runtimeKind,
      tier: sandboxTier,
      detail: `Detected active srt wrapper in environment while starting native-sandboxed ${runtimeKind}`,
    })
  }
}

export function assertSensitivityAllowed(
  runtimeId: string,
  sandboxTier: SandboxTier,
  maxSensitivity?: RuntimeSensitivity,
): void {
  if (maxSensitivity === 'l4') {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId,
      tier: sandboxTier,
      detail: 'L4 sensitivity data is strictly forbidden in external runtime adapters',
    })
  }
}

export function buildLoopbackProxyEnvOverrides(opts: {
  loopbackProxyPort?: number
  caCertPath?: string
  egressSessionToken?: string
  udsProxySocketPath?: string
  runtimeId?: string
  tier?: SandboxTier
} = {}): Record<string, string> {
  const runtimeId = opts.runtimeId ?? 'runtime'
  const tier = opts.tier ?? 'seatbelt_ro'
  const out: Record<string, string> = {}

  if (opts.caCertPath) {
    assertNotPrivateBrain(opts.caCertPath, runtimeId, tier)
    const certAbs = resolve(opts.caCertPath)
    out.SSL_CERT_FILE = certAbs
    out.NODE_EXTRA_CA_CERTS = certAbs
    out.GIT_SSL_CAINFO = certAbs
    out.CURL_CA_BUNDLE = certAbs
    out.REQUESTS_CA_BUNDLE = certAbs
    out.CARGO_HTTP_CAINFO = certAbs
    out.DENO_CERT = certAbs
  }

  if (opts.udsProxySocketPath) {
    assertNotPrivateBrain(opts.udsProxySocketPath, runtimeId, tier)
    out.MEC_EGRESS_PROXY_SOCKET = resolve(opts.udsProxySocketPath)
  }

  if (opts.loopbackProxyPort !== undefined) {
    if (!Number.isInteger(opts.loopbackProxyPort) || opts.loopbackProxyPort < 1 || opts.loopbackProxyPort > 65535) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId,
        tier,
        detail: `Invalid loopbackProxyPort: ${String(opts.loopbackProxyPort)}`,
      })
    }
    const authPart = opts.egressSessionToken ? `mec:${encodeURIComponent(opts.egressSessionToken)}@` : ''
    const proxyUrl = `http://${authPart}127.0.0.1:${opts.loopbackProxyPort}`
    out.HTTP_PROXY = proxyUrl
    out.HTTPS_PROXY = proxyUrl
    out.http_proxy = proxyUrl
    out.https_proxy = proxyUrl
    out.MEC_EGRESS_PROXY_PORT = String(opts.loopbackProxyPort)
    out.MEC_EGRESS_PROXY_URL = `http://127.0.0.1:${opts.loopbackProxyPort}`
  }

  return out
}

export function sanitizeChildEnv(opts: {
  baseEnv?: NodeJS.ProcessEnv
  envAllowlist?: Readonly<Record<string, string>>
  extraEnv?: Readonly<Record<string, string | undefined>>
  isolatedHomeDir?: string
  sessionTmpDir?: string
  udsProxySocketPath?: string
  loopbackProxyPort?: number
  caCertPath?: string
  egressSessionToken?: string
  runtimeId?: string
  tier?: SandboxTier
} = {}): Record<string, string> {
  const source = opts.baseEnv ?? process.env
  const runtimeId = opts.runtimeId ?? 'unknown'
  const out: Record<string, string> = {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }

  for (const [key, val] of Object.entries(canonicalMecEnv(source))) {
    if (typeof val !== 'string') continue
    if (!ENV_ALLOWLIST_SET.has(key)) continue
    if (ALWAYS_STRIPPED_ENV_KEY_PATTERNS.some((re) => re.test(key))) {
      continue
    }
    if (containsPrivateBrainSegment(val)) {
      continue
    }
    out[key] = val
  }

  if (opts.isolatedHomeDir) {
    assertNotPrivateBrain(opts.isolatedHomeDir, runtimeId, opts.tier ?? 'seatbelt_ro')
    out.HOME = resolve(opts.isolatedHomeDir)
  }

  if (opts.sessionTmpDir) {
    assertNotPrivateBrain(opts.sessionTmpDir, runtimeId, opts.tier ?? 'seatbelt_ro')
    out.TMPDIR = resolve(opts.sessionTmpDir)
  }

  const proxyOverrides = buildLoopbackProxyEnvOverrides({
    loopbackProxyPort: opts.loopbackProxyPort,
    caCertPath: opts.caCertPath,
    egressSessionToken: opts.egressSessionToken,
    udsProxySocketPath: opts.udsProxySocketPath,
    runtimeId,
    tier: opts.tier,
  })
  Object.assign(out, proxyOverrides)

  if (opts.envAllowlist) {
    for (const [key, val] of Object.entries(canonicalMecEnv(opts.envAllowlist))) {
      if (!isAllowedExplicitOverrideKey(key, val, source)) {
        throw new RuntimeSandboxError('policy_violation', {
          runtimeId,
          tier: opts.tier,
          detail: `Refusing to inject restricted secret key via envAllowlist (${key})`,
        })
      }
      if (containsPrivateBrainSegment(val)) {
        throw new RuntimeSandboxError('policy_violation', {
          runtimeId,
          tier: opts.tier,
          detail: `Refusing to inject private-brain path via envAllowlist (${key})`,
        })
      }
      out[key] = val
    }
  }

  if (opts.extraEnv) {
    for (const [key, val] of Object.entries(canonicalMecEnv(opts.extraEnv))) {
      if (val === undefined) {
        delete out[key]
      } else {
        if (!isAllowedExplicitOverrideKey(key, val, source)) {
          throw new RuntimeSandboxError('policy_violation', {
            runtimeId,
            tier: opts.tier,
            detail: `Refusing to inject restricted secret key via env (${key})`,
          })
        }
        if (containsPrivateBrainSegment(val)) {
          throw new RuntimeSandboxError('policy_violation', {
            runtimeId,
            tier: opts.tier,
            detail: `Refusing to inject private-brain path via env (${key})`,
          })
        }
        out[key] = val
      }
    }
  }

  return out
}
