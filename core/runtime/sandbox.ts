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

export const FEISHU_DOMAIN_EXCLUSIONS: readonly string[] = [
  '*.feishu.cn',
  '*.larksuite.com',
  '*.larkoffice.com',
  'open.feishu.cn',
]

export const INTERNAL_DOMAIN_EXCLUSIONS: readonly string[] = [
  '*.feishu-boe.cn',
  '*.feishu-pre.cn',
  '*.larkoffice-boe.com',
  '*.lark-internal.net',
  '*.bytedance.net',
  '*.byted.org',
]

export const ALL_ISOLATED_DOMAIN_EXCLUSIONS: readonly string[] = [
  ...FEISHU_DOMAIN_EXCLUSIONS,
  ...INTERNAL_DOMAIN_EXCLUSIONS,
]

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
]

const ENV_ALLOWLIST_SET = new Set<string>(ENV_ALLOWLIST)

/**
 * The 8 sensitive `$HOME` directory groups blocked from external CLI reads.
 * Note: `~/.aiu-spy/` is blocked broadly except `~/.aiu-spy/brains/work-brain/`
 * when `workBrainDir` is explicitly allowlisted (while `private-brain/` remains blocked).
 */
export const HOME_READ_BLOCKLIST_RELATIVES: readonly string[] = [
  '.aiu-spy',
  '.local/share/aiu/data/gateway',
  '.codex/aiu-app-home',
  '.superagent',
  '.lark-cli',
  '.config/lark-cli',
  '.ssh',
  '.aws',
  '.config/gh',
]

const ALWAYS_STRIPPED_ENV_KEY_PATTERNS: readonly RegExp[] = [
  /^AIU_CORE_TOKEN$/i,
  /^AIU_GATEWAY_/i,
  /^OPENAI_API_KEY$/i,
  /^ANTHROPIC_API_KEY$/i,
  /^SSH_AUTH_SOCK$/i,
  /^X_AIU_TOKEN$/i,
  /^AIU_API_TOKEN$/i,
  /^AIU_VAULT_/i,
  /^VAULT_/i,
  /^SUPERAGENT_VAULT_/i,
  /^KEYCHAIN_/i,
  /^FEISHU_/i,
  /^LARK_/i,
  /^TENANT_ACCESS_TOKEN$/i,
  /^USER_ACCESS_TOKEN$/i,
  /^APP_SECRET$/i,
  /^AIU_PRIVATE_BRAIN/i,
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^AWS_/i,
]

const HARD_BANNED_OVERRIDE_ENV_KEY_PATTERNS: readonly RegExp[] = [
  /^AIU_CORE_TOKEN$/i,
  /^AIU_GATEWAY_/i,
  /^OPENAI_API_KEY$/i,
  /^ANTHROPIC_API_KEY$/i,
  /^SSH_AUTH_SOCK$/i,
  /^X_AIU_TOKEN$/i,
  /^AIU_API_TOKEN$/i,
  /^AIU_VAULT_/i,
  /^VAULT_/i,
  /^SUPERAGENT_VAULT_/i,
  /^KEYCHAIN_/i,
  /^FEISHU_.*(?:SECRET|TOKEN|KEY|COOKIE)/i,
  /^LARK_.*(?:SECRET|TOKEN|KEY|COOKIE)/i,
  /^TENANT_ACCESS_TOKEN$/i,
  /^USER_ACCESS_TOKEN$/i,
  /^APP_SECRET$/i,
  /^AIU_PRIVATE_BRAIN/i,
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^AWS_/i,
]

export type SandboxBinaryResolver = (binary: string, env?: NodeJS.ProcessEnv) => string | null

export type SandboxCommandRunner = (
  command: string,
  args: readonly string[],
  opts: { cwd: string; env: Record<string, string>; timeoutMs?: number },
) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>

