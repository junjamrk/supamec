import { Api, errors, TelegramClient, utils } from 'telegram'
import { DeletedMessage, type DeletedMessageEvent } from 'telegram/events/DeletedMessage.js'
import { EditedMessage, type EditedMessageEvent } from 'telegram/events/EditedMessage.js'
import { NewMessage, type NewMessageEvent } from 'telegram/events/index.js'
import { Logger, LogLevel } from 'telegram/extensions/Logger.js'
import { StringSession } from 'telegram/sessions/index.js'
import { createEventQueue } from '../../core/sdk/index.ts'
import { immutableSet } from '../../core/sdk/collections.ts'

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
  readonly out: boolean
  readonly text: string
  readonly entities: readonly TelegramEntity[]
  readonly replyTo?: { readonly msgId?: number, readonly topId?: number, readonly forumTopic?: boolean, readonly peer?: string }
  readonly media?: TelegramMedia
  readonly groupedId?: string
  readonly service?: string
}
export type TelegramUpdate =
  | { readonly kind: 'new' | 'edited', readonly message: TelegramMessage }
  | { readonly kind: 'deleted', readonly ids: readonly number[], readonly peer?: string }

/** Narrow seam over GramJS so connector logic runs against fakes in tests. */
export interface TelegramApi {
  me(): Promise<{ id: string, label: string }>
  dialogs(): Promise<TelegramPeer[]>
  /** Newest first. offsetId pages strictly older messages; offsetDate (seconds) bounds the first page. */
  history(peer: string, page: { limit: number, offsetId?: number, offsetDate?: number }): Promise<TelegramMessage[]>
  messages(peer: string, ids: readonly number[]): Promise<TelegramMessage[]>
  send(peer: string, text: string): Promise<TelegramMessage | undefined>
  updates(signal: AbortSignal): AsyncIterable<TelegramUpdate>
  close(): Promise<void>
}

/** RPC error reduced to Telegram's public error name. Never carries session material. */
export class TelegramApiError extends Error {
  readonly code: string
  readonly waitSeconds?: number
  constructor(code: string, waitSeconds?: number) {
    super('Telegram API error: ' + code)
    this.code = code
    if (waitSeconds !== undefined) this.waitSeconds = waitSeconds
  }
}

export const telegramRevokedCodes: ReadonlySet<string> = immutableSet([
  'AUTH_KEY_UNREGISTERED', 'AUTH_KEY_INVALID', 'SESSION_REVOKED', 'SESSION_EXPIRED', 'USER_DEACTIVATED', 'USER_DEACTIVATED_BAN',
])

export function reduceTelegramError(error: unknown): TelegramApiError {
  if (error instanceof TelegramApiError) return error
  if (error instanceof errors.FloodWaitError) return new TelegramApiError('FLOOD_WAIT', error.seconds)
  if (error instanceof errors.RPCError && /^[A-Z0-9_]+$/u.test(error.errorMessage)) return new TelegramApiError(error.errorMessage)
  return new TelegramApiError('REQUEST_FAILED')
}

export interface TelegramCredentials { readonly apiId: number, readonly apiHash: string, readonly session: string }

export function createTelegramClient({ apiId, apiHash, session }: TelegramCredentials): TelegramClient {
  // FLOOD_WAIT below the threshold is slept inside GramJS. Longer waits surface as FLOOD_WAIT errors.
  return new TelegramClient(new StringSession(session), apiId, apiHash, {
    connectionRetries: 5, autoReconnect: true, floodSleepThreshold: 300, baseLogger: new Logger(LogLevel.NONE),
    deviceModel: 'SupaMec', appVersion: '1.0', systemVersion: 'macOS',
  })
}

const peerId = (peer: Api.TypePeer | Api.TypeInputPeer | undefined) => peer ? utils.getPeerId(peer) : undefined

function entity(e: Api.TypeMessageEntity): TelegramEntity | undefined {
  if (e instanceof Api.MessageEntityUrl) return { kind: 'url', offset: e.offset, length: e.length }
  if (e instanceof Api.MessageEntityTextUrl) return { kind: 'text_url', offset: e.offset, length: e.length, url: e.url }
  if (e instanceof Api.MessageEntityMentionName) return { kind: 'mention', offset: e.offset, length: e.length, userId: e.userId.toString() }
}

function media(m: Api.TypeMessageMedia | undefined): TelegramMedia | undefined {
  if (!m) return
  if (m instanceof Api.MessageMediaPhoto) return m.photo ? { kind: 'photo', id: m.photo.id.toString() } : { kind: 'other', label: 'photo' }
  if (m instanceof Api.MessageMediaDocument && m.document instanceof Api.Document) {
    const file = m.document.attributes.find(a => a instanceof Api.DocumentAttributeFilename)
    return { kind: 'document', id: m.document.id.toString(), mimeType: m.document.mimeType,
      ...(file instanceof Api.DocumentAttributeFilename ? { name: file.fileName } : {}) }
  }
  if (m instanceof Api.MessageMediaWebPage && m.webpage instanceof Api.WebPage) {
    return { kind: 'webpage', url: m.webpage.url, ...(m.webpage.title ? { title: m.webpage.title } : {}) }
  }
  return { kind: 'other', label: m.className.replace(/^MessageMedia/u, '').toLowerCase() || 'media' }
}

