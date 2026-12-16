/**
 * @deprecated Legacy compatibility helper superseded by Gondolin `httpHooks` + `virtio-vsock` + `EgressBroker`.
 * Kept only for existing compatibility callers until retired.
 *
 * Egress nftables ruleset generator for isolated microVM / container execution.
 * Adapted from Rakazo's Apache-2.0 egress firewall design:
 *   Repository: https://github.com/elie222/rakazo
 *   License: Apache License, Version 2.0 (see upstream LICENSE and NOTICE)
 */

import { isIP } from 'node:net'
import { RuntimeSandboxError } from './sandbox-error.ts'

export const RFC1918_CIDRS_V4: readonly string[] = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
]

export const LINK_LOCAL_AND_METADATA_CIDRS_V4: readonly string[] = [
  '169.254.169.254/32',
  '169.254.0.0/16',
  '100.64.0.0/10',
  '0.0.0.0/8',
  '224.0.0.0/4',
]

export const BLOCKED_CIDRS_V6: readonly string[] = [
  '::/128',
  '::1/128',
  'fc00::/7',
  'fe80::/10',
  'ff00::/8',
  '::ffff:0.0.0.0/104',
  '::ffff:127.0.0.0/104',
  '::ffff:10.0.0.0/104',
  '::ffff:100.64.0.0/106',
  '::ffff:172.16.0.0/108',
  '::ffff:192.168.0.0/112',
  '::ffff:169.254.0.0/112',
  '::ffff:224.0.0.0/100',
]

/** @deprecated Pass `isolatedDomainExclusions` in `NftEgressPolicyOptions` from enabled extension packs instead. */
export const ISOLATED_DOMAIN_EXCLUSIONS_DEFAULT: readonly string[] = []

export interface NftEgressPolicyOptions {
  tableName?: string
  chainName?: string
  isolated?: boolean
  allowLoopback?: boolean
  allowDns?: boolean
  allowedDnsServersV4?: readonly string[]
  allowedDnsServersV6?: readonly string[]
  allowedCidrsV4?: readonly string[]
  allowedCidrsV6?: readonly string[]
  allowedDomains?: readonly string[]
  extraBlockedCidrsV4?: readonly string[]
  extraBlockedCidrsV6?: readonly string[]
  isolatedDomainExclusions?: readonly string[]
  extraBlockedDomains?: readonly string[]
  resolvedDomainIps?: Readonly<Record<string, readonly string[]>>
  runtimeId?: string
}

export interface NftRulesetSpec {
  tableName: string
  chainName: string
  isolated: boolean
  allowLoopback: boolean
  allowDns: boolean
  blockedCidrsV4: string[]
  blockedCidrsV6: string[]
  blockedDomains: string[]
  allowedDnsServersV4: string[]
  allowedDnsServersV6: string[]
  allowedCidrsV4: string[]
  allowedCidrsV6: string[]
  allowedDomains: string[]
  rulesetText: string
}

function normalizeTableIdentifier(raw: string, fallback: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_]/g, '_')
  return cleaned || fallback
}

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let acc = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const num = Number(part)
    if (num < 0 || num > 255) return null
    acc = (acc * 256) + num
  }
  return acc >>> 0
}

function parseCidrV4(raw: string): { network: number; prefix: number; normalized: string } | null {
  const trimmed = raw.trim()
  const [ipPart, prefixPart] = trimmed.includes('/') ? trimmed.split('/', 2) : [trimmed, '32']
  if (!ipPart || prefixPart === undefined || !/^\d{1,2}$/.test(prefixPart)) return null
  const prefix = Number(prefixPart)
  if (prefix < 0 || prefix > 32) return null
  const ipNum = parseIpv4ToUint32(ipPart)
  if (ipNum === null) return null
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  const network = (ipNum & mask) >>> 0
  return { network, prefix, normalized: `${ipPart}/${prefix}` }
}