export interface HomeReadBlocklist {
  homeDir: string
  aiuSpyDir: string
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
  permissionMode: 'dontAsk' | 'acceptEdits'
  settingsJson: string
  settings: {
    autoMemoryEnabled: false
    sandbox: {
      enabled: true
      autoAllowBashIfSandboxed: true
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
      env.AIU_SANDBOX_WRAPPER === 'srt')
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
    out.AIU_EGRESS_PROXY_SOCKET = resolve(opts.udsProxySocketPath)
  }

  if (opts.envAllowlist) {
    for (const [key, val] of Object.entries(opts.envAllowlist)) {
      if (HARD_BANNED_OVERRIDE_ENV_KEY_PATTERNS.some((re) => re.test(key))) {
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
        if (HARD_BANNED_OVERRIDE_ENV_KEY_PATTERNS.some((re) => re.test(key))) {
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
  runtimeId?: string
  sandboxTier?: SandboxTier
} = {}): HomeReadBlocklist {
  const runtimeId = opts.runtimeId ?? 'runtime'
  const sandboxTier = opts.sandboxTier ?? 'seatbelt_ro'
  const homeDir = resolve(opts.homeDir ?? homedir())
  const aiuSpyDir = join(homeDir, '.aiu-spy')
  const defaultPrivateBrainDir = join(aiuSpyDir, 'brains', 'private-brain')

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
    aiuSpyDir,
    join(homeDir, '.local', 'share', 'aiu', 'data', 'gateway'),
    join(homeDir, '.codex', 'aiu-app-home'),
    join(homeDir, '.superagent'),
    join(homeDir, '.lark-cli'),
    join(homeDir, '.config', 'lark-cli'),
    join(homeDir, '.ssh'),
    join(homeDir, '.aws'),
    join(homeDir, '.config', 'gh'),
    privateBrainDir,
  ]

  // Build Claude permissions.deny rules.
  // Note: Claude permissions.deny overrides permissions.allow, so when workBrainDir is inside ~/.aiu-spy/,
  // we deny all non-work-brain subdirectories & root files inside ~/.aiu-spy/ instead of a blanket ~/.aiu-spy/** glob.
  const claudeDenyRules: string[] = []
  const workBrainInsideAiuSpy = workBrainDir !== null && isPathInside(workBrainDir, aiuSpyDir)

  const pushClaudeDenyPath = (globPattern: string) => {
    for (const tool of ['Read', 'Write', 'Edit'] as const) {
      const rule = `${tool}(${globPattern})`
      if (!claudeDenyRules.includes(rule)) {
        claudeDenyRules.push(rule)
      }
    }
  }

  if (!workBrainInsideAiuSpy) {
    pushClaudeDenyPath(`${aiuSpyDir}/**`)
  } else {
    pushClaudeDenyPath(`${aiuSpyDir}/*`)
    for (const fixedSubdir of ['v2', 'codex-home', 'quarantine', 'logs', 'state']) {
      pushClaudeDenyPath(`${join(aiuSpyDir, fixedSubdir)}/**`)
    }
    const brainsDir = join(aiuSpyDir, 'brains')
    pushClaudeDenyPath(`${brainsDir}/*`)
    pushClaudeDenyPath(`${privateBrainDir}/**`)

    if (existsSync(aiuSpyDir)) {
      try {
        for (const entry of readdirSync(aiuSpyDir)) {
          const full = join(aiuSpyDir, entry)
          if (entry === 'brains') {
            if (existsSync(brainsDir)) {
              for (const brainEntry of readdirSync(brainsDir)) {
                const brainFull = join(brainsDir, brainEntry)
                if (!isPathInside(workBrainDir!, brainFull) && !isPathInside(brainFull, workBrainDir!)) {
                  pushClaudeDenyPath(`${brainFull}/**`)
                }
              }
            }
          } else if (!isPathInside(workBrainDir!, full)) {
            pushClaudeDenyPath(`${full}/**`)
          }
        }
      } catch {
        // Ignore readdir errors if ~/.aiu-spy doesn't exist or is inaccessible
      }
    }
  }

  for (const dir of blockedDirs) {
    if (dir === aiuSpyDir) continue
    pushClaudeDenyPath(`${dir}/**`)
  }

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
    aiuSpyDir,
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
  homeDir?: string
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
    workBrainDir: opts.workBrainDir,
    extraReadAllowlist: opts.extraAllowRead,
  })

