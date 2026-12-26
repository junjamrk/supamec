import { createHash } from 'node:crypto'
import { z } from 'zod'
import { commandFor, type Runner } from '../../adapters/commands.ts'
import { createFeishuCommands } from '../../adapters/commands.ts'
import { chatID, pageToken, profileName } from '../../adapters/lark-read-fields.ts'
import {
  type Change,
  type Conversation,
  formatRef,
  type Gap,
  gapSchema,
  instantSchema,
  type Link,
  type Op,
  type Page,
  parseRef,
  type Participant,
  type Probe,
  type Ref,
  type UserSessionConnector,
  type WriteResult,
} from '../../../../core/sdk/index.ts'
import { normalizeOfficialMessage, officialEdit, officialMessageSchema, type OfficialMessage } from './normalize.ts'
import { FeishuNdjsonEventStreamSource, parseFeishuNdjsonLine, type FeishuNdjsonStreamOptions, type FeishuWatermarkCursorStore } from './stream-source.ts'

const cliTimeoutMs = 8_000
const cliMaxBytes = 2 * 1024 * 1024
const defaultPageSize = 50
const numericChatId = z.string().regex(/^[1-9]\d*$/u)
const nonEmpty = z.string().min(1)

const statusResponseSchema = z.object({
  appId: z.string(),
  identities: z.object({
    user: z.object({
      available: z.boolean(),
      openId: z.string().optional(),
      grantedAt: z.string().optional(),
      scope: z.string().optional(),
    }),
  }),
})

const cliEnvelopeSchema = z.object({
  ok: z.literal(true),
  identity: z.literal('user'),
  data: z.unknown(),
})

const officialEnvelopeSchema = z.object({
  code: z.literal(0),
  data: z.unknown(),
})

const roomsDataSchema = z.object({
  has_more: z.boolean(),
  page_token: z.string().nullish(),
  chats: z.array(z.object({
    chat_id: chatID,
    name: z.string().nullish(),
    chat_mode: z.enum(['p2p', 'group', 'topic']),
    chat_status: z.string().optional(),
    p2p_target_type: z.string().nullish(),
    p2p_target_id: z.string().nullish(),
  })).max(defaultPageSize),
})

const historyDataSchema = z.object({
  has_more: z.boolean(),
  page_token: z.string().nullish(),
  items: z.array(officialMessageSchema).max(defaultPageSize),
})

const openIdStrict = z.string().regex(/^ou_[\w-]+$/u)
const chatMembersDataSchema = z.object({
  has_more: z.boolean(),
  page_token: z.string().nullish(),
  items: z.array(z.union([
    z.object({ member_id: openIdStrict, open_id: openIdStrict.optional() }).passthrough(),
    z.object({ member_id: openIdStrict.optional(), open_id: openIdStrict }).passthrough(),
  ])),
})

const sourceConfigSchema = z.object({
  tenant: nonEmpty,
  profile: profileName,
  appId: nonEmpty,
  openId: nonEmpty,
})

class GrantError extends Error {}

export interface FeishuCliStatus {
  appId: string
  openId: string
  grantedAt: string
  available: boolean
  scope?: string
}

export interface FeishuCliChat {
  chatId: string
  kind: 'dm' | 'group' | 'topic'
  title: string
  peerId?: string
}

export interface FeishuCliTransport {
  status(): Promise<FeishuCliStatus>
  listChats(page?: string): Promise<{ items: FeishuCliChat[], next?: string }>
  exactHistory(chatId: string, fromMs: number, toMs: number, page?: string): Promise<{ items: OfficialMessage[], next?: string, gaps?: Gap[] }>
  /** F7/E5: Optional group roster fetch so group auto-send has verified audience size. */
  listChatMembers?(chatId: string): Promise<string[]>
}

const DEFAULT_POLL_INTERVAL_MS = 60_000
const DEFAULT_INITIAL_HISTORY_MS = 14 * 24 * 60 * 60 * 1000

export interface FeishuCliSourceConfig {
  tenant: string
  profile: string
  appId: string
  openId: string
  pollIntervalMs?: number
  initialHistoryMs?: number
  confirmedAliases?: ReadonlyMap<string, string>
  writer?: Pick<UserSessionConnector, 'write' | 'reconcile'>
  enablePushStream?: boolean
  spawnFn?: FeishuNdjsonStreamOptions['spawnFn']
}

