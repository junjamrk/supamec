import { immutableSet } from '../../sdk/collections.ts'
import { canonicalHeaderName } from '../../bootstrap/legacy-compat.ts'
import type { IncomingHttpHeaders } from 'node:http'
import { isIP } from 'node:net'
import { extractSessionTokenFromHeaders, SESSION_TOKEN_PREFIX } from '../session-token.ts'

const ALWAYS_STRIPPED_PROXY_HEADERS = immutableSet<string>([
  'proxy-authorization',
  'proxy-connection',
  'x-mec-token',
  'x-mec-mcp-token',
  'x-mec-session-token',
  'x-mec-credential-placeholder',
  'x-mec-source',
  'x-mec-provenance',
  'x-mec-untrusted',
  'x-mec-agent-session',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
])

const RESERVED_LOCAL_HOSTNAMES = immutableSet<string>([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
])

function isPrivateIPv4Bytes(bytes: readonly [number, number, number, number]): boolean {
  const [b0, b1] = bytes
  if (b0 === 0) return true // 0.0.0.0/8 ("this" network)
  if (b0 === 10) return true // 10.0.0.0/8 (RFC1918)
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return true // 100.64.0.0/10 (CGNAT)
  if (b0 === 127) return true // 127.0.0.0/8 (loopback)
  if (b0 === 169 && b1 === 254) return true // 169.254.0.0/16 (link-local / cloud metadata)
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return true // 172.16.0.0/12 (RFC1918)
  if (b0 === 192 && b1 === 168) return true // 192.168.0.0/16 (RFC1918)
  if (b0 === 192 && b1 === 0 && bytes[2] === 0) return true // 192.0.0.0/24
  if (b0 === 192 && b1 === 0 && bytes[2] === 2) return true // 192.0.2.0/24 (TEST-NET-1)
  if (b0 === 198 && (b1 === 18 || b1 === 19)) return true // 198.18.0.0/15 (benchmark)
  if (b0 === 198 && b1 === 51 && bytes[2] === 100) return true // 198.51.100.0/24
  if (b0 === 203 && b1 === 0 && bytes[2] === 113) return true // 203.0.113.0/24
  if (b0 >= 224) return true // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)
  return false
}

function parseDottedIPv4(raw: string): [number, number, number, number] | null {
  const parts = raw.split('.')
  if (parts.length !== 4) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const val = Number(part)
    if (!Number.isInteger(val) || val < 0 || val > 255) return null
    nums.push(val)
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!]
}

function parseIPv6Bytes(raw: string): number[] | null {
  const withoutZone = raw.split('%')[0] ?? raw
  if (!withoutZone.includes(':')) return null

  let working = withoutZone.toLowerCase()
  const lastColon = working.lastIndexOf(':')
  const tail = working.slice(lastColon + 1)
  if (tail.includes('.')) {
    const ipv4 = parseDottedIPv4(tail)
    if (!ipv4) return null
    const hi = ((ipv4[0] << 8) | ipv4[1]).toString(16)
    const lo = ((ipv4[2] << 8) | ipv4[3]).toString(16)
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  const doubleColonParts = working.split('::')
  if (doubleColonParts.length > 2) return null

  let hextets: string[]
  if (doubleColonParts.length === 2) {
    const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : []
    const right = doubleColonParts[1] ? doubleColonParts[1].split(':') : []
    const missing = 8 - (left.length + right.length)
    if (missing < 1) return null
    hextets = [...left, ...Array.from({ length: missing }, () => '0'), ...right]
  } else {
    hextets = working.split(':')
    if (hextets.length !== 8) return null
  }

  const bytes: number[] = []
  for (const hex of hextets) {
    if (!/^[0-9a-f]{1,4}$/.test(hex)) return null
    const val = Number.parseInt(hex, 16)
    bytes.push((val >> 8) & 0xff, val & 0xff)
  }
  return bytes.length === 16 ? bytes : null
}

function isPrivateIPv6Bytes(bytes: readonly number[]): boolean {
  if (bytes.length !== 16) return true
  const allZero = bytes.every((b) => b === 0)
  if (allZero) return true // ::
  const isLoopback = bytes.slice(0, 15).every((b) => b === 0) && bytes[15] === 1
  if (isLoopback) return true // ::1
  if ((bytes[0]! & 0xfe) === 0xfc) return true // fc00::/7 (ULA)
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) return true // fe80::/10 (link-local)
  if (bytes[0] === 0xff) return true // ff00::/8 (multicast)

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  const isV4Mapped =
    bytes.slice(0, 10).every((b) => b === 0)
    && bytes[10] === 0xff
    && bytes[11] === 0xff
  if (isV4Mapped) {
    return isPrivateIPv4Bytes([bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!])
  }

  // ::/96 (deprecated IPv4-compatible IPv6)
  const isV4Compat = bytes.slice(0, 12).every((b) => b === 0)
  if (isV4Compat) {
    return isPrivateIPv4Bytes([bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!])
  }

  // 64:ff9b::/96 (NAT64)
  const isNat64 =
    bytes[0] === 0x00
    && bytes[1] === 0x64
    && bytes[2] === 0xff
    && bytes[3] === 0x9b
    && bytes.slice(4, 12).every((b) => b === 0)
  if (isNat64) {
    return isPrivateIPv4Bytes([bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!])
  }

  return false
}

