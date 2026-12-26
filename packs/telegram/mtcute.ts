import { z } from 'zod'
import { createEventQueue, sha256Hex, type UserSessionConnector } from '../../core/sdk/index.ts'
import {
  reduceTelegramError, TelegramApiError, type TelegramAccount, type TelegramApi, type TelegramCredentials,
  type TelegramEntity, type TelegramMedia, type TelegramMessage, type TelegramPeer, type TelegramUpdate,
} from './api.ts'
import { TelegramUserConnector, type TelegramConnectorOptions } from './connector.ts'
import type { TelegramLogin } from './setup.ts'

// API reference only: mtcute/mtcute 4235d9b680fcfc80e9c71747a0ffca2a3756e5e9 (MIT, Copyright 2023 alina sireneva).
// packages/node/src/client.ts and packages/core/src/highlevel/{client,base,methods}.ts.
type Listener = (data: unknown) => void
interface Emitter {
  add(listener: Listener): void
  remove(listener: Listener): void
}
interface Client {
  log: { mgr: { level: number } }
  importSession(session: string): Promise<void>
  exportSession(): Promise<string>
  sendCode(input: { phone: string }): Promise<unknown>
  signIn(input: { phone: string, phoneCodeHash: string, phoneCode: string }): Promise<unknown>
  checkPassword(password: string): Promise<unknown>
  logOut(): Promise<unknown>
  getMe(): Promise<{ raw: unknown }>
  notifyLoggedIn(user: unknown): Promise<unknown>
  iterDialogs(params: { archived: 'keep' }): AsyncIterable<{ peer: { raw: unknown } }>
  iterChatMembers?(peer: number, params?: { limit?: number }): AsyncIterable<{ user: { raw: unknown } }>
  getPeer(peer: number): Promise<{ raw: unknown }>
  getHistory(peer: number, params: { limit: number, offset: { id: number, date: number } }): Promise<unknown[]>
  getMessages(peer: number, ids: number[]): Promise<unknown[]>
  sendText(peer: number, text: string, params: {
    randomId: unknown, disableWebPreview: true, shouldDispatch: true, abortSignal: AbortSignal, sendAs?: 'me',
  }): Promise<unknown>
  onNewMessage: Emitter
  onEditMessage: Emitter
  onRawUpdate: Emitter
  onError: Emitter
  destroy(): Promise<void>
}
interface NodeModule {
  MemoryStorage: new () => object
  TelegramClient: new (options: {
    apiId: number, apiHash: string, storage: object, disableUpdates: boolean, floodSleepThreshold: number,
  }) => Client
  Long: { fromString(value: string): unknown }
  getMarkedPeerId(peer: unknown): number
}

const positiveId = z.number().int().positive().safe()
const rawUser = z.object({
  _: z.literal('user'), id: positiveId, firstName: z.string().optional(), lastName: z.string().optional(),
  username: z.string().optional(), bot: z.boolean().optional(), deleted: z.boolean().optional(),
})
const rawChat = z.object({
  _: z.enum(['chat', 'channel']), id: positiveId, title: z.string(), broadcast: z.boolean().optional(),
  forum: z.boolean().optional(), megagroup: z.boolean().optional(), left: z.boolean().optional(),
})
const rawPeer = z.union([rawUser, rawChat])

function name(user: z.infer<typeof rawUser>): string {
  return [user.firstName, user.lastName].filter(Boolean).join(' ') || (user.username && '@' + user.username) || String(user.id)
}

function account(raw: unknown): TelegramAccount {
  const user = rawUser.parse(raw)
  if (user.bot || user.deleted) throw new TelegramApiError('ACCOUNT_MISMATCH')
  return { id: String(user.id), label: user.username ? '@' + user.username : name(user) }
}

function dialog(raw: unknown, sdk: NodeModule): TelegramPeer | undefined {
  const result = rawPeer.safeParse(raw)
  if (!result.success) return
  const row = result.data
  if (row._ === 'user') {
    if (!row.deleted) return { id: String(row.id), kind: 'user', title: name(row), bot: row.bot }
    return
  }
  if (row.left) return
  const id = row._ === 'chat' ? String(-row.id) : String(sdk.getMarkedPeerId({ _: 'peerChannel', channelId: row.id }))
  const broadcast = row._ === 'channel' && (row.broadcast || !row.megagroup)
  return { id, title: row.title, kind: broadcast ? 'channel' : 'group', forum: row.forum }
}

