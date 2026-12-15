import { immutableSet } from '../sdk/collections.ts'
import type { IncomingMessage } from 'node:http'

export const STATE_CHANGING_HTTP_METHODS = immutableSet(['POST', 'PUT', 'PATCH', 'DELETE'])

export function isStateChangingMethod(method: string | undefined): boolean {
  return typeof method === 'string' && STATE_CHANGING_HTTP_METHODS.has(method.toUpperCase())
}

export function isValidLocalHostHeader(req: IncomingMessage): boolean {
  const port = req.socket.localPort
  const localHost = /^(?:127\.0\.0\.1|localhost)(?::(\d+))?$/i.exec(req.headers.host ?? '')
  return Boolean(localHost && (!port || Number(localHost[1] ?? 80) === port))
}

/**
 * Enforces strict loopback `Origin` CSRF validation across all state-changing HTTP methods
 * (`POST`, `PUT`, `PATCH`, `DELETE`).
 */
export function isValidCsrfOrigin(req: IncomingMessage): boolean {
  if (!isStateChangingMethod(req.method)) return true
  const secFetchSite = req.headers['sec-fetch-site']
  if (typeof secFetchSite === 'string' && secFetchSite.toLowerCase() === 'cross-site') {
    return false
  }
  const origin = req.headers.origin
  if (origin === undefined) return true
  if (Array.isArray(origin)) return false
  const host = req.headers.host
  if (!host) return false
  return origin === `http://${host}`
}

function hasL4Tag(tags: readonly unknown[]): boolean {
  for (const raw of tags) {
    if (typeof raw !== 'string') continue
    const lower = raw.trim().toLowerCase()
    if (
      lower === 'l4'
      || lower === 'sensitivity:l4'
      || lower.startsWith('l4:')
      || lower.includes(':l4')
      || lower.includes('private-brain')
      || lower.includes('private_brain')
    ) {
      return true
    }
  }
  return false
}

export function isL4Record(record: unknown): boolean {
  if (!record || typeof record !== 'object') return false
  const r = record as Record<string, unknown>
  if (r.sensitivity === 'l4' || r.maxSensitivity === 'l4' || r.max_sensitivity === 'l4') {
    return true
  }
  if (r.brain === 'private' || r.memoryScope === 'private' || r.memory_scope === 'private') {
    return true
  }
  if (Array.isArray(r.taintTags) && hasL4Tag(r.taintTags)) return true
  if (Array.isArray(r.taint_tags) && hasL4Tag(r.taint_tags)) return true
  if (typeof r.section === 'string' && (r.section === 'soul' || r.section === 'user')) {
    return true
  }
  if (typeof r.sourceRef === 'string' && /private[-_]brain|sensitivity:l4|\bl4\b/iu.test(r.sourceRef)) {
    return true
  }
  return false
}
