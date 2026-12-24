import { existsSync, realpathSync } from 'node:fs'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { isProtectedAcpPath } from '../runtime/acp-adapter/client-policy.ts'

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split('.')
  if (parts.length === 4 && parts.every(p => /^\d{1,3}$/u.test(p))) {
    const nums = parts.map(Number)
    if (nums.every(n => n >= 0 && n <= 255)) {
      return [nums[0]!, nums[1]!, nums[2]!, nums[3]!]
    }
  }
  // Catch alternate numeric encodings (decimal integer, hex 0x7f000001, octal octets).
  if (/^(?:0x[0-9a-f]+|\d+)$/iu.test(host)) {
    const n = Number(host)
    if (Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff) {
      return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]
    }
  }
  if (parts.length >= 2 && parts.length <= 4 && parts.every(p => /^(?:0x[0-9a-f]+|0[0-7]*|\d+)$/iu.test(p))) {
    // Non-canonical IPv4 (octal/hex/short form) — treat conservatively as private/unsafe.
    return [127, 0, 0, 1]
  }
  return null
}

function isPrivateIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true
  return false
}

function expandIpv6Groups(raw: string): number[] | null {
  const addr = raw.split('%')[0] ?? raw
  if (!addr) return null
  let work = addr
  const v4Tail = /:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/u.exec(work)
  if (v4Tail) {
    const octets = parseIpv4Octets(v4Tail[1]!)
    if (!octets) return null
    const hi = ((octets[0] << 8) | octets[1]).toString(16)
    const lo = ((octets[2] << 8) | octets[3]).toString(16)
    work = `${work.slice(0, v4Tail.index)}:${hi}:${lo}`
  }
  const halves = work.split('::')
  if (halves.length > 2) return null
  const parseSide = (side: string): number[] | null => {
    if (!side) return []
    const parts = side.split(':')
    const nums: number[] = []
    for (const p of parts) {
      if (!/^[0-9a-f]{1,4}$/u.test(p)) return null
      nums.push(parseInt(p, 16))
    }
    return nums
  }
  const left = parseSide(halves[0]!)
  if (!left) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const right = parseSide(halves[1]!)
  if (!right) return null
  const zeros = 8 - (left.length + right.length)
  if (zeros < 1) return null
  return [...left, ...new Array<number>(zeros).fill(0), ...right]
}

function isPrivateOrReservedIpv6(groups: readonly number[]): boolean {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups
  // ::/128 unspecified, ::1/128 loopback, ::/96 deprecated IPv4-compatible, ::ffff:0:0/96 IPv4-mapped
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0) {
    if (g5 === 0) return true
    if (g5 === 0xffff) return isPrivateIpv4([(g6 >> 8) & 255, g6 & 255, (g7 >> 8) & 255, g7 & 255])
  }
  // 0064:ff9b::/96 NAT64 well-known prefix
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true
  // fc00::/7 ULA, fe80::/10 link-local, fec0::/10 deprecated site-local, ff00::/8 multicast
  if ((g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0 || (g0 & 0xff00) === 0xff00) return true
  // 2002::/16 6to4, 2001:0000::/32 Teredo, 2001:db8::/32 documentation
  if (g0 === 0x2002 || (g0 === 0x2001 && (g1 === 0x0000 || g1 === 0x0db8))) return true
  return false
}

/**
 * Returns true if `hostname` resolves syntactically to loopback, link-local, cloud metadata,
 * RFC1918/CGNAT private IPv4, IPv6 ULA/link-local/multicast/6to4/Teredo/IPv4-compat/mapped-private, or local mDNS names.
 */
export function isPrivateOrLoopbackHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, '')
  if (!host) return true
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host === 'metadata.google.internal'
    || host === 'metadata'
  ) {
    return true
  }

  const ipv4 = parseIpv4Octets(host)
  if (ipv4) return isPrivateIpv4(ipv4)

  if (isIP(host) === 6 || host.includes(':')) {
    const groups = expandIpv6Groups(host)
    if (!groups) return true
    return isPrivateOrReservedIpv6(groups)
  }
  return false
}