function parseJsonStrict(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error('Feishu CLI returned invalid JSON')
  }
}

function unwrapHistoryData(json: unknown): z.infer<typeof historyDataSchema> {
  const envelope = cliEnvelopeSchema.safeParse(json)
  if (envelope.success) {
    const direct = historyDataSchema.safeParse(envelope.data.data)
    if (direct.success) return direct.data
    const wrapped = officialEnvelopeSchema.safeParse(envelope.data.data)
    if (wrapped.success) return historyDataSchema.parse(wrapped.data.data)
    throw new Error('Feishu CLI returned invalid history payload')
  }
  const official = officialEnvelopeSchema.safeParse(json)
  if (official.success) return historyDataSchema.parse(official.data.data)
  throw new Error('Feishu CLI returned invalid history envelope')
}

function assertFeishuEnvelopeAgreement(value: unknown): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const rec = value as Record<string, unknown>
  if ('ok' in rec && rec.ok !== true) throw new Error('Feishu envelope reported ok !== true')
  if ('success' in rec && rec.success !== true) throw new Error('Feishu envelope reported success !== true')
  if ('code' in rec && rec.code !== 0) throw new Error(`Feishu envelope reported non-zero code: ${String(rec.code)}`)
}

function unwrapChatMembersData(json: unknown): z.infer<typeof chatMembersDataSchema> {
  // E5 (#5): Require every supplied success/code indicator on outer & inner envelopes to agree!
  assertFeishuEnvelopeAgreement(json)
  const envelope = cliEnvelopeSchema.safeParse(json)
  if (envelope.success) {
    const inner = envelope.data.data
    assertFeishuEnvelopeAgreement(inner)
    if (inner && typeof inner === 'object' && 'code' in inner) {
      const wrapped = officialEnvelopeSchema.safeParse(inner)
      if (!wrapped.success) throw new Error('Feishu group roster returned non-zero application error')
      return chatMembersDataSchema.parse(wrapped.data.data)
    }
    return chatMembersDataSchema.parse(inner)
  }
  const official = officialEnvelopeSchema.safeParse(json)
  if (official.success) {
    assertFeishuEnvelopeAgreement(official.data.data)
    return chatMembersDataSchema.parse(official.data.data)
  }
  throw new Error('Feishu group roster returned invalid or error envelope')
}

function nextPageToken(hasMore: boolean, rawToken: string | null | undefined, previous: string | undefined): string | undefined {
  if (!hasMore) return undefined
  const parsed = pageToken.safeParse(rawToken)
  if (!parsed.success || parsed.data === previous) {
    throw new Error('Feishu CLI pagination token invalid')
  }
  return parsed.data
}

