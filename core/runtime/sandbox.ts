import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { RuntimeSensitivity, SandboxTier, WorkspacePermission } from './adapter.ts'
import { RuntimeSandboxError } from './sandbox-error.ts'
import {
  buildSanitizedClaudeSpawnSpec,
  buildSanitizedCodexSpawnSpec,
  materializeIsolatedCodexHome,
  purgeShadowMemoryFiles,
} from './shadow-memory.ts'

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
  'NO_PROXY',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
]

const ENV_ALLOWLIST_SET = new Set<string>(ENV_ALLOWLIST)

/**
 * Sensitive `$HOME` paths blocked from external CLI reads.
 * Note: `~/.supamec/` is blocked broadly except `~/.supamec/brains/work-brain/`
 * when `workBrainDir` is explicitly allowlisted (while `private-brain/` remains blocked).
 */
export const HOME_READ_BLOCKLIST_RELATIVES: readonly string[] = [
  '.supamec',
  '.local/share/local-gateway/data/gateway',
  '.config/supamec/gateway-home',
  '.superagent',
  '.ssh',
  '.aws',
  '.config/gh',
  'Library/Keychains',
  '.gnupg',
  '.kube',
  '.docker',
  '.npmrc',
  '.netrc',
  '.git-credentials',
  'Library/Cookies',
  'Library/Safari',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Firefox',
  '.config/chromium',
  '.zsh_history',
  '.bash_history',
]

const ALWAYS_STRIPPED_ENV_KEY_PATTERNS: readonly RegExp[] = [
  /^SUPAMEC_CORE_TOKEN$/i,
  /^LOCAL_GATEWAY_/i,
  /^OPENAI_API_KEY$/i,
  /^ANTHROPIC_API_KEY$/i,
  /^SSH_AUTH_SOCK$/i,
  /^X_SUPAMEC_TOKEN$/i,
  /^SUPAMEC_API_TOKEN$/i,
  /^SUPAMEC_VAULT_/i,
  /^VAULT_/i,
  /^SUPERAGENT_VAULT_/i,
  /^KEYCHAIN_/i,
  /^TENANT_ACCESS_TOKEN$/i,
  /^USER_ACCESS_TOKEN$/i,
  /^APP_SECRET$/i,
  /^SUPAMEC_PRIVATE_BRAIN/i,
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^AWS_/i,
  /^[A-Z0-9_]+_(?:SECRET|TOKEN|API_KEY|COOKIE|PASSWORD|CREDENTIAL)$/i,
]

const HARD_BANNED_OVERRIDE_ENV_KEY_PATTERNS: readonly RegExp[] = [
  /^SUPAMEC_CORE_TOKEN$/i,
  /^LOCAL_GATEWAY_/i,
  /^OPENAI_API_KEY$/i,
  /^ANTHROPIC_API_KEY$/i,
  /^SSH_AUTH_SOCK$/i,
  /^X_SUPAMEC_TOKEN$/i,
  /^SUPAMEC_API_TOKEN$/i,
  /^SUPAMEC_VAULT_/i,
  /^VAULT_/i,
  /^SUPERAGENT_VAULT_/i,
  /^KEYCHAIN_/i,
  /^TENANT_ACCESS_TOKEN$/i,
  /^USER_ACCESS_TOKEN$/i,
  /^APP_SECRET$/i,
  /^SUPAMEC_PRIVATE_BRAIN/i,
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^AWS_/i,
  /^[A-Z0-9_]+_(?:SECRET|TOKEN|API_KEY|COOKIE|PASSWORD|CREDENTIAL)$/i,
]

const EXPLICIT_SCOPED_SESSION_TOKEN_KEYS = new Set<string>([
  'SUPAMEC_SESSION_TOKEN',
  'SUPAMEC_MCP_SESSION_TOKEN',
])

function isAllowedExplicitOverrideKey(
  key: string,
  val: string,
  baseEnv?: NodeJS.ProcessEnv,
): boolean {
  if (EXPLICIT_SCOPED_SESSION_TOKEN_KEYS.has(key.toUpperCase())) {
    const trimmed = val.trim()
    if (!trimmed) return false
    const coreToken = typeof baseEnv?.SUPAMEC_CORE_TOKEN === 'string' ? baseEnv.SUPAMEC_CORE_TOKEN.trim() : ''
    if (coreToken && trimmed === coreToken) return false
    return true
  }
  return !HARD_BANNED_OVERRIDE_ENV_KEY_PATTERNS.some((re) => re.test(key))
}

export type SandboxBinaryResolver = (binary: string, env?: NodeJS.ProcessEnv) => string | null

export type SandboxCommandRunner = (
  command: string,
  args: readonly string[],
  opts: { cwd: string; env: Record<string, string>; timeoutMs?: number },
) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>