export function normalizeTargetHost(rawHost: string): string | null {
  let host = rawHost.trim().toLowerCase()
  if (!host || /[\s\\/@\x00-\x1f\x7f]/.test(host)) {
    return null
  }
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
  }
  while (host.endsWith('.')) {
    host = host.slice(0, -1)
  }
  if (!host) return null

  // Reject integer/octal/hex obfuscated IPv4 literals by normalizing via URL when possible.
  if (!host.includes(':')) {
    try {
      const parsed = new URL(`http://${host}`)
      host = parsed.hostname.toLowerCase()
      while (host.endsWith('.')) {
        host = host.slice(0, -1)
      }
    } catch {
      return null
    }
  }

  return host || null
}

export function isPrivateOrLoopbackHost(rawHost: string): boolean {
  const host = normalizeTargetHost(rawHost)
  if (!host) return true

  if (
    RESERVED_LOCAL_HOSTNAMES.has(host)
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
  ) {
    return true
  }

  const ipv4 = parseDottedIPv4(host)
  if (ipv4) {
    return isPrivateIPv4Bytes(ipv4)
  }

  const ipv6 = parseIPv6Bytes(host)
  if (ipv6) {
    return isPrivateIPv6Bytes(ipv6)
  }

  // Reject any non-dotted-quad IP literal that `net.isIP` still recognizes
  const ipKind = isIP(host)
  if (ipKind !== 0) {
    return true
  }

  return false
}

export function matchesDomainPattern(host: string, pattern: string): boolean {
  const normHost = normalizeTargetHost(host)
  const normPattern = pattern.trim().toLowerCase().replace(/\.+$/, '')
  if (!normHost || !normPattern) return false
  if (normPattern.startsWith('*.')) {
    const suffix = normPattern.slice(2)
    return normHost === suffix || normHost.endsWith(`.${suffix}`)
  }
  return normHost === normPattern
}

export function matchesAllowlistPattern(host: string, pattern: string): boolean {
  const normHost = normalizeTargetHost(host)
  const normPattern = pattern.trim().toLowerCase().replace(/\.+$/, '')
  if (!normHost || !normPattern) return false
  if (normPattern === '*') {
    return true
  }
  if (normPattern.startsWith('*.')) {
    const suffix = normPattern.slice(2)
    return normHost.endsWith(`.${suffix}`)
  }
  return normHost === normPattern
}

export function parseAuthorityHostPort(authority: string, defaultPort: number): { host: string; port: number } | null {
  const trimmed = authority.trim()
  if (!trimmed || /[\s/@\\]/.test(trimmed)) return null

  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']')
    if (closeIdx <= 1) return null
    const rawHost = trimmed.slice(0, closeIdx + 1)
    const rest = trimmed.slice(closeIdx + 1)
    if (!rest) {
      const host = normalizeTargetHost(rawHost)
      return host ? { host, port: defaultPort } : null
    }
    if (!rest.startsWith(':')) return null
    const portNum = Number(rest.slice(1))
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null
    const host = normalizeTargetHost(rawHost)
    return host ? { host, port: portNum } : null
  }

  const firstColon = trimmed.indexOf(':')
  const lastColon = trimmed.lastIndexOf(':')
  if (firstColon !== -1 && firstColon === lastColon) {
    const rawHost = trimmed.slice(0, firstColon)
    const portStr = trimmed.slice(firstColon + 1)
    const portNum = Number(portStr)
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null
    const host = normalizeTargetHost(rawHost)
    return host ? { host, port: portNum } : null
  }

  const host = normalizeTargetHost(trimmed)
  return host ? { host, port: defaultPort } : null
}

export function headerAsString(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.length > 0) return value[0]
  return undefined
}