export function createFeishuCliTransport(profile: string, runner?: Runner): FeishuCliTransport {
  const profileOption = `--profile=${profileName.parse(profile)}`
  const commands = createFeishuCommands()
  const exec: Runner = runner ?? ((command, args) => commands.readCommand(command, args, { timeoutMs: cliTimeoutMs, maxBytes: cliMaxBytes }))

  async function invoke(command: string, args: readonly string[]): Promise<unknown> {
    const result = await exec(command, args)
    if (result.exitCode === 124) throw new Error('Feishu CLI request timed out')
    if (result.exitCode === 125) throw new Error('Feishu CLI response exceeded size limit')
    if (result.exitCode !== 0) throw new Error('Feishu CLI request failed')
    return parseJsonStrict(result.stdout)
  }

  return {
    async status(): Promise<FeishuCliStatus> {
      const cmd = commandFor('larkStatus', { profileOption })
      const parsed = statusResponseSchema.parse(await invoke(cmd.command, cmd.args))
      const { user } = parsed.identities
      return {
        appId: parsed.appId,
        openId: user.openId ?? '',
        grantedAt: user.grantedAt ?? '',
        available: user.available,
        ...(user.scope !== undefined ? { scope: user.scope } : {}),
      }
    },

    async listChats(page?: string): Promise<{ items: FeishuCliChat[], next?: string }> {
      const chatSize = String(defaultPageSize)
      const cmd = page !== undefined
        ? commandFor('larkRoomsPage', { profileOption, chatSize, pageOption: `--page-token=${pageToken.parse(page)}` })
        : commandFor('larkRooms', { profileOption, chatSize })
      const envelope = cliEnvelopeSchema.parse(await invoke(cmd.command, cmd.args))
      const data = roomsDataSchema.parse(envelope.data)
      const items: FeishuCliChat[] = data.chats
        .filter(chat => !chat.chat_status || chat.chat_status === 'normal')
        .filter(chat => chat.chat_mode !== 'p2p' || !chat.p2p_target_type || chat.p2p_target_type === 'user')
        .map(chat => ({
          chatId: chat.chat_id,
          kind: chat.chat_mode === 'p2p' ? 'dm' : chat.chat_mode,
          title: chat.name?.trim() || chat.chat_id,
          ...(chat.chat_mode === 'p2p' && chat.p2p_target_id && /^ou_[\w-]+$/u.test(chat.p2p_target_id)
            ? { peerId: chat.p2p_target_id } : {}),
        }))
      const next = nextPageToken(data.has_more, data.page_token, page)
      return next !== undefined ? { items, next } : { items }
    },

    async exactHistory(chatId: string, fromMs: number, toMs: number, page?: string): Promise<{ items: OfficialMessage[], next?: string, gaps?: Gap[] }> {
      const validChatId = chatID.parse(chatId)
      if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs > toMs) {
        throw new RangeError('Invalid history time range')
      }
      const params = {
        container_id_type: 'chat' as const,
        container_id: validChatId,
        sort_type: 'ByCreateTimeDesc' as const,
        page_size: defaultPageSize,
        ...(page !== undefined ? { page_token: pageToken.parse(page) } : {}),
      }
      const cmd = commandFor('larkExactHistory', { profileOption, historyParams: JSON.stringify(params) })
      const data = unwrapHistoryData(await invoke(cmd.command, cmd.args))
      if (data.items.some(item => item.chat_id !== undefined && item.chat_id !== validChatId)) {
        throw new Error('Feishu CLI history contained cross-room message')
      }
      const crossedWindowStart = data.items.some(item => Number(item.create_time) < fromMs)
      const items = data.items.filter(item => {
        const created = Number(item.create_time)
        return created >= fromMs && created <= toMs
      })
      const next = crossedWindowStart ? undefined : nextPageToken(data.has_more, data.page_token, page)
      return next !== undefined ? { items, next } : { items }
    },

    async listChatMembers(chatId: string): Promise<string[]> {
      const validChatId = chatID.parse(chatId)
      const chatMembersPath = `/open-apis/im/v1/chats/${validChatId}/members`
      const members = new Set<string>()
      const seenTokens = new Set<string>()
      let pageTok: string | undefined
      const MAX_PAGES = 10
      for (let pageIdx = 0; pageIdx < MAX_PAGES; pageIdx++) {
        const cmd = pageTok
          ? commandFor('larkChatMembersPage', {
              profileOption,
              chatMembersPath,
              chatMembersParams: JSON.stringify({ page_size: 100, page_token: pageTok }),
            })
          : commandFor('larkChatMembers', { profileOption, chatMembersPath })
        const raw = await invoke(cmd.command, cmd.args)
        // E5 (#6): Validate envelope success (`code === 0` / `ok === true`) and exact member rows on EVERY page!
        const page = unwrapChatMembersData(raw)
        for (const m of page.items) {
          const id = String(m.member_id ?? m.open_id ?? '').trim()
          if (!/^ou_[\w-]+$/u.test(id)) {
            throw new Error('Feishu group roster contained unparseable member identity')
          }
          members.add(id)
        }
        if (!page.has_more) return [...members]
        const nextTok = typeof page.page_token === 'string' && page.page_token.trim()
          ? page.page_token.trim()
          : undefined
        if (!nextTok || seenTokens.has(nextTok)) {
          throw new Error('Feishu group roster pagination stalled before completion')
        }
        seenTokens.add(nextTok)
        pageTok = nextTok
      }
      throw new Error('Feishu group roster exceeded safe pagination limit (fail closed)')
    },
  }
}

export class FeishuCliSource implements UserSessionConnector {
  readonly archiveAccess = 'private' as const
  readonly deliveryMode: 'push' | 'poll'
  readonly pollIntervalMs: number
  readonly readingEdits = { kind: 'creation-time' } satisfies UserSessionConnector['readingEdits']
  readonly initialHistoryMs: number
  private config: z.infer<typeof sourceConfigSchema>
  private transport: FeishuCliTransport
  private writer?: Pick<UserSessionConnector, 'write' | 'reconcile'>
  private readonly enablePushStream: boolean
  private readonly spawnFn?: FeishuNdjsonStreamOptions['spawnFn']
  private ocToNumeric = new Map<string, string>()
  private numericToOc = new Map<string, string>()
  private directory = new Map<string, Conversation>()
  private groupRoster = new Map<string, Set<Ref>>()
  private people = new Map<Ref, Participant>()
  private link: Link = 'online'
  private revoked = false