function ipv4CidrsOverlap(aRaw: string, bRaw: string): boolean {
  const a = parseCidrV4(aRaw)
  const b = parseCidrV4(bRaw)
  if (!a || !b) return false
  const minPrefix = Math.min(a.prefix, b.prefix)
  const mask = minPrefix === 0 ? 0 : (0xffffffff << (32 - minPrefix)) >>> 0
  return ((a.network & mask) >>> 0) === ((b.network & mask) >>> 0)
}

const IPV6_ALL_ONES = (1n << 128n) - 1n

function parseIpv6ToBigInt(ip: string): bigint | null {
  const cleaned = ip.trim().toLowerCase().split('%', 1)[0] ?? ''
  if (!cleaned || isIP(cleaned) !== 6) return null

  const dblIdx = cleaned.indexOf('::')
  if (dblIdx !== -1 && cleaned.indexOf('::', dblIdx + 2) !== -1) {
    return null
  }

  const expandSide = (side: string): number[] | null => {
    if (!side) return []
    const groups = side.split(':')
    const out: number[] = []
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i]!
      if (g.includes('.')) {
        if (i !== groups.length - 1) return null
        const v4 = parseIpv4ToUint32(g)
        if (v4 === null) return null
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff)
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(g)) return null
        out.push(Number.parseInt(g, 16))
      }
    }
    return out
  }

  let hextets: number[]
  if (dblIdx === -1) {
    const parsed = expandSide(cleaned)
    if (!parsed || parsed.length !== 8) return null
    hextets = parsed
  } else {
    const left = expandSide(cleaned.slice(0, dblIdx))
    const right = expandSide(cleaned.slice(dblIdx + 2))
    if (!left || !right) return null
    const zerosNeeded = 8 - (left.length + right.length)
    if (zerosNeeded < 1) return null
    hextets = [...left, ...new Array<number>(zerosNeeded).fill(0), ...right]
  }

  if (hextets.length !== 8) return null
  let acc = 0n
  for (const h of hextets) {
    acc = (acc << 16n) | BigInt(h)
  }
  return acc
}

function ipv6Mask(prefix: number): bigint {
  if (prefix <= 0) return 0n
  if (prefix >= 128) return IPV6_ALL_ONES
  return (IPV6_ALL_ONES << BigInt(128 - prefix)) & IPV6_ALL_ONES
}

function parseCidrV6(raw: string): { network: bigint; prefix: number; normalized: string } | null {
  const trimmed = raw.trim().toLowerCase()
  const [ipPart, prefixPart] = trimmed.includes('/') ? trimmed.split('/', 2) : [trimmed, '128']
  if (!ipPart || prefixPart === undefined || !/^\d{1,3}$/.test(prefixPart)) return null
  const prefix = Number(prefixPart)
  if (prefix < 0 || prefix > 128) return null
  const ipNum = parseIpv6ToBigInt(ipPart)
  if (ipNum === null) return null
  const mask = ipv6Mask(prefix)
  const network = ipNum & mask
  return { network, prefix, normalized: `${ipPart}/${prefix}` }
}

function ipv6CidrsOverlap(aRaw: string, bRaw: string): boolean {
  const a = parseCidrV6(aRaw)
  const b = parseCidrV6(bRaw)
  if (!a || !b) return false
  const minPrefix = Math.min(a.prefix, b.prefix)
  const mask = ipv6Mask(minPrefix)
  return (a.network & mask) === (b.network & mask)
}

function normalizeIpv6Prefix(raw: string): string | null {
  return parseCidrV6(raw)?.normalized ?? null
}

function isBlockedIpv6Prefix(cidrV6: string, extraBlocked: readonly string[] = []): boolean {
  for (const blocked of [...BLOCKED_CIDRS_V6, ...extraBlocked]) {
    if (ipv6CidrsOverlap(cidrV6, blocked)) {
      return true
    }
  }
  return false
}

