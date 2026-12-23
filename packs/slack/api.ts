import { createEventQueue, type EventQueue } from '../../core/sdk/index.ts'
import { immutableSet } from '../../core/sdk/collections.ts'

export type SlackRecord = Record<string, unknown>
export interface SlackEnvelope {
  readonly event: SlackRecord
  readonly teamId?: string
  ack(): Promise<void>
}

export interface SlackApi {
  call(method: string, args?: SlackRecord, token?: 'user' | 'app'): Promise<SlackRecord>
  events(signal: AbortSignal): AsyncIterable<SlackEnvelope>
}

export const slackRevokedCodes = immutableSet([
  'invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive', 'no_permission', 'team_access_not_granted',
  'account_mismatch', 'grant_changed',
])
export const slackDeniedCodes = immutableSet([
  ...slackRevokedCodes, 'missing_scope', 'not_allowed_token_type', 'not_in_channel', 'channel_not_found',
  'is_archived', 'restricted_action', 'restricted_action_read_only_channel', 'msg_too_long', 'no_text', 'ratelimited',
])

export class SlackApiError extends Error {
  readonly code: string
  constructor(code: unknown) {
    const safe = typeof code === 'string' && slackDeniedCodes.has(code) ? code : 'request_failed'
    super('Slack API error: ' + safe)
    this.code = safe
  }
}

export async function slackCall(api: SlackApi, method: string, args?: SlackRecord, token: 'user' | 'app' = 'user') {
  try {
    const result = await api.call(method, args, token)
    if (result.ok === false) throw new SlackApiError(result.error)
    return result
  } catch (error) {
    throw error instanceof SlackApiError ? error : new SlackApiError('request_failed')
  }
}

/** SDK 自己重连时不会报错，这段空窗期的消息会无声丢失。改为结束事件流，由运行器记缺口再补读。 */
export function failOnReconnect(
  socket: { on(event: string, listener: () => void): unknown }, queue: Pick<EventQueue<unknown>, 'fail'>,
): void {
  for (const event of ['reconnecting', 'disconnected']) {
    socket.on(event, () => queue.fail(new SlackApiError('request_failed')))
  }
}

function quietLogger(level: import('@slack/web-api').LogLevel) {
  return { debug() {}, info() {}, warn() {}, error() {}, setName() {}, setLevel() {}, getLevel: () => level }
}

export function createSlackApi(tokens: { userToken: string, appToken: string }): SlackApi {
  async function clients() {
    const { WebClient, LogLevel, retryPolicies, WebAPIPlatformError, WebAPIRateLimitedError, WebAPIHTTPError } = await import('@slack/web-api')
    const options = { logger: quietLogger(LogLevel.ERROR), timeout: 30_000, maxRequestConcurrency: 3,
      retryConfig: retryPolicies.fiveRetriesInFiveMinutes }
    const user = new WebClient(tokens.userToken, options)
    const app = new WebClient(tokens.appToken, { ...options, rejectRateLimitedCalls: true })
    // A timed-out post belongs to the host's reconciliation path. Never replay it in the SDK.
    const writer = new WebClient(tokens.userToken, { ...options, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true })
    return async (method: string, args: SlackRecord, token: 'user' | 'app') => {
      const client = method === 'chat.postMessage' ? writer : token === 'app' ? app : user
      try {
        const result: object = await client.apiCall(method, args)
        return { ...result }
      } catch (error) {
        if (error instanceof WebAPIPlatformError) throw new SlackApiError(error.data.error)
        if (error instanceof WebAPIRateLimitedError || (error instanceof WebAPIHTTPError && error.statusCode === 429)) {
          throw new SlackApiError('ratelimited')
        }
        throw new SlackApiError('request_failed')
      }
    }
  }

  let ready: ReturnType<typeof clients> | undefined
  return {
    async call(method, args = {}, token = 'user') {
      ready ??= clients()
      const call = await ready
      return call(method, args, token)
    },
    async *events(signal) {
      if (signal.aborted) return
      const { SocketModeClient, LogLevel } = await import('@slack/socket-mode')
      if (signal.aborted) return
      const socket = new SocketModeClient({ appToken: tokens.appToken, logger: quietLogger(LogLevel.ERROR), autoReconnectEnabled: true })
      const queue = createEventQueue<SlackEnvelope>(signal)
      socket.on('message', (args: { event?: SlackRecord, body?: { team_id?: unknown }, ack(): Promise<void> }) => {
        if (args.event) queue.push({ event: args.event, ...(typeof args.body?.team_id === 'string' ? { teamId: args.body.team_id } : {}),
          ack: () => args.ack() })
      })
      failOnReconnect(socket, queue)
      const stop = () => { void socket.disconnect().catch(() => {}) }
      signal.addEventListener('abort', stop, { once: true })
      try {
        await socket.start()
        yield* queue
      } catch {
        throw new SlackApiError('request_failed')
      } finally {
        signal.removeEventListener('abort', stop)
        stop()
      }
    },
  }
}