  constructor(config: FeishuCliSourceConfig, transport: FeishuCliTransport) {
    this.config = sourceConfigSchema.parse({
      tenant: config.tenant,
      profile: config.profile,
      appId: config.appId,
      openId: config.openId,
    })
    this.pollIntervalMs = config.pollIntervalMs !== undefined && Number.isFinite(config.pollIntervalMs) && config.pollIntervalMs > 0
      ? Math.floor(config.pollIntervalMs)
      : DEFAULT_POLL_INTERVAL_MS
    this.initialHistoryMs = config.initialHistoryMs !== undefined && Number.isFinite(config.initialHistoryMs) && config.initialHistoryMs > 0
      ? Math.floor(config.initialHistoryMs)
      : DEFAULT_INITIAL_HISTORY_MS
    this.transport = transport
    this.writer = config.writer
    this.enablePushStream = Boolean(config.enablePushStream)
    this.deliveryMode = this.enablePushStream ? 'push' : 'poll'
    this.spawnFn = config.spawnFn
    if (config.confirmedAliases) {
      for (const [officialId, canonicalId] of config.confirmedAliases) {
        const validOc = chatID.parse(officialId)
        const validNumeric = numericChatId.parse(canonicalId)
        if (this.numericToOc.has(validNumeric)) {
          throw new Error(`Duplicate canonical chat alias target: ${validNumeric}`)
        }
        this.ocToNumeric.set(validOc, validNumeric)
        this.numericToOc.set(validNumeric, validOc)
      }
    }
  }

  private ref(kind: 'conversation' | 'participant', nativeId: string): Ref {
    return formatRef({ platform: 'feishu', tenant: this.config.tenant, kind, nativeId })
  }

  private parseConversationNativeId(ref: Ref): string | null {
    let parts: ReturnType<typeof parseRef>
    try {
      parts = parseRef(ref)
    } catch {
      return null
    }
    if (parts.platform !== 'feishu' || parts.tenant !== this.config.tenant || parts.kind !== 'conversation') return null
    return ref === this.ref('conversation', parts.nativeId) ? parts.nativeId : null
  }

  private toOfficialChatId(ref: Ref): string | null {
    const nativeId = this.parseConversationNativeId(ref)
    if (!nativeId) return null
    if (chatID.safeParse(nativeId).success) return nativeId
    return this.numericToOc.get(nativeId) ?? null
  }

  async me(): Promise<{ owner: Ref, grantVersion: string }> {
    if (this.revoked) throw new GrantError('Feishu CLI source revoked')
    let current: FeishuCliStatus
    try {
      current = await this.transport.status()
    } catch {
      if (!this.revoked) this.link = 'offline'
      throw new GrantError('Feishu CLI identity unavailable')
    }
    if (this.revoked) throw new GrantError('Feishu CLI source revoked')
    if (
      !current.available ||
      current.appId !== this.config.appId ||
      current.openId !== this.config.openId ||
      current.grantedAt.length === 0
    ) {
      this.link = 'offline'
      throw new GrantError('Feishu CLI identity mismatch or unavailable')
    }
    const scopes = current.scope
      ? [...new Set(current.scope.trim().split(/[\s,]+/u).filter(Boolean))].sort()
      : []
    const grantVersion = createHash('sha256')
      .update(JSON.stringify([this.config.tenant, this.config.profile, current.appId, current.openId, current.grantedAt, scopes]))
      .digest('hex')
    if (this.link === 'offline') this.link = 'online'
    return { owner: this.ref('participant', current.openId), grantVersion }
  }

  async resolve(alias: Ref): Promise<Ref | null> {
    if (this.revoked) return null
    const nativeId = this.parseConversationNativeId(alias)
    if (!nativeId) return null
    const mapped = this.ocToNumeric.get(nativeId)
    if (mapped) return this.ref('conversation', mapped)
    if (this.numericToOc.has(nativeId) || this.directory.has(nativeId)) return alias
    return null
  }