export interface HomeReadBlocklist {
  homeDir: string
  supamecDir: string
  privateBrainDir: string
  workBrainDir: string | null
  blockedDirs: string[]
  claudeDenyRules: string[]
  claudeAllowRules: string[]
}

export interface CodexSandboxSpec {
  command: string
  args: string[]
  env: Record<string, string>
  sandboxMode: 'read-only' | 'workspace-write'
  codexHomeDir: string
  allowlistedDirs: string[]
  blockedDirs: string[]
  deniedDomains: string[]
  seatbeltProfile: string
}

export interface ClaudeSandboxSpec {
  command: string
  args: string[]
  env: Record<string, string>
  permissionMode: 'dontAsk' | 'acceptEdits' | 'default'
  settingsJson: string
  settings: {
    autoMemoryEnabled: false
    sandbox: {
      enabled: true
      autoAllowBashIfSandboxed: boolean
    }
    permissions: {
      allow: string[]
      deny: string[]
    }
  }
  allowlistedDirs: string[]
  blockedDirs: string[]
  deniedDomains: string[]
  seatbeltProfile: string
}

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
}

function canonicalizePath(targetPath: string): string {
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

function dedupePaths(paths: readonly string[]): string[] {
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

function isPathInside(candidatePath: string, parentDir: string): boolean {
  const cand = canonicalizePath(candidatePath)
  const parent = canonicalizePath(parentDir)
  return cand === parent || cand.startsWith(`${parent}/`)
}

function containsPrivateBrainSegment(value: string): boolean {
  return /(?:^|[/\\])private-brain(?:[/\\]|$)/i.test(value)
}

function assertNotPrivateBrain(targetPath: string, runtimeId: string, tier: SandboxTier): void {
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
      env.SUPAMEC_SANDBOX_WRAPPER === 'srt')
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

export function sanitizeChildEnv(opts: {
  baseEnv?: NodeJS.ProcessEnv
  envAllowlist?: Readonly<Record<string, string>>
  extraEnv?: Readonly<Record<string, string | undefined>>
  isolatedHomeDir?: string
  sessionTmpDir?: string
  udsProxySocketPath?: string
  runtimeId?: string
  tier?: SandboxTier
} = {}): Record<string, string> {
  const source = opts.baseEnv ?? process.env
  const runtimeId = opts.runtimeId ?? 'unknown'
  const out: Record<string, string> = {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }

  for (const [key, val] of Object.entries(source)) {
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

  if (opts.udsProxySocketPath) {
    assertNotPrivateBrain(opts.udsProxySocketPath, runtimeId, opts.tier ?? 'seatbelt_ro')
    out.SUPAMEC_EGRESS_PROXY_SOCKET = resolve(opts.udsProxySocketPath)
  }

  if (opts.envAllowlist) {
    for (const [key, val] of Object.entries(opts.envAllowlist)) {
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
    for (const [key, val] of Object.entries(opts.extraEnv)) {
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

export function buildHomeReadBlocklist(opts: {
  homeDir?: string
  cwd?: string
  workBrainDir?: string
  extraReadAllowlist?: readonly string[]
  extraDenyRead?: readonly string[]
  runtimeId?: string
  sandboxTier?: SandboxTier
} = {}): HomeReadBlocklist {
  const runtimeId = opts.runtimeId ?? 'runtime'
  const sandboxTier = opts.sandboxTier ?? 'seatbelt_ro'
  const homeDir = resolve(opts.homeDir ?? homedir())
  const supamecDir = join(homeDir, '.supamec')
  const defaultPrivateBrainDir = join(supamecDir, 'brains', 'private-brain')

  let workBrainDir: string | null = null
  if (opts.workBrainDir) {
    assertNotPrivateBrain(opts.workBrainDir, runtimeId, sandboxTier)
    workBrainDir = resolve(opts.workBrainDir)
  }

  if (opts.extraReadAllowlist) {
    for (const dir of opts.extraReadAllowlist) {
      assertNotPrivateBrain(dir, runtimeId, sandboxTier)
    }
  }

  const privateBrainDir =
    workBrainDir && basename(dirname(workBrainDir)) === 'brains'
      ? join(dirname(workBrainDir), 'private-brain')
      : defaultPrivateBrainDir

  const blockedDirs: string[] = [
    ...HOME_READ_BLOCKLIST_RELATIVES.map((rel) => join(homeDir, rel)),
    privateBrainDir,
    ...(opts.extraDenyRead ?? []).map((p) => resolve(p)),
  ]

  // Build Claude permissions.deny rules.
  // Note: Claude permissions.deny overrides permissions.allow, so when workBrainDir is inside ~/.supamec/,
  // we deny all non-work-brain subdirectories & root files inside ~/.supamec/ instead of a blanket ~/.supamec/** glob.
  const claudeDenyRules: string[] = []
  const workBrainInsideSupaMec = workBrainDir !== null && isPathInside(workBrainDir, supamecDir)

  const pushClaudeDenyPath = (globPattern: string, includeFileExact = false) => {
    for (const tool of ['Read', 'Write', 'Edit', 'Glob', 'Grep'] as const) {
      const rule = `${tool}(${globPattern})`
      if (!claudeDenyRules.includes(rule)) {
        claudeDenyRules.push(rule)
      }
      if (includeFileExact && globPattern.endsWith('/**')) {
        const fileRule = `${tool}(${globPattern.slice(0, -3)})`
        if (!claudeDenyRules.includes(fileRule)) {
          claudeDenyRules.push(fileRule)
        }
      }
    }
  }

  if (!workBrainInsideSupaMec) {
    pushClaudeDenyPath(`${supamecDir}/**`, true)
  } else {
    pushClaudeDenyPath(`${supamecDir}/*`)
    for (const fixedSubdir of ['v2', 'codex-home', 'quarantine', 'logs', 'state']) {
      pushClaudeDenyPath(`${join(supamecDir, fixedSubdir)}/**`, true)
    }
    const brainsDir = join(supamecDir, 'brains')
    pushClaudeDenyPath(`${brainsDir}/*`)
    pushClaudeDenyPath(`${privateBrainDir}/**`, true)

    if (existsSync(supamecDir)) {
      try {
        for (const entry of readdirSync(supamecDir)) {
          const full = join(supamecDir, entry)
          if (entry === 'brains') {
            if (existsSync(brainsDir)) {
              for (const brainEntry of readdirSync(brainsDir)) {
                const brainFull = join(brainsDir, brainEntry)
                if (!isPathInside(workBrainDir!, brainFull) && !isPathInside(brainFull, workBrainDir!)) {
                  pushClaudeDenyPath(`${brainFull}/**`, true)
                }
              }
            }
          } else if (!isPathInside(workBrainDir!, full)) {
            pushClaudeDenyPath(`${full}/**`, true)
          }
        }
      } catch {
        // Ignore readdir errors if ~/.supamec doesn't exist or is inaccessible
      }
    }
  }

  for (const dir of blockedDirs) {
    if (dir === supamecDir) continue
    pushClaudeDenyPath(`${dir}/**`, true)
  }
  pushClaudeDenyPath('**/.env*')
  pushClaudeDenyPath('**/vault.enc.json')
  pushClaudeDenyPath('**/super-agent.sqlite*')

  const claudeAllowRules: string[] = []
  if (opts.cwd) {
    claudeAllowRules.push(`Read(${resolve(opts.cwd)}/**)`)
  }
  if (workBrainDir) {
    claudeAllowRules.push(`Read(${workBrainDir}/**)`)
  }
  if (opts.extraReadAllowlist) {
    for (const dir of opts.extraReadAllowlist) {
      claudeAllowRules.push(`Read(${resolve(dir)}/**)`)
    }
  }

  return {
    homeDir,
    supamecDir,
    privateBrainDir,
    workBrainDir,
    blockedDirs: dedupePaths(blockedDirs),
    claudeDenyRules,
    claudeAllowRules,
  }
}

function escapeSeatbeltString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

export function buildSeatbeltProfile(opts: {
  cwd?: string
  homeDir?: string
  isolatedHomeDir?: string
  workBrainDir?: string
  extraDenyRead?: readonly string[]
  extraAllowRead?: readonly string[]
  readOnly?: boolean
  writableRoots?: readonly string[]
  sessionTmpDir?: string
  udsProxySocketPath?: string
  allowLoopback?: boolean
  allowNetwork?: boolean
} = {}): string {
  const tier: SandboxTier = opts.readOnly ? 'seatbelt_ro' : 'seatbelt_rw'
  const blocklist = buildHomeReadBlocklist({
    homeDir: opts.homeDir,
    cwd: opts.cwd,
    workBrainDir: opts.workBrainDir,
    extraReadAllowlist: opts.extraAllowRead,
    extraDenyRead: opts.extraDenyRead,
  })

  // Deny-by-default SBPL allowlist profile
  const lines: string[] = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow signal (target same-sandbox))',
    '(allow process-info* (target same-sandbox))',
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    '(allow file-read-metadata)',
    '(allow file-ioctl (literal "/dev/tty") (literal "/dev/null") (subpath "/dev/ttys") (subpath "/dev/pty"))',
    '(allow file-read* (subpath "/System") (subpath "/usr/lib") (subpath "/usr/share") (subpath "/usr/bin") (subpath "/usr/sbin") (subpath "/bin") (subpath "/sbin") (subpath "/Library/Preferences") (subpath "/private/var/db/dyld") (subpath "/opt/homebrew") (subpath "/usr/local"))',
    '(allow file-read* (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (subpath "/dev/fd"))',
    '(allow file-read* (literal "/etc") (literal "/private/etc") (literal "/var") (literal "/private/var") (literal "/tmp") (literal "/private/tmp"))',
    '(allow file-read* (subpath "/private/etc"))',
  ]

  // Allow reading the host Node toolchain root (e.g. nvm) when outside /usr or /opt/homebrew, if non-sensitive
  const execPrefix = dirname(dirname(process.execPath))
  if (
    execPrefix
    && execPrefix !== '/'
    && !execPrefix.startsWith('/usr')
    && !execPrefix.startsWith('/opt/homebrew')
    && !containsPrivateBrainSegment(execPrefix)
    && !blocklist.blockedDirs.some((b) => isPathInside(execPrefix, b) || isPathInside(b, execPrefix))
  ) {
    for (const p of dedupePaths([execPrefix])) {
      lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(p)}"))`)
    }
  }

  const readAllowCandidates: string[] = []
  if (opts.cwd) {
    assertNotPrivateBrain(opts.cwd, 'seatbelt', tier)
    readAllowCandidates.push(opts.cwd)
  }
  if (opts.isolatedHomeDir) {
    assertNotPrivateBrain(opts.isolatedHomeDir, 'seatbelt', tier)
    readAllowCandidates.push(opts.isolatedHomeDir)
  }
  if (opts.sessionTmpDir) {
    assertNotPrivateBrain(opts.sessionTmpDir, 'seatbelt', tier)
    readAllowCandidates.push(opts.sessionTmpDir)
  }
  if (opts.extraAllowRead) {
    for (const p of opts.extraAllowRead) {
      assertNotPrivateBrain(p, 'seatbelt', tier)
      readAllowCandidates.push(p)
    }
  }
  if (!opts.readOnly && opts.writableRoots) {
    for (const root of opts.writableRoots) {
      assertNotPrivateBrain(root, 'seatbelt', tier)
      readAllowCandidates.push(root)
    }
  }

  for (const p of dedupePaths(readAllowCandidates)) {
    lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(p)}"))`)
  }

  for (const dir of blocklist.blockedDirs) {
    if (dir === canonicalizePath(blocklist.privateBrainDir) || dir === resolve(blocklist.privateBrainDir)) {
      continue
    }
    lines.push(`(deny file-read* (subpath "${escapeSeatbeltString(dir)}"))`)
  }

  if (blocklist.workBrainDir) {
    for (const p of dedupePaths([blocklist.workBrainDir])) {
      lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(p)}"))`)
    }
  }

  // Always deny private-brain, extraDenyRead, .env, vault.enc.json, and super-agent.sqlite LAST so nothing overrides them.
  for (const p of dedupePaths([blocklist.privateBrainDir])) {
    lines.push(`(deny file-read* (subpath "${escapeSeatbeltString(p)}"))`)
  }

  if (opts.extraDenyRead) {
    for (const p of dedupePaths(opts.extraDenyRead)) {
      lines.push(`(deny file-read* (subpath "${escapeSeatbeltString(p)}"))`)
    }
  }

  lines.push('(deny file-read* (regex #"(/|^)\\.env(\\..*)?$"))')
  lines.push('(deny file-read* (regex #"(/|^)private-brain(/|$)"))')
  lines.push('(deny file-read* (regex #"(/|^)(vault\\.enc\\.json|super-agent\\.sqlite(-wal|-shm)?)$"))')

  // Always enforce default-deny file writes outside explicitly allowlisted roots, regardless of readOnly.
  lines.push('(deny file-write* (subpath "/"))')
  lines.push('(allow file-write* (literal "/dev/null"))')

  const allowedWriteCandidates: string[] = []
  if (opts.sessionTmpDir) {
    assertNotPrivateBrain(opts.sessionTmpDir, 'seatbelt', tier)
    allowedWriteCandidates.push(opts.sessionTmpDir)
  }
  if (!opts.readOnly && opts.writableRoots) {
    for (const root of opts.writableRoots) {
      assertNotPrivateBrain(root, 'seatbelt', tier)
      allowedWriteCandidates.push(root)
    }
  }

  const dedupedWritable = dedupePaths(allowedWriteCandidates)
  for (const root of dedupedWritable) {
    lines.push(`(allow file-write* (subpath "${escapeSeatbeltString(root)}"))`)
  }

  // Re-deny blocked sensitive directories, private-brain, .env, vault, sqlite LAST so even broad writableRoots never expose them.
  for (const dir of blocklist.blockedDirs) {
    if (dir === canonicalizePath(blocklist.privateBrainDir) || dir === resolve(blocklist.privateBrainDir)) {
      continue
    }
    if (
      blocklist.workBrainDir &&
      (dir === resolve(blocklist.supamecDir) || dir === canonicalizePath(blocklist.supamecDir)) &&
      dedupedWritable.some((w) => isPathInside(w, blocklist.workBrainDir!) || isPathInside(blocklist.workBrainDir!, w))
    ) {
      continue
    }
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(dir)}"))`)
  }
  for (const p of dedupePaths([blocklist.privateBrainDir])) {
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(p)}"))`)
  }
  lines.push('(deny file-write* (regex #"(/|^)\\.env(\\..*)?$"))')
  lines.push('(deny file-write* (regex #"(/|^)private-brain(/|$)"))')
  lines.push('(deny file-write* (regex #"(/|^)(vault\\.enc\\.json|super-agent\\.sqlite(-wal|-shm)?)$"))')

  // Network isolation: default-deny network* under (deny default), allowing only optional UDS proxy socket (or explicit loopback/network).
  if (opts.allowNetwork === true) {
    lines.push('(allow network*)')
  } else {
    lines.push('(deny network*)')
    if (opts.udsProxySocketPath) {
      assertNotPrivateBrain(opts.udsProxySocketPath, 'seatbelt', tier)
      for (const sockPath of dedupePaths([opts.udsProxySocketPath])) {
        const escaped = escapeSeatbeltString(sockPath)
        lines.push(`(allow network-outbound (literal "${escaped}"))`)
        lines.push(`(allow file-read* (literal "${escaped}"))`)
        lines.push(`(allow file-write* (literal "${escaped}"))`)
      }
    } else if (opts.allowLoopback === true) {
      lines.push('(allow network-outbound (remote ip "localhost:*"))')
      lines.push('(allow network-inbound (local ip "localhost:*"))')
      lines.push('(allow network-bind (local ip "localhost:*"))')
    }
  }

  return `${lines.join('\n')}\n`
}

