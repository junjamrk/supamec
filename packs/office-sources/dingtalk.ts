import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  defineSource, instantSchema, sha256Hex, type Change, type Participant, type Ref, type SourceAdapter,
  type UserSessionConnector,
} from '../../core/sdk/index.ts'
import { consume, localCli, type CliFactory, type OfficeCli } from './cli.ts'
import { conversationRow, eventFor, identifier, identity, messageFor, messageRow, native, profile, roomFor, type Room } from './dws-protocol.ts'
import { officeSession } from './session.ts'
import { localLogin } from './setup.ts'

const token = z.union([z.string().min(1).max(4096).regex(/^[^\s\p{Cc}]+$/u), z.number().int().safe().nonnegative().transform(String)])
const envelope = z.object({
  outcome: z.literal('success').optional(), success: z.literal(true).optional(), ok: z.literal(true).optional(),
  code: z.literal(0).optional(),
  data: z.unknown(), meta: z.object({
    pagination: z.object({ endpoint_exhausted: z.boolean(), next_token: token.nullish() }).optional(),
  }).optional(),
})
const pageFields = {
  hasMore: z.boolean().optional(), complete: z.boolean().optional(), partial: z.boolean().optional(),
  nextCursor: token.nullish(), nextPageToken: token.nullish(),
  nextPage: z.object({
    pageToken: token.optional(),
    time: z.union([token, z.string().regex(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/u)]).optional(),
  }).nullish(),
}
const directory = z.object({ ...pageFields, conversations: z.array(conversationRow) })
const history = z.object({ ...pageFields, messages: z.array(messageRow).optional(), items: z.array(messageRow).optional() })
const groupMemberRow = z.union([
  identifier,
  z.object({ openDingTalkId: identifier, userId: identifier.optional() }),
  z.object({ openDingTalkId: identifier.optional(), userId: identifier }),
])
const groupMembersPage = z.object({ ...pageFields, members: z.array(groupMemberRow) })
const receipt = z.object({
  openTaskId: identifier.nullish(), openMessageId: identifier.nullish(), messageId: identifier.nullish(),
  openConversationId: identifier.nullish(), conversationId: identifier.nullish(),
})
const sendResult = z.object({
  ok: z.literal(true), identity: z.literal('user'), sendReceipt: receipt.optional(), result: receipt.optional(),
})

function dws(cli: OfficeCli, selected: string) {
  return async (...args: string[]) => {
    const result = await cli.run('dws', ['--profile', selected, ...args, '--format', 'json'])
    if (result.exitCode !== 0) throw new Error('DingTalk CLI unavailable')
    const raw: unknown = JSON.parse(result.stdout)
    // E5 (#5): Require every supplied success/code indicator to agree!
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const obj = raw as Record<string, unknown>
      if ('ok' in obj && obj.ok !== true) throw new Error('DingTalk CLI reported ok !== true')
      if ('success' in obj && obj.success !== true) throw new Error('DingTalk CLI reported success !== true')
      if ('outcome' in obj && obj.outcome !== 'success') throw new Error('DingTalk CLI reported non-success outcome')
      if ('code' in obj && obj.code !== 0) throw new Error('DingTalk CLI reported non-zero error code')
    }
    const parsed = envelope.parse(raw)
    return { data: parsed.data ?? raw, pagination: parsed.meta?.pagination }
  }
}

type Cursor = { flag: '--page-token' | '--time' | '--cursor', value: string }

function continuation(
  reply: Awaited<ReturnType<ReturnType<typeof dws>>>, page: z.infer<typeof history>, directory: boolean,
): Cursor | undefined {
  if (reply.pagination?.endpoint_exhausted || (!reply.pagination && (page.hasMore === false || page.complete))) return
  const next = reply.pagination?.next_token ?? page.nextPageToken ?? page.nextPage?.pageToken ?? page.nextCursor
  if (next && next !== '0') return { flag: directory ? '--cursor' : '--page-token', value: next }
  if (page.nextPage?.time) return { flag: '--time', value: page.nextPage.time }
  if (reply.pagination || page.hasMore || page.complete === false) throw new Error('Incomplete page')
}

