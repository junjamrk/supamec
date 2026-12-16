import {
  type Change, type Conversation, createManualDelivery, type Link, type ManualDelivery, type ManualTarget, type Page,
  parseRef, type Participant, type Probe, type Ref, sha256Hex, type UserSessionConnector, WatchCursorExpired,
} from '../../core/sdk/index.ts'
import { type SlackApi, SlackApiError, type SlackRecord, slackRevokedCodes } from './api.ts'
import { type SlackConfig, type SlackInstallation, slackWriteScope } from './manifest.ts'
import {
  normalizeSlackEvent, normalizeSlackMessage, records, slackMessageRef, slackRef, type SlackContext, str, unescape,
} from './normalize.ts'

const day = 86_400_000
const noAccess: Probe = { live: 'none', history: 'none', actions: {} }
const slackTs = (iso: string) => (Date.parse(iso) / 1000).toFixed(6)
const nextCursor = (page: SlackRecord) => {
  const meta = page.response_metadata && typeof page.response_metadata === 'object' ? page.response_metadata as SlackRecord : {}
  return str(meta.next_cursor) || undefined
}

interface Room { kind: 'dm' | 'group', title: string, user?: string }

export interface SlackConnectorOptions {
  readonly installation: SlackInstallation
  readonly config: SlackConfig
  readonly api: SlackApi
  /** Host owner allowed to approve sends. */
  readonly owner?: string
  readonly writeEnabled: boolean
  readonly now?: () => number
}

export class SlackUserConnector implements UserSessionConnector {
  readonly archiveAccess = 'private' as const
  readonly deliveryMode = 'push' as const
  readonly watchResume = 'history' as const
  readonly initialHistoryMs = 90 * day
  readonly manualDelivery: ManualDelivery
  private readonly install: SlackInstallation
  private readonly api: SlackApi
  private readonly ctx: SlackContext
  private readonly excluded: ReadonlySet<string>
  private readonly grant: string
  private readonly now: () => number
  private readonly rooms = new Map<string, Room>()
  private readonly people = new Map<string, Participant>()
  private member?: { at: number, value: { owner: Ref, grantVersion: string } }
  private listening?: AbortController
  private revoked = false

  constructor(options: SlackConnectorOptions) {
    const { installation, config, api } = options
    this.install = installation
    this.api = api
    this.now = options.now ?? Date.now
    this.excluded = new Set(config.excludeConversations)
    this.ctx = { teamId: installation.teamId, selfId: installation.userId, name: id => this.people.get(id)?.displayName }
    this.grant = sha256Hex(JSON.stringify([installation.teamId, installation.userId, [...installation.scopes].sort(),
      sha256Hex(installation.userToken)]))
    const targets = new Map<Ref, ManualTarget>(config.sendTargets.filter(id => !this.excluded.has(id)).map(id => [
      slackRef(this.ctx, 'conversation', id),
      { id, kind: id.startsWith('D') ? 'dm' : 'group', allowSend: true, message: (ts: string) => slackMessageRef(this.ctx, id, ts) },
    ]))
    const writable = options.writeEnabled && installation.scopes.includes(slackWriteScope)
    this.manualDelivery = createManualDelivery(targets, 'manual-only:v1:' + this.grant, {
      send: async (target, text) => {
        const sent = await this.api.call('chat.postMessage', { channel: target.id, text, parse: 'none', link_names: false,
          unfurl_links: false, unfurl_media: false })
        return sent.channel === target.id ? str(sent.ts) : undefined
      },
      verify: async (target, ts, textHash) => {
        const page = await this.api.call('conversations.history', { channel: target.id, oldest: ts, latest: ts, inclusive: true, limit: 1 })
        const [message] = records(page.messages)
        const text = str(message?.text)
        return records(page.messages).length === 1 && message?.ts === ts && message.user === installation.userId &&
          !message.edited && text !== undefined && [text, unescape(text)].some(value => sha256Hex(value) === textHash)
      },
    }, options.owner, writable, () => { if (this.revoked) throw new Error('Slack access revoked') })
  }

