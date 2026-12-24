import type { IncomingHttpHeaders } from 'node:http'
import type { SessionTokenClaims } from '../session-token.ts'
import { immutableSet } from '../../sdk/collections.ts'
import { sanitizeUpstreamHeaders } from './network-policy.ts'
import { evaluateBrokerDomainPolicy } from './policy-and-credentials.ts'
import type { BrokerHandlerContext, UpstreamForwardResponse } from './types.ts'

/**
 * Network access of an installed app.
 *
 * The app's process holds a token that can only read, and only from the domains the owner approved for that app.
 * Everything that may change something outside goes through {@link forwardApprovedAppWrite}, which Core calls
 * itself while it executes one approved action. The app never holds a credential that can write.
 */

const READ_METHODS = immutableSet(['GET', 'HEAD'])

/** Headers some servers obey in place of the method, which would turn a read into a write. */
const METHOD_OVERRIDE_HEADERS = ['x-http-method-override', 'x-http-method', 'x-method-override'] as const

/** Why a request made with an app's own token is refused, or null when it is a plain read. */
export function appReadViolation(
  claims: SessionTokenClaims | undefined, method: string, headers: IncomingHttpHeaders,
): string | null {
  if (!claims?.appEgress) return null
  if (!READ_METHODS.has(method)) return 'app_write_needs_approved_action'
  if (METHOD_OVERRIDE_HEADERS.some(name => headers[name] !== undefined)) return 'app_method_override_blocked'
  if (headers['transfer-encoding'] !== undefined || Number(headers['content-length'] ?? 0) > 0) return 'app_read_with_body_blocked'
  return null
}

export interface ApprovedAppWrite {
  readonly appId: string
  readonly owner: string
  /** The domains this one execution may write to; a subset of what the owner approved for the app. */
  readonly allowedDomains: readonly string[]
  readonly url: string
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: Buffer
  readonly maxResponseBytes: number
}

export type ApprovedAppWriteResult =
  /** Nothing left this machine. */
  | { readonly sent: false; readonly reason: string }
  /** The request may have reached the server, and no answer came back. */
  | { readonly sent: true; readonly answered: false; readonly reason: string }
  | {
      readonly sent: true; readonly answered: true; readonly statusCode: number
      readonly headers: Readonly<Record<string, string>>; readonly body: Buffer; readonly truncated: boolean
    }

const NEVER_CONNECTED = immutableSet(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH'])

export async function forwardApprovedAppWrite(ctx: BrokerHandlerContext, input: ApprovedAppWrite): Promise<ApprovedAppWriteResult> {
  let url: URL
  try { url = new URL(input.url) } catch { return { sent: false, reason: 'invalid_target_url' } }
  if (url.protocol !== 'https:' || url.username || url.password) return { sent: false, reason: 'app_write_needs_https' }
  const port = url.port ? Number(url.port) : 443
  const claims: SessionTokenClaims = {
    sessionId: `app-write:${input.appId}`, runId: 'app_write', owner: input.owner, maxSensitivity: 'normal',
    allowedTools: [`app:${input.appId}`], exp: Number.MAX_SAFE_INTEGER,
    allowedDomains: [...input.allowedDomains], appEgress: { appId: input.appId },
  }
  const audit = (decision: 'allow' | 'deny', statusCode: number, reason: string) => ctx.recordAudit({
    timestamp: new Date(ctx.nowSeconds() * 1000).toISOString(), method: input.method, targetHost: url.hostname, targetPort: port,
    path: url.pathname, decision, statusCode, reason, sessionId: claims.sessionId, runId: claims.runId, owner: claims.owner,
    credentialInjected: false,
  })
  if (!ctx.allowedConnectPorts.has(port)) {
    audit('deny', 403, 'connect_port_not_allowed')
    return { sent: false, reason: 'connect_port_not_allowed' }
  }
  const policy = await evaluateBrokerDomainPolicy(ctx, url.hostname, claims)
  if (!policy.allowed) {
    audit('deny', 403, policy.reason)
    return { sent: false, reason: policy.reason }
  }

  const headers = sanitizeUpstreamHeaders(input.headers, ['host', 'content-length', 'accept-encoding'])
  headers.host = url.host
  headers['content-length'] = String(input.body.length)
  try {
    const response = await ctx.upstreamHandler({
      method: input.method, url: url.href, targetHost: url.hostname, targetPort: port, headers, body: input.body, claims,
      ...(policy.pinnedIps ? { pinnedIps: policy.pinnedIps, pinnedIp: policy.pinnedIps[0] } : {}),
    })
    audit('allow', response.statusCode, 'allowed_app_action')
    const { body, truncated } = await readResponse(response, input.maxResponseBytes)
    return { sent: true, answered: true, statusCode: response.statusCode, headers: flatHeaders(response.headers), body, truncated }
  } catch (err) {
    const code = String((err as NodeJS.ErrnoException)?.code ?? '')
    const reason = err instanceof Error ? err.message : String(err)
    audit('deny', 502, 'upstream_error')
    return NEVER_CONNECTED.has(code) ? { sent: false, reason } : { sent: true, answered: false, reason }
  }
}

/** The status already says what the server did, so a body that is too long or breaks off is cut, not an error. */
async function readResponse(response: UpstreamForwardResponse, limit: number): Promise<{ body: Buffer; truncated: boolean }> {
  if (!response.stream) {
    const whole = Buffer.isBuffer(response.body) ? response.body : Buffer.from(response.body, 'utf8')
    return { body: whole.subarray(0, limit), truncated: whole.length > limit }
  }
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of response.stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      chunks.push(bytes)
      size += bytes.length
      if (size > limit) break
    }
  } catch {
    return { body: Buffer.concat(chunks).subarray(0, limit), truncated: true }
  }
  return { body: Buffer.concat(chunks).subarray(0, limit), truncated: size > limit }
}

function flatHeaders(headers: Record<string, string | string[]> = {}): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : value]))
}
