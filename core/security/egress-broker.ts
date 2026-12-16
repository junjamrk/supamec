import { createSign, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto'
import { lookup as dnsLookupCallback } from 'node:dns'
import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import http, { type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import https from 'node:https'
import net, { isIP, type Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { duplexPair, type Duplex, type Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import tls from 'node:tls'
import {
  extractSessionTokenFromHeaders,
  SESSION_TOKEN_PREFIX,
  verifySessionToken,
  type SessionTokenClaims,
} from './session-token.ts'
import type { SecretVault } from './vault.ts'

export interface CredentialLookupContext {
  claims: SessionTokenClaims
  host: string
  rule: CredentialRule
}

export interface CredentialProvider {
  getSecret(vaultKey: string, ctx: CredentialLookupContext): string | null | Promise<string | null>
}

export interface CredentialRule {
  id?: string
  hostPattern: string
  vaultKey: string
  placeholderValue?: string
  placeholderPrefix?: string
  sourceHeader?: string
  targetHeader?: string
  headerPrefix?: string
  requiredTool?: string
  requiredScope?: string
  injectWithoutPlaceholder?: boolean
  stripHeaders?: readonly string[]
}

export interface UpstreamForwardRequest {
  method: string
  url: string
  targetHost: string
  targetPort: number
  headers: Record<string, string | string[]>
  body: Buffer
  claims?: SessionTokenClaims
  pinnedIps?: readonly string[]
  pinnedIp?: string
}

export interface UpstreamForwardResponse {
  statusCode: number
  headers?: Record<string, string | string[]>
  body: Buffer | string
  stream?: Readable
}

export type UpstreamHandler = (req: UpstreamForwardRequest) => Promise<UpstreamForwardResponse>
export type ConnectTunnelHandler = (host: string, port: number, pinnedIps?: readonly string[]) => Promise<Duplex>
export type DnsResolver = (hostname: string) => Promise<string[]>

export interface EgressAuditEntry {
  timestamp: string
  method: string
  targetHost: string
  targetPort: number
  path?: string
  decision: 'allow' | 'deny'
  statusCode: number
  reason: string
  sessionId?: string
  runId?: string
  owner?: string
  credentialInjected: boolean
  credentialRuleId?: string
  pinnedIp?: string
}

export interface EgressBrokerOptions {
  socketPath: string
  allowedDomains: readonly string[]
  packAuthorizedDomains?: readonly string[]
  isolatedDomainExclusions?: readonly string[]
  deniedDomains?: readonly string[]
  allowedConnectPorts?: readonly number[]
  listenHost?: string
  listenPort?: number
  tlsMitm?: boolean | 'credentials_only'
  requireSniMatch?: boolean
  caCertDir?: string
  vault?: SecretVault
  credentialProvider?: CredentialProvider
  credentialRules?: readonly CredentialRule[]
  sessionTokenSecret?: string
  requireSessionToken?: boolean
  nowSeconds?: () => number
  upstreamHandler?: UpstreamHandler
  connectHandler?: ConnectTunnelHandler
  dnsResolver?: DnsResolver
  checkDnsPrivateIp?: boolean
  requestTimeoutMs?: number
  maxBodyBytes?: number
  maxResponseBytes?: number
  maxAuditEntries?: number
}

const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_MAX_AUDIT_ENTRIES = 1_000
const MAX_LEAF_CERT_CACHE = 256

const ALWAYS_STRIPPED_PROXY_HEADERS = new Set<string>([
  'proxy-authorization',
  'proxy-connection',
  'x-supamec-session-token',
  'x-supamec-credential-placeholder',
  'x-supamec-source',
  'x-supamec-provenance',
  'x-supamec-untrusted',
  'x-supamec-agent-session',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
])

const RESERVED_LOCAL_HOSTNAMES = new Set<string>([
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

function parseAuthorityHostPort(authority: string, defaultPort: number): { host: string; port: number } | null {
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

function headerAsString(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.length > 0) return value[0]
  return undefined
}

function sanitizeUpstreamHeaders(
  headers: IncomingHttpHeaders,
  extraStripHeaders: readonly string[],
): Record<string, string | string[]> {
  const stripSet = new Set<string>(ALWAYS_STRIPPED_PROXY_HEADERS)
  for (const h of extraStripHeaders) {
    stripSet.add(h.toLowerCase())
  }
  const out: Record<string, string | string[]> = {}
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue
    const lower = k.toLowerCase()
    if (stripSet.has(lower)) continue
    out[lower] = v
  }
  return out
}

function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) {
    if (secret.length > 0) {
      out = out.split(secret).join('[REDACTED]')
    }
  }
  return out
}

function scrubHeaderRecord(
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

function isBinaryOrCompressedResponse(
  headers: Record<string, string | string[]> | undefined,
): boolean {
  if (!headers) return false
  const rawEncoding = headerAsString(headers['content-encoding'] ?? headers['Content-Encoding'])
  if (rawEncoding && rawEncoding.trim().toLowerCase() !== 'identity' && rawEncoding.trim() !== '') {
    return true
  }
  const rawCt = headerAsString(headers['content-type'] ?? headers['Content-Type'])
  if (!rawCt) return false
  const mime = rawCt.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (!mime) return false
  if (mime.startsWith('text/')) return false
  if (
    mime === 'application/json'
    || mime.endsWith('+json')
    || mime === 'application/xml'
    || mime.endsWith('+xml')
    || mime === 'application/javascript'
    || mime === 'application/ecmascript'
    || mime === 'application/x-www-form-urlencoded'
    || mime === 'application/graphql'
  ) {
    return false
  }
  if (
    mime.startsWith('image/')
    || mime.startsWith('video/')
    || mime.startsWith('audio/')
    || mime.startsWith('font/')
    || mime === 'application/octet-stream'
    || mime === 'application/pdf'
    || mime === 'application/zip'
    || mime === 'application/gzip'
    || mime === 'application/x-gzip'
    || mime === 'application/x-tar'
    || mime === 'application/zstd'
    || mime === 'application/wasm'
    || mime === 'application/protobuf'
    || mime === 'application/x-protobuf'
    || mime === 'application/msgpack'
  ) {
    return true
  }
  return false
}

function extractSessionTokenFlexible(headers: IncomingHttpHeaders): string | undefined {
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

// ---- Pure-Node In-Memory Ephemeral CA & Leaf Cert Generator ----

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len])
  const bytes: number[] = []
  let n = len
  while (n > 0) {
    bytes.unshift(n & 0xff)
    n >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTag(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts)
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body])
}

function derSeq(...parts: Buffer[]): Buffer {
  return derTag(0x30, ...parts)
}

function derSet(...parts: Buffer[]): Buffer {
  return derTag(0x31, ...parts)
}

function derInt(buf: Buffer): Buffer {
  let b = buf.length === 0 ? Buffer.from([0]) : buf
  if ((b[0]! & 0x80) !== 0) {
    b = Buffer.concat([Buffer.from([0]), b])
  }
  return derTag(0x02, b)
}

function derBitStr(buf: Buffer): Buffer {
  return derTag(0x03, Buffer.from([0]), buf)
}

function derOctet(buf: Buffer): Buffer {
  return derTag(0x04, buf)
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number)
  const out = [parts[0]! * 40 + parts[1]!]
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i]!
    const enc = [v & 0x7f]
    v >>= 7
    while (v > 0) {
      enc.unshift((v & 0x7f) | 0x80)
      v >>= 7
    }
    out.push(...enc)
  }
  return derTag(0x06, Buffer.from(out))
}