export const DINGTALK_SOURCE_DECLARATION: NonNullable<SourceAdapter['declaration']> = {
  id: 'dingtalk.dws',
  platform: 'dingtalk',
  name: 'DingTalk Workspace CLI',
  version: '1.0.0',
  origin: 'builtin',
  transport: 'builtin_connector',
  configFields: [
    { key: 'profile', label: 'DingTalk profile (corpId:userId)', kind: 'text', required: true, secret: false, placeholder: 'corpId:userId' },
  ],
  itemSchema: {
    idField: 'id',
    statusField: 'status',
    refField: 'ref',
    titleField: 'title',
    bodyField: 'text',
    occurredAtField: 'occurredAt',
  },
  risk: {
    level: 'low',
    readOnly: false,
    allowedDomains: [],
    identityMode: 'owner',
    note: 'Official DingTalk CLI. Organization administrators must enable access to messages and personal events.',
  },
  trusted: true,
  localOnly: false,
  sessionProjection: {
    unit: 'per-stream',
    surface: 'builtin:conversation',
    supportsOutboundReply: true,
    supportedActions: ['send', 'reply'],
  },
}

export function createDingTalkSource(factory?: CliFactory): SourceAdapter {
  const connectorId = 'dingtalk-dws'
  const cliFor = factory ?? localCli
  const login = localLogin({
    connectorId, field: 'profile', label: 'DingTalk profile', placeholder: 'corpId:userId', selector: profile,
    hint: 'Sign in with dws auth login and select the exact corpId:userId from dws profile list. Your administrator must enable access.',
    async identify(selected) {
      const call = dws(cliFor(selected), selected)
      return identity((await call('contact', 'user', 'get-self')).data, selected)
    },
  })

  return defineSource({
    id: 'dingtalk.dws', connectorId, platform: 'dingtalk', name: 'DingTalk Workspace CLI', identity: 'owner',
    capabilities: { history: true, realtime: true, send: true, media: false },
    risk: { level: 'low', note: 'Official DingTalk CLI. Organization administrators must enable access to messages and personal events.' },
    trusted: true,
    localOnly: false,
    declaration: DINGTALK_SOURCE_DECLARATION,
    setup: login.setup,
    async connect(ctx) {
      if (!ctx.live && !factory) throw new Error('Live DingTalk access disabled')
      const binding = login.binding(ctx)
      const selected = profile.parse(binding.profile)
      const cli = cliFor(selected)
      const call = dws(cli, selected)
      async function identify() {
        let lastError: unknown
        try {
          const account = identity((await call('contact', 'user', 'get-self')).data, selected)
          if (account.id === binding.id && account.realm === binding.realm) return account
        } catch (err) {
          lastError = err
        }
        throw new Error('DingTalk account unavailable', lastError ? { cause: lastError } : undefined)
      }
      const account = await identify()
      const owner = native(account, 'participant', account.id)
      const grantVersion = sha256Hex(JSON.stringify([connectorId, selected, account.openId, binding.generation]))
      const rooms = new Map<Ref, Room>()
      const groupRoster = new Map<Ref, Set<Ref>>()
      const people = new Map<Ref, Participant>([[owner, { ref: owner, displayName: account.name, kind: 'human' }]])
      const pages = new Map<string, { scope: string, cursor: Cursor, seen: Set<string> }>()
      let revoked = false
      let startupBlocked = false
      let cardsUnavailable = false
      let mentionsUnavailable = false
      const mentions = new Set<string>()

      async function me() {
        if (revoked || (await identify()).openId !== account.openId || revoked) throw new Error('DingTalk account changed')
        return { owner, grantVersion }
      }

      function resume(scope: string, page?: string) {
        if (page === undefined) return []
        const prior = pages.get(page)
        if (!prior || prior.scope !== scope) throw new Error('Wrong page scope')
        return [prior.cursor.flag, prior.cursor.value]
      }
      function advance(scope: string, cursor: Cursor | undefined, previous?: string) {
        if (!cursor) return
        const seen = previous ? pages.get(previous)?.seen : new Set<string>()
        if (!seen || seen.has(cursor.value)) throw new Error('Repeated page')
        seen.add(cursor.value)
        const next = randomUUID()
        if (pages.size >= 512) pages.delete(pages.keys().next().value!)
        pages.set(next, { scope, cursor, seen })
        return next
      }
      function remember({ change, name }: { change: Change, name?: string | null }, targeted = false) {
        const block = change.content?.blocks[0]
        if (change.kind === 'message.created' && change.conversationKind === 'group' &&
            !change.isSelf && change.authorKind === 'human' && block?.type === 'text') {
          const key = sha256Hex(JSON.stringify([change.stream, change.id, change.author, change.occurredAt, block.spans]))
          if (targeted) {
            if (mentions.size >= 4096) {
              const oldest = mentions.values().next()
              if (!oldest.done) mentions.delete(oldest.value)
            }
            mentions.add(key)
          }
          if (mentions.has(key)) block.spans.push({ type: 'mention', ref: owner, label: '' })
        }
        if (change.conversationKind === 'group' && change.authorKind === 'human') {
          let roster = groupRoster.get(change.stream)
          if (!roster) { roster = new Set([owner]); groupRoster.set(change.stream, roster) }
          roster.add(change.author)
        }
        if (name && !change.isSelf) people.set(change.author, { ref: change.author, displayName: name, kind: change.authorKind })
        return change
      }

      async function list(args: string[]) {
        const reply = await call('chat', '+conversation-list', '--limit', '50', ...args)
        const data = directory.parse(reply.data)
        if (data.partial) throw new Error('DingTalk directory incomplete')
        const next = continuation(reply, data, true)
        const batch = new Map<Ref, Room>()
        for (const row of data.conversations) {
          const room = roomFor(row, account)
          if (!room) continue
          const ref = room.conversation.ref
          if (batch.has(ref)) throw new Error('Ambiguous DingTalk conversation')
          batch.set(ref, room)
        }
        await me()
        return { batch, next }
      }

      function register(room: Room) {
        const { ref, members, title, kind } = room.conversation
        if (kind === 'group' && members?.length) {
          groupRoster.set(ref, new Set([owner, ...members]))
        }
        const peer = kind === 'dm' ? members?.[1] : undefined
        if (peer) people.set(peer, { ref: peer, displayName: title, kind: 'human' })
        rooms.set(ref, room)
      }

      async function lookup(ref: Ref) {
        const cached = rooms.get(ref)
        if (cached) return cached
        const seen = new Set<string>()
        let args: string[] = []
        for (;;) {
          const { batch, next } = await list(args)
          const room = batch.get(ref)
          if (room) { register(room); return room }
          if (!next || seen.has(next.value)) return
          seen.add(next.value)
          args = [next.flag, next.value]
        }
      }

      async function messages(room: Room, args: string[]) {
        const [target, value] = room.target
        const reply = await call('chat', '+chat-messages', target === '--chat-id' ? '--group' : target, value,
          '--direction', 'older', '--limit', '50', ...args)
        const page = history.parse(reply.data)
        const rows = page.messages ?? page.items
        if (!rows) throw new Error('DingTalk history missing')
        return { reply, page, rows }
      }

      const reader: Omit<UserSessionConnector, 'write' | 'reconcile'> = {
        me, initialHistoryMs: 14 * 86_400_000,
        async resolve(ref) { return rooms.has(ref) ? ref : null },
        async conversation(ref) { return rooms.get(ref)?.conversation ?? null },
        async participant(ref) { return people.get(ref) ?? null },
        async status() {
          if (revoked) return { link: 'revoked' }
          if (startupBlocked) return { link: 'offline' }
          try { await me(); return { link: 'online' } } catch { return { link: 'offline' } }
        },
        async streams(page) {
          await me()
          const args = resume('directory', page)
          const result = await list(args)
          const next = advance('directory', result.next, page)
          if (!page) rooms.clear()
          for (const room of result.batch.values()) register(room)
          return { items: [...result.batch.keys()], gaps: [], next }
        },
        async probe(ref, options) {
          const room = rooms.get(ref)
          if (!room) return { live: 'none', history: 'none', actions: {} }
          let groupMembers: Ref[] | undefined
          if (options?.audience && room.conversation.kind === 'group') {
            try {
              // E5 Safety: paginate complete live roster and fail closed (omit groupMembers) on error or truncation!
              const roster = new Set<Ref>([owner])
              const seenTokens = new Set<string>()
              let pageCursor: Cursor | undefined
              let complete = false
              const MAX_PAGES = 10
              for (let pageIdx = 0; pageIdx < MAX_PAGES; pageIdx++) {
                const args = pageCursor
                  ? ['chat', '+group-members', '--chat-id', room.id, pageCursor.flag, pageCursor.value]
                  : ['chat', '+group-members', '--chat-id', room.id]
                const reply = await call(...args)
                // E5 (#5): Validate every member ID & pagination token (string or numeric!) against strict Zod schemas!
                const pageInput = Array.isArray(reply.data) ? { members: reply.data } : reply.data
                const parsedPage = groupMembersPage.safeParse(pageInput)
                if (!parsedPage.success || parsedPage.data.partial === true || parsedPage.data.complete === false) {
                  complete = false
                  break
                }
                for (const item of parsedPage.data.members) {
                  const uid = typeof item === 'string' ? item : (item.openDingTalkId ?? item.userId)!
                  roster.add(native(account, 'participant', uid))
                }
                const rawNextTok = reply.pagination?.next_token
                  ?? parsedPage.data.nextPageToken
                  ?? parsedPage.data.nextCursor
                  ?? parsedPage.data.nextPage?.pageToken
                const nextTok = rawNextTok && rawNextTok !== '0' ? rawNextTok : undefined
                const hasMore = parsedPage.data.hasMore === true
                const exhausted = reply.pagination
                  ? reply.pagination.endpoint_exhausted === true && !nextTok && !hasMore
                  : !hasMore && !nextTok
                if (exhausted) {
                  complete = true
                  break
                }
                if (!nextTok || seenTokens.has(nextTok)) {
                  complete = false
                  break
                }
                seenTokens.add(nextTok)
                pageCursor = { flag: '--page-token', value: nextTok }
              }
              if (complete && roster.size >= 2) {
                groupMembers = [...roster].sort()
                groupRoster.set(ref, new Set(groupMembers))
                rooms.set(ref, { ...room, conversation: { ...room.conversation, members: groupMembers } })
              }
            } catch { /* Fail closed: omit groupMembers whenever live roster verification fails. */ }
          }
          return { live: 'push', history: 'range', actions: {}, ...(groupMembers ? { groupMembers } : {}) }
        },
        async backfill(ref, start, end, cursor) {
          const room = rooms.get(ref)
          const from = instantSchema.parse(start), to = instantSchema.parse(end)
          if (!room || from > to) throw new Error('Invalid DingTalk conversation or range')
          const scope = JSON.stringify([ref, from, to])
          const args = resume(scope, cursor)
          await me()
          const gap = { from, to, reason: 'DingTalk history incomplete' }
          try {
            const { reply, page, rows } = await messages(room, args)
            const normalized = rows.map(row => messageFor(row, account, room))
            const crossedStart = normalized.some(item => item.change.occurredAt < from)
            const next = crossedStart ? undefined : advance(scope, continuation(reply, page, false), cursor)
            await me()
            const items = normalized.filter(({ change }) => change.occurredAt >= from && change.occurredAt <= to).map(item => remember(item))
            return { items, gaps: page.partial ? [gap] : [], next }
          } catch {
            await me()
            return { items: [], gaps: [gap] }
          }
        },
        async *watch(_cursor, signal = new AbortController().signal) {
          if (startupBlocked) throw new Error('DingTalk subscription unavailable')
          await me()
          const root = ['--profile', selected, 'event']
          const kinds = mentionsUnavailable ? ['all-direct', 'all-group'] : ['at-me', 'all-direct', 'all-group']
          const subscriptions = kinds.map(kind => [...root, '+listen-im', '--kind', kind, '-f', 'ndjson'])
          if (!cardsUnavailable) subscriptions.push([...root, 'consume', 'user_card_action_triggered', '--flatten', '-f', 'ndjson'])
          const seen = new Set<string>()
          // Give the targeted subscription priority over its copy in the group stream.
          const stream = consume(cli, 'dws', subscriptions, signal, args => {
            if (args.includes('user_card_action_triggered')) cardsUnavailable = true
            else if (args.includes('at-me')) mentionsUnavailable = true
            else startupBlocked = true
          }, args => !mentionsUnavailable && args.includes('all-group') ? 500 : 0)
          for await (const { event, subscription } of stream) {
            const parsed = await eventFor(event, account, lookup)
            if (!parsed) continue
            const row = parsed.change
            if (row.conversationKind === 'group' && row.kind === 'message.created') {
              const key = JSON.stringify([row.stream, row.id])
              if (seen.has(key)) continue
              if (seen.size >= 2048) {
                const oldest = seen.values().next()
                if (!oldest.done) seen.delete(oldest.value)
              }
              seen.add(key)
            } else if (subscription.includes('at-me')) continue
            await me()
            yield remember(parsed, subscription.includes('at-me'))
          }
        },
        async revoke() {
          revoked = true
          pages.clear()
          people.clear()
          rooms.clear()
          mentions.clear()
        },
      }

      return officeSession({ reader, active: binding.active, deliver: !ctx.writeEnabled ? undefined : async (target, text, key) => {
        const room = rooms.get(target)
        if (!room) throw new Error('DingTalk conversation unavailable')
        const reply = await call('chat', '+messages-send', '--as', 'user', ...room.target,
          '--msg-type', 'text', '--text', text, '--idempotency-key', key, '--yes')
        const result = sendResult.parse(reply.data)
        const task = result.sendReceipt?.openTaskId ?? result.result?.openTaskId
        let id = result.sendReceipt?.openMessageId ?? result.sendReceipt?.messageId ?? result.result?.openMessageId ?? result.result?.messageId
        for (const part of [result.sendReceipt, result.result]) {
          if (!part) continue
          const reportedRoom = part.openConversationId ?? part.conversationId
          const reportedId = part.openMessageId ?? part.messageId
          if ((reportedRoom && reportedRoom !== room.id) || (reportedId && reportedId !== id) ||
              (part.openTaskId && part.openTaskId !== task)) throw new Error('Conflicting DingTalk receipt')
        }
        return async () => {
          if (!id && task) {
            const response = await call('chat', '+messages-query-send-status', '--open-task-id', task)
            const data = z.object({ result: receipt }).safeParse(response.data)
            const status = data.success ? data.data.result : receipt.parse(response.data)
            const reported = status.openConversationId ?? status.conversationId
            if ((status.openTaskId && status.openTaskId !== task) || (reported && reported !== room.id)) return
            id = status.openMessageId ?? status.messageId
          }
          if (!id || id === task) return
          const { rows } = await messages(room, [])
          const matches = rows.filter(row => (row.openMessageId ?? row.messageId ?? row.msgId) === id)
          if (matches.length === 1) return messageFor(matches[0]!, account, room).change
        }
      } })
    },
  })
}
