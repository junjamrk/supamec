import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { LEGACY_AGENT_DIR_NAME, LEGACY_STATE_DIR_NAME } from '../../storage/legacy-state-migration.ts'
import type { SandboxTier } from '../adapter.ts'
import { VAULT_DENIED_PATH_PATTERNS } from '../../security/vault.ts'
import { RuntimeSandboxError } from '../sandbox-error.ts'
import {
  assertNotPrivateBrain,
  canonicalizePath,
  containsPrivateBrainSegment,
  dedupePaths,
  isPathInside,
} from './env.ts'

/**
 * Sensitive `$HOME` paths blocked from external CLI reads.
 * Note: `~/.mec/` is blocked broadly except `~/.mec/brains/work-brain/`
 * when `workBrainDir` is explicitly allowlisted (while `private-brain/` and legacy state directories remain blocked).
 */
export const HOME_READ_BLOCKLIST_RELATIVES: readonly string[] = [
  '.mec',
  LEGACY_STATE_DIR_NAME,
  '.local/share/aiu/data/gateway',
  '.codex/aiu-app-home',
  LEGACY_AGENT_DIR_NAME,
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

export interface HomeReadBlocklist {
  homeDir: string
  mecDir: string
  privateBrainDir: string
  workBrainDir: string | null
  blockedDirs: string[]
  claudeDenyRules: string[]
  claudeAllowRules: string[]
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
  const mecDir = join(homeDir, '.mec')
  const defaultPrivateBrainDir = join(mecDir, 'brains', 'private-brain')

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
  // Note: Claude permissions.deny overrides permissions.allow, so when workBrainDir is inside ~/.mec/,
  // we deny all non-work-brain subdirectories & root files inside ~/.mec/ instead of a blanket ~/.mec/** glob.
  const claudeDenyRules: string[] = []
  const workBrainInsideMec = workBrainDir !== null && isPathInside(workBrainDir, mecDir)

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

  if (!workBrainInsideMec) {
    pushClaudeDenyPath(`${mecDir}/**`, true)
  } else {
    pushClaudeDenyPath(`${mecDir}/*`)
    for (const fixedSubdir of ['codex-home', 'quarantine', 'logs', 'state', 'certs']) {
      pushClaudeDenyPath(`${join(mecDir, fixedSubdir)}/**`, true)
    }
    const brainsDir = join(mecDir, 'brains')
    pushClaudeDenyPath(`${brainsDir}/*`)
    pushClaudeDenyPath(`${privateBrainDir}/**`, true)

    if (existsSync(mecDir)) {
      try {
        for (const entry of readdirSync(mecDir)) {
          const full = join(mecDir, entry)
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
        // Ignore readdir errors if ~/.mec doesn't exist or is inaccessible
      }
    }
  }

  for (const dir of blockedDirs) {
    if (dir === mecDir) continue
    pushClaudeDenyPath(`${dir}/**`, true)
  }
  pushClaudeDenyPath('**/.env*')
  for (const vaultPattern of VAULT_DENIED_PATH_PATTERNS) {
    pushClaudeDenyPath(vaultPattern)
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
    mecDir,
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
  codexHomeDir?: string
  caCertPath?: string
  extraDenyRead?: readonly string[]
  extraAllowRead?: readonly string[]
  readOnly?: boolean
  writableRoots?: readonly string[]
  sessionTmpDir?: string
  udsProxySocketPath?: string
  loopbackProxyPort?: number
  allowLoopback?: boolean
  allowNetwork?: boolean
} = {}): string {
  const tier: SandboxTier = opts.readOnly ? 'seatbelt_ro' : 'seatbelt_rw'
  if (opts.caCertPath) {
    assertNotPrivateBrain(opts.caCertPath, 'seatbelt', tier)
    if (/(?:^|[/\\])(?:\.env(?:\..*)?|vault\.enc\.json|vault\.master\.key|super-agent\.sqlite.*)$/i.test(opts.caCertPath)) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId: 'seatbelt',
        tier,
        detail: `Refusing sensitive path as caCertPath: ${opts.caCertPath}`,
      })
    }
  }
  if (opts.codexHomeDir) {
    assertNotPrivateBrain(opts.codexHomeDir, 'seatbelt', tier)
  }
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
    // libignition opens the root directory itself while resolving the system dyld cache.
    '(allow file-read* (literal "/"))',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow signal (target same-sandbox))',
    '(allow process-info* (target same-sandbox))',
    '(allow sysctl-read)',
    '(allow mach-lookup (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center") (global-name "com.apple.CoreServices.coreservicesd"))',
    ...(opts.allowNetwork === true
      ? ['(allow mach-lookup (global-name "com.apple.dnssd.service") (global-name "com.apple.mDNSResponder"))']
      : []),
    '(deny mach-lookup (global-name "com.apple.SecurityServer"))',
    '(deny mach-lookup (global-name-regex #"^com\\.apple\\.pasteboard"))',
    '(deny mach-lookup (global-name-regex #"^com\\.apple\\.accessibility"))',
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

  if (opts.codexHomeDir) {
    for (const p of dedupePaths([opts.codexHomeDir])) {
      lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(p)}"))`)
    }
  }

  if (opts.caCertPath) {
    for (const p of dedupePaths([opts.caCertPath])) {
      lines.push(`(allow file-read* (literal "${escapeSeatbeltString(p)}"))`)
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
  lines.push('(deny file-read* (regex #"(/|^)(vault\\.enc\\.json|vault\\.master\\.key|super-agent\\.sqlite.*)$"))')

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
      (dir === resolve(blocklist.mecDir) || dir === canonicalizePath(blocklist.mecDir)) &&
      dedupedWritable.some((w) => isPathInside(w, blocklist.workBrainDir!) || isPathInside(blocklist.workBrainDir!, w))
    ) {
      continue
    }
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(dir)}"))`)
  }
  if (!opts.readOnly && opts.codexHomeDir) {
    for (const p of dedupePaths([opts.codexHomeDir])) {
      lines.push(`(allow file-write* (subpath "${escapeSeatbeltString(p)}"))`)
    }
  }
  for (const p of dedupePaths([blocklist.privateBrainDir])) {
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(p)}"))`)
  }
  lines.push('(deny file-write* (regex #"(/|^)\\.env(\\..*)?$"))')
  lines.push('(deny file-write* (regex #"(/|^)private-brain(/|$)"))')
  lines.push('(deny file-write* (regex #"(/|^)(vault\\.enc\\.json|vault\\.master\\.key|super-agent\\.sqlite.*)$"))')

  // Network isolation: default-deny network* under (deny default), allowing only optional UDS proxy socket and/or exact loopback proxy port.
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
    }
    if (opts.loopbackProxyPort !== undefined) {
      if (!Number.isInteger(opts.loopbackProxyPort) || opts.loopbackProxyPort < 1 || opts.loopbackProxyPort > 65535) {
        throw new RuntimeSandboxError('policy_violation', {
          runtimeId: 'seatbelt',
          tier,
          detail: `Invalid loopbackProxyPort for Seatbelt profile: ${String(opts.loopbackProxyPort)}`,
        })
      }
      lines.push(`(allow network-outbound (remote ip "localhost:${opts.loopbackProxyPort}"))`)
    } else if (opts.allowLoopback === true && !opts.udsProxySocketPath) {
      lines.push('(allow network-outbound (remote ip "localhost:*"))')
      lines.push('(allow network-inbound (local ip "localhost:*"))')
      lines.push('(allow network-bind (local ip "localhost:*"))')
    }
  }

  return `${lines.join('\n')}\n`
}

/**
 * Builds a Seatbelt profile with default-deny network (`(deny network*)`) plus explicit
 * outbound proxy egress via either a UDS proxy socket or an exact loopback proxy port.
 */
export function buildSeatbeltEgressProfile(
  opts: Omit<Parameters<typeof buildSeatbeltProfile>[0], 'allowNetwork' | 'allowLoopback'> = {},
): string {
  return buildSeatbeltProfile({
    ...opts,
    allowNetwork: false,
    allowLoopback: false,
  })
}