function derUtf8(s: string): Buffer {
  return derTag(0x0c, Buffer.from(s, 'utf8'))
}

function derUtcTime(d: Date): Buffer {
  const p = (n: number) => String(n).padStart(2, '0')
  const s = `${String(d.getUTCFullYear()).slice(-2)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
  return derTag(0x17, Buffer.from(s, 'ascii'))
}

function derExplicit(num: number, inner: Buffer): Buffer {
  return derTag(0xa0 | num, inner)
}

function derName(cn: string): Buffer {
  return derSeq(derSet(derSeq(derOid('2.5.4.3'), derUtf8(cn))))
}

function toPem(der: Buffer, label: string): string {
  const b64 = der.toString('base64').match(/.{1,64}/g)?.join('\n') ?? ''
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`
}

function signX509Certificate(opts: {
  subjectCn: string
  issuerCn: string
  pubKey: KeyObject
  issuerPrivKey: KeyObject
  isCa: boolean
  sanHost?: string
  validDays?: number
}): string {
  const spki = opts.pubKey.export({ type: 'spki', format: 'der' }) as Buffer
  const serial = randomBytes(8)
  serial[0] = serial[0]! & 0x7f
  if (serial[0] === 0) serial[0] = 1
  const now = new Date(Date.now() - 60_000)
  const exp = new Date(Date.now() + (opts.validDays ?? 7) * 86_400_000)
  const sigAlg = derSeq(derOid('1.2.840.10045.4.3.2')) // ecdsa-with-SHA256
  const exts: Buffer[] = []
  if (opts.isCa) {
    exts.push(derSeq(derOid('2.5.29.19'), Buffer.from([0x01, 0x01, 0xff]), derOctet(derSeq(Buffer.from([0x01, 0x01, 0xff])))))
    exts.push(derSeq(derOid('2.5.29.15'), Buffer.from([0x01, 0x01, 0xff]), derOctet(derTag(0x03, Buffer.from([1, 0x06])))))
  } else {
    exts.push(derSeq(derOid('2.5.29.19'), Buffer.from([0x01, 0x01, 0xff]), derOctet(derSeq())))
    if (opts.sanHost) {
      const ipKind = isIP(opts.sanHost)
      const sanEntry =
        ipKind === 4
          ? derTag(0x87, Buffer.from(opts.sanHost.split('.').map(Number)))
          : derTag(0x82, Buffer.from(opts.sanHost, 'ascii'))
      exts.push(derSeq(derOid('2.5.29.17'), derOctet(derSeq(sanEntry))))
    }
  }
  const tbs = derSeq(
    derExplicit(0, derInt(Buffer.from([2]))),
    derInt(serial),
    sigAlg,
    derName(opts.issuerCn),
    derSeq(derUtcTime(now), derUtcTime(exp)),
    derName(opts.subjectCn),
    spki,
    derExplicit(3, derSeq(...exts)),
  )
  const sig = createSign('sha256').update(tbs).sign(opts.issuerPrivKey)
  return toPem(derSeq(tbs, sigAlg, derBitStr(sig)), 'CERTIFICATE')
}

interface EphemeralCertMaterial {
  keyPem: string
  certPem: string
}

class EphemeralCaAuthority {
  readonly caCertPem: string
  private readonly caCn = 'SupaMec Ephemeral Sandbox CA'
  private readonly caPrivateKey: KeyObject
  private readonly leafCache = new Map<string, EphemeralCertMaterial>()

  constructor() {
    const caKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    this.caPrivateKey = caKeys.privateKey
    this.caCertPem = signX509Certificate({
      subjectCn: this.caCn,
      issuerCn: this.caCn,
      pubKey: caKeys.publicKey,
      issuerPrivKey: caKeys.privateKey,
      isCa: true,
      validDays: 30,
    })
  }

  getLeafMaterial(host: string): EphemeralCertMaterial {
    const cached = this.leafCache.get(host)
    if (cached) {
      // Refresh LRU ordering
      this.leafCache.delete(host)
      this.leafCache.set(host, cached)
      return cached
    }
    const leafKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const keyPem = leafKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
    const certPem = signX509Certificate({
      subjectCn: host.slice(0, 64),
      issuerCn: this.caCn,
      pubKey: leafKeys.publicKey,
      issuerPrivKey: this.caPrivateKey,
      isCa: false,
      sanHost: host,
      validDays: 7,
    })
    const material = { keyPem, certPem }
    if (this.leafCache.size >= MAX_LEAF_CERT_CACHE) {
      const oldest = this.leafCache.keys().next().value
      if (oldest) this.leafCache.delete(oldest)
    }
    this.leafCache.set(host, material)
    return material
  }
}

function buildPinnedLookup(pinnedIps: readonly string[]) {
  return (
    _hostname: string,
    lookupOpts: unknown,
    cb?: (...args: unknown[]) => void,
  ) => {
    const callback = (typeof lookupOpts === 'function' ? lookupOpts : cb) as
      | ((err: Error | null, address: unknown, family?: number) => void)
      | undefined
    if (!callback) return
    const optsObj = (typeof lookupOpts === 'object' && lookupOpts !== null ? lookupOpts : {}) as {
      all?: boolean
      family?: number
    }
    const candidates =
      optsObj.family === 4 || optsObj.family === 6
        ? pinnedIps.filter((ip) => isIP(ip) === optsObj.family)
        : pinnedIps
    const chosen = candidates.length > 0 ? candidates : pinnedIps
    if (chosen.length === 0) {
      callback(new Error('No pinned IP available for outbound connection'), undefined)
      return
    }
    if (optsObj.all) {
      callback(
        null,
        chosen.map((ip) => ({ address: ip, family: isIP(ip) === 6 ? 6 : 4 })),
      )
      return
    }
    const first = chosen[0]!
    callback(null, first, isIP(first) === 6 ? 6 : 4)
  }
}

function extractPlaceholderCandidate(rawHeaderValue: string): string {
  const trimmed = rawHeaderValue.trim()
  if (/^bearer\s+/i.test(trimmed)) {
    return trimmed.replace(/^bearer\s+/i, '').trim()
  }
  return trimmed
}

function defaultDnsResolver(hostname: string): Promise<string[]> {
  return new Promise((resolvePromise, rejectPromise) => {
    dnsLookupCallback(hostname, { all: true }, (err, addresses) => {
      if (err) {
        rejectPromise(err)
        return
      }
      resolvePromise(addresses.map((a) => a.address))
    })
  })
}

async function defaultUpstreamRequest(req: UpstreamForwardRequest, timeoutMs: number): Promise<UpstreamForwardResponse> {
  const parsedUrl = new URL(req.url)
  const transport = parsedUrl.protocol === 'https:' ? https : http
  const pinnedLookup = req.pinnedIps && req.pinnedIps.length > 0
    ? buildPinnedLookup(req.pinnedIps)
    : undefined
  return new Promise((resolvePromise, rejectPromise) => {
    const outReq = transport.request(
      parsedUrl,
      {
        method: req.method,
        headers: req.headers,
        timeout: timeoutMs,
        ...(pinnedLookup ? { lookup: pinnedLookup as never } : {}),
      },
      (upRes) => {
        const headers: Record<string, string | string[]> = {}
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (v !== undefined) headers[k] = v
        }
        resolvePromise({
          statusCode: upRes.statusCode ?? 502,
          headers,
          body: Buffer.alloc(0),
          stream: upRes,
        })
      },
    )
    outReq.on('timeout', () => {
      outReq.destroy(new Error('Upstream request timed out'))
    })
    outReq.on('error', rejectPromise)
    if (req.body.length > 0) {
      outReq.write(req.body)
    }
    outReq.end()
  })
}

