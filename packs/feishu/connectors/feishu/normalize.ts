import { type Block, type Change, formatRef, type Ref, type SourceHooks } from '../../../../core/sdk/index.ts'
import { normalizeFeishuCard, safeFeishuUrl } from './card.ts'

type Row = Record<string, unknown>
type Span = Extract<Block, { type: 'text' }>['spans'][number]
export interface FeishuContext { tenant: string, ownerId: string, botIds?: ReadonlySet<string> }

export function feishuConversationKind(value: unknown): Change['conversationKind'] {
  switch (typeof value === 'string' ? value.toLowerCase() : value) {
    case 1: case '1': case 'p2p': case 'dm': return 'dm'
    case 2: case '2': case 'group': return 'group'
    case 'topic': return 'topic'
    case 'agent': return 'agent'
  }
}

function record(value: unknown): Row {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Row
  return {}
}

export function feishuId(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value
  if (typeof value === 'bigint' || (typeof value === 'number' && Number.isSafeInteger(value))) return String(value)
}

export function feishuRef(ctx: FeishuContext, kind: 'conversation' | 'participant' | 'message' | 'entity', nativeId: string): Ref {
  return formatRef({ platform: 'feishu', tenant: ctx.tenant, kind, nativeId })
}

function text(value: unknown): string { return typeof value === 'string' ? value : '' }
function arr(value: unknown): unknown[] { return Array.isArray(value) ? value : [] }
function textBlock(value: string): Block { return { type: 'text', spans: [{ type: 'text', text: value }] } }
function displayText(value: unknown): string {
  const s = text(value)
  // Opaque structured payloads are archival data. Preserve ordinary prose such as "[OK]".
  if (/^\s*(?:\{|\[\s*(?:\{|\[|"))/u.test(s)) return ''
  return /^\s*\[卡片\]/u.test(s) ? s.split('{', 1)[0]!.trimEnd() : s
}

function payload(value: unknown): Row {
  if (typeof value !== 'string') return record(value)
  try { return record(JSON.parse(value)) } catch { return {} }
}

// Single original message identity supplied by the transport, including pre-v22 archive rows.
export function forwardedMessage(input:unknown,tenant:string):Ref|undefined {
  const row=record(input)
  if(text(row.msg_type_name).toUpperCase()!=='MERGE_FORWARD' || row.is_recalled)return
  const structured=payload(row.content_data),data=Object.keys(structured).length?structured:payload(row.content)
  const messages=arr(data.messages)
  if(messages.length!==1 || (data.count!=null && String(data.count)!=='1'))return
  const id=feishuId(record(messages[0]).msg_id)
  if(id && id!==feishuId(row.msg_id))return formatRef({platform:'feishu',tenant,kind:'message',nativeId:id})
}

function postBlocks(data: Row, ctx: FeishuContext, message: Ref): Block[] {
  const localized = record(data.zh_cn ?? data.en_us ?? data)
  const blocks: Block[] = []
  if (displayText(localized.title)) blocks.push(textBlock(text(localized.title)))
  for (const paragraph of arr(localized.content)) {
    let spans: Span[] = []
    const flush = () => { if (spans.length) blocks.push({ type: 'text', spans }); spans = [] }
    for (const value of arr(paragraph)) {
      const n = record(value)
      const label = displayText(n.text)
      if (n.tag === 'text') spans.push({ type: 'text', text: label })
      else if (n.tag === 'a') {
        const url = safeFeishuUrl(n.href)
        if (url) spans.push({ type: 'link', label: label || url, url })
        else if (label) spans.push({ type: 'text', text: label })
      } else if (n.tag === 'at') {
        const id = feishuId(n.user_id)
        const name = displayText(n.user_name) || label || '@'
        spans.push(id ? { type: 'mention', ref: feishuRef(ctx, 'participant', id), label: name } : { type: 'text', text: name })
      } else {
        flush()
        const key = feishuId(n.tag === 'img' ? n.image_key ?? n.img_key : n.file_key)
        const ref = key ? feishuRef(ctx, 'entity', key) : message
        if (n.tag === 'img') blocks.push({ type: 'image', ref })
        else if (n.tag === 'media' || n.tag === 'file') blocks.push({ type: 'file', ref, name: displayText(n.file_name) || label })
        else blocks.push({ type: 'system', text: label })
      }
    }
    flush()
  }
  return blocks
}

function linkSpans(value: string): Span[] {
  const spans: Span[] = []
  let offset = 0
  for (const match of value.matchAll(/(?:https?|lark):\/\/[^\s<>"'，。！？）]+/giu)) {
    const url = safeFeishuUrl(match[0])
    if (!url) continue
    if (match.index > offset) spans.push({ type: 'text', text: value.slice(offset, match.index) })
    spans.push({ type: 'link', label: url, url })
    offset = match.index + match[0].length
  }
  if (offset < value.length) spans.push({ type: 'text', text: value.slice(offset) })
  return spans
}

function textWithMentions(body: string, mentions: unknown, ctx: FeishuContext): Block {
  const entries = new Map<string, Span>()
  for (const value of arr(mentions)) {
    const m = record(value), id = feishuId(record(m.id).open_id ?? m.user_id)
    const key = text(m.key)
    if (key && id) entries.set(key, { type: 'mention', label: text(m.name) || key, ref: feishuRef(ctx, 'participant', id) })
  }
  if (!entries.size) return { type: 'text', spans: linkSpans(body) }
  const spans: Span[] = []
  let cursor = 0
  // The SDK supplies literal mention keys. Prefer the longest at the same offset.
  const keys = [...entries.keys()].sort((a, b) => b.length - a.length)
  while (cursor < body.length) {
    let at = -1, match = ''
    for (const key of keys) {
      const index = body.indexOf(key, cursor)
      if (index >= 0 && (at < 0 || index < at)) { at = index; match = key }
    }
    if (at < 0) { spans.push(...linkSpans(body.slice(cursor))); break }
    if (at > cursor) spans.push(...linkSpans(body.slice(cursor, at)))
    spans.push(entries.get(match)!)
    cursor = at + match.length
  }
  return { type: 'text', spans }
}

function calendarCardBlock(data: Row, summary: string): Block {
  const calRaw = typeof data.calendar === 'string' ? payload(data.calendar) : record(data.calendar)
  const titleObj = record(calRaw.title)
  const titleElems = record(titleObj.elements)
  const titleProp = record(record(titleElems.title).property)
  const title = displayText(titleProp.content) || displayText(data.title) || summary.replace(/^\[日历\]\s*/u, '').split('{', 1)[0]!.trim() || '日程通知'
  const contents = record(calRaw.contents)
  const elems = record(contents.elements)
  const body: Block[] = []
  const seen = new Set<string>()
  for (const val of Object.values(elems)) {
    const content = displayText(record(record(val).property).content).trim()
    if (content && content !== title && !seen.has(content)) {
      seen.add(content)
      body.push(textBlock(content))
    }
  }
  return { type: 'card', title, fields: [], links: [], body: body.slice(0, 12) }
}

function contentBlocks(row: Row, kind: string, ctx: FeishuContext, message: Ref): Block[] {
  const structured = payload(row.content_data)
  const data = Object.keys(structured).length ? structured : payload(row.content)
  const summary = displayText(row.content)
  switch (kind) {
    case 'CARD':
      return [normalizeFeishuCard({ content_data: row.content_data, content: text(row.content) }, { platform: 'feishu', tenant: ctx.tenant })]
    case 'TEXT': return [textWithMentions(displayText(data.text) || summary, data.mentions ?? row.mentions, ctx)]
    case 'POST': {
      const blocks = postBlocks(record(data.post ?? data), ctx, message)
      return blocks.length ? blocks : [{ type: 'system', text: summary || '[富文本]' }]
    }
    case 'SYSTEM': return [{ type: 'system', text: summary || '系统消息' }]
    case 'STICKER': return [{ type: 'image', ref: message, alt: '[表情]' }]
    case 'FILE': case 'IMAGE': {
      const key = feishuId(kind === 'FILE' ? data.file_key : data.image_key ?? data.img_key)
      // The SDK also accepts the source message ID for attachment resolution.
      const ref = key ? feishuRef(ctx, 'entity', key) : message
      return [kind === 'FILE' ? { type: 'file', ref, name: displayText(data.file_name) || '文件' } : { type: 'image', ref }]
    }
    case 'MERGE_FORWARD': {
      const children = arr(data.messages)
      const blocks: Block[] = []
      for (const child of children) {
        const m = record(child), id = feishuId(m.msg_id)
        if (id) blocks.push({ type: 'quote', ref: feishuRef(ctx, 'message', id), text: displayText(m.content) })
      }
      const count = feishuId(data.count) ?? (children.length ? String(children.length) : '')
      return blocks.length ? blocks : [{ type: 'system', text: count ? '[合并转发 ' + count + ' 条]' : '[合并转发]' }]
    }
    case 'CALENDAR': case 'GENERAL_CALENDAR':
      return [calendarCardBlock(data, summary)]
    case 'SHARE_CALENDAR_EVENT': {
      const fields = []
      if (displayText(data.start_time)) fields.push({ label: '时间', value: text(data.start_time) })
      if (displayText(data.location)) fields.push({ label: '地点', value: text(data.location) })
      return [{ type: 'card', title: displayText(data.title) || '日程', fields, links: [], body: [] }]
    }
    default: return [{ type: 'system', text: summary || '暂未识别的消息类型' }]
  }
}

/** Full larkx history / mirror row. create_time is seconds, never the replay or wall clock. */
export function normalizeFeishuRow(input: unknown, ctx: FeishuContext): Change {
  const row = record(input)
  const chat = feishuId(row.chat_id), msg = feishuId(row.msg_id)
  const type = text(row.msg_type_name).toUpperCase()
  const sender = type === 'SYSTEM' ? 'system' : feishuId(row.sender_id ?? row.from_id)
  const seconds = feishuId(row.create_time)
  const millis = seconds && /^\d+$/u.test(seconds) ? Number(seconds) * 1000 : NaN
  if (!chat || !msg || !sender || !type || !Number.isFinite(new Date(millis).getTime())) {
    throw new Error('Incomplete Feishu row: require chat_id, msg_id, sender, type and create_time in seconds')
  }
  if (['READ', 'REACTION', 'REACTION_ADDED', 'READ_UPDATED'].includes(type)) {
    throw new Error('Unsupported Feishu control event: verified transport shape required')
  }
  const recalled = row.is_recalled === true || row.is_recalled === 1 || type === 'RECALL' ||
    (type === 'SYSTEM' && ['消息已撤回', '[消息已撤回]'].includes(text(row.content).trim()))
  const id = feishuRef(ctx, 'message', recalled ? msg + '#recalled' : msg)
  const thread = feishuId(row.root_id)
  const parent = feishuId(row.parent_id)
  const blocks: Block[] = recalled ? [{ type: 'system', text: '消息已撤回' }] : contentBlocks(row, type, ctx, id)
  if (!recalled && parent && parent !== '0' && parent !== msg) {
    blocks.unshift({ type: 'quote', ref: feishuRef(ctx, 'message', parent), text: displayText(row.parent_content) })
  }
  const forwardedFrom=!recalled && forwardedMessage(row,ctx.tenant)
  const isSelf = sender === ctx.ownerId
  const botIdMatch = type === 'CARD' && typeof row.content_data === 'string'
    ? /"botId"\s*:\s*"?(\d+)"?/u.exec(row.content_data)
    : null
  // Only mark CARD as bot-authored when botId is absent-neutral? No: match sender so human-forwarded bot cards stay human!
  const hasBotCardMeta = Boolean(botIdMatch?.[1] && botIdMatch[1] === sender)
  const isBot = !isSelf && (type === 'SYSTEM' || type === 'CALENDAR' || type === 'GENERAL_CALENDAR' || hasBotCardMeta ||
    row.sender_type === 'bot' || ctx.botIds?.has(sender) ||
    /(?:机器人|Bot|助手)$/iu.test(text(row.sender_name)))
  return { id, stream: feishuRef(ctx, 'conversation', chat), author: feishuRef(ctx, 'participant', sender),
    isSelf, authorKind: isBot ? 'bot' : 'human', kind: recalled ? 'message.recalled' : 'message.created',
    occurredAt: new Date(millis).toISOString(), cursor: JSON.stringify([chat, feishuId(row.position) ?? '', id]),
    ...(!recalled && parent && parent!=='0' && parent!==msg ? {replyTo:feishuRef(ctx,'message',parent)} : {}),
    ...(forwardedFrom && {forwardedFrom}),
    ...(recalled ? { target: feishuRef(ctx,'message',msg) } : {}),
    ...(thread && thread !== '0' ? { thread: feishuRef(ctx, 'message', thread) } : {}),
    content: { blocks }, raw: input }
}

interface LiveEvent { messageId: string, chatId: string, position: number }
interface HistoryReader {
  history(chat: string, options: { start: number, count: number }): Promise<unknown[]>
  messages(chat: string, options: { limit: number }): Promise<unknown[]>
}

/** B1 supplies the SDK's listen() iterator and read transport. An unmatched or
 * incomplete event propagates a gap instead of consuming its cursor. */
export async function* normalizeFeishuLive(events: AsyncIterable<LiveEvent>, reader: HistoryReader, ctx: FeishuContext, requireRemote = false): AsyncGenerator<Change, void, void> {
  for await (const event of events) {
    const matches = (v: unknown) => {
      const r = record(v)
      return feishuId(r.msg_id) === event.messageId && feishuId(r.chat_id) === event.chatId &&
        (!requireRemote || Number.isSafeInteger(event.position) && event.position>0 && feishuId(r.position)===String(event.position))
    }
    const batch = await reader.history(event.chatId, { start: event.position, count: 1 }).catch(() => [])
    if (requireRemote) {
      if (batch.length !== 1 || !matches(batch[0])) throw new Error('Feishu history permission or event could not be verified')
      // A local echo of the same ID may carry buttons or text the server never returned.
      yield normalizeFeishuRow(batch[0], ctx)
      continue
    }
    const history = batch.find(matches)
    const remote = record(history)
    // SDK HistoryMessage may omit the timestamp or structured payload; the local
    // mirror can carry both. Never attach another message from the same position.
    if (!history || remote.create_time == null || (remote.msg_type_name === 'CARD' && remote.content_data == null)) {
      const local = (await reader.messages(event.chatId, { limit: 100 }).catch(() => [])).find(matches)
      if (local) {
        const mirror = record(local)
        const row = { ...mirror, ...remote, create_time: remote.create_time ?? mirror.create_time,
          content: remote.content || mirror.content, content_data: remote.content_data ?? mirror.content_data }
        yield normalizeFeishuRow(row, ctx)
        continue
      }
    }
    if (!history) throw new Error('Feishu hydration gap: requested message unavailable')
    yield normalizeFeishuRow(history, ctx)
  }
}

export function registerFeishuMessageContextHook(hooks: SourceHooks): () => void {
  return hooks.registerMessageContext('feishu', {
    resolveWithdrawal(row, ref) {
      if (ref.kind === 'message' && row.kind === 'message.recalled' && ref.nativeId.endsWith('#recalled')) {
        return formatRef({ ...ref, nativeId: ref.nativeId.slice(0, -9) })
      }
      return undefined
    },
    enrichArchivedEvent(item, data, id) {
      let next = item
      const raw = (data.raw && typeof data.raw === 'object' ? data.raw : undefined) as Record<string, unknown> | undefined
      if (!next.forwardedFrom && String(raw?.msg_type_name).toUpperCase() === 'MERGE_FORWARD' && next.kind === 'message.created') {
        next = { ...next, forwardedFrom: forwardedMessage(raw, id.tenant) }
      }
      if (next.replyTo || next.kind !== 'message.created' || !raw?.parent_id) return next
      const parent = String(raw.parent_id)
      const first = next.content?.blocks[0]
      if (
        parent !== '0'
        && parent !== id.nativeId
        && first?.type === 'quote'
        && first.ref === formatRef({ ...id, kind: 'message', nativeId: parent })
      ) {
        return { ...next, replyTo: first.ref }
      }
      return next
    },
  })
}