export function toTelegramMessage(m: Api.Message, selfId: string): TelegramMessage | undefined {
  const peer = peerId(m.peerId)
  if (!peer || typeof m.id !== 'number') return
  const reply = m.replyTo instanceof Api.MessageReplyHeader ? m.replyTo : undefined
  const sender = peerId(m.fromId) ?? (m.out ? selfId : peer)
  const found = m.media && media(m.media)
  return {
    id: m.id, peer, date: m.date, out: Boolean(m.out), sender, text: m.message ?? '',
    ...(m.editDate && !m.editHide ? { editDate: m.editDate } : {}),
    ...(m.sender instanceof Api.User && m.sender.bot ? { senderBot: true } : {}),
    entities: (m.entities ?? []).map(entity).filter((e): e is TelegramEntity => Boolean(e)),
    ...(reply ? { replyTo: {
      ...(reply.replyToMsgId ? { msgId: reply.replyToMsgId } : {}), ...(reply.replyToTopId ? { topId: reply.replyToTopId } : {}),
      ...(reply.forumTopic ? { forumTopic: true } : {}), ...(reply.replyToPeerId ? { peer: peerId(reply.replyToPeerId)! } : {}),
    } } : {}),
    ...(found ? { media: found } : {}),
    ...(m.groupedId ? { groupedId: m.groupedId.toString() } : {}),
    ...(m.action ? { service: m.action.className } : {}),
  }
}

function toPeer(dialog: { entity?: unknown, title?: string, name?: string }): TelegramPeer | undefined {
  const e = dialog.entity
  if (e instanceof Api.User) {
    return { id: utils.getPeerId(e), kind: 'user', title: dialog.name || dialog.title || e.username || e.id.toString(), ...(e.bot ? { bot: true } : {}) }
  }
  if (e instanceof Api.Chat) return { id: utils.getPeerId(e), kind: 'group', title: e.title }
  if (e instanceof Api.Channel) {
    return { id: utils.getPeerId(e), kind: e.broadcast ? 'channel' : 'group', title: e.title, ...(e.forum ? { forum: true } : {}) }
  }
}

export function createTelegramApi(credentials: TelegramCredentials): TelegramApi {
  const client = createTelegramClient(credentials)
  const entities = new Map<string, unknown>()
  let connected: Promise<unknown> | undefined
  let selfId = ''
  const ready = () => connected ??= client.connect().catch(error => { connected = undefined; throw error })
  async function run<T>(work: () => Promise<T>): Promise<T> {
    try {
      await ready()
      return await work()
    } catch (error) { throw reduceTelegramError(error) }
  }
  const target = (peer: string) => {
    const known = entities.get(peer)
    if (!known) throw new TelegramApiError('PEER_NOT_LISTED')
    return known as Api.TypeEntityLike
  }
  const convert = (rows: readonly (Api.Message | undefined)[]) =>
    rows.map(m => m && toTelegramMessage(m, selfId)).filter((m): m is TelegramMessage => Boolean(m))
  return {
    me: () => run(async () => {
      const user = await client.getMe()
      selfId = user.id.toString()
      const name = [user.firstName, user.lastName].filter(Boolean).join(' ')
      return { id: selfId, label: user.username ? '@' + user.username : name || selfId }
    }),
    dialogs: () => run(async () => {
      const peers: TelegramPeer[] = []
      for (const dialog of await client.getDialogs({})) {
        const peer = toPeer(dialog)
        if (!peer) continue
        entities.set(peer.id, dialog.entity)
        peers.push(peer)
      }
      return peers
    }),
    history: (peer, page) => run(async () => convert(await client.getMessages(target(peer), {
      limit: page.limit, ...(page.offsetId ? { offsetId: page.offsetId } : page.offsetDate ? { offsetDate: page.offsetDate } : {}),
    }))),
    messages: (peer, ids) => run(async () => convert(await client.getMessages(target(peer), { ids: [...ids] }))),
    send: (peer, text) => run(async () => convert([await client.sendMessage(target(peer), { message: text, parseMode: false, linkPreview: false })])[0]),
    async *updates(signal) {
      await run(async () => undefined)
      const queue = createEventQueue<TelegramUpdate>(signal)
      const push = (kind: 'new' | 'edited') => (event: NewMessageEvent | EditedMessageEvent) => {
        const message = toTelegramMessage(event.message, selfId)
        if (message) queue.push({ kind, message })
      }
      const created = push('new'), edited = push('edited')
      const deleted = (event: DeletedMessageEvent) => {
        const peer = event.peer ? utils.getPeerId(event.peer) : undefined
        queue.push({ kind: 'deleted', ids: event.deletedIds, ...(peer ? { peer } : {}) })
      }
      const builders = [new NewMessage({}), new EditedMessage({}), new DeletedMessage({})] as const
      client.addEventHandler(created, builders[0])
      client.addEventHandler(edited, builders[1])
      client.addEventHandler(deleted, builders[2])
      try { yield* queue } finally {
        client.removeEventHandler(created, builders[0])
        client.removeEventHandler(edited, builders[1])
        client.removeEventHandler(deleted, builders[2])
      }
    },
    async close() { await client.destroy().catch(() => undefined) },
  }
}