  async streams(page?: string): Promise<Page<Ref>> {
    const member = await this.me()
    const result = await this.transport.listChats(page)
    if ((await this.me()).grantVersion !== member.grantVersion) {
      throw new GrantError('Feishu CLI grant changed')
    }
    if (result.next !== undefined && result.next === page) {
      throw new Error('Feishu CLI directory pagination loop')
    }
    const items: Ref[] = []
    for (const chat of result.items) {
      const validId = chatID.parse(chat.chatId)
      const ref = this.ref('conversation', validId)
      const title = chat.title.trim() || validId
      const peer = chat.kind === 'dm' && chat.peerId ? this.ref('participant', chat.peerId) : undefined
      if (peer) this.people.set(peer, { ref: peer, displayName: title, kind: 'human' })
      this.directory.set(validId, { ref, kind: chat.kind, title, ...(peer ? { members: [member.owner, peer] } : {}) })
      items.push(ref)
    }
    this.link = 'online'
    return result.next !== undefined ? { items, next: result.next, gaps: [] } : { items, gaps: [] }
  }

  async participant(ref: Ref): Promise<Participant | null> {
    return this.people.get(ref) ?? null
  }

  async conversation(ref: Ref): Promise<Conversation | null> {
    if (this.revoked) return null
    const chatId = this.toOfficialChatId(ref)
    if (!chatId) return null
    const cached = this.directory.get(chatId)
    if (!cached) return null
    return cached.ref === ref ? cached : { ...cached, ref }
  }

  async probe(target: Ref, options?: { audience: boolean }): Promise<Probe> {
    if (this.revoked) return { live: 'none', history: 'none', actions: {} }
    const base: Probe = { live: this.deliveryMode === 'push' ? 'push' : 'none', history: 'range', actions: {} }
    if (!options?.audience) return base
    const chatId = this.toOfficialChatId(target)
    const room = chatId ? this.directory.get(chatId) : undefined
    if (!chatId || !room || room.kind === 'dm') return base
    // E5 Safety: fail closed (omit groupMembers) unless complete live roster pagination succeeds!
    if (!this.transport.listChatMembers) return base
    try {
      const member = await this.me()
      const fetched = await this.transport.listChatMembers(chatId)
      if (fetched.length === 0) return base
      const roster = new Set<Ref>([member.owner, ...fetched.map(openId => this.ref('participant', openId))])
      if (roster.size >= 2) {
        const members = [...roster].sort()
        this.groupRoster.set(chatId, new Set(members))
        this.directory.set(chatId, { ...room, members })
        return { ...base, groupMembers: members }
      }
    } catch { /* Fail closed: omit groupMembers whenever live roster verification fails or is truncated. */ }
    return base
  }

  async status(): Promise<{ link: Link }> {
    return { link: this.revoked ? 'revoked' : this.link }
  }

  async *watch(cursor?: string, signal?: AbortSignal): AsyncGenerator<Change, void, void> {
    if (this.revoked || signal?.aborted) return
    const queue: Change[] = []
    let wake: (() => void) | null = null
    let done = false
    const keepFallbackAlive = this.enablePushStream
    const stream = new FeishuNdjsonEventStreamSource({
      tenant: this.config.tenant,
      ownerOpenId: this.config.openId,
      profile: this.config.profile,
      initialCursor: cursor ?? null,
      ...(this.spawnFn ? { spawnFn: this.spawnFn } : {}),
      ...(keepFallbackAlive ? { backfillSource: this } : { backfillHandler: async () => ({ events: [] }) }),
      onEvents: (events) => {
        if (events.length === 0) return
        queue.push(...events)
        wake?.()
        wake = null
      },
      onModeChange: (mode) => {
        if (mode === 'stopped' || (!keepFallbackAlive && mode === 'fallback_polling')) {
          done = true
          wake?.()
          wake = null
        }
      },
    })
    const onAbort = () => { done = true; stream.stop(); wake?.(); wake = null }
    signal?.addEventListener('abort', onAbort, { once: true })
    stream.start()
    try {
      while (!done && !this.revoked && !signal?.aborted) {
        if (queue.length > 0) {
          yield queue.shift()!
          continue
        }
        await new Promise<void>((resolve) => { wake = resolve })
      }
      while (queue.length > 0 && !this.revoked && !signal?.aborted) yield queue.shift()!
    } finally {
      signal?.removeEventListener('abort', onAbort)
      stream.stop()
    }
  }