export function sanitizeUpstreamHeaders(
  headers: IncomingHttpHeaders,
  extraStripHeaders: readonly string[],
): Record<string, string | string[]> {
  const stripSet = new Set<string>(ALWAYS_STRIPPED_PROXY_HEADERS)
  for (const h of extraStripHeaders) {
    stripSet.add(canonicalHeaderName(h))
  }
  const out: Record<string, string | string[]> = {}
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue
    const lower = canonicalHeaderName(k)
    if (stripSet.has(lower)) continue
    out[lower] = v
  }
  return out
}

export function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) {
    if (secret.length > 0) {
      out = out.split(secret).join('[REDACTED]')
    }
  }
  return out
}

export function scrubHeaderRecord(
  headers: Record<string, string | string[]>,
  secrets: readonly string[],
): Record<string, string | string[]> {
  if (secrets.length === 0) return headers
  const out: Record<string, string | string[]> = {}
  for (const [k, v] of Object.entries(headers)) {
    if (Array.isArray(v)) {
      out[k] = v.map((item) => scrubSecrets(item, secrets))
    } else {
      out[k] = scrubSecrets(v, secrets)
    }
  }
  return out
}

/** What a program could send to have the answer arrive in a form the key cannot be recognised in. */
export const ANSWER_ENCODING_HEADERS = ['accept-encoding', 'accept-charset', 'te'] as const

/** Whether an answer arrived packed, so that a key inside it cannot be found. */
export function isEncodedAnswer(headers: Record<string, string | string[]> = {}): boolean {
  return Object.entries(headers).some(([name, value]) => {
    const plain = name.toLowerCase() === 'content-encoding' ? 'identity' : name.toLowerCase() === 'transfer-encoding' ? 'chunked' : undefined
    return plain !== undefined && [value].flat().join(',').split(',').some(part => !['', 'identity', plain].includes(part.trim().toLowerCase()))
  })
}

/**
 * Takes keys out of an answer as it streams past, whatever kind of file it is. Bytes are compared as bytes and a key is
 * replaced by as many others, so a binary file stays intact and its stated length stays true.
 */
export function secretRemover(secrets: readonly string[]): { push(chunk: Buffer): Buffer; end(): Buffer } {
  const keys = secrets.filter(secret => secret.length > 0).map(secret => Buffer.from(secret, 'utf8').toString('latin1'))
  let held = ''
  return {
    push(chunk) {
      let text = held + chunk.toString('latin1')
      for (const key of keys) text = text.replaceAll(key, '[REDACTED]'.padEnd(key.length, '*').slice(0, key.length))
      // Hold back only what may be the start of a key, so that a streamed answer is not delayed.
      let tail = Math.min(text.length, Math.max(0, ...keys.map(key => key.length - 1)))
      while (tail > 0 && !keys.some(key => key.startsWith(text.slice(-tail)))) tail--
      held = text.slice(text.length - tail)
      return Buffer.from(text.slice(0, text.length - tail), 'latin1')
    },
    end: () => Buffer.from(held, 'latin1'),
  }
}

export function extractSessionTokenFlexible(headers: IncomingHttpHeaders): string | undefined {
  const fromStandard = extractSessionTokenFromHeaders(headers)
  if (fromStandard) return fromStandard

  const proxyAuth = headerAsString(headers['proxy-authorization'])?.trim()
  if (!proxyAuth) return undefined
  if (proxyAuth.startsWith(`${SESSION_TOKEN_PREFIX}.`)) {
    return proxyAuth
  }
  if (/^basic\s+/i.test(proxyAuth)) {
    const encoded = proxyAuth.replace(/^basic\s+/i, '').trim()
    try {
      const decoded = Buffer.from(encoded, 'base64').toString('utf8')
      const colonIdx = decoded.indexOf(':')
      if (colonIdx !== -1) {
        const user = decoded.slice(0, colonIdx).trim()
        const pass = decoded.slice(colonIdx + 1).trim()
        if (pass.startsWith(`${SESSION_TOKEN_PREFIX}.`)) return pass
        if (user.startsWith(`${SESSION_TOKEN_PREFIX}.`)) return user
      }
    } catch {
      // ignore malformed Basic header
    }
  }
  return undefined
}

export function extractPlaceholderCandidate(rawHeaderValue: string): string {
  const trimmed = rawHeaderValue.trim()
  if (/^bearer\s+/i.test(trimmed)) {
    return trimmed.replace(/^bearer\s+/i, '').trim()
  }
  return trimmed
}