const entity = z.object({
  _: z.string(), offset: z.number().int().nonnegative(), length: positiveId,
  url: z.string().optional(), userId: positiveId.optional(),
})
function entities(input: readonly z.infer<typeof entity>[]): TelegramEntity[] {
  const spans: TelegramEntity[] = []
  for (const { _, offset, length, url, userId } of input) {
    if (_ === 'messageEntityUrl') spans.push({ kind: 'url', offset, length })
    if (_ === 'messageEntityTextUrl' && url) spans.push({ kind: 'text_url', offset, length, url })
    if (_ === 'messageEntityMentionName' && userId) spans.push({ kind: 'mention', offset, length, userId: String(userId) })
  }
  return spans
}

const longId = z.coerce.string().regex(/^-?\d+$/u)
const attachment = z.object({
  _: z.string(),
  photo: z.object({ id: longId }).optional(),
  document: z.object({
    id: longId, mimeType: z.string().optional(),
    attributes: z.array(z.object({ _: z.string(), fileName: z.string().optional() })).optional(),
  }).optional(),
  webpage: z.object({ url: z.string().optional(), title: z.string().optional() }).optional(),
})
function media(value: z.infer<typeof attachment>): TelegramMedia {
  if (value._ === 'messageMediaPhoto' && value.photo) return { kind: 'photo', id: value.photo.id }
  if (value._ === 'messageMediaDocument' && value.document) {
    const file = value.document
    const filename = file.attributes?.find(attr => attr._ === 'documentAttributeFilename')?.fileName
    return { kind: 'document', id: file.id, mimeType: file.mimeType, ...(filename ? { name: filename } : {}) }
  }
  if (value._ === 'messageMediaWebPage' && value.webpage?.url) {
    return { kind: 'webpage', url: value.webpage.url, title: value.webpage.title }
  }
  return { kind: 'other', label: value._.replace(/^messageMedia/u, '').toLowerCase() || 'media' }
}

const messageEnvelope = z.object({
  sender: z.object({ isBot: z.boolean().optional(), displayName: z.string().nullish() }).nullish(),
  raw: z.object({
    _: z.enum(['message', 'messageService']), id: positiveId, peerId: z.unknown(), fromId: z.unknown(),
    date: positiveId, editDate: z.number().optional(), editHide: z.boolean().optional(),
    out: z.boolean().optional(), message: z.string().optional(), entities: z.array(entity).optional(),
    fwdFrom: z.unknown(), media: attachment.optional(), groupedId: longId.optional(), action: z.object({ _: z.string() }).optional(),
    replyTo: z.object({
      _: z.string(), replyToMsgId: positiveId.optional(), replyToTopId: positiveId.optional(),
      replyToPeerId: z.unknown(), forumTopic: z.boolean().optional(), quote: z.boolean().optional(), quoteText: z.string().optional(),
    }).optional(),
  }),
})
function message(input: unknown, sdk: NodeModule, selfId: string): TelegramMessage {
  const { raw, sender } = messageEnvelope.parse(input)
  const peer = String(sdk.getMarkedPeerId(raw.peerId))
  const reply = raw.replyTo?._ === 'messageReplyHeader' ? raw.replyTo : undefined
  return {
    peer, id: raw.id, date: raw.date, out: Boolean(raw.out), text: raw.message ?? '', entities: entities(raw.entities ?? []),
    sender: raw.fromId ? String(sdk.getMarkedPeerId(raw.fromId)) : raw.out ? selfId : peer,
    ...(sender?.isBot ? { senderBot: true } : {}),
    ...(sender?.displayName ? { senderName: sender.displayName } : {}),
    ...(raw.editDate && !raw.editHide ? { editDate: raw.editDate } : {}),
    ...(raw.fwdFrom ? { forwarded: true } : {}),
    ...(reply ? { replyTo: {
      msgId: reply.replyToMsgId, topId: reply.replyToTopId, forumTopic: reply.forumTopic,
      ...(reply.quote || reply.quoteText !== undefined ? { quoteText: reply.quoteText ?? '' } : {}),
      ...(reply.replyToPeerId ? { peer: String(sdk.getMarkedPeerId(reply.replyToPeerId)) } : {}),
    } } : {}),
    ...(raw.media ? { media: media(raw.media) } : {}),
    ...(raw.groupedId ? { groupedId: raw.groupedId } : {}),
    ...(raw.action ? { service: raw.action._.charAt(0).toUpperCase() + raw.action._.slice(1) } : {}),
  }
}