/**
 * Strict domain allowlist matcher (rejects bare `*` / `.*` wildcards).
 */
export function isDomainAllowedStrict(hostname: string, allowlist: readonly string[]): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/u, '')
  if (!host) return false
  for (const rawPattern of allowlist) {
    const p = rawPattern.trim().toLowerCase().replace(/\.$/u, '')
    if (!p || p === '*' || p === '*.' || p.startsWith('*.') && p.slice(2).indexOf('.') === -1) continue
    if (p === host) return true
    if (p.startsWith('*.') && host.endsWith(p.slice(1)) && host.length > p.length - 1) return true
  }
  return false
}

export interface SafeRemoteUrlOptions {
  readonly allowedDomains?: readonly string[]
  readonly requireAllowedDomains?: boolean
  readonly allowLoopback?: boolean
}

/**
 * Validates a remote source URL against SSRF, embedded credentials, non-HTTPS protocols,
 * private/metadata IP ranges, and declared `allowedDomains`.
 */
export function assertSafeRemoteUrl(rawUrl: string, opts: SafeRemoteUrlOptions = {}): URL {
  const parsed = new URL(rawUrl)
  if (parsed.username || parsed.password) {
    throw new Error('Remote URL must not contain embedded credentials')
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '')
  const isLoopback = host === '127.0.0.1' || host === '::1'
  const loopbackPermitted = Boolean(opts.allowLoopback && isLoopback)

  if (parsed.protocol !== 'https:' && !(loopbackPermitted && parsed.protocol === 'http:')) {
    throw new Error(`Remote URL must use https: (got ${parsed.protocol})`)
  }
  if (!loopbackPermitted && isPrivateOrLoopbackHost(host)) {
    throw new Error(`Remote URL host '${host}' is a private, loopback, or metadata address`)
  }
  if (opts.requireAllowedDomains && (!opts.allowedDomains || opts.allowedDomains.length === 0)) {
    throw new Error('Remote URL requires non-empty declaration.risk.allowedDomains')
  }
  if (opts.allowedDomains && opts.allowedDomains.length > 0) {
    if (!isDomainAllowedStrict(host, opts.allowedDomains)) {
      throw new Error(`Host '${host}' is not in declared allowedDomains`)
    }
  }
  return parsed
}

function resolveWithExistingAncestor(target: string): string {
  const abs = resolve(target)
  if (existsSync(abs)) {
    try { return realpathSync(abs) } catch { return abs }
  }
  // Walk up until an existing parent is found to resolve any symlinked parent dir.
  const suffix: string[] = []
  let cur = abs
  while (!existsSync(cur)) {
    const parent = dirname(cur)
    if (parent === cur) return abs
    suffix.unshift(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)))
    cur = parent
  }
  try {
    return join(realpathSync(cur), ...suffix)
  } catch {
    return abs
  }
}

function isUnderDir(target: string, root: string): boolean {
  return target === root || target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
}

function checkProtectedLocalPath(candidate: string): boolean {
  if (isProtectedAcpPath(candidate)) return true
  const home = homedir()
  const sensitiveRoots = [
    join(home, '.ssh'),
    join(home, '.gnupg'),
    join(home, '.aws'),
    join(home, '.kube'),
    join(home, '.claude'),
    join(home, '.codex'),
    '/etc',
    '/private/etc',
    '/var/db',
    '/System',
  ]
  for (const root of sensitiveRoots) {
    if (isUnderDir(candidate, root)) return true
    try {
      const realRoot = existsSync(root) ? realpathSync(root) : root
      if (isUnderDir(candidate, realRoot)) return true
    } catch { /* ignore unreadable system dir */ }
  }
  const mecRoots = [join(home, '.mec')]
  if (process.env.MEC_STATE_DIR?.trim()) mecRoots.push(resolve(process.env.MEC_STATE_DIR.trim()))
  for (const mecRoot of mecRoots) {
    const realMec = existsSync(mecRoot) ? realpathSync(mecRoot) : mecRoot
    for (const root of [mecRoot, realMec]) {
      if (isUnderDir(candidate, root)) {
        // Inside state dir, allow ONLY explicit user source/feed drop folders; block vault, DB, brains, keys.
        const allowedSubdirs = [join(root, 'sources'), join(root, 'feeds')]
        if (!allowedSubdirs.some(dir => isUnderDir(candidate, dir))) return true
      }
    }
  }
  return false
}

