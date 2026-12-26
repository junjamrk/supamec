import {
  type Change, type Conversation, type Link, matchesSourceMessage, type Op, opSchema, outboundKey, type Page,
  parseRef, type Participant, type Probe, type Ref, type SentRecord, sha256Hex, type UserSessionConnector, WatchCursorExpired, type WriteResult,
} from '../../core/sdk/index.ts'
import { type SlackApi, SlackApiError, slackCall, slackDeniedCodes, type SlackRecord, slackRevokedCodes } from './api.ts'
import { conversationId, type SlackConfig, type SlackInstallation, slackWriteScope } from './manifest.ts'
import {
  isRecord, normalizeSlackEvent, normalizeSlackMessage, records, slackMessageRef, slackRef, type SlackContext, str, tsPattern, unescape,
} from './normalize.ts'
import { grantedScopes } from './setup.ts'

const day = 86_400_000
/** A claimed message is posted within seconds, unless the Mac slept in between. */
const sendWindowMs = 3_600_000
const noAccess: Probe = { live: 'none', history: 'none', actions: {} }
const slackTs = (iso: string) => (Date.parse(iso) / 1000).toFixed(6)
const nextCursor = (page: SlackRecord) => isRecord(page.response_metadata) ? str(page.response_metadata.next_cursor) || undefined : undefined
const personId = /^[UW][A-Z0-9]{2,63}$/u

type Room = { kind: 'dm', user: string } | { kind: 'group', title: string, readOnly: boolean, internal: boolean }
type Member = { owner: Ref, grantVersion: string }
type Post = {
  channel: string
  thread?: string
  textHash: string
  clientId: string
  sentAt?: number
  ts?: string
}
type Delivery = { post: Post, result: Promise<WriteResult> }

function messageTime(ctx: SlackContext, channel: string, ref: Ref) {
  try {
    const ts = parseRef(ref).nativeId.slice(channel.length + 1)
    if (tsPattern.test(ts) && ref === slackMessageRef(ctx, channel, ts)) return ts
  } catch { return }
}

function matchesThread(message: SlackRecord, thread?: string) {
  return thread ? message.ts !== thread && message.thread_ts === thread
    : message.thread_ts === undefined || message.thread_ts === message.ts
}

// Slack IDs may differ by less than one millisecond. Preserve the original
// strings on the wire and compare their fixed-width decimal representations.
function timeKey(ts: string) {
  const dot = ts.indexOf('.')
  return ts.slice(0, dot).padStart(11, '0') + ts.slice(dot + 1).padEnd(9, '0')
}

export interface SlackConnectorOptions {
  readonly installation: SlackInstallation
  readonly config: SlackConfig
  readonly api: SlackApi
  readonly owner: string
  readonly writeEnabled: boolean
  readonly now: () => number
  readonly current: () => boolean
}

export class SlackUserConnector implements UserSessionConnector {
  readonly threadReplies = true
  readonly archiveAccess = 'private' as const
  readonly deliveryMode = 'push' as const
  readonly watchResume = 'history' as const
  readonly initialHistoryMs = 90 * day
  readonly #api: SlackApi
  private readonly ctx: SlackContext
  private readonly excluded: ReadonlySet<string>
  private readonly scopes: string
  private readonly grant: string
  private readonly writable: boolean
  get ownerDeliveryEnabled() { return this.writable }
  private readonly now: () => number
  private readonly current: () => boolean
  private readonly rooms = new Map<string, Room>()
  private readonly people = new Map<string, Participant>()
  readonly #deliveries = new Map<string, Delivery>()
  readonly #lastPost = new Map<string, number>()
  private member?: { at: number, value: Member }
  private listening?: AbortController
  private revoked = false

  constructor(options: SlackConnectorOptions) {
    const { installation, config, api } = options
    this.#api = api
    this.now = options.now
    this.current = options.current
    this.excluded = new Set(config.excludeConversations)
    this.ctx = { teamId: installation.teamId, selfId: installation.userId, name: id => this.people.get(id)?.displayName }
    this.scopes = [...installation.scopes].sort().join(',')
    this.writable = options.writeEnabled === true && installation.scopes.includes(slackWriteScope)
    this.grant = sha256Hex(JSON.stringify([options.owner, installation.teamId, installation.userId, this.scopes,
      sha256Hex(installation.userToken), this.writable, [...this.excluded].sort()]))
  }

