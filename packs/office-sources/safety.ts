import { existsSync, realpathSync } from 'node:fs'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split('.')
  if (parts.length === 4 && parts.every(p => /^\d{1,3}$/u.test(p))) {
    const nums = parts.map(Number)
    if (nums.every(n => n >= 0 && n <= 255)) {
      return [nums[0]!, nums[1]!, nums[2]!, nums[3]!]
    }
  }
  if (/^(?:0x[0-9a-f]+|\d+)$/iu.test(host)) {
    const n = Number(host)
    if (Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff) {
      return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]
    }
  }
  if (parts.length >= 2 && parts.length <= 4 && parts.every(p => /^(?:0x[0-9a-f]+|0[0-7]*|\d+)$/iu.test(p))) {
    return [127, 0, 0, 1]
  }
  return null
}

function isPrivateIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets
  return a === 0 || a === 10 || a === 127
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 198 && (b === 18 || b === 19))
    || a >= 224
}

function expandIpv6Groups(raw: string): number[] | null {
  const addr = raw.split('%')[0] ?? raw
  if (!addr) return null
  let work = addr
  const v4Tail = /:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/u.exec(work)
  if (v4Tail) {
    const octets = parseIpv4Octets(v4Tail[1]!)
    if (!octets) return null
    work = `${work.slice(0, v4Tail.index)}:${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`
  }
  const halves = work.split('::')
  if (halves.length > 2) return null
  const parseSide = (side: string): number[] | null => {
    if (!side) return []
    const nums: number[] = []
    for (const p of side.split(':')) {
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
  const v4 = parseIpv4Octets(host)
  if (v4) return isPrivateIpv4(v4)
  if (isIP(host) === 6 || host.includes(':')) {
    const groups = expandIpv6Groups(host)
    if (!groups) return true
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0) {
      if (g5 === 0) return true
      if (g5 === 0xffff) return isPrivateIpv4([(g6 >> 8) & 255, g6 & 255, (g7 >> 8) & 255, g7 & 255])
    }
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true
    if ((g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0 || (g0 & 0xff00) === 0xff00) return true
    if (g0 === 0x2002 || (g0 === 0x2001 && (g1 === 0x0000 || g1 === 0x0db8))) return true
    return false
  }
  return false
}

export function assertSafePackRemoteUrl(
  rawUrl: string,
  opts: { readonly allowedOrigin?: string; readonly allowLoopback?: boolean } = {},
): URL {
  const parsed = new URL(rawUrl)
  if (parsed.username || parsed.password) {
    throw new Error('Remote URL must not include embedded credentials')
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '')
  const loopback = host === '127.0.0.1' || host === '::1'
  const allowLoopback = Boolean(opts.allowLoopback && loopback)
  if (parsed.protocol !== 'https:' && !(allowLoopback && parsed.protocol === 'http:')) {
    throw new Error(`Remote URL must use https: (got ${parsed.protocol})`)
  }
  if (!allowLoopback && isPrivateOrLoopbackHost(host)) {
    throw new Error(`Remote URL host '${host}' is a private, loopback, or metadata address`)
  }
  if (opts.allowedOrigin) {
    const expected = new URL(opts.allowedOrigin)
    if (parsed.origin !== expected.origin) {
      throw new Error(`Remote endpoint origin '${parsed.origin}' does not match trusted origin '${expected.origin}'`)
    }
  }
  return parsed
}

function resolveWithAncestor(target: string): string {
  const abs = resolve(target)
  if (existsSync(abs)) {
    try { return realpathSync(abs) } catch { return abs }
  }
  const suffix: string[] = []
  let cur = abs
  while (!existsSync(cur)) {
    const parent = dirname(cur)
    if (parent === cur) return abs
    suffix.unshift(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)))
    cur = parent
  }
  try { return join(realpathSync(cur), ...suffix) } catch { return abs }
}

function isUnderDir(target: string, root: string): boolean {
  return target === root || target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
}

const SENSITIVE_PATTERN = /(?:^|[/\\])(?:private-brain|\.ssh|\.gnupg|\.aws|\.kube|\.claude|\.codex|vault\.enc\.json|vault\.master\.key|super-agent\.sqlite(?:-(?:wal|shm))?)(?:[/\\]|$)/iu

function isProtectedPath(candidate: string): boolean {
  if (SENSITIVE_PATTERN.test(candidate)) return true
  const home = homedir()
  const blocked = [
    join(home, '.ssh'), join(home, '.gnupg'), join(home, '.aws'), join(home, '.kube'),
    join(home, '.claude'), join(home, '.codex'), '/etc', '/private/etc', '/var/db', '/System',
  ]
  for (const root of blocked) {
    if (isUnderDir(candidate, root)) return true
    try {
      const real = existsSync(root) ? realpathSync(root) : root
      if (isUnderDir(candidate, real)) return true
    } catch { /* ignore */ }
  }
  const mecRoots = [join(home, '.mec')]
  if (process.env.MEC_STATE_DIR?.trim()) mecRoots.push(resolve(process.env.MEC_STATE_DIR.trim()))
  for (const mec of mecRoots) {
    const realMec = existsSync(mec) ? realpathSync(mec) : mec
    for (const root of [mec, realMec]) {
      if (isUnderDir(candidate, root)) {
        const safeSubdirs = [join(root, 'sources'), join(root, 'feeds')]
        if (!safeSubdirs.some(sub => isUnderDir(candidate, sub))) return true
      }
    }
  }
  return false
}

export function assertSafePackLocalPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) {
    throw new Error('Local source path must be a valid absolute path')
  }
  if (trimmed.split(/[/\\]/u).includes('..')) {
    throw new Error('Local source path must not contain traversal segments')
  }
  const abs = resolve(trimmed)
  const real = resolveWithAncestor(abs)
  if (isProtectedPath(abs) || isProtectedPath(real)) {
    throw new Error('Local source path points to a protected host location')
  }
  return real
}
