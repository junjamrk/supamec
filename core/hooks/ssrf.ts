import { lookup as dnsLookupCallback } from 'node:dns'
import { isIP } from 'node:net'
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'

function isLoopbackIp(rawIp: string): boolean {
  const clean = rawIp.replace(/^\[|\]$/g, '').split('%')[0]?.toLowerCase() ?? ''
  if (clean === '::1') return true
  if (clean.startsWith('::ffff:')) {
    const mapped = clean.slice(7)
    if (mapped.includes('.')) {
      return mapped.startsWith('127.')
    }
    const hexParts = mapped.split(':').filter(Boolean)
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0]!, 16)
      if (!Number.isNaN(hi) && ((hi >> 8) & 0xff) === 127) return true
    }
  }
  const parts = clean.split('.')
  return parts.length === 4 && Number(parts[0]) === 127
}

function parseIpv4Bytes(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.')
  if (parts.length !== 4 || !parts.every(p => /^\d{1,3}$/.test(p))) return null
  const nums = parts.map(Number)
  if (nums.some(n => Number.isNaN(n) || n < 0 || n > 255)) return null
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!]
}

function isBlockedIpv4Bytes(bytes: [number, number, number, number]): boolean {
  const [b0, b1] = bytes
  if (b0 === 0) return true // 0.0.0.0/8
  if (b0 === 10) return true // RFC1918 10.0.0.0/8
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return true // CGNAT 100.64.0.0/10
  if (b0 === 127) return true // Loopback 127.0.0.0/8
  if (b0 === 169 && b1 === 254) return true // Link-local / metadata 169.254.0.0/16
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return true // RFC1918 172.16.0.0/12
  if (b0 === 192 && b1 === 168) return true // RFC1918 192.168.0.0/16
  if (b0 >= 224) return true // Multicast / reserved
  return false
}

export function isPrivateOrBlockedHookIp(rawIp: string, opts: { allowLoopback?: boolean } = {}): boolean {
  const clean = rawIp.replace(/^\[|\]$/g, '').split('%')[0]?.toLowerCase() ?? ''
  if (!clean) return true
  if (opts.allowLoopback && isLoopbackIp(clean)) {
    return false
  }
  if (clean === '::1' || clean === '::') return true

  const v4Direct = parseIpv4Bytes(clean)
  if (v4Direct) {
    return isBlockedIpv4Bytes(v4Direct)
  }

  if (clean.startsWith('::ffff:')) {
    const mapped = clean.slice(7)
    const v4Mapped = parseIpv4Bytes(mapped)
    if (v4Mapped) return isBlockedIpv4Bytes(v4Mapped)
    const hexParts = mapped.split(':').filter(Boolean)
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0]!, 16)
      const lo = Number.parseInt(hexParts[1]!, 16)
      if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
        return isBlockedIpv4Bytes([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff])
      }
    }
    return true
  }

  // Parse first hextet for IPv6 CIDR checks (fc00::/7, fe80::/10, ff00::/8)
  const firstHextetStr = clean.split(':')[0] ?? ''
  if (firstHextetStr) {
    const first = Number.parseInt(firstHextetStr, 16)
    if (!Number.isNaN(first)) {
      if ((first & 0xfe00) === 0xfc00) return true // ULA fc00::/7
      if ((first & 0xffc0) === 0xfe80) return true // Link-local fe80::/10
      if ((first & 0xff00) === 0xff00) return true // Multicast ff00::/8
    }
  }
  return false
}

async function defaultHookDnsResolver(hostname: string): Promise<string[]> {
  return new Promise((resolvePromise, reject) => {
    dnsLookupCallback(hostname, { all: true }, (err, records) => {
      if (err) return reject(err)
      resolvePromise(records.map(r => r.address))
    })
  })
}

export function assertSafeHttpUrlSync(
  rawUrl: string,
  opts: { allowLoopback?: boolean } = {},
): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: 'hook-http',
      detail: `Invalid HTTP hook URL: '${rawUrl}'`,
    })
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: 'hook-http',
      detail: `Unsupported HTTP hook protocol '${parsed.protocol}'`,
    })
  }
  if (parsed.username || parsed.password) {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: 'hook-http',
      detail: 'HTTP hook URL must not contain embedded credentials',
    })
  }
  const host = parsed.hostname.toLowerCase()
  const bareHost = host.replace(/^\[|\]$/g, '')
  const isLoopbackName =
    bareHost === 'localhost'
    || bareHost === 'localhost.localdomain'
    || bareHost.endsWith('.localhost')
  if (!opts.allowLoopback && isLoopbackName) {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: 'hook-http',
      detail: `SSRF guard blocked loopback HTTP hook host '${bareHost}'`,
    })
  }
  if (bareHost.endsWith('.local') || bareHost.endsWith('.internal') || bareHost === 'metadata') {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: 'hook-http',
      detail: `SSRF guard blocked private/internal HTTP hook host '${bareHost}'`,
    })
  }
  if (isIP(bareHost) !== 0 && isPrivateOrBlockedHookIp(bareHost, { allowLoopback: opts.allowLoopback })) {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: 'hook-http',
      detail: `SSRF guard blocked private/restricted IP HTTP hook host '${bareHost}'`,
    })
  }
  return parsed
}

export async function assertSafeHttpUrl(
  rawUrl: string,
  opts: { allowLoopback?: boolean; dnsResolver?: (hostname: string) => Promise<string[]> } = {},
): Promise<URL> {
  const parsed = assertSafeHttpUrlSync(rawUrl, opts)
  const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (isIP(bareHost) === 0) {
    const isLoopbackName =
      bareHost === 'localhost'
      || bareHost === 'localhost.localdomain'
      || bareHost.endsWith('.localhost')
    if (opts.allowLoopback && isLoopbackName) {
      return parsed
    }
    const resolver = opts.dnsResolver ?? defaultHookDnsResolver
    let ips: string[]
    try {
      ips = await resolver(bareHost)
    } catch {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId: 'hook-http',
        detail: `SSRF guard DNS resolution failed for HTTP hook host '${bareHost}'`,
      })
    }
    if (ips.length === 0 || ips.some(ip => isPrivateOrBlockedHookIp(ip, { allowLoopback: opts.allowLoopback }))) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId: 'hook-http',
        detail: `SSRF guard blocked HTTP hook host '${bareHost}' resolving to private/restricted IP`,
      })
    }
  }
  return parsed
}
