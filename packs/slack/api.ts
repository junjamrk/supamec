import { SocketModeClient } from '@slack/socket-mode'
import { ErrorCode, LogLevel, retryPolicies, WebClient } from '@slack/web-api'
import { createEventQueue } from '../../core/sdk/index.ts'
import { immutableSet } from '../../core/sdk/collections.ts'

export type SlackRecord = Record<string, unknown>
export interface SlackEnvelope {
  readonly event: SlackRecord
  readonly teamId?: string
  ack(): Promise<void>
}

/** Narrow seam over the Slack SDKs so connector logic runs against fakes in tests. */
export interface SlackApi {
  call(method: string, args?: Record<string, unknown>, token?: 'user' | 'app'): Promise<SlackRecord>
  events(signal: AbortSignal): AsyncIterable<SlackEnvelope>
}

/** Provider error reduced to Slack's public error code. Messages never carry tokens or payloads. */
export class SlackApiError extends Error {
  readonly code: string
  constructor(code: string) {
    super('Slack API error: ' + code)
    this.code = code
  }
}

export const slackRevokedCodes: ReadonlySet<string> = immutableSet([
  'invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive', 'no_permission', 'team_access_not_granted',
])

function reduce(error: unknown): SlackApiError {
  const value = error as { code?: unknown, data?: { error?: unknown } }
  if (value?.code === ErrorCode.PlatformError && typeof value.data?.error === 'string') return new SlackApiError(value.data.error)
  if (value?.code === ErrorCode.RateLimitedError) return new SlackApiError('ratelimited')
  return new SlackApiError('request_failed')
}

export function createSlackApi(tokens: { userToken: string, appToken: string }): SlackApi {
  // The SDK queues calls, waits out Retry-After on HTTP 429 and retries transient failures.
  const options = { logLevel: LogLevel.ERROR, timeout: 30_000, retryConfig: retryPolicies.fiveRetriesInFiveMinutes,
    rejectRateLimitedCalls: false, maxRequestConcurrency: 3 }
  const user = new WebClient(tokens.userToken, options)
  const app = new WebClient(tokens.appToken, options)
  return {
    async call(method, args = {}, token = 'user') {
      try {
        const result: object = await (token === 'app' ? app : user).apiCall(method, args)
        return { ...result }
      } catch (error) { throw reduce(error) }
    },
    async *events(signal) {
      const socket = new SocketModeClient({ appToken: tokens.appToken, logLevel: LogLevel.ERROR, autoReconnectEnabled: true })
      const queue = createEventQueue<SlackEnvelope>(signal)
      socket.on('message', (args: { event?: SlackRecord, body?: { team_id?: unknown }, ack(): Promise<void> }) => {
        if (args.event) queue.push({ event: args.event, ...(typeof args.body?.team_id === 'string' ? { teamId: args.body.team_id } : {}),
          ack: () => args.ack() })
      })
      const stop = () => { void socket.disconnect().catch(() => {}) }
      signal.addEventListener('abort', stop, { once: true })
      try {
        await socket.start()
        yield* queue
      } catch (error) {
        throw reduce(error)
      } finally {
        signal.removeEventListener('abort', stop)
        stop()
      }
    },
  }
}