  private active() {
    try { return !this.revoked && this.current() } catch { return false }
  }

  private async identity(refresh = false): Promise<Member> {
    if (!this.active()) throw new SlackApiError('token_revoked')
    const now = this.now()
    if (!refresh && this.member && now - this.member.at < 60_000) return this.member.value
    this.member = undefined
    const auth = await slackCall(this.#api, 'auth.test')
    if (!this.active()) throw new SlackApiError('token_revoked')
    if (auth.team_id !== this.ctx.teamId || auth.user_id !== this.ctx.selfId || auth.bot_id || auth.is_bot === true) {
      throw new SlackApiError('account_mismatch')
    }
    const scopes = grantedScopes(auth)
    if (!scopes || scopes.sort().join(',') !== this.scopes) {
      throw new SlackApiError('grant_changed')
    }
    this.member = { at: now, value: { owner: slackRef(this.ctx, 'participant', this.ctx.selfId), grantVersion: this.grant } }
    return this.member.value
  }

  async me() { return { ...await this.identity() } }

  async status(): Promise<{ link: Link }> {
    try {
      await this.me()
      return { link: 'online' }
    } catch (error) {
      return { link: error instanceof SlackApiError && slackRevokedCodes.has(error.code) ? 'revoked' : 'offline' }
    }
  }

  private channel(ref: Ref): string | null {
    try {
      const { nativeId } = parseRef(ref)
      return this.allowed(nativeId) && ref === slackRef(this.ctx, 'conversation', nativeId) ? nativeId : null
    } catch { return null }
  }

  private allowed(id: unknown): id is string {
    return !this.revoked && typeof id === 'string' && !this.excluded.has(id) && conversationId.safeParse(id).success
  }

  private remember(channel: SlackRecord, listed: boolean): Room | undefined {
    const id = channel.id
    if (!this.allowed(id)) return
    if (channel.is_archived === true || channel.is_member === false || channel.is_user_deleted === true ||
        (channel.context_team_id && channel.context_team_id !== this.ctx.teamId) ||
        (channel.team_id && channel.team_id !== this.ctx.teamId)) {
      this.rooms.delete(id)
      return
    }
    const previous = this.rooms.get(id)
    let room: Room
    if (channel.is_im === true) {
      const user = str(channel.user)
      if (!id.startsWith('D') || !user || !personId.test(user) ||
          (previous && (previous.kind !== 'dm' || previous.user !== user))) return
      room = { kind: 'dm', user }
    } else {
      if (id.startsWith('D') || (!listed && channel.is_member !== true && !(previous && channel.is_mpim === true))) return
      const purpose = isRecord(channel.purpose) && str(channel.purpose.value)
      const title = channel.is_mpim === true ? purpose || str(channel.name) || id : '#' + (str(channel.name) || id)
      room = {
        kind: 'group', title, readOnly: channel.is_read_only === true || channel.is_frozen === true,
        internal: channel.is_shared === false && channel.is_ext_shared === false && channel.is_pending_ext_shared === false,
      }
    }
    this.rooms.set(id, room)
    return room
  }

  private async room(id: string, refresh = false) {
    const known = this.rooms.get(id)
    if (known && !refresh) return known
    const info = await slackCall(this.#api, 'conversations.info', { channel: id })
    if (this.revoked || !isRecord(info.channel) || info.channel.id !== id) return
    return this.remember(info.channel, false)
  }

  async streams(cursor?: string): Promise<Page<Ref>> {
    await this.me()
    const page = await slackCall(this.#api, 'users.conversations', { types: 'public_channel,private_channel,mpim,im',
      exclude_archived: true, limit: 200, ...(cursor ? { cursor } : {}) })
    if (!this.active()) throw new SlackApiError('token_revoked')
    const items: Ref[] = []
    for (const channel of records(page.channels)) {
      if (typeof channel.id === 'string' && this.remember(channel, true)) items.push(slackRef(this.ctx, 'conversation', channel.id))
    }
    const next = nextCursor(page)
    if ((next && next === cursor) || (!next && page.has_more === true)) throw new Error('Slack directory pagination is incomplete')
    return { items, ...(next ? { next } : {}), gaps: [] }
  }

  async resolve(alias: Ref) { return this.channel(alias) && this.active() ? alias : null }

  async conversation(ref: Ref): Promise<Conversation | null> {
    const id = this.channel(ref)
    if (!id) return null
    try {
      const member = await this.me()
      const room = await this.room(id)
      if (!room) return null
      if (room.kind === 'group') return { ref, kind: room.kind, title: room.title }
      const peer = slackRef(this.ctx, 'participant', room.user)
      const person = await this.participant(peer)
      return this.revoked ? null : { ref, kind: room.kind, title: person?.displayName ?? room.user, members: [member.owner, peer] }
    } catch { return null }
  }

  async participant(ref: Ref, refresh = false): Promise<Participant | null> {
    try {
      const id = parseRef(ref).nativeId
      if ((!personId.test(id) && !/^B[A-Z0-9]{2,63}$/u.test(id)) || ref !== slackRef(this.ctx, 'participant', id)) return null
      await this.me()
      const known = this.people.get(id)
      if (known && !refresh) return known
      let person: Participant
      if (id.startsWith('B')) {
        const { bot } = await slackCall(this.#api, 'bots.info', { bot: id })
        if (!isRecord(bot) || bot.id !== id) return null
        person = { ref, displayName: str(bot.name) || id, kind: 'bot' }
      } else {
        const { user } = await slackCall(this.#api, 'users.info', { user: id })
        if (!isRecord(user) || user.id !== id || user.deleted === true) return null
        const profile = isRecord(user.profile) ? user.profile : {}
        const email = str(profile.email)
        person = { ref, displayName: str(profile.display_name) || str(profile.real_name) || str(user.name) || id,
          kind: user.is_bot === true || user.is_app_user === true || id === 'USLACKBOT' ? 'bot' : 'human',
          ...(email ? { keys: { email } } : {}) }
      }
      if (this.revoked) return null
      this.people.set(id, person)
      return person
    } catch { return null }
  }

  /** True only when Slack reports a full member of this workspace. Other workspaces, guests and lookup failures are outside. */
  private async insider(user: string): Promise<boolean> {
    try {
      const { user: info } = await slackCall(this.#api, 'users.info', { user })
      return isRecord(info) && info.id === user && info.team_id === this.ctx.teamId && info.is_stranger !== true &&
        info.is_restricted !== true && info.is_ultra_restricted !== true
    } catch { return false }
  }

  private async audience(channel: string): Promise<Ref[] | undefined> {
    const members = new Set<string>()
    const cursors = new Set<string>()
    let cursor: string | undefined
    try {
      do {
        const page = await slackCall(this.#api, 'conversations.members', { channel, limit: 200, ...(cursor && { cursor }) })
        if (!this.active() || !Array.isArray(page.members) || !isRecord(page.response_metadata) ||
            typeof page.response_metadata.next_cursor !== 'string') return
        for (const id of page.members) {
          if (typeof id !== 'string' || !personId.test(id)) return
          members.add(id)
        }
        cursor = nextCursor(page)
        // Stop fetching when the draft already requires manual review.
        if (cursor && (members.size >= 100 || cursors.has(cursor) || cursors.size >= 4)) return
        if (cursor) cursors.add(cursor)
      } while (cursor)
    } catch { return }
    if (!members.has(this.ctx.selfId) || members.size < 2) return
    return [...members].map(id => slackRef(this.ctx, 'participant', id))
  }

  async probe(ref: Ref, options?: { audience: boolean }): Promise<Probe> {
    const id = this.channel(ref)
    if (!id) return noAccess
    try {
      await this.me()
      const room = await this.room(id, true)
      if (!room || !this.active()) return noAccess
      const send = this.writable && await this.canSend(room)
      const groupMembers = send && options?.audience && room.kind === 'group' && room.internal
        ? await this.audience(id) : undefined
      const outside = send && options?.audience && room.kind === 'dm' && !await this.insider(room.user)
      return {
        live: 'push', history: 'range', actions: send ? { send: 'user', reply: 'user' } : {},
        ...(groupMembers && { groupMembers }), ...(outside && { outsideMembers: [slackRef(this.ctx, 'participant', room.user)] }),
      }
    } catch { return noAccess }
  }

  private async canSend(room: Room) {
    if (room.kind === 'group') return !room.readOnly
    if (room.user === this.ctx.selfId || room.user === 'USLACKBOT') return false
    const peer = await this.participant(slackRef(this.ctx, 'participant', room.user), true)
    return peer?.kind === 'human'
  }

  private attributed(rows: Change[], room: Room): Change[] {
    return rows.filter(row => room.kind === 'group' || row.authorKind === 'bot' || row.isSelf ||
      row.author === slackRef(this.ctx, 'participant', room.user))
      .map(row => ({ ...row, conversationKind: room.kind }))
  }

  private async replies(channel: string, ts: string, oldest: string, latest: string): Promise<Change[]> {
    const rows: Change[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    do {
      await this.me()
      const page = await slackCall(this.#api, 'conversations.replies', { channel, ts, oldest, latest, inclusive: true,
        limit: 200, ...(cursor ? { cursor } : {}) })
      if (!this.active()) throw new SlackApiError('token_revoked')
      for (const reply of records(page.messages)) {
        if (reply.ts !== ts && reply.thread_ts === ts && (!reply.team_id || reply.team_id === this.ctx.teamId)) {
          rows.push(...normalizeSlackMessage(reply, channel, this.ctx))
        }
      }
      cursor = nextCursor(page)
      if ((cursor && seen.has(cursor)) || (!cursor && page.has_more === true)) {
        throw new Error('Slack thread pagination is incomplete')
      }
      if (cursor) seen.add(cursor)
    } while (cursor)
    return rows
  }

  /** 房间历史不列线程里的回复。这一条在线程里时，另读它所在的线程才答得出队尾。 */
  async confirmHead(stream: Ref, row: Change, to: string, expectedOwner: Ref, grantVersion: string): Promise<boolean> {
    const channel = this.channel(stream)
    if (!channel || row.stream !== stream || row.kind !== 'message.created' || to < row.occurredAt) return false
    const member = await this.me()
    if (expectedOwner !== member.owner || grantVersion !== member.grantVersion) return false
    const { items, next, gaps } = await this.backfill(stream, row.occurredAt, to)
    if (next || gaps.length > 0 || items.some(item => item.id !== row.id)) return false
    if (!row.thread) return items.length > 0
    const thread = messageTime(this.ctx, channel, row.thread)
    if (!thread) return false
    const replies = await this.replies(channel, thread, slackTs(row.occurredAt), slackTs(to))
    return replies.length > 0 && replies.every(item => item.id === row.id)
  }

  async backfill(stream: Ref, from: string, to: string, page?: string): Promise<Page<Change>> {
    const channel = this.channel(stream)
    const start = Date.parse(from), end = Date.parse(to)
    if (!channel || !(start <= end)) throw new Error('Invalid Slack history scope')
    await this.me()
    const room = await this.room(channel)
    if (!room) throw new Error('Unknown Slack conversation')
    const oldest = slackTs(from), latest = slackTs(to)
    const history = await slackCall(this.#api, 'conversations.history', { channel, oldest, latest, inclusive: true, limit: 200,
      ...(page ? { cursor: page } : {}) })
    const items: Change[] = []
    for (const message of records(history.messages)) {
      if ((message.channel && message.channel !== channel) || (message.team_id && message.team_id !== this.ctx.teamId)) continue
      items.push(...normalizeSlackMessage(message, channel, this.ctx))
      const ts = str(message.ts), lastReply = Number(str(message.latest_reply) ?? 0)
      if (ts && message.thread_ts === ts && Number(message.reply_count) > 0 && lastReply >= Number(oldest)) {
        items.push(...await this.replies(channel, ts, oldest, latest))
      }
    }
    const next = nextCursor(history)
    if ((history.has_more === true && !next) || (next && next === page)) throw new Error('Slack history pagination is incomplete')
    if (!this.active()) throw new WatchCursorExpired('Slack account changed')
    const scoped = this.attributed(items, room).filter(row => {
      const at = Date.parse(row.occurredAt)
      return at >= start && at <= end
    })
    scoped.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
    return { items: scoped, ...(next ? { next } : {}), gaps: [] }
  }

  async *watch(_cursor?: string, signal?: AbortSignal): AsyncGenerator<Change> {
    if (this.listening) throw new Error('Slack listener already owned')
    const controller = new AbortController()
    this.listening = controller
    const stop = () => controller.abort()
    signal?.addEventListener('abort', stop, { once: true })
    try {
      if (signal?.aborted) return
      await this.me()
      for await (const envelope of this.#api.events(controller.signal)) {
        const channel = envelope.event.channel
        if (envelope.teamId === this.ctx.teamId && this.allowed(channel) &&
            (!envelope.event.team_id || envelope.event.team_id === this.ctx.teamId)) {
          await this.me()
          const room = await this.room(channel)
          if (room) {
            for (const row of this.attributed(normalizeSlackEvent(envelope.event, this.ctx), room)) {
              if (controller.signal.aborted || this.revoked) return
              yield row
            }
          }
        }
        // Resume after the runner has consumed the entire event.
        await envelope.ack()
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error instanceof SlackApiError ? error : new SlackApiError('request_failed')
    } finally {
      controller.abort()
      signal?.removeEventListener('abort', stop)
      this.listening = undefined
    }
  }

  private async readMessage(channel: string, ts: string, thread?: string) {
    const args = { channel, oldest: ts, latest: ts, inclusive: true, limit: 1 }
    const page = thread ? await slackCall(this.#api, 'conversations.replies', { ...args, ts: thread, limit: 2 })
      : await slackCall(this.#api, 'conversations.history', args)
    const rows = records(page.messages).filter(row => !thread || row.ts !== thread)
    const [row] = rows
    if (rows.length !== 1 || !row || row.ts !== ts || (row.channel && row.channel !== channel)) return
    if (!matchesThread(row, thread)) return
    return row
  }

  // Re-use the room Slack returned at each boundary. A shared room or an unverifiable roster
  // can no longer be authorized by an earlier probe, even when the message hasn't changed.
  private async sameAudience(channel: string, room: Room, expected: readonly Ref[]) {
    if (room.kind === 'dm') {
      return expected.length === 1 && expected[0] === slackRef(this.ctx, 'participant', room.user) && await this.insider(room.user)
    }
    if (!room.internal) return false
    const members = await this.audience(channel)
    return !!members && members.length === expected.length && members.every(member => expected.includes(member))
  }

  private async readingRoom(channel: string) {
    try {
      await this.identity(true)
      const room = await this.room(channel, true)
      if (this.active()) return room
    } catch { return }
  }

  // A revision's timestamp cannot locate the original or its thread in history.
  readonly readingEdits = {
    kind: 'target',
    read: async ({ owner, stream, target, thread, rev }) => {
      const channel = this.channel(stream)
      if (!channel || owner !== slackRef(this.ctx, 'participant', this.ctx.selfId)) return null
      const ts = messageTime(this.ctx, channel, target)
      const root = thread && messageTime(this.ctx, channel, thread)
      if (!ts || (thread && !root)) return null
      const room = await this.readingRoom(channel)
      if (!room) return null
      try {
        const message = await this.readMessage(channel, ts, root)
        if (!message || !this.active() || (message.channel !== undefined && message.channel !== channel) ||
          (message.team_id !== undefined && message.team_id !== this.ctx.teamId)) return null
        const current = await this.readingRoom(channel)
        if (!current || room.kind !== current.kind || (room.kind === 'dm' && current.kind === 'dm' && room.user !== current.user)) return null
        // Only a media event can borrow the event clock. Rebuild the text
        // version, author and all blocks from fresh history, never the request.
        const stamp = rev.startsWith('preview:') ? rev.split(':')[1] : undefined
        if (stamp) {
          if (!tsPattern.test(stamp) || timeKey(stamp) <= timeKey(ts)) return null
          if (message.edited !== undefined) {
            const edited = isRecord(message.edited) ? str(message.edited.ts) : undefined
            if (!edited || !tsPattern.test(edited) || timeKey(edited) <= timeKey(ts) || timeKey(edited) >= timeKey(stamp)) return null
          }
        }
        const rows = stamp
          ? normalizeSlackEvent({ channel, subtype: 'message_changed', event_ts: stamp, message }, this.ctx)
          : normalizeSlackMessage(message, channel, this.ctx)
        return this.attributed(rows, current).find(item => item.kind === 'message.edited' &&
          item.target === target && item.thread === thread && item.rev === rev) ?? null
      } catch { return null }
    },
  } satisfies UserSessionConnector['readingEdits']

  /** Only top-level reading evidence may share a history request. */
  async confirmReadingMessages(owner: Ref, rows: readonly Change[], recheck: () => Promise<void>): Promise<Set<Ref>> {
    if (rows.length < 2 || rows.some(row => row.thread || row.replyTo)) return this.confirmMessages(owner, rows)
    const stream = rows[0]?.stream
    const channel = stream && this.channel(stream)
    if (!channel || rows.length > 64 || owner !== slackRef(this.ctx, 'participant', this.ctx.selfId)) return new Set()

    const targets = new Map<string, Change>()
    for (const row of rows) {
      const ts = messageTime(this.ctx, channel, row.id)
      if (!ts || targets.has(ts) || row.kind !== 'message.created' || row.stream !== stream) return new Set()
      targets.set(ts, row)
    }
    const times = [...targets.keys()].sort((a, b) => timeKey(b).localeCompare(timeKey(a)))
    const oldest = times.at(-1)
    let latest = times[0]
    if (!oldest || !latest) return new Set()

    const visible = new Set<Ref>()
    let kind: Room['kind'] | undefined
    const seen = new Set<string>()
    const cursors = new Set<string>()
    let cursor: string | undefined
    // Each requested timestamp can cost at most one matching page and
    // one intervening page of unrelated messages. Never scan the whole gap.
    for (let index = 0; index < 2 * targets.size; index++) {
      if (index) await recheck()
      const room = await this.readingRoom(channel)
      if (!room || (kind && kind !== room.kind)) return new Set()
      kind = room.kind
      const page: SlackRecord | undefined = await slackCall(this.#api, 'conversations.history', {
        channel, oldest, latest, inclusive: true, limit: 64, ...(cursor && { cursor }),
      }).catch(() => undefined)
      if (!page || !this.active() || !Array.isArray(page.messages) || page.messages.length > 64) return new Set()
      let bottom: string | undefined
      const previous = seen.size
      for (const message of records(page.messages)) {
        const ts = str(message.ts)
        if (!ts || !tsPattern.test(ts)) continue
        if (timeKey(ts) < timeKey(oldest) || timeKey(ts) > timeKey(latest)) return new Set()
        if (!bottom || timeKey(ts) < bottom) bottom = timeKey(ts)
        const row = targets.get(ts)
        if (!row) continue
        if (seen.has(ts)) {
          visible.delete(row.id)
          continue
        }
        seen.add(ts)
        if ((message.channel !== undefined && message.channel !== channel) ||
            (message.team_id !== undefined && message.team_id !== this.ctx.teamId) ||
            message.edited !== undefined || message.subtype === 'tombstone' || !matchesThread(message)) continue
        try {
          const [current] = this.attributed(normalizeSlackMessage(message, channel, this.ctx), room)
          if (current && current.thread === row.thread && matchesSourceMessage(row, current)) visible.add(row.id)
        } catch { return new Set() }
      }

      const next = nextCursor(page)
      if (!next && page.has_more !== true) break
      if (index + 1 === 2 * targets.size || (next && cursors.has(next))) return new Set()
      if (next) cursors.add(next)
      if (next && (seen.size > previous || !bottom)) {
        cursor = next
      } else {
        // A full page between distant targets can be skipped. Start a new
        // inclusive range at the next requested ID below the last message.
        const end: string | undefined = times.find(ts => bottom && timeKey(ts) < bottom && !seen.has(ts))
        if (!end || timeKey(end) >= timeKey(latest)) return new Set()
        latest = end
        // An offset cursor belongs to its original inclusive range.
        cursors.clear()
        cursor = undefined
      }
    }
    const current = await this.readingRoom(channel)
    return current && current.kind === kind ? visible : new Set()
  }

  async confirmMessages(owner: Ref, rows: readonly Change[], automaticAudience?: readonly Ref[]): Promise<Set<Ref>> {
    const visible = new Set<Ref>()
    const stream = rows[0]?.stream
    const channel = stream && this.channel(stream)
    if (!channel || rows.length > 64 || owner !== slackRef(this.ctx, 'participant', this.ctx.selfId)) return visible
    try {
      await this.identity(true)
      const room = await this.room(channel, true)
      if (!room || (automaticAudience && !await this.sameAudience(channel, room, automaticAudience))) return visible
      for (const row of rows) {
        if (row.stream !== stream || row.kind !== 'message.created') continue
        const ts = messageTime(this.ctx, channel, row.id)
        const thread = row.thread && messageTime(this.ctx, channel, row.thread)
        if (!ts || (row.thread && !thread) || row.replyTo !== row.thread || this.revoked) continue
        const message = await this.readMessage(channel, ts, thread)
        if (!message || message.edited || message.subtype === 'tombstone' || (message.team_id && message.team_id !== this.ctx.teamId)) continue
        const [current] = this.attributed(normalizeSlackMessage(message, channel, this.ctx), room)
        if (current && current.thread === row.thread && matchesSourceMessage(row, current)) visible.add(row.id)
      }
      await this.identity(true)
      return visible
    } catch { return new Set() }
  }

  private postDelay(channel: string, now: number) {
    const last = this.#lastPost.get(channel)
    return last === undefined ? 0 : Math.max(0, last + 1000 - now)
  }

  autoSendDelayMs(target: Ref) {
    const channel = this.channel(target)
    return channel ? this.postDelay(channel, this.now()) : 0
  }

  async write(target: Ref, op: Op, key: string, grant: string, automaticAudience?: readonly Ref[], canWrite?: () => boolean): Promise<WriteResult> {
    const channel = this.channel(target)
    if (!channel || !this.writable || grant !== this.grant || !this.active() ||
        typeof key !== 'string' || !key.trim() || key.length > 512) return { state: 'denied' }
    const parsed = opSchema.safeParse(op)
    if (!parsed.success) return { state: 'denied' }
    if (parsed.data.kind !== 'send' && parsed.data.kind !== 'reply') return { state: 'unsupported' }
    let thread: string | undefined
    if (parsed.data.kind === 'reply') {
      if (!parsed.data.inThread || !parsed.data.target) return { state: 'denied' }
      thread = messageTime(this.ctx, channel, parsed.data.target)
      if (!thread) return { state: 'denied' }
    } else if ('target' in op || 'inThread' in op) return { state: 'denied' }
    const { text, mentions } = parsed.data
    if (!text.trim() || text.length > 4000 || mentions?.length ||
        /[\u0000]|<(?:@|!)[^>]*>/u.test(text)) return { state: 'denied' }

    const textHash = sha256Hex(text)
    const previous = this.#deliveries.get(key)
    if (previous) {
      if (previous.post.channel !== channel || previous.post.thread !== thread || previous.post.textHash !== textHash) return { state: 'denied' }
      return previous.result
    }
    const post: Post = { channel, thread, textHash, clientId: outboundKey(this.grant + ':' + key) }
    const result = this.#deliver(post, text, automaticAudience, canWrite)
    this.#deliveries.set(key, { post, result })
    const answer = await result
    if (answer.state === 'denied' && post.sentAt === undefined) this.#deliveries.delete(key)
    return answer
  }

  async #deliver(post: Post, text: string, automaticAudience?: readonly Ref[], canWrite?: () => boolean): Promise<WriteResult> {
    const { channel, thread } = post
    try {
      await this.identity(true)
      const room = await this.room(channel, true)
      if (!room || !await this.canSend(room)) return { state: 'denied' }
      if (thread) {
        const root = await this.readMessage(channel, thread)
        if (!root || root.subtype === 'tombstone' || (root.team_id && root.team_id !== this.ctx.teamId)) return { state: 'denied' }
      }
      if (automaticAudience && !await this.sameAudience(channel, room, automaticAudience)) return { state: 'denied' }
      const now = this.now()
      if (!this.active() || this.postDelay(channel, now) > 0 || canWrite?.() === false) return { state: 'denied' }
      this.#lastPost.set(channel, now)
      post.sentAt = now
      const sent = await slackCall(this.#api, 'chat.postMessage', {
        channel, text, ...(thread && { thread_ts: thread, reply_broadcast: false }),
        client_msg_id: post.clientId, parse: 'none', mrkdwn: false,
        link_names: false, unfurl_links: false, unfurl_media: false,
      })
      const ts = str(sent.ts)
      if (sent.channel !== channel || !ts || !tsPattern.test(ts) || !this.active()) return { state: 'unknown' }
      post.ts = ts
    } catch (error) {
      return { state: error instanceof SlackApiError && slackDeniedCodes.has(error.code) ? 'denied' : 'unknown' }
    }
    return this.#inspect(post)
  }

  /** The post after an interrupted send. Slack may leave the client id out of history, and a message the owner typed
   * always carries one, so without ours only a single unlabelled post with the exact words counts. */
  async #findPost({ channel, thread, clientId, sentAt, textHash }: Post): Promise<SlackRecord | undefined> {
    if (sentAt === undefined) return
    const unlabelled: SlackRecord[] = []
    let cursor: string | undefined
    for (let i = 0; i < 10; i++) {
      const page = await slackCall(this.#api, thread ? 'conversations.replies' : 'conversations.history', {
        channel, ...(thread && { ts: thread }), ...(cursor && { cursor }), limit: 100, inclusive: true,
        oldest: ((sentAt - 5000) / 1000).toFixed(6), latest: ((sentAt + sendWindowMs) / 1000).toFixed(6) })
      const rows = records(page.messages).filter(row => row.user === this.ctx.selfId && Number(row.ts) * 1000 >= sentAt - 5000)
      const ours = rows.filter(row => row.client_msg_id === clientId)
      if (ours.length) return ours.length === 1 ? ours[0] : undefined
      unlabelled.push(...rows.filter(row => {
        const text = str(row.text)
        return !row.client_msg_id && matchesThread(row, thread) && text !== undefined &&
          [text, unescape(text)].some(value => sha256Hex(value) === textHash)
      }))
      cursor = nextCursor(page)
      if (!cursor) return unlabelled.length === 1 ? unlabelled[0] : undefined
    }
  }

  async #inspect(post: Post, mustRead = false): Promise<WriteResult> {
    const { channel, thread, clientId, sentAt } = post
    if (sentAt === undefined || !this.active()) return { state: 'unknown' }
    const accepted = post.ts ? slackMessageRef(this.ctx, channel, post.ts) : undefined
    try {
      await this.identity(true)
      if (!await this.room(channel, true)) throw new SlackApiError('request_failed')
      const message = post.ts ? await this.readMessage(channel, post.ts, thread) : await this.#findPost(post)
      const ts = str(message?.ts), text = str(message?.text)
      if (message && ts && tsPattern.test(ts) && text !== undefined && message.user === this.ctx.selfId &&
          (!message.team || message.team === this.ctx.teamId) && (!message.team_id || message.team_id === this.ctx.teamId) &&
          (!message.channel || message.channel === channel) && (!message.type || message.type === 'message') &&
          (!message.client_msg_id || message.client_msg_id === clientId) && !message.bot_id && !message.bot_profile && !message.subtype &&
          !message.edited && matchesThread(message, thread) &&
          [text, unescape(text)].some(value => sha256Hex(value) === post.textHash)) {
        await this.identity(true)
        post.ts = ts
        const receipt = slackMessageRef(this.ctx, channel, ts)
        return { state: 'confirmed', receipt, evidence: { kind: 'read_back', reference: receipt, version: ts } }
      }
    } catch (error) {
      if (mustRead) throw error
      /* An accepted post still needs an independent matching history row. */
    }
    return accepted && this.active() ? { state: 'unknown', evidence: { kind: 'provider_accepted', reference: accepted } }
      : { state: 'unknown' }
  }

  /** The client id is derived from the stored key, so a post made before a restart can still be recognised. */
  #postOf(key: string, { target, op, at }: SentRecord): Post {
    const channel = this.channel(target)
    const thread = channel && op.kind === 'reply' && op.target ? messageTime(this.ctx, channel, op.target) : undefined
    if (!channel || !this.active() || (op.kind !== 'send' && !(op.kind === 'reply' && thread))) throw new SlackApiError('request_failed')
    return { channel, thread, textHash: sha256Hex(op.text), clientId: outboundKey(this.grant + ':' + key), sentAt: at }
  }

  async reconcile(key: string, sent?: SentRecord): Promise<WriteResult> {
    const delivery = this.#deliveries.get(key)
    if (sent) {
      const result = await delivery?.result
      return result?.state === 'denied' ? result : this.#inspect({ ...this.#postOf(key, sent), ts: delivery?.post.ts }, true)
    }
    if (!delivery || !this.active()) return { state: 'unknown' }
    const result = await delivery.result
    if (result.state === 'denied') return result
    delivery.result = this.#inspect(delivery.post)
    return delivery.result
  }

  close() { return this.revoke() }

  async revoke() {
    this.revoked = true
    this.member = undefined
    this.listening?.abort()
    this.rooms.clear()
    this.people.clear()
    this.#deliveries.clear()
    this.#lastPost.clear()
  }
}