  async me() {
    if (this.revoked) throw new Error('Slack access revoked')
    const now = this.now()
    if (this.member && now - this.member.at < 60_000) return this.member.value
    const auth = await this.api.call('auth.test')
    if (this.revoked) throw new Error('Slack access revoked')
    if (auth.team_id !== this.install.teamId || auth.user_id !== this.install.userId) {
      this.member = undefined
      throw new SlackApiError('account_mismatch')
    }
    this.member = { at: now, value: { owner: slackRef(this.ctx, 'participant', this.install.userId), grantVersion: this.grant } }
    return this.member.value
  }

  async status(): Promise<{ link: Link }> {
    if (this.revoked) return { link: 'revoked' }
    try {
      await this.me()
      return { link: 'online' }
    } catch (error) {
      const code = error instanceof SlackApiError ? error.code : ''
      return { link: slackRevokedCodes.has(code) || code === 'account_mismatch' ? 'revoked' : 'offline' }
    }
  }

  private channel(ref: Ref): string | null {
    try {
      const parts = parseRef(ref)
      return parts.platform === 'slack' && parts.tenant === this.install.teamId && parts.kind === 'conversation' &&
        /^[CDG][A-Z0-9]{2,}$/u.test(parts.nativeId) && !this.excluded.has(parts.nativeId) &&
        ref === slackRef(this.ctx, 'conversation', parts.nativeId) ? parts.nativeId : null
    } catch { return null }
  }

  private remember(channel: SlackRecord): string | undefined {
    const id = str(channel.id)
    if (!id || this.excluded.has(id)) return
    const user = str(channel.user)
    const kind = channel.is_im === true ? 'dm' : 'group'
    const title = kind === 'dm' ? (user && this.people.get(user)?.displayName) || user || id
      : channel.is_mpim === true ? str(channel.purpose && (channel.purpose as SlackRecord).value) || str(channel.name) || id
        : '#' + (str(channel.name) ?? id)
    this.rooms.set(id, { kind, title, ...(user ? { user } : {}) })
    return id
  }

  async streams(cursor?: string): Promise<Page<Ref>> {
    await this.me()
    const page = await this.api.call('users.conversations', { types: 'public_channel,private_channel,mpim,im',
      exclude_archived: true, limit: 200, ...(cursor ? { cursor } : {}) })
    const items = records(page.channels).map(c => this.remember(c)).filter((id): id is string => Boolean(id))
      .map(id => slackRef(this.ctx, 'conversation', id))
    const next = nextCursor(page)
    return { items, ...(next && next !== cursor ? { next } : {}), gaps: [] }
  }

  async resolve(alias: Ref) { return this.channel(alias) ? alias : null }

  async conversation(ref: Ref): Promise<Conversation | null> {
    const id = this.channel(ref)
    if (!id) return null
    if (!this.rooms.has(id)) {
      try {
        const info = await this.api.call('conversations.info', { channel: id })
        if (info.channel && typeof info.channel === 'object') this.remember(info.channel as SlackRecord)
      } catch { return null }
    }
    const room = this.rooms.get(id)
    if (!room) return null
    if (room.kind === 'dm' && room.user && room.title === room.user) {
      const person = await this.participant(slackRef(this.ctx, 'participant', room.user))
      if (person) room.title = person.displayName
    }
    return { ref, kind: room.kind, title: room.title }
  }

  async participant(ref: Ref): Promise<Participant | null> {
    let id: string
    try {
      const parts = parseRef(ref)
      if (parts.platform !== 'slack' || parts.tenant !== this.install.teamId || parts.kind !== 'participant') return null
      id = parts.nativeId
    } catch { return null }
    const known = this.people.get(id)
    if (known) return known
    try {
      let person: Participant
      if (id.startsWith('B')) {
        const { bot } = await this.api.call('bots.info', { bot: id }) as { bot?: SlackRecord }
        person = { ref, displayName: str(bot?.name) || id, kind: 'bot' }
      } else {
        const { user } = await this.api.call('users.info', { user: id }) as { user?: SlackRecord }
        const profile = user?.profile && typeof user.profile === 'object' ? user.profile as SlackRecord : {}
        const email = str(profile.email)
        person = { ref, displayName: str(profile.display_name) || str(profile.real_name) || str(user?.name) || id,
          kind: user?.is_bot === true ? 'bot' : 'human', ...(email ? { keys: { email } } : {}) }
      }
      this.people.set(id, person)
      return person
    } catch { return null }
  }

