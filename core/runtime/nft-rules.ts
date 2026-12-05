/*
 * Egress nftables ruleset generator for isolated microVM / container execution.
 *
 * Adapted from Rakazo's Apache-2.0 egress firewall design:
 *   Repository: https://github.com/elie222/rakazo
 *   License: Apache License, Version 2.0 (see upstream LICENSE and NOTICE)
 *   Modifications for AIU-SPY: TypeScript nftables ruleset generator with
 *   IPv4/IPv6 RFC1918/link-local/cloud-metadata guards, Feishu internal domain
 *   isolation, and fail-closed allowlist validation.
 */

import { isIP } from 'node:net'
import { FEISHU_DOMAIN_EXCLUSIONS } from './sandbox.ts'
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
  '::ffff:127.0.0.0/104',
  '::ffff:10.0.0.0/104',
  '::ffff:172.16.0.0/108',
  '::ffff:192.168.0.0/112',
  '::ffff:169.254.0.0/112',
]

export const ISOLATED_FEISHU_DOMAINS: readonly string[] = [
  ...FEISHU_DOMAIN_EXCLUSIONS,
  '*.feishu-boe.cn',
  '*.feishu-pre.cn',
  '*.larkoffice-boe.com',
  '*.lark-internal.net',
  '*.bytedance.net',
  '*.byted.org',
]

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
  extraBlockedDomains?: readonly string[]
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

function normalizeIpv6Prefix(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase()
  const [ipPart, prefixPart] = trimmed.includes('/') ? trimmed.split('/', 2) : [trimmed, '128']
  if (!ipPart || isIP(ipPart) !== 6) return null
  if (prefixPart === undefined || !/^\d{1,3}$/.test(prefixPart)) return null
  const prefix = Number(prefixPart)
  if (prefix < 0 || prefix > 128) return null
  return `${ipPart}/${prefix}`
}

function isBlockedIpv6Prefix(cidrV6: string): boolean {
  const lower = cidrV6.trim().toLowerCase()
  const addr = lower.split('/', 1)[0] ?? ''
  return (
    addr === '::'
    || addr === '::1'
    || addr.startsWith('fc')
    || addr.startsWith('fd')
    || addr.startsWith('fe8')
    || addr.startsWith('fe9')
    || addr.startsWith('fea')
    || addr.startsWith('feb')
    || addr.startsWith('ff')
    || addr.startsWith('::ffff:127.')
    || addr.startsWith('::ffff:10.')
    || addr.startsWith('::ffff:169.254.')
    || addr.startsWith('::ffff:192.168.')
    || /^::ffff:172\.(?:1[6-9]|2\d|3[0-1])\./.test(addr)
  )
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

export function buildRakazoNftEgressRuleset(options: NftEgressPolicyOptions = {}): NftRulesetSpec {
  const runtimeId = options.runtimeId ?? 'microvm'
  const tableName = normalizeTableIdentifier(options.tableName ?? 'aiu_egress', 'aiu_egress')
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
      ...(isolated ? ISOLATED_FEISHU_DOMAINS : []),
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
    if (isolated && isBlockedIpv6Prefix(parsed)) {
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
    if (isolated && isBlockedIpv6Prefix(parsed)) {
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

  const lines: string[] = [
    '#!/usr/sbin/nft -f',
    '# Rakazo Apache-2.0 derived default-drop microVM egress isolation ruleset',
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
    if (trimmed === '::1') return spec.allowLoopback
    if (isBlockedIpv6Prefix(`${trimmed}/128`)) return false
    return spec.allowedCidrsV6.some(c => {
      const prefixIp = c.split('/', 1)[0]?.toLowerCase()
      return prefixIp === trimmed || trimmed.startsWith(prefixIp?.replace(/::$/u, ':') ?? '')
    })
  }

  if (spec.blockedDomains.some(pat => domainMatchesPattern(trimmed, pat))) {
    return false
  }
  return spec.allowedDomains.some(pat => domainMatchesPattern(trimmed, pat))
}
