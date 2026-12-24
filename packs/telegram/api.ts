import { immutableSet } from '../../core/sdk/collections.ts'

export interface TelegramCredentials { readonly apiId: number, readonly apiHash: string, readonly session: string }
export interface TelegramAccount { readonly id: string, readonly label: string, readonly bot?: boolean }
export interface TelegramPeer {
  readonly id: string
  readonly kind: 'user' | 'group' | 'channel'
  readonly title: string
  readonly bot?: boolean
  readonly forum?: boolean
}
export type TelegramEntity =
  | { readonly kind: 'url', readonly offset: number, readonly length: number }
  | { readonly kind: 'text_url', readonly offset: number, readonly length: number, readonly url: string }
  | { readonly kind: 'mention', readonly offset: number, readonly length: number, readonly userId: string }
export type TelegramMedia =
  | { readonly kind: 'photo', readonly id: string }
  | { readonly kind: 'document', readonly id: string, readonly name?: string, readonly mimeType?: string }
  | { readonly kind: 'webpage', readonly url: string, readonly title?: string }
  | { readonly kind: 'other', readonly label: string }
export interface TelegramMessage {
  readonly id: number
  readonly peer: string
  readonly date: number
  readonly editDate?: number
  readonly sender: string
  readonly senderBot?: boolean
  readonly senderName?: string
  readonly out: boolean
  readonly text: string
  readonly entities: readonly TelegramEntity[]
  readonly forwarded?: boolean
  readonly replyTo?: {
    readonly msgId?: number, readonly topId?: number, readonly forumTopic?: boolean, readonly peer?: string,
    readonly quoteText?: string,
  }
  readonly media?: TelegramMedia
  readonly groupedId?: string
  readonly service?: string
}
export type TelegramUpdate =
  | { readonly kind: 'new' | 'edited', readonly message: TelegramMessage }
  | { readonly kind: 'deleted', readonly ids: readonly number[], readonly peer?: string }

export type TelegramMembersResult =
  | readonly TelegramPeer[]
  | { readonly members: readonly TelegramPeer[]; readonly complete: boolean }

export interface TelegramApi {
  me(): Promise<TelegramAccount>
  dialogs(): Promise<TelegramPeer[]>
  /** Optional complete group member roster for verified group auto-send audience (E5/F7). */
  members?(peer: string): Promise<TelegramMembersResult>
  /** Newest first. offsetId pages strictly older messages; offsetDate (seconds) bounds the first page. */
  history(peer: string, page: { limit: number, offsetId?: number, offsetDate?: number }): Promise<TelegramMessage[]>
  messages(peer: string, ids: readonly number[]): Promise<TelegramMessage[]>
  send(peer: string, text: string, idempotencyKey: string): Promise<TelegramMessage | undefined>
  updates(signal: AbortSignal): AsyncIterable<TelegramUpdate>
  close(): Promise<void>
}

export const telegramRevokedCodes = immutableSet([
  'AUTH_KEY_UNREGISTERED', 'AUTH_KEY_INVALID', 'SESSION_REVOKED', 'SESSION_EXPIRED', 'USER_DEACTIVATED', 'USER_DEACTIVATED_BAN',
])

const publicCodes = immutableSet([
  ...telegramRevokedCodes, 'ACCOUNT_MISMATCH', 'API_ID_INVALID', 'PHONE_NUMBER_INVALID', 'PHONE_NUMBER_BANNED',
  'PHONE_NUMBER_UNOCCUPIED', 'PHONE_CODE_INVALID', 'PHONE_CODE_EXPIRED', 'PASSWORD_HASH_INVALID',
  'SESSION_PASSWORD_NEEDED', 'LOGIN_EXPIRED', 'FLOOD_WAIT', 'MTCUTE_UNAVAILABLE', 'REQUEST_FAILED',
])

export class TelegramApiError extends Error {
  readonly code: string
  readonly waitSeconds?: number
  constructor(code: string, seconds?: number) {
    const safe = publicCodes.has(code) ? code : 'REQUEST_FAILED'
    super('Telegram API error: ' + safe)
    this.code = safe
    if (safe === 'FLOOD_WAIT') this.waitSeconds = seconds && Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 60
  }
}

export function reduceTelegramError(error: unknown): TelegramApiError {
  if (error instanceof TelegramApiError) return new TelegramApiError(error.code, error.waitSeconds)
  if (error && typeof error === 'object' && 'text' in error && typeof error.text === 'string') {
    const wait = /^(?:FLOOD(?:_PREMIUM)?_WAIT|SLOWMODE_WAIT)(?:_(\d+))?$/u.exec(error.text)
    if (wait) return new TelegramApiError('FLOOD_WAIT', Number(wait[1] ?? ('seconds' in error ? error.seconds : 60)))
    return new TelegramApiError(error.text)
  }
  return new TelegramApiError('REQUEST_FAILED')
}