  async probe(ref: Ref): Promise<Probe> {
    const id = this.channel(ref)
    if (!id || this.revoked) return noAccess
    const target = this.manualDelivery.targets.includes(ref)
    return { live: 'push', history: 'range', actions: target ? { send: 'user' } : {} }
  }

  private async replies(channel: string, ts: string, oldest: string, latest: string): Promise<Change[]> {
    const rows: Change[] = []
    let cursor: string | undefined
    do {
      const page = await this.api.call('conversations.replies', { channel, ts, oldest, latest, inclusive: true, limit: 200,
        ...(cursor ? { cursor } : {}) })
      for (const reply of records(page.messages)) if (reply.ts !== ts) rows.push(...normalizeSlackMessage(reply, channel, this.ctx))
      const next = nextCursor(page)
      cursor = next && next !== cursor ? next : undefined
    } while (cursor)
    return rows
  }

  async backfill(stream: Ref, from: string, to: string, page?: string): Promise<Page<Change>> {
    const channel = this.channel(stream)
    if (!channel) throw new Error('Unknown Slack conversation')
    const member = await this.me()
    const oldest = slackTs(from), latest = slackTs(to)
    const history = await this.api.call('conversations.history', { channel, oldest, latest, inclusive: true, limit: 200,
      ...(page ? { cursor: page } : {}) })
    const items: Change[] = []
    for (const message of records(history.messages)) {
      items.push(...normalizeSlackMessage(message, channel, this.ctx))
      const ts = str(message.ts), lastReply = Number(str(message.latest_reply) ?? 0)
      if (ts && message.thread_ts === ts && Number(message.reply_count) > 0 && lastReply >= Number(oldest)) {
        items.push(...await this.replies(channel, ts, oldest, latest))
      }
    }
    const next = history.has_more === true ? nextCursor(history) : undefined
    if (history.has_more === true && (!next || next === page)) throw new Error('Slack history pagination is incomplete')
    if ((await this.me()).grantVersion !== member.grantVersion) throw new WatchCursorExpired('Slack account changed')
    items.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
    return { items, ...(next ? { next } : {}), gaps: [] }
  }

  async *watch(_cursor?: string, signal?: AbortSignal): AsyncGenerator<Change> {
    if (this.listening) throw new Error('Slack listener already owned')
    const controller = new AbortController()
    this.listening = controller
    const stop = () => controller.abort()
    signal?.addEventListener('abort', stop, { once: true })
    try {
      if (signal?.aborted) return
      const member = await this.me()
      for await (const envelope of this.api.events(controller.signal)) {
        const channel = str(envelope.event.channel)
        const foreign = (envelope.teamId && envelope.teamId !== this.install.teamId) || !channel || this.excluded.has(channel)
        for (const row of foreign ? [] : normalizeSlackEvent(envelope.event, this.ctx)) {
          if ((await this.me()).grantVersion !== member.grantVersion) throw new WatchCursorExpired('Slack account changed')
          if (controller.signal.aborted) return
          yield row
        }
        // Acknowledge only after the runner pulled past every row, i.e. committed them.
        await envelope.ack()
      }
    } finally {
      controller.abort()
      signal?.removeEventListener('abort', stop)
      this.listening = undefined
    }
  }

  async write() { return { state: 'unsupported' as const } }
  async reconcile() { return { state: 'unknown' as const } }

  async revoke() {
    this.revoked = true
    this.member = undefined
    this.listening?.abort()
    this.rooms.clear()
    this.people.clear()
  }
}
