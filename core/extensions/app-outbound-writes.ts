import { randomBytes } from 'node:crypto'
import { immutableSet } from '../sdk/collections.ts'
import type { ApprovedAppWrite, ApprovedAppWriteResult } from '../security/egress-broker/app-egress.ts'

export const MAX_APP_WRITE_BODY_BYTES = 64 * 1024
const MAX_APP_WRITE_RESPONSE_BYTES = 64 * 1024
const METHODS = immutableSet(['POST', 'PUT', 'PATCH', 'DELETE'])

/** What Core itself saw of the one request an execution may send. This, not the worker's account, settles the ledger. */
export type ObservedWrite =
  | { readonly state: 'unused' }
  | { readonly state: 'not_sent'; readonly reason: string }
  | { readonly state: 'waiting' }
  | { readonly state: 'unanswered'; readonly reason: string }
  | { readonly state: 'answered'; readonly statusCode: number }

export interface SentWrite {
  readonly method: string
  readonly host: string
  readonly path: string
}

export interface WriteGrant {
  /** Handed to the worker for this execution only. */
  readonly token: string
  readonly observed: () => ObservedWrite
  /** Ends the grant. A request already on its way still reports through `onSettled`. */
  readonly revoke: () => void
}

interface LiveGrant {
  readonly owner: string
  readonly appId: string
  readonly domains: readonly string[]
  /** Asked at the last moment before sending: why the request must not leave now, if so. */
  readonly heldBack: () => string | null
  readonly onSending: (write: SentWrite) => void
  readonly onSettled: (observed: ObservedWrite) => void
  observed: ObservedWrite
}

export interface AppWriteRequest {
  readonly grant: unknown
  readonly url: unknown
  readonly method: unknown
  readonly headers: unknown
  readonly bodyBase64: unknown
}

/** Issues and redeems the single-use right to send one state-changing request while an approved action runs. */
export class AppOutboundWrites {
  private readonly live = new Map<string, LiveGrant>()
  private readonly send: ((write: ApprovedAppWrite) => Promise<ApprovedAppWriteResult>) | undefined

  constructor(send: ((write: ApprovedAppWrite) => Promise<ApprovedAppWriteResult>) | undefined) {
    this.send = send
  }

  issue(input: Omit<LiveGrant, 'observed'>): WriteGrant {
    const token = randomBytes(24).toString('base64url')
    const grant: LiveGrant = { ...input, observed: { state: 'unused' } }
    this.live.set(token, grant)
    return { token, observed: () => grant.observed, revoke: () => { this.live.delete(token) } }
  }

  /** `appId` comes from the process that asked, so a grant that leaks to another app is worthless there. */
  async redeem(owner: string, appId: string, request: AppWriteRequest) {
    const token = typeof request.grant === 'string' ? request.grant : ''
    const grant = this.live.get(token)
    if (!grant || grant.owner !== owner || grant.appId !== appId) {
      throw new Error('This request changes something outside the app. It is only possible once, while an approved action is running')
    }
    const method = String(request.method ?? '').toUpperCase()
    if (!METHODS.has(method)) throw new Error(`Unsupported method '${method}'`)
    const url = new URL(String(request.url))
    const body = Buffer.from(typeof request.bodyBase64 === 'string' ? request.bodyBase64 : '', 'base64')
    if (body.length > MAX_APP_WRITE_BODY_BYTES) throw new Error(`Request body exceeds ${MAX_APP_WRITE_BODY_BYTES} bytes`)
    if (!this.send) throw new Error('Network access is unavailable on this host')

    // Spent before anything is sent: a worker that calls twice at once gets one request out.
    this.live.delete(token)
    const heldBack = grant.heldBack()
    if (heldBack) {
      grant.observed = { state: 'not_sent', reason: heldBack }
      throw new Error(heldBack)
    }
    grant.observed = { state: 'waiting' }
    grant.onSending({ method, host: url.hostname, path: url.pathname.slice(0, 300) })
    const result = await this.send({
      owner, appId, allowedDomains: grant.domains, url: url.href, method, headers: stringHeaders(request.headers), body,
      maxResponseBytes: MAX_APP_WRITE_RESPONSE_BYTES,
    }).catch((err): ApprovedAppWriteResult => ({ sent: true, answered: false, reason: err instanceof Error ? err.message : String(err) }))
    grant.observed = !result.sent
      ? { state: 'not_sent', reason: result.reason }
      : result.answered ? { state: 'answered', statusCode: result.statusCode } : { state: 'unanswered', reason: result.reason }
    grant.onSettled(grant.observed)

    if (!result.sent) throw new Error(`Request not sent: ${result.reason}`)
    if (!result.answered) throw new Error(`No answer from the server, so the outcome is unknown: ${result.reason}`)
    return {
      status: result.statusCode, headers: result.headers, bodyBase64: result.body.toString('base64'), truncated: result.truncated,
    }
  }

  close(): void {
    this.live.clear()
  }
}

function stringHeaders(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object') return {}
  return Object.fromEntries(Object.entries(raw).filter((pair): pair is [string, string] => typeof pair[1] === 'string').slice(0, 64))
}

/** Answers that mean the server refused and did nothing. 408, 409, 425 and 429 can follow a request that took effect. */
export function refusedByServer(statusCode: number): boolean {
  return statusCode >= 400 && statusCode < 500 && ![408, 409, 425, 429].includes(statusCode)
}