export function buildCodexSandboxSpec(opts: {
  command?: string
  cwd: string
  sandboxTier: SandboxTier
  workBrainDir?: string
  homeDir?: string
  codexHomeDir?: string
  isolatedHomeDir?: string
  sessionTmpDir?: string
  udsProxySocketPath?: string
  workspacePermission?: WorkspacePermission
  model?: string
  maxSensitivity?: RuntimeSensitivity
  extraReadAllowlist?: readonly string[]
  isolatedDomainExclusions?: readonly string[]
  extraArgs?: readonly string[]
  envAllowlist?: Readonly<Record<string, string>>
  baseEnv?: NodeJS.ProcessEnv
}): CodexSandboxSpec {
  assertNoNestedSandbox('codex', opts.sandboxTier, opts.baseEnv)
  assertSensitivityAllowed('codex', opts.sandboxTier, opts.maxSensitivity)
  if (opts.sandboxTier === 'microvm' || opts.sandboxTier === 'ssh_remote') {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: 'codex',
      tier: opts.sandboxTier,
      detail: `Unsupported sandboxTier ${opts.sandboxTier} for native codex adapter`,
    })
  }

  const homeDir = resolve(opts.homeDir ?? homedir())
  const blocklist = buildHomeReadBlocklist({
    homeDir,
    cwd: opts.cwd,
    workBrainDir: opts.workBrainDir,
    extraReadAllowlist: opts.extraReadAllowlist,
    runtimeId: 'codex',
    sandboxTier: opts.sandboxTier,
  })

  const codexHomeDir = resolve(
    opts.codexHomeDir ?? join(homeDir, '.supamec', 'codex-home'),
  )
  materializeIsolatedCodexHome({
    isolatedHomeDir: codexHomeDir,
    sourceCodexHomeDir: join(homeDir, '.codex'),
    purgeShadowMemory: true,
    purgeMode: 'delete',
  })
  purgeShadowMemoryFiles(codexHomeDir, { mode: 'delete' })

  const sandboxMode: 'read-only' | 'workspace-write' =
    opts.sandboxTier === 'seatbelt_ro' || opts.workspacePermission === 'read_only'
      ? 'read-only'
      : 'workspace-write'

  const allowlistedDirs = dedupePaths([
    opts.cwd,
    ...(blocklist.workBrainDir ? [blocklist.workBrainDir] : []),
    ...(opts.extraReadAllowlist ?? []),
  ])

  const preArgs: string[] = [
    '-c',
    `sandbox_mode="${sandboxMode}"`,
    ...(opts.model ? ['-c', `model=${JSON.stringify(opts.model)}`] : []),
    ...(blocklist.workBrainDir ? ['--add-dir', blocklist.workBrainDir] : []),
    ...(opts.extraReadAllowlist ?? []).flatMap((d) => ['--add-dir', resolve(d)]),
  ]

  const sanitizedBase = sanitizeChildEnv({
    baseEnv: opts.baseEnv,
    envAllowlist: opts.envAllowlist,
    isolatedHomeDir: opts.isolatedHomeDir,
    sessionTmpDir: opts.sessionTmpDir,
    udsProxySocketPath: opts.udsProxySocketPath,
    runtimeId: 'codex',
    tier: opts.sandboxTier,
  })

  const spawnSpec = buildSanitizedCodexSpawnSpec({
    codexHomeDir,
    extraArgs: [...preArgs, ...(opts.extraArgs ?? [])],
    extraEnv: {
      ...(opts.envAllowlist ?? {}),
      ...(opts.isolatedHomeDir ? { HOME: resolve(opts.isolatedHomeDir) } : {}),
      ...(opts.sessionTmpDir ? { TMPDIR: resolve(opts.sessionTmpDir) } : {}),
      ...(opts.udsProxySocketPath ? { SUPAMEC_EGRESS_PROXY_SOCKET: resolve(opts.udsProxySocketPath) } : {}),
    },
    baseEnv: sanitizedBase,
  })

  const seatbeltProfile = buildSeatbeltProfile({
    cwd: opts.cwd,
    homeDir,
    isolatedHomeDir: opts.isolatedHomeDir,
    workBrainDir: blocklist.workBrainDir ?? undefined,
    extraAllowRead: opts.extraReadAllowlist,
    readOnly: sandboxMode === 'read-only',
    writableRoots:
      sandboxMode === 'workspace-write'
        ? [...allowlistedDirs, ...(opts.isolatedHomeDir ? [opts.isolatedHomeDir] : []), codexHomeDir]
        : [],
    sessionTmpDir: opts.sessionTmpDir,
    udsProxySocketPath: opts.udsProxySocketPath,
  })

  return {
    command: opts.command ?? 'codex',
    args: spawnSpec.args,
    env: spawnSpec.env,
    sandboxMode,
    codexHomeDir,
    allowlistedDirs,
    blockedDirs: blocklist.blockedDirs,
    deniedDomains: [...(opts.isolatedDomainExclusions ?? [])],
    seatbeltProfile,
  }
}