/**
 * Validates that a local file / ICS source path cannot read protected owner secrets,
 * private-brain, vault, SQLite DBs, SSH/cloud credentials, or system files (even via symlinks).
 */
export function assertSafeLocalSourcePath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error('Invalid local source file path')
  }
  if (!isAbsolute(trimmed)) {
    throw new Error('Local source file path must be an absolute path')
  }
  if (trimmed.split(/[/\\]/u).includes('..')) {
    throw new Error('Local source file path must not contain path traversal segments')
  }
  const resolved = resolve(trimmed)
  const real = resolveWithExistingAncestor(resolved)
  if (checkProtectedLocalPath(resolved) || checkProtectedLocalPath(real)) {
    throw new Error('Local source path points to a protected host location')
  }
  return real
}

/**
 * Guards against catastrophic backtracking (ReDoS) from untrusted declaration field patterns.
 */
export function isSafeRegexPattern(pattern: string): boolean {
  if (!pattern || pattern.length > 128) return false
  // Reject backreferences and lookarounds.
  if (/\\[1-9]/u.test(pattern) || /\(\?[=!<]/u.test(pattern)) return false
  // Reject adjacent quantifiers (`++`, `*+`, `+*`, `{1,5}+`).
  if (/(?:[+*?]|\{\d+,?\d*\})\s*[+*?{]/u.test(pattern)) return false
  // Reject nested groups containing a quantifier OR alternation (`(a|aa)+`) when the outer group is itself quantified.
  let depth = 0
  const groupHasRisk: boolean[] = []
  let escaped = false
  let inCharClass = false
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!
    if (escaped) { escaped = false; continue }
    if (ch === '\\') { escaped = true; continue }
    if (ch === '[' && !inCharClass) { inCharClass = true; continue }
    if (ch === ']' && inCharClass) { inCharClass = false; continue }
    if (inCharClass) continue
    if (ch === '(') {
      depth++
      if (depth > 4) return false
      groupHasRisk.push(false)
    } else if (ch === ')') {
      const hadRisk = groupHasRisk.pop() ?? false
      depth = Math.max(0, depth - 1)
      const next = pattern[i + 1]
      const outerQuantified = next === '+' || next === '*' || next === '?' || next === '{'
      if (hadRisk && outerQuantified) return false
      if ((hadRisk || outerQuantified) && groupHasRisk.length > 0) {
        groupHasRisk[groupHasRisk.length - 1] = true
      }
    } else if ((ch === '+' || ch === '*' || ch === '{' || ch === '|') && groupHasRisk.length > 0) {
      groupHasRisk[groupHasRisk.length - 1] = true
    }
  }
  try {
    new RegExp(pattern, 'u')
    return true
  } catch {
    return false
  }
}

/**
 * Enforces strict per-source SecretVault namespace isolation:
 * a source with id `<sourceId>` may ONLY access `source/<sourceId>/<key>` or `oauth/<sourceId>`.
 */
export function assertScopedSourceVaultKey(sourceId: string, vaultKey: string): string {
  const key = vaultKey.trim()
  if (!key || key.includes('..') || key.includes('\\') || key.includes('\0')) {
    throw new Error(`Invalid vault key: ${vaultKey}`)
  }
  if (key === `oauth/${sourceId}`) return key
  const prefix = `source/${sourceId}/`
  if (key.startsWith(prefix)) {
    const suffix = key.slice(prefix.length)
    if (/^[a-zA-Z0-9._-]{1,64}$/u.test(suffix)) return key
  }
  throw new Error(`Vault key '${vaultKey}' is outside scoped namespace for source '${sourceId}'`)
}