  async backfill(stream: Ref, from: string, to: string, page?: string): Promise<Page<Change>> {
    if (this.revoked) throw new GrantError('Feishu CLI source revoked')
    const fromIso = instantSchema.parse(from)
    const toIso = instantSchema.parse(to)
    const fromMs = Date.parse(fromIso)
    const toMs = Date.parse(toIso)
    if (fromMs > toMs) throw new RangeError('Invalid backfill range: from is after to')
    const chatId = this.toOfficialChatId(stream)
    if (!chatId) throw new Error('Unknown or unmapped Feishu stream')

    const member = await this.me()
    try {
      const response = await this.transport.exactHistory(chatId, fromMs, toMs, page)
      if (this.revoked) throw new GrantError('Feishu CLI source revoked')
      if (response.next !== undefined && response.next === page) {
        throw new Error('Feishu CLI history pagination loop')
      }
      const items: Change[] = []
      for (const row of response.items) {
        if (row.chat_id !== undefined && row.chat_id !== chatId) {
          throw new Error('Cross-room message rejected')
        }
        const change = normalizeOfficialMessage(row, {
          tenant: this.config.tenant,
          ownerOpenId: this.config.openId,
          stream,
        })
        if (change.authorKind === 'human') {
          let set = this.groupRoster.get(chatId)
          if (!set) { set = new Set(); this.groupRoster.set(chatId, set) }
          set.add(change.author)
        }
        const createdMs = Date.parse(change.occurredAt)
        const edit = officialEdit(row, change)
        if (createdMs >= fromMs && createdMs <= toMs) items.push(change, ...edit ? [edit] : [])
      }
      const gaps: Gap[] = (response.gaps ?? []).map(gap => {
        gapSchema.parse(gap)
        return { from: gap.from, to: gap.to, reason: gap.reason }
      })
      if ((await this.me()).grantVersion !== member.grantVersion) {
        throw new GrantError('Feishu CLI grant changed')
      }
      this.link = 'online'
      return response.next !== undefined ? { items, next: response.next, gaps } : { items, gaps }
    } catch (error) {
      if (this.revoked || error instanceof GrantError) throw error
      this.link = 'degraded'
      return {
        items: [],
        gaps: [{ from: fromIso, to: toIso, reason: 'feishu_cli_backfill_failed' }],
      }
    }
  }

  async write(target: Ref, op: Op, idempotencyKey: string, grant: string, audience?: readonly Ref[], canWrite?: () => boolean): Promise<WriteResult> {
    if (this.revoked) return { state: 'denied' }
    if (this.writer) return this.writer.write(target, op, idempotencyKey, grant, audience, canWrite)
    return { state: 'unsupported' }
  }

  async reconcile(idempotencyKey: string): Promise<WriteResult> {
    if (this.writer) return this.writer.reconcile(idempotencyKey)
    return { state: 'unknown' }
  }

  async revoke(): Promise<void> {
    this.revoked = true
    this.link = 'revoked'
    this.directory.clear()
    this.groupRoster.clear()
    this.people.clear()
  }
}

export interface BuildFeishuRuntimeConnectorsOptions {
  tenant: string
  profile?: string
  appId?: string
  openId?: string
  enabled?: boolean
  confirmedAliases?: ReadonlyMap<string, string>
  runner?: Runner
  transport?: FeishuCliTransport
  writer?: Pick<UserSessionConnector, 'write' | 'reconcile'>
  enablePushStream?: boolean
  spawnFn?: FeishuNdjsonStreamOptions['spawnFn']
}