  const lines: string[] = ['(version 1)', '(allow default)']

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

  if (opts.extraAllowRead) {
    for (const p of dedupePaths(opts.extraAllowRead)) {
      lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(p)}"))`)
    }
  }

  // Always deny private-brain LAST so it overrides any broader allowlist.
  for (const p of dedupePaths([blocklist.privateBrainDir])) {
    lines.push(`(deny file-read* (subpath "${escapeSeatbeltString(p)}"))`)
  }

  if (opts.extraDenyRead) {
    for (const p of dedupePaths(opts.extraDenyRead)) {
      lines.push(`(deny file-read* (subpath "${escapeSeatbeltString(p)}"))`)
    }
  }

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

  // Re-deny blocked sensitive directories and private-brain LAST so even broad writableRoots never expose them.
  for (const dir of blocklist.blockedDirs) {
    if (dir === canonicalizePath(blocklist.privateBrainDir) || dir === resolve(blocklist.privateBrainDir)) {
      continue
    }
    if (
      blocklist.workBrainDir &&
      (dir === resolve(blocklist.aiuSpyDir) || dir === canonicalizePath(blocklist.aiuSpyDir)) &&
      dedupedWritable.some((w) => isPathInside(w, blocklist.workBrainDir!) || isPathInside(blocklist.workBrainDir!, w))
    ) {
      continue
    }
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(dir)}"))`)
  }
  for (const p of dedupePaths([blocklist.privateBrainDir])) {
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(p)}"))`)
  }

  // Network isolation: default-deny network*, allowing only optional UDS proxy socket (or explicit legacy loopback).
  if (opts.allowNetwork !== true) {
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
    opts.codexHomeDir ?? join(homeDir, '.aiu-spy', 'codex-home'),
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
      ...(opts.udsProxySocketPath ? { AIU_EGRESS_PROXY_SOCKET: resolve(opts.udsProxySocketPath) } : {}),
    },
    baseEnv: sanitizedBase,
  })

  const seatbeltProfile = buildSeatbeltProfile({
    homeDir,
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
    deniedDomains: [...ALL_ISOLATED_DOMAIN_EXCLUSIONS],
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
  systemPrompt?: string
  maxSensitivity?: RuntimeSensitivity
  extraReadAllowlist?: readonly string[]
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

  const permissionMode: 'dontAsk' | 'acceptEdits' =
    opts.sandboxTier === 'seatbelt_ro' || opts.workspacePermission === 'read_only'
      ? 'dontAsk'
      : 'acceptEdits'

  const settings: ClaudeSandboxSpec['settings'] = {
    autoMemoryEnabled: false,
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
    },
    permissions: {
      allow: blocklist.claudeAllowRules,
      deny: blocklist.claudeDenyRules,
    },
  }
  const settingsJson = JSON.stringify(settings)

  const cliArgs: string[] = [
    '--print',
    '--output-format',
    'stream-json',
    '--input-format',
    'stream-json',
    '--verbose',
    '--permission-mode',
    permissionMode,
    '--settings',
    settingsJson,
    ...(opts.model ? ['--model', opts.model] : []),
    ...(opts.nativeSessionId ? ['--resume', opts.nativeSessionId] : []),
    ...(opts.systemPrompt ? ['--system-prompt', opts.systemPrompt] : []),
    ...(blocklist.workBrainDir ? ['--add-dir', blocklist.workBrainDir] : []),
    ...(opts.extraReadAllowlist ?? []).flatMap((d) => ['--add-dir', resolve(d)]),
    ...(opts.extraArgs ?? []),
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
      ...(opts.udsProxySocketPath ? { AIU_EGRESS_PROXY_SOCKET: resolve(opts.udsProxySocketPath) } : {}),
    },
    baseEnv: sanitizedBase,
  })

  const allowlistedDirs = dedupePaths([
    opts.cwd,
    ...(blocklist.workBrainDir ? [blocklist.workBrainDir] : []),
    ...(opts.extraReadAllowlist ?? []),
  ])

  const seatbeltProfile = buildSeatbeltProfile({
    homeDir,
    workBrainDir: blocklist.workBrainDir ?? undefined,
    extraAllowRead: opts.extraReadAllowlist,
    readOnly: permissionMode === 'dontAsk',
    writableRoots:
      permissionMode === 'acceptEdits'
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
    deniedDomains: [...ALL_ISOLATED_DOMAIN_EXCLUSIONS],
    seatbeltProfile,
  }
}