function defaultConnectHandler(
  host: string,
  port: number,
  timeoutMs: number,
  pinnedIps?: readonly string[],
): Promise<Duplex> {
  return new Promise((resolvePromise, rejectPromise) => {
    const pinnedLookup = pinnedIps && pinnedIps.length > 0
      ? buildPinnedLookup(pinnedIps)
      : undefined
    const socket = net.connect({
      host,
      port,
      ...(pinnedLookup ? { lookup: pinnedLookup as never } : {}),
    })
    const timer = setTimeout(() => {
      socket.destroy(new Error('Upstream CONNECT timed out'))
    }, timeoutMs)
    timer.unref?.()
    socket.once('connect', () => {
      clearTimeout(timer)
      resolvePromise(socket)
    })
    socket.once('error', (err) => {
      clearTimeout(timer)
      rejectPromise(err)
    })
  })
}

async function readIncomingBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > maxBytes) {
      throw new Error('Request body exceeds maxBodyBytes')
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

export class EgressBroker {
  readonly socketPath: string
  private readonly allowedDomains: readonly string[]
  private readonly packAuthorizedDomains: readonly string[]
  private readonly isolatedDomainExclusions: readonly string[]
  private readonly deniedDomains: readonly string[]
  private readonly allowedConnectPorts: ReadonlySet<number>
  private readonly listenHost: string
  private readonly requestedListenPort: number | undefined
  private readonly tlsMitmMode: boolean | 'credentials_only'
  private readonly requireSniMatch: boolean
  private readonly caCertDir: string | undefined
  private readonly ephemeralCa: EphemeralCaAuthority
  private readonly credentialProvider: CredentialProvider | null
  private readonly credentialRules: readonly CredentialRule[]
  private readonly sessionTokenSecret: string | undefined
  private readonly requireSessionToken: boolean
  private readonly nowSeconds: () => number
  private readonly upstreamHandler: UpstreamHandler
  private readonly connectHandler: ConnectTunnelHandler
  private readonly dnsResolver: DnsResolver
  private readonly checkDnsPrivateIp: boolean
  private readonly requestTimeoutMs: number
  private readonly maxBodyBytes: number
  private readonly maxResponseBytes: number
  private readonly maxAuditEntries: number
  private readonly auditLog: EgressAuditEntry[] = []
  private readonly openSockets = new Set<Duplex>()
  private readonly openUpstreamSockets = new Set<Duplex>()
  private readonly tlsSocketMeta = new WeakMap<
    object,
    { host: string; port: number; claims?: SessionTokenClaims; pinnedIps?: readonly string[] }
  >()
  private server: Server | null = null
  private loopbackServer: Server | null = null
  private mitmHttpServer: Server | null = null
  private loopbackBoundPort: number | null = null
  private writtenCaCertPath: string | null = null

  constructor(opts: EgressBrokerOptions) {
    this.socketPath = resolve(opts.socketPath)
    this.allowedDomains = [...opts.allowedDomains]
    this.packAuthorizedDomains = [...(opts.packAuthorizedDomains ?? [])]
    this.isolatedDomainExclusions = [...(opts.isolatedDomainExclusions ?? [])]
    this.deniedDomains = [...(opts.deniedDomains ?? [])]
    this.allowedConnectPorts = new Set<number>([443, ...(opts.allowedConnectPorts ?? [])])
    this.listenHost = opts.listenHost ?? '127.0.0.1'
    this.requestedListenPort = opts.listenPort
    this.tlsMitmMode = opts.tlsMitm ?? (opts.connectHandler ? false : true)
    this.requireSniMatch = opts.requireSniMatch ?? true
    this.caCertDir = opts.caCertDir ? resolve(opts.caCertDir) : undefined
    this.ephemeralCa = new EphemeralCaAuthority()
    this.credentialRules = [...(opts.credentialRules ?? [])]
    this.sessionTokenSecret = opts.sessionTokenSecret
    this.requireSessionToken =
      opts.requireSessionToken
      ?? (opts.sessionTokenSecret !== undefined || this.credentialRules.length > 0)
    this.nowSeconds = opts.nowSeconds ?? (() => Math.floor(Date.now() / 1000))
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
    this.maxResponseBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
    this.maxAuditEntries = opts.maxAuditEntries ?? DEFAULT_MAX_AUDIT_ENTRIES
    this.checkDnsPrivateIp =
      opts.checkDnsPrivateIp
      ?? (opts.upstreamHandler === undefined || opts.dnsResolver !== undefined)
    this.dnsResolver = opts.dnsResolver ?? defaultDnsResolver
    this.upstreamHandler =
      opts.upstreamHandler
      ?? ((req) => defaultUpstreamRequest(req, this.requestTimeoutMs))
    this.connectHandler =
      opts.connectHandler
      ?? ((host, port, pinnedIps) => defaultConnectHandler(host, port, this.requestTimeoutMs, pinnedIps))

    if (opts.credentialProvider) {
      this.credentialProvider = opts.credentialProvider
    } else if (opts.vault) {
      const vault = opts.vault
      this.credentialProvider = {
        getSecret(vaultKey: string) {
          return vault.getSecret(vaultKey)
        },
      }
    } else {
      this.credentialProvider = null
    }
  }

  getCaCertPem(): string {
    return this.ephemeralCa.caCertPem
  }

  get caCertPath(): string | null {
    return this.writtenCaCertPath
  }

  get loopbackPort(): number | null {
    return this.loopbackBoundPort
  }

  get proxyUrl(): string | null {
    if (this.loopbackBoundPort !== null) {
      return `http://${this.listenHost}:${this.loopbackBoundPort}`
    }
    return null
  }

  writeCaCertFile(dirPath: string, fileName = 'smc-egress-ca.pem'): string {
    const absDir = resolve(dirPath)
    mkdirSync(absDir, { recursive: true, mode: 0o700 })
    const certPath = join(absDir, fileName)
    writeFileSync(certPath, this.ephemeralCa.caCertPem, { encoding: 'utf8', mode: 0o644 })
    chmodSync(certPath, 0o644)
    this.writtenCaCertPath = certPath
    return certPath
  }

  getProxyEnv(opts: { sessionToken?: string; caCertDir?: string } = {}): Record<string, string> {
    const env: Record<string, string> = {}
    const certPath = opts.caCertDir
      ? this.writeCaCertFile(opts.caCertDir)
      : this.writtenCaCertPath
    if (certPath) {
      env.SSL_CERT_FILE = certPath
      env.NODE_EXTRA_CA_CERTS = certPath
    }
    if (this.loopbackBoundPort !== null) {
      const authPart = opts.sessionToken ? `supamec:${encodeURIComponent(opts.sessionToken)}@` : ''
      const url = `http://${authPart}${this.listenHost}:${this.loopbackBoundPort}`
      env.HTTP_PROXY = url
      env.HTTPS_PROXY = url
      env.SUPAMEC_EGRESS_PROXY_URL = `http://${this.listenHost}:${this.loopbackBoundPort}`
    }
    env.SUPAMEC_EGRESS_PROXY_SOCKET = this.socketPath
    return env
  }

  getAuditLog(): readonly EgressAuditEntry[] {
    return [...this.auditLog]
  }

  clearAuditLog(): void {
    this.auditLog.length = 0
  }

  private recordAudit(entry: EgressAuditEntry): void {
    this.auditLog.push(entry)
    if (this.auditLog.length > this.maxAuditEntries) {
      this.auditLog.splice(0, this.auditLog.length - this.maxAuditEntries)
    }
  }

  async evaluateDomainPolicy(host: string): Promise<{
    allowed: boolean
    reason: string
    normalizedHost: string | null
    pinnedIps?: string[]
  }> {
    const normalizedHost = normalizeTargetHost(host)
    if (!normalizedHost) {
      return { allowed: false, reason: 'invalid_host', normalizedHost: null }
    }

    if (isPrivateOrLoopbackHost(normalizedHost)) {
      return { allowed: false, reason: 'private_or_loopback_blocked', normalizedHost }
    }

    if (this.deniedDomains.some((p) => matchesDomainPattern(normalizedHost, p))) {
      return { allowed: false, reason: 'explicit_denied_domain', normalizedHost }
    }

    const isPackAuthorized = this.packAuthorizedDomains.some((p) =>
      matchesAllowlistPattern(normalizedHost, p),
    )

    const isExcluded = this.isolatedDomainExclusions.some((p) =>
      matchesDomainPattern(normalizedHost, p),
    )

    if (isExcluded && !isPackAuthorized) {
      return { allowed: false, reason: 'excluded_domain_blocked', normalizedHost }
    }

    const isAllowlisted =
      isPackAuthorized
      || this.allowedDomains.some((p) => matchesAllowlistPattern(normalizedHost, p))

    if (!isAllowlisted) {
      return { allowed: false, reason: 'domain_not_allowlisted', normalizedHost }
    }

    let pinnedIps: string[] | undefined
    if (this.checkDnsPrivateIp && isIP(normalizedHost) === 0) {
      try {
        const resolvedIps = await this.dnsResolver(normalizedHost)
        if (resolvedIps.length === 0 || resolvedIps.some((ip) => isPrivateOrLoopbackHost(ip))) {
          return { allowed: false, reason: 'dns_resolved_private_ip_blocked', normalizedHost }
        }
        pinnedIps = [...resolvedIps]
      } catch {
        return { allowed: false, reason: 'dns_resolution_failed', normalizedHost }
      }
    }

    return {
      allowed: true,
      reason: 'allowed',
      normalizedHost,
      ...(pinnedIps ? { pinnedIps } : {}),
    }
  }

  private authenticateRequest(
    headers: IncomingHttpHeaders,
    fallbackClaims?: SessionTokenClaims,
  ):
    | { ok: true; claims?: SessionTokenClaims }
    | { ok: false; statusCode: number; reason: string } {
    if (!this.requireSessionToken) {
      const token = extractSessionTokenFlexible(headers)
      if (!token || !this.sessionTokenSecret) {
        return { ok: true, ...(fallbackClaims ? { claims: fallbackClaims } : {}) }
      }
      const verified = verifySessionToken(token, this.sessionTokenSecret, {
        nowSeconds: this.nowSeconds(),
      })
      if (!verified.ok) {
        return { ok: false, statusCode: 401, reason: `session_token_${verified.reason}` }
      }
      return { ok: true, claims: verified.claims }
    }

    if (!this.sessionTokenSecret) {
      return { ok: false, statusCode: 401, reason: 'session_token_missing_secret' }
    }
    const token = extractSessionTokenFlexible(headers)
    if (!token && fallbackClaims) {
      return { ok: true, claims: fallbackClaims }
    }
    const verified = verifySessionToken(token, this.sessionTokenSecret, {
      nowSeconds: this.nowSeconds(),
    })
    if (!verified.ok) {
      return { ok: false, statusCode: 401, reason: `session_token_${verified.reason}` }
    }
    return { ok: true, claims: verified.claims }
  }

  private async resolveCredentialInjection(
    targetHost: string,
    headers: IncomingHttpHeaders,
    claims: SessionTokenClaims | undefined,
  ): Promise<{
    ok: true
    extraStripHeaders: string[]
    injectedHeaders: Record<string, string>
    injectedSecrets: string[]
    credentialInjected: boolean
    credentialRuleId?: string
  } | {
    ok: false
    statusCode: number
    reason: string
  }> {
    const extraStripHeaders: string[] = []
    const injectedHeaders: Record<string, string> = {}
    const injectedSecrets: string[] = []
    let credentialInjected = false
    let credentialRuleId: string | undefined

    const explicitPlaceholderHeader = headerAsString(headers['x-supamec-credential-placeholder'])?.trim()
    const authHeader = headerAsString(headers.authorization)
    const authCandidate = authHeader ? extractPlaceholderCandidate(authHeader) : undefined

    const matchingHostRules = this.credentialRules.filter((r) =>
      matchesAllowlistPattern(targetHost, r.hostPattern),
    )

    // Detect if the child sent a known placeholder token targeted at an unmatched host.
    const unmatchedHostPlaceholder = this.credentialRules.find((r) => {
      if (matchesAllowlistPattern(targetHost, r.hostPattern)) return false
      const srcHeader = (r.sourceHeader ?? r.targetHeader ?? 'authorization').toLowerCase()
      const rawVal = headerAsString(headers[srcHeader])
      const candidate = rawVal ? extractPlaceholderCandidate(rawVal) : explicitPlaceholderHeader
      if (!candidate) return false
      if (r.placeholderValue && candidate === r.placeholderValue) return true
      if (r.placeholderPrefix && candidate.startsWith(r.placeholderPrefix)) return true
      return false
    })
    if (unmatchedHostPlaceholder) {
      return { ok: false, statusCode: 403, reason: 'credential_host_mismatch' }
    }

    // Fail closed if child sent an `smc-placeholder-*` or `smc-vault:*` token with no matching rule.
    const genericPlaceholderPresent =
      Boolean(explicitPlaceholderHeader)
      || Boolean(authCandidate && (authCandidate.startsWith('smc-placeholder-') || authCandidate.startsWith('smc-vault:')))

    let matchedRule: CredentialRule | undefined
    for (const rule of matchingHostRules) {
      const srcHeader = (rule.sourceHeader ?? rule.targetHeader ?? 'authorization').toLowerCase()
      const rawVal = headerAsString(headers[srcHeader])
      const candidate = rawVal ? extractPlaceholderCandidate(rawVal) : explicitPlaceholderHeader

      const matchesPlaceholder = Boolean(
        candidate && (
          (rule.placeholderValue !== undefined && candidate === rule.placeholderValue)
          || (rule.placeholderPrefix !== undefined && candidate.startsWith(rule.placeholderPrefix))
        ),
      )

      if (matchesPlaceholder || (rule.injectWithoutPlaceholder && claims)) {
        matchedRule = rule
        if (matchesPlaceholder) {
          extraStripHeaders.push(srcHeader)
        }
        break
      }
    }

    if (!matchedRule && genericPlaceholderPresent) {
      return { ok: false, statusCode: 403, reason: 'credential_placeholder_unmatched' }
    }

    if (!matchedRule) {
      return {
        ok: true,
        extraStripHeaders,
        injectedHeaders,
        injectedSecrets,
        credentialInjected: false,
      }
    }

    if (!claims) {
      return { ok: false, statusCode: 401, reason: 'credential_requires_session_token' }
    }

    if (matchedRule.requiredTool && !claims.allowedTools.includes(matchedRule.requiredTool)) {
      return { ok: false, statusCode: 403, reason: 'credential_tool_not_allowed' }
    }
    if (matchedRule.requiredScope && !(claims.scope ?? []).includes(matchedRule.requiredScope)) {
      return { ok: false, statusCode: 403, reason: 'credential_scope_not_allowed' }
    }
    if (!this.credentialProvider) {
      return { ok: false, statusCode: 502, reason: 'credential_provider_unconfigured' }
    }

    const secret = await this.credentialProvider.getSecret(matchedRule.vaultKey, {
      claims,
      host: targetHost,
      rule: matchedRule,
    })
    if (!secret) {
      return { ok: false, statusCode: 502, reason: 'credential_secret_unavailable' }
    }

    const targetHeader = (matchedRule.targetHeader ?? 'authorization').toLowerCase()
    const prefix = matchedRule.headerPrefix ?? (targetHeader === 'authorization' ? 'Bearer ' : '')
    extraStripHeaders.push(targetHeader)
    if (matchedRule.sourceHeader) {
      extraStripHeaders.push(matchedRule.sourceHeader.toLowerCase())
    }
    if (matchedRule.stripHeaders) {
      for (const h of matchedRule.stripHeaders) {
        extraStripHeaders.push(h.toLowerCase())
      }
    }

    injectedHeaders[targetHeader] = `${prefix}${secret}`
    injectedSecrets.push(secret)
    credentialInjected = true
    credentialRuleId = matchedRule.id ?? matchedRule.vaultKey

    return {
      ok: true,
      extraStripHeaders,
      injectedHeaders,
      injectedSecrets,
      credentialInjected,
      credentialRuleId,
    }
  }

  private parseHttpTarget(
    req: IncomingMessage,
    forced?: { scheme: 'http' | 'https'; host: string; port: number },
  ): { url: URL; host: string; port: number } | null {
    const rawUrl = req.url ?? '/'
    const hostHeader = headerAsString(req.headers.host)
    if (forced) {
      if (hostHeader) {
        const parsedHeader = parseAuthorityHostPort(hostHeader, forced.port)
        if (!parsedHeader || parsedHeader.host !== forced.host) {
          return null
        }
      }
      try {
        if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
          const parsed = new URL(rawUrl)
          if (parsed.username || parsed.password) return null
          const normHost = normalizeTargetHost(parsed.hostname)
          if (!normHost || normHost !== forced.host) return null
          const port = parsed.port ? Number(parsed.port) : forced.port
          if (!Number.isInteger(port) || port < 1 || port > 65535) return null
          return { url: parsed, host: forced.host, port }
        }
        const pathPart = rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`
        const portSuffix =
          (forced.scheme === 'https' && forced.port === 443) || (forced.scheme === 'http' && forced.port === 80)
            ? ''
            : `:${forced.port}`
        const url = new URL(pathPart, `${forced.scheme}://${forced.host}${portSuffix}`)
        if (url.username || url.password) return null
        return { url, host: forced.host, port: forced.port }
      } catch {
        return null
      }
    }

    if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
      try {
        const parsed = new URL(rawUrl)
        if (parsed.username || parsed.password) return null
        const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80)
        if (!Number.isInteger(port) || port < 1 || port > 65535) return null
        const normHost = normalizeTargetHost(parsed.hostname)
        if (!normHost) return null
        if (hostHeader) {
          const parsedHeader = parseAuthorityHostPort(hostHeader, port)
          // Node's `http.request({ socketPath })` defaults `Host` to `localhost`; allow that default
          // for absolute-form proxy URLs while rejecting conflicting non-localhost Host headers.
          const isNodeSocketDefaultHost = parsedHeader?.host === 'localhost'
          if (!parsedHeader || (!isNodeSocketDefaultHost && parsedHeader.host !== normHost)) {
            return null
          }
        }
        return { url: parsed, host: normHost, port }
      } catch {
        return null
      }
    }

    if (rawUrl.startsWith('/') && hostHeader) {
      const parsedHeader = parseAuthorityHostPort(hostHeader, 80)
      if (!parsedHeader) return null
      try {
        const url = new URL(rawUrl, `http://${hostHeader}`)
        if (url.username || url.password) return null
        return { url, host: parsedHeader.host, port: parsedHeader.port }
      } catch {
        return null
      }
    }

    return null
  }

  private sendJsonError(res: ServerResponse, statusCode: number, reason: string): void {
    if (res.headersSent || res.destroyed) return
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    res.end(JSON.stringify({ error: reason }))
  }

  private async pipeStreamingResponse(
    stream: Readable,
    res: ServerResponse,
    statusCode: number,
    outHeaders: Record<string, string | string[]>,
    secretsToRedact: readonly string[],
    skipBodyRedaction: boolean,
  ): Promise<void> {
    const activeSecrets = skipBodyRedaction
      ? []
      : secretsToRedact.filter((s) => s.length > 0)
    const maxSecretLen = activeSecrets.reduce((max, s) => Math.max(max, s.length), 0)
    const keepTailLen = maxSecretLen > 1 ? maxSecretLen - 1 : 0

    if (activeSecrets.length > 0) {
      // Remove Content-Length and let Node emit Transfer-Encoding: chunked cleanly
      for (const k of Object.keys(outHeaders)) {
        if (k.toLowerCase() === 'content-length') {
          delete outHeaders[k]
        }
      }
    }

    let headersSent = false
    let totalBytes = 0
    const decoder = activeSecrets.length > 0 ? new StringDecoder('utf8') : null
    let carry = ''

    await new Promise<void>((resolvePromise, rejectPromise) => {
      const failTooLarge = () => {
        stream.destroy()
        if (!headersSent && !res.headersSent) {
          this.sendJsonError(res, 502, 'response_too_large')
          resolvePromise()
          return
        }
        if (!res.destroyed) {
          res.destroy(new Error('Response exceeds maxResponseBytes'))
        }
        rejectPromise(new Error('Response exceeds maxResponseBytes'))
      }

      stream.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        totalBytes += buf.length
        if (totalBytes > this.maxResponseBytes) {
          failTooLarge()
          return
        }
        if (!headersSent) {
          headersSent = true
          res.writeHead(statusCode, outHeaders)
        }
        if (!decoder || activeSecrets.length === 0) {
          res.write(buf)
          return
        }
        const combined = carry + decoder.write(buf)
        const scrubbed = scrubSecrets(combined, activeSecrets)
        if (keepTailLen > 0 && scrubbed.length > keepTailLen) {
          const emitLen = scrubbed.length - keepTailLen
          res.write(scrubbed.slice(0, emitLen), 'utf8')
          carry = scrubbed.slice(emitLen)
        } else if (keepTailLen === 0) {
          if (scrubbed.length > 0) res.write(scrubbed, 'utf8')
          carry = ''
        } else {
          carry = scrubbed
        }
      })

      stream.on('end', () => {
        if (!headersSent) {
          headersSent = true
          res.writeHead(statusCode, outHeaders)
        }
        if (decoder && activeSecrets.length > 0) {
          const tail = scrubSecrets(carry + decoder.end(), activeSecrets)
          if (tail.length > 0) {
            res.write(tail, 'utf8')
          }
        }
        res.end()
        resolvePromise()
      })

      stream.on('error', (err) => {
        if (!headersSent && !res.headersSent) {
          rejectPromise(err)
        } else {
          if (!res.destroyed) res.destroy(err)
          resolvePromise()
        }
      })
    })
  }

  private async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    tunnelCtx?: {
      forcedScheme: 'http' | 'https'
      forcedHost: string
      forcedPort: number
      fallbackClaims?: SessionTokenClaims
      preResolvedPinnedIps?: readonly string[]
    },
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase()
    const target = this.parseHttpTarget(
      req,
      tunnelCtx
        ? { scheme: tunnelCtx.forcedScheme, host: tunnelCtx.forcedHost, port: tunnelCtx.forcedPort }
        : undefined,
    )
    const targetHost = target?.host ?? (tunnelCtx?.forcedHost ?? headerAsString(req.headers.host) ?? 'unknown')
    const targetPort = target?.port ?? (tunnelCtx?.forcedPort ?? 80)
    const targetPath = target ? `${target.url.pathname}${target.url.search}` : req.url

    const auth = this.authenticateRequest(req.headers, tunnelCtx?.fallbackClaims)
    if (!auth.ok) {
      this.recordAudit({
        timestamp: new Date(this.nowSeconds() * 1000).toISOString(),
        method,
        targetHost,
        targetPort,
        path: targetPath,
        decision: 'deny',
        statusCode: auth.statusCode,
        reason: auth.reason,
        credentialInjected: false,
      })
      this.sendJsonError(res, auth.statusCode, auth.reason)
      return
    }

    const claims = auth.claims
    if (!target) {
      const reason = tunnelCtx ? 'host_sni_mismatch' : 'invalid_target_url'
      const statusCode = tunnelCtx ? 403 : 400
      this.recordAudit({
        timestamp: new Date(this.nowSeconds() * 1000).toISOString(),
        method,
        targetHost,
        targetPort,
        path: targetPath,
        decision: 'deny',
        statusCode,
        reason,
        sessionId: claims?.sessionId,
        runId: claims?.runId,
        owner: claims?.owner,
        credentialInjected: false,
      })
      this.sendJsonError(res, statusCode, reason)
      return
    }

    const policy = await this.evaluateDomainPolicy(target.host)
    if (!policy.allowed || !policy.normalizedHost) {
      this.recordAudit({
        timestamp: new Date(this.nowSeconds() * 1000).toISOString(),
        method,
        targetHost: target.host,
        targetPort: target.port,
        path: targetPath,
        decision: 'deny',
        statusCode: 403,
        reason: policy.reason,
        sessionId: claims?.sessionId,
        runId: claims?.runId,
        owner: claims?.owner,
        credentialInjected: false,
      })
      this.sendJsonError(res, 403, policy.reason)
      return
    }

    const pinnedIps = policy.pinnedIps ?? tunnelCtx?.preResolvedPinnedIps

    const cred = await this.resolveCredentialInjection(policy.normalizedHost, req.headers, claims)
    if (!cred.ok) {
      this.recordAudit({
        timestamp: new Date(this.nowSeconds() * 1000).toISOString(),
        method,
        targetHost: policy.normalizedHost,
        targetPort: target.port,
        path: targetPath,
        decision: 'deny',
        statusCode: cred.statusCode,
        reason: cred.reason,
        sessionId: claims?.sessionId,
        runId: claims?.runId,
        owner: claims?.owner,
        credentialInjected: false,
      })
      this.sendJsonError(res, cred.statusCode, cred.reason)
      return
    }

    let body: Buffer
    try {
      body = await readIncomingBody(req, this.maxBodyBytes)
    } catch {
      this.recordAudit({
        timestamp: new Date(this.nowSeconds() * 1000).toISOString(),
        method,
        targetHost: policy.normalizedHost,
        targetPort: target.port,
        path: targetPath,
        decision: 'deny',
        statusCode: 413,
        reason: 'request_body_too_large',
        sessionId: claims?.sessionId,
        runId: claims?.runId,
        owner: claims?.owner,
        credentialInjected: false,
      })
      this.sendJsonError(res, 413, 'request_body_too_large')
      return
    }

    const upstreamHeaders = sanitizeUpstreamHeaders(req.headers, cred.extraStripHeaders)
    upstreamHeaders.host = target.url.host
    for (const [k, v] of Object.entries(cred.injectedHeaders)) {
      upstreamHeaders[k] = v
    }

    try {
      const upstreamRes = await this.upstreamHandler({
        method,
        url: target.url.toString(),
        targetHost: policy.normalizedHost,
        targetPort: target.port,
        headers: upstreamHeaders,
        body,
        claims,
        ...(pinnedIps ? { pinnedIps, pinnedIp: pinnedIps[0] } : {}),
      })

      const outHeaders: Record<string, string | string[]> = {}
      if (upstreamRes.headers) {
        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          if (k.toLowerCase() === 'transfer-encoding') continue
          outHeaders[k] = v
        }
      }
      const scrubbedHeaders = scrubHeaderRecord(outHeaders, cred.injectedSecrets)
      const skipBodyRedaction = isBinaryOrCompressedResponse(scrubbedHeaders)

      if (upstreamRes.stream) {
        this.recordAudit({
          timestamp: new Date(this.nowSeconds() * 1000).toISOString(),
          method,
          targetHost: policy.normalizedHost,
          targetPort: target.port,
          path: targetPath,
          decision: 'allow',
          statusCode: upstreamRes.statusCode,
          reason: 'allowed',
          sessionId: claims?.sessionId,
          runId: claims?.runId,
          owner: claims?.owner,
          credentialInjected: cred.credentialInjected,
          ...(cred.credentialRuleId !== undefined ? { credentialRuleId: cred.credentialRuleId } : {}),
          ...(pinnedIps?.[0] ? { pinnedIp: pinnedIps[0] } : {}),
        })
        await this.pipeStreamingResponse(
          upstreamRes.stream,
          res,
          upstreamRes.statusCode,
          scrubbedHeaders,
          cred.injectedSecrets,
          skipBodyRedaction,
        )
        return
      }

      const rawBody = Buffer.isBuffer(upstreamRes.body)
        ? upstreamRes.body
        : Buffer.from(upstreamRes.body, 'utf8')
      if (rawBody.length > this.maxResponseBytes) {
        this.recordAudit({
          timestamp: new Date(this.nowSeconds() * 1000).toISOString(),
          method,
          targetHost: policy.normalizedHost,
          targetPort: target.port,
          path: targetPath,
          decision: 'deny',
          statusCode: 502,
          reason: 'response_too_large',
          sessionId: claims?.sessionId,
          runId: claims?.runId,
          owner: claims?.owner,
          credentialInjected: cred.credentialInjected,
          ...(cred.credentialRuleId !== undefined ? { credentialRuleId: cred.credentialRuleId } : {}),
        })
        this.sendJsonError(res, 502, 'response_too_large')
        return
      }

      const shouldRedactBody = cred.injectedSecrets.length > 0 && !skipBodyRedaction
      const safeBody = shouldRedactBody
        ? Buffer.from(scrubSecrets(rawBody.toString('utf8'), cred.injectedSecrets), 'utf8')
        : rawBody

      if (shouldRedactBody) {
        // Strip Content-Length so Node emits Transfer-Encoding: chunked without mismatched length
        for (const k of Object.keys(scrubbedHeaders)) {
          if (k.toLowerCase() === 'content-length') {
            delete scrubbedHeaders[k]
          }
        }
      }

      this.recordAudit({
        timestamp: new Date(this.nowSeconds() * 1000).toISOString(),
        method,
        targetHost: policy.normalizedHost,
        targetPort: target.port,
        path: targetPath,
        decision: 'allow',
        statusCode: upstreamRes.statusCode,
        reason: 'allowed',
        sessionId: claims?.sessionId,
        runId: claims?.runId,
        owner: claims?.owner,
        credentialInjected: cred.credentialInjected,
        ...(cred.credentialRuleId !== undefined ? { credentialRuleId: cred.credentialRuleId } : {}),
        ...(pinnedIps?.[0] ? { pinnedIp: pinnedIps[0] } : {}),
      })

      res.writeHead(upstreamRes.statusCode, scrubbedHeaders)
      if (shouldRedactBody) {
        res.write(safeBody)
        res.end()
      } else {
        res.end(safeBody)
      }
    } catch (err) {
      const msg = scrubSecrets(
        err instanceof Error ? err.message : 'upstream_error',
        cred.injectedSecrets,
      )
      this.recordAudit({
        timestamp: new Date(this.nowSeconds() * 1000).toISOString(),
        method,
        targetHost: policy.normalizedHost,
        targetPort: target.port,
        path: targetPath,
        decision: 'deny',
        statusCode: 502,
        reason: 'upstream_error',
        sessionId: claims?.sessionId,
        runId: claims?.runId,
        owner: claims?.owner,
        credentialInjected: cred.credentialInjected,
        ...(cred.credentialRuleId !== undefined ? { credentialRuleId: cred.credentialRuleId } : {}),
      })
      this.sendJsonError(res, 502, `upstream_error: ${msg}`)
    }
  }

  private ensureMitmHttpServer(): Server {
    if (this.mitmHttpServer) return this.mitmHttpServer
    const mitmServer = http.createServer((req, res) => {
      const meta = this.tlsSocketMeta.get(req.socket)
      void this.handleHttpRequest(
        req,
        res,
        meta
          ? {
              forcedScheme: 'https',
              forcedHost: meta.host,
              forcedPort: meta.port,
              fallbackClaims: meta.claims,
              preResolvedPinnedIps: meta.pinnedIps,
            }
          : undefined,
      ).catch(() => {
        this.sendJsonError(res, 500, 'broker_internal_error')
      })
    })
    this.mitmHttpServer = mitmServer
    return mitmServer
  }

  private shouldUseTlsMitm(host: string): boolean {
    if (this.tlsMitmMode === true) return true
    if (this.tlsMitmMode === false) return false
    return this.credentialRules.some((r) => matchesAllowlistPattern(host, r.hostPattern))
  }

  private async handleConnectRequest(
    req: IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
  ): Promise<void> {
    const rejectConnect = (statusCode: number, reason: string) => {
      if (!clientSocket.destroyed) {
        const body = JSON.stringify({ error: reason })
        const statusText = statusCode === 401 ? 'Unauthorized' : statusCode === 403 ? 'Forbidden' : 'Bad Gateway'
        clientSocket.write(
          `HTTP/1.1 ${statusCode} ${statusText}\r\n`
          + 'Content-Type: application/json; charset=utf-8\r\n'
          + 'Connection: close\r\n'
          + `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
        )
        clientSocket.destroy()
      }
    }

    const authority = req.url ?? ''
    const parsed = parseAuthorityHostPort(authority, 443)
    const targetHost = parsed?.host ?? authority
    const targetPort = parsed?.port ?? 443

    const auth = this.authenticateRequest(req.headers)
    if (!auth.ok) {
      this.recordAudit({
        timestamp: new Date(this.nowSeconds() * 1000).toISOString(),
        method: 'CONNECT',
        targetHost,
        targetPort,
        decision: 'deny',
        statusCode: auth.statusCode,
        reason: auth.reason,
        credentialInjected: false,
      })
      rejectConnect(auth.statusCode, auth.reason)
      return
    }

    const claims = auth.claims
    if (!parsed) {
      this.recordAudit({
        timestamp: new Date(this.nowSeconds() * 1000).toISOString(),
        method: 'CONNECT',
        targetHost,
        targetPort,
        decision: 'deny',
        statusCode: 400,
        reason: 'invalid_connect_authority',
        sessionId: claims?.sessionId,
        runId: claims?.runId,
        owner: claims?.owner,
        credentialInjected: false,
      })
      rejectConnect(400, 'invalid_connect_authority')
      return
    }

    if (!this.allowedConnectPorts.has(parsed.port)) {
      this.recordAudit({
        timestamp: new Date(this.nowSeconds() * 1000).toISOString(),
        method: 'CONNECT',
        targetHost: parsed.host,
        targetPort: parsed.port,
        decision: 'deny',
        statusCode: 403,
        reason: 'connect_port_not_allowed',
        sessionId: claims?.sessionId,
        runId: claims?.runId,
        owner: claims?.owner,
        credentialInjected: false,
      })
      rejectConnect(403, 'connect_port_not_allowed')
      return
    }

    const policy = await this.evaluateDomainPolicy(parsed.host)
    if (!policy.allowed || !policy.normalizedHost) {
      this.recordAudit({
        timestamp: new Date(this.nowSeconds() * 1000).toISOString(),
        method: 'CONNECT',
        targetHost: parsed.host,
        targetPort: parsed.port,
        decision: 'deny',
        statusCode: 403,
        reason: policy.reason,
        sessionId: claims?.sessionId,
        runId: claims?.runId,
        owner: claims?.owner,
        credentialInjected: false,
      })
      rejectConnect(403, policy.reason)
      return
    }

    if (this.shouldUseTlsMitm(policy.normalizedHost)) {
      const normalizedHost = policy.normalizedHost
      this.recordAudit({
        timestamp: new Date(this.nowSeconds() * 1000).toISOString(),
        method: 'CONNECT',
        targetHost: normalizedHost,
        targetPort: parsed.port,
        decision: 'allow',
        statusCode: 200,
        reason: 'allowed_tls_mitm',
        sessionId: claims?.sessionId,
        runId: claims?.runId,
        owner: claims?.owner,
        credentialInjected: false,
        ...(policy.pinnedIps?.[0] ? { pinnedIp: policy.pinnedIps[0] } : {}),
      })

      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0 && typeof clientSocket.unshift === 'function') {
        clientSocket.unshift(head)
      }

      const defaultLeaf = this.ephemeralCa.getLeafMaterial(normalizedHost)
      const tlsSocket = new tls.TLSSocket(clientSocket, {
        isServer: true,
        key: defaultLeaf.keyPem,
        cert: defaultLeaf.certPem,
        SNICallback: (servername, cb) => {
          const normSni = servername ? normalizeTargetHost(servername) : null
          if (this.requireSniMatch && (!normSni || normSni !== normalizedHost)) {
            this.recordAudit({
              timestamp: new Date(this.nowSeconds() * 1000).toISOString(),
              method: 'CONNECT',
              targetHost: normalizedHost,
              targetPort: parsed.port,
              decision: 'deny',
              statusCode: 403,
              reason: 'sni_host_mismatch',
              sessionId: claims?.sessionId,
              runId: claims?.runId,
              owner: claims?.owner,
              credentialInjected: false,
            })
            cb(new Error(`SNI '${servername ?? ''}' does not match CONNECT host '${normalizedHost}'`), undefined)
            return
          }
          const leaf = this.ephemeralCa.getLeafMaterial(normalizedHost)
          cb(null, tls.createSecureContext({ key: leaf.keyPem, cert: leaf.certPem }))
        },
      })

      this.openSockets.add(tlsSocket)
      this.tlsSocketMeta.set(tlsSocket, {
        host: normalizedHost,
        port: parsed.port,
        claims,
        pinnedIps: policy.pinnedIps,
      })

      tlsSocket.on('error', () => {
        this.openSockets.delete(tlsSocket)
        if (!tlsSocket.destroyed) tlsSocket.destroy()
        if (!clientSocket.destroyed) clientSocket.destroy()
      })
      tlsSocket.on('close', () => {
        this.openSockets.delete(tlsSocket)
        if (!clientSocket.destroyed) clientSocket.destroy()
      })

      const mitmServer = this.ensureMitmHttpServer()
      mitmServer.emit('connection', tlsSocket as unknown as Socket)
      return
    }

    try {
      const upstreamSocket = await this.connectHandler(
        policy.normalizedHost,
        parsed.port,
        policy.pinnedIps,
      )
      this.openUpstreamSockets.add(upstreamSocket)
      this.recordAudit({
        timestamp: new Date(this.nowSeconds() * 1000).toISOString(),
        method: 'CONNECT',
        targetHost: policy.normalizedHost,
        targetPort: parsed.port,
        decision: 'allow',
        statusCode: 200,
        reason: 'allowed',
        sessionId: claims?.sessionId,
        runId: claims?.runId,
        owner: claims?.owner,
        credentialInjected: false,
        ...(policy.pinnedIps?.[0] ? { pinnedIp: policy.pinnedIps[0] } : {}),
      })
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) {
        upstreamSocket.write(head)
      }
      upstreamSocket.pipe(clientSocket)
      clientSocket.pipe(upstreamSocket)
      const cleanup = () => {
        this.openUpstreamSockets.delete(upstreamSocket)
        if (!upstreamSocket.destroyed) upstreamSocket.destroy()
        if (!clientSocket.destroyed) clientSocket.destroy()
      }
      upstreamSocket.on('error', cleanup)
      clientSocket.on('error', cleanup)
      upstreamSocket.on('close', cleanup)
      clientSocket.on('close', cleanup)
    } catch {
      this.recordAudit({
        timestamp: new Date(this.nowSeconds() * 1000).toISOString(),
        method: 'CONNECT',
        targetHost: policy.normalizedHost,
        targetPort: parsed.port,
        decision: 'deny',
        statusCode: 502,
        reason: 'connect_upstream_failed',
        sessionId: claims?.sessionId,
        runId: claims?.runId,
        owner: claims?.owner,
        credentialInjected: false,
      })
      rejectConnect(502, 'connect_upstream_failed')
    }
  }

  private createBrokerHttpServer(): Server {
    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch(() => {
        this.sendJsonError(res, 500, 'broker_internal_error')
      })
    })

    server.on('connection', (socket) => {
      this.openSockets.add(socket)
      socket.on('close', () => {
        this.openSockets.delete(socket)
      })
    })

    server.on('connect', (req, socket, head) => {
      void this.handleConnectRequest(req, socket, head).catch(() => {
        if (!socket.destroyed) socket.destroy()
      })
    })

    return server
  }

  async listen(): Promise<string> {
    if (this.caCertDir) {
      this.writeCaCertFile(this.caCertDir)
    }
    if (this.requestedListenPort !== undefined && !this.loopbackServer) {
      await this.listenLoopback(this.requestedListenPort, this.listenHost)
    }
    if (this.server) {
      return this.socketPath
    }
    const dir = dirname(this.socketPath)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    try {
      chmodSync(dir, 0o700)
    } catch {
      // best-effort
    }

    if (existsSync(this.socketPath)) {
      const st = lstatSync(this.socketPath)
      if (!st.isSocket()) {
        throw new Error(`Refusing to overwrite non-socket path at ${this.socketPath}`)
      }
      unlinkSync(this.socketPath)
    }

    const server = this.createBrokerHttpServer()

    await new Promise<void>((resolvePromise, rejectPromise) => {
      const onError = (err: Error) => {
        server.off('listening', onListening)
        rejectPromise(err)
      }
      const onListening = () => {
        server.off('error', onError)
        resolvePromise()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(this.socketPath)
    })

    chmodSync(this.socketPath, 0o600)
    this.server = server
    return this.socketPath
  }

  async listenLoopback(
    port = 0,
    host = this.listenHost,
  ): Promise<{ host: string; port: number; url: string }> {
    if (this.caCertDir && !this.writtenCaCertPath) {
      this.writeCaCertFile(this.caCertDir)
    }
    if (this.loopbackServer && this.loopbackBoundPort !== null) {
      return {
        host,
        port: this.loopbackBoundPort,
        url: `http://${host}:${this.loopbackBoundPort}`,
      }
    }

    const server = this.createBrokerHttpServer()
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const onError = (err: Error) => {
        server.off('listening', onListening)
        rejectPromise(err)
      }
      const onListening = () => {
        server.off('error', onError)
        resolvePromise()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, host)
    })

    const addr = server.address()
    const boundPort = typeof addr === 'object' && addr ? addr.port : port
    this.loopbackServer = server
    this.loopbackBoundPort = boundPort
    return {
      host,
      port: boundPort,
      url: `http://${host}:${boundPort}`,
    }
  }

  /**
   * Opens an in-process duplex stream connected directly to the listening HTTP server.
   * Useful on sandboxed test runners where `connect(2)` to AF_UNIX/loopback sockets fails with EPERM.
   */
  createInProcessSocket(): Duplex {
    const targetServer = this.server ?? this.loopbackServer
    if (!targetServer) {
      throw new Error('EgressBroker is not listening')
    }
    const [client, serverSide] = duplexPair()
    serverSide.on('close', () => {
      if (!client.destroyed) client.destroy()
    })
    serverSide.on('error', (err) => {
      if (!client.destroyed) client.destroy(err)
    })
    client.on('close', () => {
      if (!serverSide.destroyed) serverSide.destroy()
    })
    targetServer.emit('connection', serverSide as unknown as Socket)
    return client
  }

  async close(): Promise<void> {
    const server = this.server
    const loopbackServer = this.loopbackServer
    const mitmHttpServer = this.mitmHttpServer
    this.server = null
    this.loopbackServer = null
    this.mitmHttpServer = null
    this.loopbackBoundPort = null

    for (const sock of this.openUpstreamSockets) {
      try {
        sock.destroy()
      } catch {
        // ignore
      }
    }
    this.openUpstreamSockets.clear()
    for (const sock of this.openSockets) {
      try {
        sock.destroy()
      } catch {
        // ignore
      }
    }
    this.openSockets.clear()

    const closeServer = async (srv: Server | null) => {
      if (!srv) return
      srv.closeAllConnections?.()
      await new Promise<void>((resolvePromise) => {
        srv.close(() => resolvePromise())
      })
    }

    await Promise.all([
      closeServer(server),
      closeServer(loopbackServer),
      closeServer(mitmHttpServer),
    ])

    if (existsSync(this.socketPath)) {
      try {
        const st = lstatSync(this.socketPath)
        if (st.isSocket()) {
          unlinkSync(this.socketPath)
        }
      } catch {
        // ignore
      }
    }
  }
}