export async function openTelegramClient(credentials: TelegramCredentials, disableUpdates: boolean) {
  const packageName = '@mtcute/node'
  const sdk: NodeModule = await import(packageName).catch(() => { throw new TelegramApiError('MTCUTE_UNAVAILABLE') })
  const client = new sdk.TelegramClient({
    // A string path, even ":memory:", selects the native SQLite driver. Core keeps
    // the session in the vault and needs only a temporary store inside the client.
    apiId: credentials.apiId, apiHash: credentials.apiHash, storage: new sdk.MemoryStorage(), disableUpdates, floodSleepThreshold: 0,
  })
  try {
    client.log.mgr.level = -1
    if (credentials.session) await client.importSession(credentials.session)
    return { client, sdk }
  } catch (error) {
    await client.destroy().catch(() => undefined)
    throw error
  }
}

function session(credentials: TelegramCredentials, disableUpdates: boolean) {
  let opening: ReturnType<typeof openTelegramClient> | undefined
  let closed = false
  return {
    async run<T>(work: (client: Client, sdk: NodeModule) => Promise<T>): Promise<T> {
      try {
        if (closed) throw new TelegramApiError('SESSION_REVOKED')
        const { client, sdk } = await (opening ??= openTelegramClient(credentials, disableUpdates))
        if (closed) throw new TelegramApiError('SESSION_REVOKED')
        return await work(client, sdk)
      } catch (error) { throw reduceTelegramError(error) }
    },
    async close() {
      closed = true
      await opening?.then(({ client }) => client.destroy()).catch(() => undefined)
    },
  }
}

export function createTelegramLogin(credentials: TelegramCredentials): TelegramLogin {
  const { run, close } = session(credentials, true)
  return {
    sendCode: phone => run(async client => {
      const sent = await client.sendCode({ phone })
      if (sent && typeof sent === 'object' && 'phoneCodeHash' in sent) {
        return { phoneCodeHash: z.string().min(1).parse(sent.phoneCodeHash) }
      }
      account(z.object({ raw: z.unknown() }).parse(sent).raw)
      return 'ok' as const
    }),
    signIn: (phone, phoneCodeHash, phoneCode) => run(async client => {
      await client.signIn({ phone, phoneCodeHash, phoneCode })
      return 'ok' as const
    }),
    checkPassword: password => run(async client => { await client.checkPassword(password) }),
    me: () => run(async client => account((await client.getMe()).raw)),
    session: () => run(client => client.exportSession()),
    logOut: () => run(async client => { await client.logOut() }),
    close,
  }
}

const deletion = z.object({ update: z.discriminatedUnion('_', [
  z.object({ _: z.literal('updateDeleteMessages'), messages: z.array(positiveId) }),
  z.object({ _: z.literal('updateDeleteChannelMessages'), channelId: positiveId, messages: z.array(positiveId) }),
]) })