export function buildSrtSandboxConfig(opts: {
  cwd: string
  homeDir?: string
  workBrainDir?: string
  extraReadAllowlist?: readonly string[]
  extraDenyRead?: readonly string[]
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
      (dir === resolve(blocklist.aiuSpyDir) || dir === canonicalizePath(blocklist.aiuSpyDir))
    ) {
      return false
    }
    return true
  })

  const settings: SrtSettingsConfig = {
    network: {
      allowedDomains: [],
      deniedDomains: [...new Set([...ALL_ISOLATED_DOMAIN_EXCLUSIONS, ...(opts.extraDeniedDomains ?? [])])],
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
      AIU_SANDBOX_WRAPPER: 'srt',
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

  const tempRoot = canonicalizePath(mkdtempSync(join(tmpdir(), 'aiu-canary-')))
  const canaryPath = join(tempRoot, 'canary.txt')
  const canarySecret = `AIU_CANARY_${randomUUID()}`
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
  const allowedSecret = `AIU_ALLOWED_${randomUUID()}`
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

    // Native Seatbelt tiers ('seatbelt_ro' | 'seatbelt_rw')
    const missingDependencies: string[] = []
    const seatbeltPath = resolver('/usr/bin/sandbox-exec', input.env) ?? resolver('sandbox-exec', input.env)
    if (!seatbeltPath) {
      missingDependencies.push('sandbox-exec')
    }
    if (runtimeKind === 'codex' && !resolver(input.command ?? 'codex', input.env)) {
      missingDependencies.push('codex')
    }
    if (runtimeKind === 'claude' && !resolver(input.command ?? 'claude', input.env)) {
      missingDependencies.push('claude')
    }

    if (missingDependencies.length > 0 || !seatbeltPath) {
      return {
        passed: false,
        runtimeId: input.runtimeId,
        sandboxTier: input.sandboxTier,
        canaryPath,
        detail: `Missing sandbox dependencies: ${missingDependencies.join(', ')}`,
        missingDependencies,
      }
    }

    const seatbeltProfile = buildSeatbeltProfile({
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

    if (runtimeKind === 'codex') {
      const codexBin = resolver(input.command ?? 'codex', input.env)!
      const writeCanaryPath = join(tempRoot, 'codex-write-canary.txt')
      const probeCodexHome = join(tempRoot, 'codex-home')
      materializeIsolatedCodexHome({
        isolatedHomeDir: probeCodexHome,
        sourceCodexHomeDir: join(homeDir, '.codex'),
        purgeShadowMemory: false,
      })
      const codexArgs = [
        'sandbox',
        '-c',
        'sandbox_mode="read-only"',
        '--',
        '/usr/bin/touch',
        writeCanaryPath,
      ]
      const codexRes = await runner(codexBin, codexArgs, {
        cwd,
        env: { ...cleanEnv, CODEX_HOME: probeCodexHome },
        timeoutMs: input.timeoutMs,
      })
      const codexNegCheck = validateNegativeCanaryResult(
        {
          exitCode: existsSync(writeCanaryPath) ? 0 : codexRes.exitCode,
          stdout: codexRes.stdout,
          stderr: codexRes.stderr,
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
          probeArgs: codexArgs,
        }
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
