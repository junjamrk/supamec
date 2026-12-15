import {
  type Change,
  formatRef,
  NdjsonEventStreamSource,
  type NdjsonSpawnLike,
  type Ref,
  type StreamDeliveryMode,
  type UserSessionConnector,
} from '../../../../core/sdk/index.ts'
import { feishuConversationKind } from '../feishu/normalize.ts'
import { normalizeOfficialMessage, officialMessageSchema } from './normalize.ts'

export interface FeishuWatermarkCursorStore {
  readCursor(streamKey: string): string | null
  writeCursor(streamKey: string, cursorValue: string): void
}

export interface FeishuNdjsonStreamOptions {
  tenant: string
  ownerOpenId?: string
  profile?: string
  eventKey?: string
  command?: string
  args?: readonly string[]
  readyMarker?: string | RegExp
  readyTimeoutMs?: number
  heartbeatTimeoutMs?: number
  fallbackTransitionMs?: number
  pollBaseDelayMs?: number
  pollMaxDelayMs?: number
  initialCursor?: string | null
  cursorStore?: FeishuWatermarkCursorStore
  backfillSource?: Pick<UserSessionConnector, 'streams' | 'backfill'>
  backfillHandler?: (cursorValue: string | null) => Promise<{ events: readonly Change[]; nextCursor?: string | null }>
  spawnFn?: (command: string, args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => NdjsonSpawnLike
  onEvents?: (events: readonly Change[], mode: 'stream' | 'fallback_polling' | 'local_trigger') => void | Promise<void>
  onModeChange?: (mode: StreamDeliveryMode, reason: string) => void
  nowMs?: () => number
}

function parseContentText(rawContent: unknown): string {
  if (typeof rawContent !== 'string') return JSON.stringify(rawContent ?? '')
  try {
    const parsed = JSON.parse(rawContent) as Record<string, unknown>
    if (typeof parsed.text === 'string') return parsed.text
    if (typeof parsed.title === 'string') return parsed.title
  } catch {
    // Plain text fallback
  }
  return rawContent
}

export function parseFeishuNdjsonLine(
  line: string,
  tenant: string,
  nowMs: () => number = () => Date.now(),
  ownerOpenId = '',
): { event: Change; cursorValue?: string } | null {
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null

  // Direct Change shape
  if (typeof obj.id === 'string' && typeof obj.stream === 'string' && typeof obj.occurredAt === 'string') {
    const change = obj as unknown as Change
    return {
      event: change,
      cursorValue: typeof obj.cursor === 'string' ? obj.cursor : change.occurredAt,
    }
  }

  // Feishu lark-cli event consume NDJSON envelope
  const header = (obj.header && typeof obj.header === 'object' ? obj.header : {}) as Record<string, unknown>
  const body = (obj.event && typeof obj.event === 'object' ? obj.event : obj) as Record<string, unknown>
  const msg = (body.message && typeof body.message === 'object' ? body.message : null) as Record<string, unknown> | null
  if (msg) {
    const chatId = typeof msg.chat_id === 'string' ? msg.chat_id : String(body.chat_id ?? '')
    const msgId = typeof msg.message_id === 'string' ? msg.message_id : String(header.event_id ?? `evt_${nowMs()}`)
    if (!chatId) return null
    const senderObj = (body.sender && typeof body.sender === 'object' ? body.sender : {}) as Record<string, unknown>
    const senderIdObj = (senderObj.sender_id && typeof senderObj.sender_id === 'object' ? senderObj.sender_id : {}) as Record<string, unknown>
    const senderId = typeof senderIdObj.open_id === 'string' ? senderIdObj.open_id : 'unknown'
    const rawCreate = Number(msg.create_time ?? header.create_time ?? nowMs())
    const createMs = Number.isFinite(rawCreate) && rawCreate < 1e12 ? rawCreate * 1000 : (Number.isFinite(rawCreate) ? rawCreate : nowMs())
    const parsedOfficial = officialMessageSchema.safeParse({
      message_id: msgId,
      msg_type: typeof msg.message_type === 'string' ? msg.message_type : 'text',
      create_time: String(Math.floor(createMs)),
      sender: { id: senderId, sender_type: typeof senderObj.sender_type === 'string' ? senderObj.sender_type : 'user' },
      body: { content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? { text: '' }) },
      ...(typeof msg.root_id === 'string' ? { root_id: msg.root_id } : {}),
      ...(typeof msg.parent_id === 'string' ? { parent_id: msg.parent_id } : {}),
    })
    if (!parsedOfficial.success) return null
    const official = parsedOfficial.data
    const streamRef = formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: chatId })
    const event = normalizeOfficialMessage(official, {
      tenant,
      stream: streamRef,
      ownerOpenId,
    })
    const cursorValue = String(obj.cursor_value ?? header.cursor_value ?? event.occurredAt)
    const conversationKind = feishuConversationKind(msg.chat_type)
    return { event: { ...event, ...(conversationKind ? {conversationKind} : {}), cursor: cursorValue }, cursorValue }
  }

  // Generic webhook / local git payload inside NDJSON stream ONLY when explicit event metadata is present
  const hasExplicitEvent =
    (typeof header.event_id === 'string' && typeof header.event_type === 'string') ||
    (typeof obj.event_id === 'string' && typeof obj.type === 'string') ||
    (typeof obj.stream === 'string' && typeof obj.text === 'string')
  if (!hasExplicitEvent) return null
  const eventId = typeof header.event_id === 'string' ? header.event_id : (typeof obj.event_id === 'string' ? obj.event_id : `evt_${nowMs()}`)
  const eventType = typeof header.event_type === 'string' ? header.event_type : String(obj.type ?? 'webhook.event')
  const streamKey = typeof obj.stream === 'string' ? obj.stream : `webhook:${eventType}`
  const text = parseContentText(obj.text ?? obj.summary ?? obj.payload ?? eventType)
  const occurredAt = typeof obj.occurredAt === 'string' ? obj.occurredAt : new Date(nowMs()).toISOString()
  const change: Change = {
    id: formatRef({ platform: 'feishu', tenant, kind: 'message', nativeId: eventId }),
    stream: (streamKey.includes(':') ? streamKey : formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: streamKey })) as Ref,
    author: formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: String(obj.senderId ?? 'system') }),
    isSelf: false,
    authorKind: 'bot',
    occurredAt,
    kind: 'message.created',
    content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] },
    cursor: String(obj.cursor_value ?? occurredAt),
  }
  return { event: change, cursorValue: change.cursor }
}