export function connectTelegram(options: Omit<TelegramConnectorOptions, 'api'>): UserSessionConnector {
  const { installation } = options
  const { run, close } = session(installation, false)
  const lifetime = new AbortController()
  let initialized = false
  const convert = (row: unknown, sdk: NodeModule) => message(row, sdk, installation.userId)
  const api: TelegramApi = {
    me: () => run(async client => {
      const { raw } = await client.getMe()
      const user = account(raw)
      if (user.id !== installation.userId) throw new TelegramApiError('ACCOUNT_MISMATCH')
      if (!initialized) {
        await client.notifyLoggedIn(raw)
        initialized = true
      }
      return user
    }),
    dialogs: () => run(async (client, sdk) => {
      const peers: TelegramPeer[] = []
      for await (const item of client.iterDialogs({ archived: 'keep' })) {
        const peer = dialog(item.peer.raw, sdk)
        if (peer) peers.push(peer)
      }
      return peers
    }),
    members: (peer) => run(async (client, sdk) => {
      if (!client.iterChatMembers) return { members: [], complete: false }
      const MAX_MEMBERS = 250
      const result: TelegramPeer[] = []
      let rawCount = 0
      for await (const item of client.iterChatMembers(Number(peer), { limit: MAX_MEMBERS + 1 })) {
        rawCount++
        if (rawCount > MAX_MEMBERS) {
          // E5 (#6): Raw member count exceeded safe enumeration cap — fail closed rather than returning partial roster!
          return { members: [], complete: false }
        }
        const parsed = dialog(item?.user?.raw, sdk)
        if (!parsed || parsed.kind !== 'user') {
          // E5 (#6): Any unparseable/deleted/non-user member leaves audience completeness unverified — fail closed!
          return { members: [], complete: false }
        }
        result.push(parsed)
      }
      return { members: result, complete: true }
    }),
    history: (peer, page) => run(async (client, sdk) => {
      const rows = await client.getHistory(Number(peer), {
        limit: page.limit, offset: { id: page.offsetId ?? 0, date: page.offsetDate ?? 0 },
      })
      return rows.map(row => convert(row, sdk))
    }),
    messages: (peer, ids) => run(async (client, sdk) => {
      const rows = await client.getMessages(Number(peer), [...ids])
      return rows.flatMap(row => row ? [convert(row, sdk)] : [])
    }),
    send: (peer, text, key) => run(async (client, sdk) => {
      const id = Number(peer)
      const { raw } = await client.getPeer(id)
      const current = dialog(raw, sdk)
      if (!current || current.id !== peer || current.kind === 'channel' || current.bot) throw new TelegramApiError('REQUEST_FAILED')
      if (lifetime.signal.aborted || !options.isCurrent()) throw new TelegramApiError('SESSION_REVOKED')
      const hash = sha256Hex(JSON.stringify([installation.userId, key])).slice(0, 16)
      const randomId = sdk.Long.fromString(String(BigInt.asIntN(64, BigInt('0x' + hash)) || 1n))
      const sent = await client.sendText(id, text, {
        randomId, disableWebPreview: true, shouldDispatch: true, abortSignal: lifetime.signal,
        ...(id < -1_000_000_000_000 ? { sendAs: 'me' } : {}),
      })
      return convert(sent, sdk)
    }),
    async *updates(signal) {
      const { client, sdk } = await run(async (client, sdk) => ({ client, sdk }))
      const queue = createEventQueue<TelegramUpdate>(signal)
      const fail = (error: unknown) => queue.fail(reduceTelegramError(error))
      const push = (kind: 'new' | 'edited') => (row: unknown) => {
        try { queue.push({ kind, message: convert(row, sdk) }) } catch (error) { fail(error) }
      }
      const deleted = (row: unknown) => {
        const result = deletion.safeParse(row)
        if (!result.success) return
        const { update } = result.data
        const peer = update._ === 'updateDeleteChannelMessages'
          ? String(sdk.getMarkedPeerId({ _: 'peerChannel', channelId: update.channelId })) : undefined
        queue.push({ kind: 'deleted', ids: update.messages, peer })
      }
      const subscriptions: [Emitter, Listener][] = [
        [client.onNewMessage, push('new')], [client.onEditMessage, push('edited')],
        [client.onRawUpdate, deleted], [client.onError, fail],
      ]
      for (const [emitter, listener] of subscriptions) emitter.add(listener)
      try { yield* queue } finally {
        for (const [emitter, listener] of subscriptions) emitter.remove(listener)
      }
    },
    async close() {
      lifetime.abort()
      await close()
    },
  }
  return new TelegramUserConnector({ ...options, api })
}