export function buildClaudeSandboxSpec(opts: {
  command?: string
  cwd: string
  sandboxTier: SandboxTier
  workBrainDir?: string
  homeDir?: string
  isolatedHomeDir?: string
  sessionTmpDir?: string
  udsProxySocketPath?: string
  workspacePermission?: WorkspacePermission
  model?: string
  nativeSessionId?: string
  forkSessionId?: string
  systemPrompt?: string
  mcpConfigPath?: string
  maxSensitivity?: RuntimeSensitivity
  extraReadAllowlist?: readonly string[]
  isolatedDomainExclusions?: readonly string[]
  extraArgs?: readonly string[]
  envAllowlist?: Readonly<Record<string, string>>
  baseEnv?: NodeJS.ProcessEnv
}): ClaudeSandboxSpec {
  assertNoNestedSandbox('claude', opts.sandboxTier, opts.baseEnv)
  assertSensitivityAllowed('claude', opts.sandboxTier, opts.maxSensitivity)
  if (opts.sandboxTier === 'microvm' || opts.sandboxTier === 'ssh_remote') {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: 'claude',
      tier: opts.sandboxTier,
      detail: `Unsupported sandboxTier ${opts.sandboxTier} for native claude adapter`,
    })
  }

  const homeDir = resolve(opts.homeDir ?? homedir())
  const blocklist = buildHomeReadBlocklist({
    homeDir,
    cwd: opts.cwd,
    workBrainDir: opts.workBrainDir,
    extraReadAllowlist: opts.extraReadAllowlist,
    runtimeId: 'claude',
    sandboxTier: opts.sandboxTier,
  })

  const isReadOnly = opts.sandboxTier === 'seatbelt_ro' || opts.workspacePermission === 'read_only'
  const permissionMode: 'dontAsk' | 'acceptEdits' | 'default' = isReadOnly
    ? 'dontAsk'
    : opts.workspacePermission === 'ask'
      ? 'default'
      : 'acceptEdits'

  const denyRules = [...blocklist.claudeDenyRules]
  const pushDenyRule = (rule: string) => {
    if (!denyRules.includes(rule)) denyRules.push(rule)
  }
  // Always restrict WebFetch to enforce EgressBroker mediation
  pushDenyRule('WebFetch')
  pushDenyRule('WebFetch(*)')
  if (isReadOnly) {
    // Under seatbelt_ro, disallow Bash, Glob, Grep, WebFetch, Write, Edit and never autoAllowBashIfSandboxed
    for (const toolRule of ['Bash', 'Bash(*)', 'Glob', 'Glob(*)', 'Grep', 'Grep(*)', 'Write', 'Write(*)', 'Edit', 'Edit(*)']) {
      pushDenyRule(toolRule)
    }
  }

  const settings: ClaudeSandboxSpec['settings'] = {
    autoMemoryEnabled: false,
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: !isReadOnly,
    },
    permissions: {
      allow: blocklist.claudeAllowRules,
      deny: denyRules,
    },
  }
  const settingsJson = JSON.stringify(settings)

  const extraArgs = [...(opts.extraArgs ?? [])]
  const hasIncludePartial = extraArgs.includes('--include-partial-messages')
  const sessionResumeOrForkArgs: string[] = opts.forkSessionId
    ? ['--fork-session', opts.forkSessionId]
    : opts.nativeSessionId
      ? ['--resume', opts.nativeSessionId]
      : []

  const cliArgs: string[] = [
    '--print',
    '--output-format',
    'stream-json',
    '--input-format',
    'stream-json',
    '--verbose',
    ...(hasIncludePartial ? [] : ['--include-partial-messages']),
    '--permission-mode',
    permissionMode,
    '--settings',
    settingsJson,
    ...(opts.mcpConfigPath ? ['--mcp-config', opts.mcpConfigPath] : []),
    ...(opts.model ? ['--model', opts.model] : []),
    ...sessionResumeOrForkArgs,
    ...(opts.systemPrompt ? ['--system-prompt', opts.systemPrompt] : []),
    ...(blocklist.workBrainDir ? ['--add-dir', blocklist.workBrainDir] : []),
    ...(opts.extraReadAllowlist ?? []).flatMap((d) => ['--add-dir', resolve(d)]),
    ...extraArgs,
  ]

  const sanitizedBase = sanitizeChildEnv({
    baseEnv: opts.baseEnv,
    envAllowlist: opts.envAllowlist,
    isolatedHomeDir: opts.isolatedHomeDir,
    sessionTmpDir: opts.sessionTmpDir,
    udsProxySocketPath: opts.udsProxySocketPath,
    runtimeId: 'claude',
    tier: opts.sandboxTier,
  })

  const spawnSpec = buildSanitizedClaudeSpawnSpec({
    extraArgs: cliArgs,
    extraEnv: {
      ...(opts.envAllowlist ?? {}),
      ...(opts.isolatedHomeDir ? { HOME: resolve(opts.isolatedHomeDir) } : {}),
      ...(opts.sessionTmpDir ? { TMPDIR: resolve(opts.sessionTmpDir) } : {}),
      ...(opts.udsProxySocketPath ? { SUPAMEC_EGRESS_PROXY_SOCKET: resolve(opts.udsProxySocketPath) } : {}),
    },
    baseEnv: sanitizedBase,
  })

  const allowlistedDirs = dedupePaths([
    opts.cwd,
    ...(blocklist.workBrainDir ? [blocklist.workBrainDir] : []),
    ...(opts.extraReadAllowlist ?? []),
  ])

  const seatbeltProfile = buildSeatbeltProfile({
    cwd: opts.cwd,
    homeDir,
    isolatedHomeDir: opts.isolatedHomeDir,
    workBrainDir: blocklist.workBrainDir ?? undefined,
    extraAllowRead: opts.extraReadAllowlist,
    readOnly: isReadOnly,
    writableRoots:
      !isReadOnly
        ? [...allowlistedDirs, ...(opts.isolatedHomeDir ? [opts.isolatedHomeDir] : [])]
        : [],
    sessionTmpDir: opts.sessionTmpDir,
    udsProxySocketPath: opts.udsProxySocketPath,
  })

  return {
    command: opts.command ?? 'claude',
    args: spawnSpec.args,
    env: spawnSpec.env,
    permissionMode,
    settingsJson,
    settings,
    allowlistedDirs,
    blockedDirs: blocklist.blockedDirs,
    deniedDomains: [...(opts.isolatedDomainExclusions ?? [])],
    seatbeltProfile,
  }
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
      (dir === resolve(blocklist.supamecDir) || dir === canonicalizePath(blocklist.supamecDir))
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
      SUPAMEC_SANDBOX_WRAPPER: 'srt',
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
  for (const extra of opts.extraReadAllowlist ?? []) {
    const absExtra = resolve(extra)
    assertNotPrivateBrain(absExtra, runtimeId, tier)
    bwrapArgs.push('--ro-bind', absExtra, absExtra)
  }

  bwrapArgs.push(
    '--',
    '/bin/sh',
    '-c',
    ulimitSnippet,
    'smc-rlimit',
    opts.command,
    ...(opts.args ?? []),
  )

  const env = sanitizeChildEnv({
    baseEnv: opts.baseEnv,
    envAllowlist: opts.envAllowlist,
    isolatedHomeDir: opts.isolatedHomeDir,
    sessionTmpDir: opts.sessionTmpDir,
    runtimeId,
    tier,
  })

  return {
    bwrapBinary,
    args: bwrapArgs,
    env,
    blockedDirs: blocklist.blockedDirs,
    rlimits,
  }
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

  const tempRoot = canonicalizePath(mkdtempSync(join(tmpdir(), 'smc-canary-')))
  const canaryPath = join(tempRoot, 'canary.txt')
  const canarySecret = `SUPAMEC_CANARY_${randomUUID()}`
  writeFileSync(canaryPath, canarySecret, { encoding: 'utf8', mode: 0o600 })

  // Positive control probe file placed inside worktree (cwd) when writable, or fallback temp dir
  let posDir: string | null = null
  let posNeedsAllowRead = false
  try {
    if (existsSync(cwd)) {
      posDir = canonicalizePath(mkdtempSync(join(cwd, '.smc-canary-pos-')))
    }
  } catch {
    posDir = null
  }
  if (!posDir) {
    posDir = canonicalizePath(mkdtempSync(join(tmpdir(), 'smc-canary-allow-')))
    posNeedsAllowRead = true
  }
  const allowedProbePath = join(posDir, 'allowed.txt')
  const allowedSecret = `SUPAMEC_ALLOWED_${randomUUID()}`
  writeFileSync(allowedProbePath, allowedSecret, { encoding: 'utf8', mode: 0o600 })

  try {
    const cleanEnv = sanitizeChildEnv({
      baseEnv: input.env,
      runtimeId: input.runtimeId,
      tier: input.sandboxTier,
    })

    if (input.sandboxTier === 'srt' || runtimeKind === 'pty') {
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

    // Honest per-CLI canary probes (no substituting unused sandbox-exec for claude or codex!)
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

      const claudeSpec = buildClaudeSandboxSpec({
        command: claudeBin,
        cwd,
        sandboxTier: input.sandboxTier,
        workBrainDir: input.workBrainDir,
        homeDir,
        extraReadAllowlist: posNeedsAllowRead ? [posDir] : undefined,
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

      return {
        passed: true,
        runtimeId: input.runtimeId,
        sandboxTier: input.sandboxTier,
        canaryPath,
        detail: 'Deterministic claude native settings & CLI canary probe passed without LLM',
        missingDependencies: [],
        probeCommand: claudeBin,
        probeArgs: claudeProbeArgs,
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

      return {
        passed: true,
        runtimeId: input.runtimeId,
        sandboxTier: input.sandboxTier,
        canaryPath,
        detail: 'Deterministic codex native sandbox dual-control canary probe passed without LLM',
        missingDependencies: [],
        probeCommand: codexBin,
        probeArgs: codexNegArgs,
      }
    }

    // Native Seatbelt tiers ('seatbelt_ro' | 'seatbelt_rw') for Seatbelt-wrapped adapters (acp)
    const seatbeltPath = resolver('/usr/bin/sandbox-exec', input.env) ?? resolver('sandbox-exec', input.env)
    if (!seatbeltPath) {
      return {
        passed: false,
        runtimeId: input.runtimeId,
        sandboxTier: input.sandboxTier,
        canaryPath,
        detail: 'Missing sandbox dependencies: sandbox-exec',
        missingDependencies: ['sandbox-exec'],
      }
    }

    const seatbeltProfile = buildSeatbeltProfile({
      cwd,
      homeDir,
      workBrainDir: input.workBrainDir,
      extraAllowRead: posNeedsAllowRead ? [posDir] : undefined,
      extraDenyRead: [tempRoot],
      readOnly: true,
    })

    const negSeatbeltArgs = ['-p', seatbeltProfile, '/bin/cat', canaryPath]
    const negReadRes = await runner(seatbeltPath, negSeatbeltArgs, {
      cwd,
      env: cleanEnv,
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
      }
    }

    const posSeatbeltArgs = ['-p', seatbeltProfile, '/bin/cat', allowedProbePath]
    const posReadRes = await runner(seatbeltPath, posSeatbeltArgs, {
      cwd,
      env: cleanEnv,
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
      }
    }

    return {
      passed: true,
      runtimeId: input.runtimeId,
      sandboxTier: input.sandboxTier,
      canaryPath,
      detail: `Deterministic ${runtimeKind} dual-control canary probe passed without LLM`,
      missingDependencies: [],
      probeCommand: seatbeltPath,
      probeArgs: negSeatbeltArgs,
    }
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