function createLazyFeishuCliConnector(
  options: Omit<BuildFeishuRuntimeConnectorsOptions, 'enabled'> & { profile: string },
  transport: FeishuCliTransport,
): UserSessionConnector {
  let inner: FeishuCliSource | undefined
  let revoked = false
  let link: Link = 'offline'

  async function ensureSource(): Promise<FeishuCliSource> {
    if (revoked) throw new GrantError('Feishu CLI source revoked')
    if (inner) return inner
    let st: FeishuCliStatus
    try {
      st = await transport.status()
    } catch {
      link = 'offline'
      throw new GrantError('Feishu CLI identity unavailable')
    }
    if (revoked) throw new GrantError('Feishu CLI source revoked')
    if (!st.available || !st.appId || !st.openId || !st.grantedAt) {
      link = 'offline'
      throw new GrantError('Feishu CLI identity not authenticated')
    }
    inner = new FeishuCliSource({
      tenant: options.tenant,
      profile: options.profile,
      appId: st.appId,
      openId: st.openId,
      ...(options.confirmedAliases ? { confirmedAliases: options.confirmedAliases } : {}),
      ...(options.writer ? { writer: options.writer } : {}),
      ...(options.enablePushStream !== undefined ? { enablePushStream: options.enablePushStream } : {}),
      ...(options.spawnFn ? { spawnFn: options.spawnFn } : {}),
    }, transport)
    link = 'online'
    return inner
  }

  return {
    archiveAccess: 'private',
    deliveryMode: options.enablePushStream ? 'push' : 'poll',
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    initialHistoryMs: DEFAULT_INITIAL_HISTORY_MS,
    readingEdits: { kind: 'creation-time' },
    async me() {
      const src = await ensureSource()
      return src.me()
    },
    async resolve(alias: Ref) {
      if (revoked || !inner) return null
      return inner.resolve(alias)
    },
    async streams(page, allHistory) {
      const src: UserSessionConnector = await ensureSource()
      return src.streams(page, allHistory)
    },
    async conversation(ref: Ref) {
      if (revoked || !inner) return null
      return inner.conversation(ref)
    },
    async probe(target: Ref) {
      if (revoked) return { live: 'none', history: 'none', actions: {} }
      if (!inner) return { live: options.enablePushStream ? 'push' : 'none', history: 'range', actions: {} }
      return inner.probe(target)
    },
    async status() {
      if (revoked) return { link: 'revoked' }
      if (!inner) {
        try {
          await ensureSource()
        } catch {
          return { link: 'offline' }
        }
      }
      return inner ? inner.status() : { link }
    },
    async *watch(cursor?: string, signal?: AbortSignal) {
      if (revoked || signal?.aborted) return
      const src = await ensureSource().catch(() => null)
      if (!src) return
      yield* src.watch(cursor, signal)
    },
    async backfill(stream: Ref, from: string, to: string, page?: string) {
      const src = await ensureSource()
      return src.backfill(stream, from, to, page)
    },
    async write(target: Ref, op: Op, idempotencyKey: string, grant: string, audience?: readonly Ref[], canWrite?: () => boolean): Promise<WriteResult> {
      if (revoked) return { state: 'denied' }
      if (inner) return inner.write(target, op, idempotencyKey, grant, audience, canWrite)
      if (options.writer) return options.writer.write(target, op, idempotencyKey, grant, audience, canWrite)
      return { state: 'unsupported' }
    },
    async reconcile(idempotencyKey: string): Promise<WriteResult> {
      if (inner) return inner.reconcile(idempotencyKey)
      if (options.writer) return options.writer.reconcile(idempotencyKey)
      return { state: 'unknown' }
    },
    async revoke() {
      revoked = true
      link = 'revoked'
      if (inner) await inner.revoke()
    },
  }
}

/**
 * Assembles the runtime Feishu CLI connector map for `core/main.ts`.
 * Hydrates identity lazily when `appId`/`openId` are omitted and degrades fail-closed to `offline` when unauthenticated.
 */
export function buildFeishuRuntimeConnectors(
  options: BuildFeishuRuntimeConnectorsOptions,
): Record<string, UserSessionConnector> {
  if (options.enabled === false) return {}
  const profile = options.profile?.trim() || 'default'
  const transport = options.transport ?? createFeishuCliTransport(profile, options.runner)
  const connector: UserSessionConnector = options.appId && options.openId
    ? new FeishuCliSource({
        tenant: options.tenant,
        profile,
        appId: options.appId,
        openId: options.openId,
        ...(options.confirmedAliases ? { confirmedAliases: options.confirmedAliases } : {}),
        ...(options.writer ? { writer: options.writer } : {}),
        ...(options.enablePushStream !== undefined ? { enablePushStream: options.enablePushStream } : {}),
        ...(options.spawnFn ? { spawnFn: options.spawnFn } : {}),
      }, transport)
    : createLazyFeishuCliConnector({ ...options, profile }, transport)

  return { 'feishu-cli': connector }
}

export {
  FeishuNdjsonEventStreamSource,
  parseFeishuNdjsonLine,
  type FeishuNdjsonStreamOptions,
  type FeishuWatermarkCursorStore,
}