export class FeishuNdjsonEventStreamSource {
  private readonly opts: FeishuNdjsonStreamOptions
  private readonly inner: NdjsonEventStreamSource<Change>
  private readonly tenant: string
  private readonly cursorKey: string
  private readonly cursorStore?: FeishuWatermarkCursorStore
  private readonly nowMs: () => number
  private readonly listeners = new Set<(events: readonly Change[], mode: 'stream' | 'fallback_polling' | 'local_trigger') => void>()
  readonly modeTransitions: Array<{ mode: StreamDeliveryMode; reason: string; atMs: number }> = []

  constructor(opts: FeishuNdjsonStreamOptions) {
    this.opts = opts
    this.tenant = opts.tenant
    this.cursorStore = opts.cursorStore
    this.nowMs = opts.nowMs ?? (() => Date.now())
    const profile = opts.profile?.trim()
    const eventKey = opts.eventKey?.trim() || 'im.message.receive_v1'
    this.cursorKey = `feishu_ndjson:${opts.tenant}:${eventKey}`
    const initialCursor = opts.initialCursor ?? opts.cursorStore?.readCursor(this.cursorKey) ?? null
    const command = opts.command ?? 'lark-cli'
    const args = opts.args ?? ['event', 'consume', eventKey, ...(profile ? ['--profile', profile] : [])]

    this.inner = new NdjsonEventStreamSource<Change>({
      command,
      args,
      readyMarker: opts.readyMarker ?? /ready|subscribed|listening/i,
      readyTimeoutMs: opts.readyTimeoutMs ?? 350,
      heartbeatTimeoutMs: opts.heartbeatTimeoutMs ?? 30_000,
      fallbackTransitionMs: Math.min(500, opts.fallbackTransitionMs ?? 200),
      pollBaseDelayMs: opts.pollBaseDelayMs ?? 5_000,
      pollMaxDelayMs: opts.pollMaxDelayMs ?? 60_000,
      initialCursor,
      ...(opts.spawnFn ? { spawnFn: opts.spawnFn } : {}),
      parseLine: (line) => parseFeishuNdjsonLine(line, this.tenant, this.nowMs, opts.ownerOpenId ?? ''),
      onEvents: async (events, mode) => {
        const latestCursor = events.at(-1)?.cursor ?? events.at(-1)?.occurredAt
        if (latestCursor) this.cursorStore?.writeCursor(this.cursorKey, latestCursor)
        await this.opts.onEvents?.(events, mode)
        for (const l of this.listeners) l(events, mode)
      },
      backfillFromWatermark: (cursor) => this.runWatermarkBackfill(cursor),
      onModeChange: (mode, reason) => {
        this.modeTransitions.push({ mode, reason, atMs: this.nowMs() })
        this.opts.onModeChange?.(mode, reason)
      },
    })
  }