export function domainMatchesPattern(domain: string, pattern: string): boolean {
  const d = domain.trim().toLowerCase().replace(/\.+$/u, '')
  const p = pattern.trim().toLowerCase().replace(/\.+$/u, '')
  if (!d || !p) return false
  if (p.startsWith('*.')) {
    const suffix = p.slice(2)
    return d === suffix || d.endsWith(`.${suffix}`)
  }
  return d === p
}

function sanitizeNftComment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._:/ -]/g, '_')
}

/**
 * @deprecated Superseded by Gondolin `httpHooks` + `virtio-vsock` + `EgressBroker`.
 */
export function buildRakazoNftEgressRuleset(options: NftEgressPolicyOptions = {}): NftRulesetSpec {
  const runtimeId = options.runtimeId ?? 'microvm'
  const tableName = normalizeTableIdentifier(options.tableName ?? 'supamec_egress', 'supamec_egress')
  const chainName = normalizeTableIdentifier(options.chainName ?? 'egress_filter', 'egress_filter')
  const isolated = options.isolated ?? true
  const allowLoopback = options.allowLoopback ?? true
  const allowDns = options.allowDns ?? true

  const blockedCidrsV4 = [
    ...new Set([
      '127.0.0.0/8',
      ...RFC1918_CIDRS_V4,
      ...LINK_LOCAL_AND_METADATA_CIDRS_V4,
      ...(options.extraBlockedCidrsV4 ?? []),
    ]),
  ]

  const blockedCidrsV6 = [
    ...new Set([
      ...BLOCKED_CIDRS_V6,
      ...(options.extraBlockedCidrsV6 ?? []),
    ]),
  ]

  const blockedDomains = [
    ...new Set([
      ...(isolated ? (options.isolatedDomainExclusions ?? []) : []),
      ...(options.extraBlockedDomains ?? []),
    ].map(d => d.trim().toLowerCase()).filter(Boolean)),
  ]

  const allowedCidrsV4: string[] = []
  for (const raw of options.allowedCidrsV4 ?? []) {
    const parsed = parseCidrV4(raw)
    if (!parsed) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId,
        tier: 'microvm',
        detail: `Invalid IPv4 CIDR in nft allowlist: ${raw}`,
      })
    }
    if (isolated && blockedCidrsV4.some(blocked => ipv4CidrsOverlap(parsed.normalized, blocked))) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId,
        tier: 'microvm',
        detail: `Refusing to allowlist blocked/private IPv4 CIDR while isolated: ${raw}`,
      })
    }
    allowedCidrsV4.push(parsed.normalized)
  }

  const allowedCidrsV6: string[] = []
  for (const raw of options.allowedCidrsV6 ?? []) {
    const parsed = normalizeIpv6Prefix(raw)
    if (!parsed) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId,
        tier: 'microvm',
        detail: `Invalid IPv6 CIDR in nft allowlist: ${raw}`,
      })
    }
    if (isolated && isBlockedIpv6Prefix(parsed, options.extraBlockedCidrsV6)) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId,
        tier: 'microvm',
        detail: `Refusing to allowlist blocked/private IPv6 CIDR while isolated: ${raw}`,
      })
    }
    allowedCidrsV6.push(parsed)
  }

  const allowedDnsServersV4: string[] = []
  for (const raw of options.allowedDnsServersV4 ?? []) {
    const parsed = parseCidrV4(raw)
    if (!parsed) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId,
        tier: 'microvm',
        detail: `Invalid IPv4 DNS server in nft allowlist: ${raw}`,
      })
    }
    if (isolated && blockedCidrsV4.some(blocked => ipv4CidrsOverlap(parsed.normalized, blocked))) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId,
        tier: 'microvm',
        detail: `Refusing to allowlist private/metadata DNS server while isolated: ${raw}`,
      })
    }
    allowedDnsServersV4.push(parsed.normalized)
  }

  const allowedDnsServersV6: string[] = []
  for (const raw of options.allowedDnsServersV6 ?? []) {
    const parsed = normalizeIpv6Prefix(raw)
    if (!parsed) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId,
        tier: 'microvm',
        detail: `Invalid IPv6 DNS server in nft allowlist: ${raw}`,
      })
    }
    if (isolated && isBlockedIpv6Prefix(parsed, options.extraBlockedCidrsV6)) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId,
        tier: 'microvm',
        detail: `Refusing to allowlist private/metadata IPv6 DNS server while isolated: ${raw}`,
      })
    }
    allowedDnsServersV6.push(parsed)
  }

  const allowedDomains: string[] = []
  for (const raw of options.allowedDomains ?? []) {
    const domain = raw.trim().toLowerCase()
    if (!domain) continue
    if (isolated && blockedDomains.some(pat => domainMatchesPattern(domain, pat))) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId,
        tier: 'microvm',
        detail: `Refusing to allowlist isolated domain: ${domain}`,
      })
    }
    allowedDomains.push(domain)
  }

  if (options.resolvedDomainIps) {
    for (const [rawDomain, ips] of Object.entries(options.resolvedDomainIps)) {
      const domain = rawDomain.trim().toLowerCase()
      if (!domain) continue
      const isBlockedDomain = blockedDomains.some(pat => domainMatchesPattern(domain, pat))
      const isAllowedDomain = !isBlockedDomain && allowedDomains.some(pat => domainMatchesPattern(domain, pat))
      for (const rawIp of ips) {
        const ip = rawIp.trim()
        const kind = isIP(ip)
        if (kind === 4) {
          const parsed4 = parseCidrV4(`${ip}/32`)
          if (!parsed4) continue
          if (isBlockedDomain) {
            if (!blockedCidrsV4.includes(parsed4.normalized)) blockedCidrsV4.push(parsed4.normalized)
          } else if (isAllowedDomain) {
            if (isolated && blockedCidrsV4.some(blocked => ipv4CidrsOverlap(parsed4.normalized, blocked))) {
              throw new RuntimeSandboxError('policy_violation', {
                runtimeId,
                tier: 'microvm',
                detail: `Refusing resolved private/metadata IPv4 ${ip} for domain ${domain}`,
              })
            }
            if (!allowedCidrsV4.includes(parsed4.normalized)) allowedCidrsV4.push(parsed4.normalized)
          }
        } else if (kind === 6) {
          const parsed6 = normalizeIpv6Prefix(`${ip}/128`)
          if (!parsed6) continue
          if (isBlockedDomain) {
            if (!blockedCidrsV6.includes(parsed6)) blockedCidrsV6.push(parsed6)
          } else if (isAllowedDomain) {
            if (isolated && isBlockedIpv6Prefix(parsed6, options.extraBlockedCidrsV6)) {
              throw new RuntimeSandboxError('policy_violation', {
                runtimeId,
                tier: 'microvm',
                detail: `Refusing resolved private/metadata IPv6 ${ip} for domain ${domain}`,
              })
            }
            if (!allowedCidrsV6.includes(parsed6)) allowedCidrsV6.push(parsed6)
          }
        }
      }
    }
  }

  const lines: string[] = [
    '#!/usr/sbin/nft -f',
    '# Rakazo Apache-2.0 derived default-drop microVM egress isolation ruleset',
    `table inet ${tableName}`,
    `flush table inet ${tableName}`,
    `table inet ${tableName} {`,
    `  chain ${chainName} {`,
    '    type filter hook output priority 0; policy drop;',
    '',
    '    # Stateful return traffic',
    '    ct state established,related accept',
    '    ct state invalid drop',
    '',
    '    # Loopback guard: prevent host-bridge spoofing while controlling lo traffic',
    '    oifname != "lo" ip daddr 127.0.0.0/8 drop',
    '    oifname != "lo" ip6 daddr ::1 drop',
    ...(allowLoopback
      ? ['    oifname "lo" accept']
      : ['    oifname "lo" drop']),
    '',
    '    # Hard block cloud metadata, link-local, RFC1918, and reserved IPv4/IPv6 ranges',
    ...blockedCidrsV4
      .filter(c => c !== '127.0.0.0/8')
      .map(cidr => `    ip daddr ${cidr} drop`),
    ...blockedCidrsV6
      .filter(c => c !== '::1/128')
      .map(cidr => `    ip6 daddr ${cidr} drop`),
  ]

  if (blockedDomains.length > 0) {
    lines.push('')
    lines.push(`    # Blocked domains (isolated=${String(isolated)}): ${sanitizeNftComment(blockedDomains.join(', '))}`)
  }

  if (allowDns) {
    lines.push('')
    lines.push('    # Explicit allowlisted DNS egress (evaluated after private/metadata drops)')
    if (allowedDnsServersV4.length > 0 || allowedDnsServersV6.length > 0) {
      for (const dns4 of allowedDnsServersV4) {
        lines.push(`    ip daddr ${dns4} udp dport 53 accept`)
        lines.push(`    ip daddr ${dns4} tcp dport 53 accept`)
      }
      for (const dns6 of allowedDnsServersV6) {
        lines.push(`    ip6 daddr ${dns6} udp dport 53 accept`)
        lines.push(`    ip6 daddr ${dns6} tcp dport 53 accept`)
      }
    } else {
      lines.push('    udp dport 53 accept')
      lines.push('    tcp dport 53 accept')
    }
  }

  if (allowedCidrsV4.length > 0 || allowedCidrsV6.length > 0) {
    lines.push('')
    lines.push('    # Explicit allowlisted IPv4/IPv6 egress CIDRs')
    for (const cidr4 of allowedCidrsV4) {
      lines.push(`    ip daddr ${cidr4} tcp dport { 80, 443 } accept`)
    }
    for (const cidr6 of allowedCidrsV6) {
      lines.push(`    ip6 daddr ${cidr6} tcp dport { 80, 443 } accept`)
    }
  }

  if (allowedDomains.length > 0) {
    lines.push('')
    lines.push(`    # Resolved allowlisted domains: ${sanitizeNftComment(allowedDomains.join(', '))}`)
  }

  lines.push('')
  lines.push('    # Default-drop fallback')
  lines.push('    counter drop')
  lines.push('  }')
  lines.push('}')
  lines.push('')

  return {
    tableName,
    chainName,
    isolated,
    allowLoopback,
    allowDns,
    blockedCidrsV4,
    blockedCidrsV6,
    blockedDomains,
    allowedDnsServersV4,
    allowedDnsServersV6,
    allowedCidrsV4,
    allowedCidrsV6,
    allowedDomains,
    rulesetText: lines.join('\n'),
  }
}

export function isEgressTargetAllowed(spec: NftRulesetSpec, target: string): boolean {
  const trimmed = target.trim().toLowerCase()
  if (!trimmed) return false

  const ipKind = isIP(trimmed)
  if (ipKind === 4) {
    if (trimmed === '127.0.0.1' || trimmed.startsWith('127.')) {
      return spec.allowLoopback
    }
    if (spec.blockedCidrsV4.some(c => ipv4CidrsOverlap(`${trimmed}/32`, c))) {
      return false
    }
    return spec.allowedCidrsV4.some(c => ipv4CidrsOverlap(`${trimmed}/32`, c))
  }

  if (ipKind === 6) {
    const ipNum = parseIpv6ToBigInt(trimmed)
    if (ipNum === 1n) return spec.allowLoopback
    if (isBlockedIpv6Prefix(`${trimmed}/128`, spec.blockedCidrsV6)) return false
    return spec.allowedCidrsV6.some(c => ipv6CidrsOverlap(`${trimmed}/128`, c))
  }

  if (spec.blockedDomains.some(pat => domainMatchesPattern(trimmed, pat))) {
    return false
  }
  return spec.allowedDomains.some(pat => domainMatchesPattern(trimmed, pat))
}