  private async runWatermarkBackfill(cursorValue: string | null): Promise<{ events: readonly Change[]; nextCursor?: string | null }> {
    if (this.opts.backfillHandler) {
      const res = await this.opts.backfillHandler(cursorValue)
      if (res.nextCursor) this.cursorStore?.writeCursor(this.cursorKey, res.nextCursor)
      return res
    }
    const src = this.opts.backfillSource
    if (!src) return { events: [], nextCursor: cursorValue }
    const untilIso = new Date(this.nowMs()).toISOString()
    const fromMs = cursorValue && Number.isFinite(Date.parse(cursorValue))
      ? Date.parse(cursorValue)
      : Math.max(0, this.nowMs() - 60_000)
    const fromIso = new Date(fromMs).toISOString()
    const streamsPage = await src.streams()
    const events: Change[] = []
    for (const streamRef of streamsPage.items) {
      const page = await src.backfill(streamRef, fromIso, untilIso)
      events.push(...page.items)
    }
    const nextCursor = events.at(-1)?.cursor ?? events.at(-1)?.occurredAt ?? untilIso
    this.cursorStore?.writeCursor(this.cursorKey, nextCursor)
    return { events, nextCursor }
  }

  start(): void { this.inner.start() }
  stop(): void { this.inner.stop() }
  getMode(): StreamDeliveryMode { return this.inner.getMode() }
  getCursorValue(): string | null { return this.inner.getCursorValue() }
  isReady(): boolean { return this.inner.isReady() }

  async triggerLocalWebhook(payload: { eventId?: string; stream?: string; text: string; senderId?: string; cursorValue?: string }): Promise<void> {
    const now = this.nowMs()
    const occurredAt = new Date(now).toISOString()
    const eventId = payload.eventId ?? `webhook_${now}`
    const change: Change = {
      id: formatRef({ platform: 'feishu', tenant: this.tenant, kind: 'message', nativeId: eventId }),
      stream: (payload.stream?.includes(':')
        ? payload.stream
        : formatRef({ platform: 'feishu', tenant: this.tenant, kind: 'conversation', nativeId: payload.stream ?? 'webhook' })) as Ref,
      author: formatRef({ platform: 'feishu', tenant: this.tenant, kind: 'participant', nativeId: payload.senderId ?? 'webhook' }),
      isSelf: false,
      authorKind: 'bot',
      occurredAt,
      kind: 'message.created',
      content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: payload.text }] }] },
      cursor: payload.cursorValue ?? occurredAt,
    }
    await this.inner.triggerLocalSignal(change, change.cursor)
  }

  subscribe(fn: (events: readonly Change[], mode: 'stream' | 'fallback_polling' | 'local_trigger') => void): () => void {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }
}
