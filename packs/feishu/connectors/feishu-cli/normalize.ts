import { createHash } from 'node:crypto'
import { z } from 'zod'
import { formatRef, parseRef, streamSchema, type Block, type Change, type MessageContent, type Ref } from '../../../../core/sdk/index.ts'
import { normalizeFeishuCard, safeFeishuUrl } from '../feishu/card.ts'

type Obj = Record<string, unknown>
type Span = Extract<Block, { type: 'text' }>['spans'][number]

const officialMessageIdSchema = z.string().regex(/^om_[A-Za-z0-9_-]+$/u)
const officialChatIdSchema = z.string().regex(/^oc_[A-Za-z0-9_-]{1,180}$/u)

const mentionSchema = z.object({
  key: z.string().min(1),
  id: z.union([
    z.object({
      open_id: z.string().min(1).optional(),
      user_id: z.string().min(1).optional(),
      union_id: z.string().min(1).optional(),
    }),
    z.string().min(1),
  ]).optional(),
  id_type: z.string().optional(),
  name: z.string().optional(),
  tenant_key: z.string().optional(),
})

export const officialMessageSchema = z.object({
  message_id: officialMessageIdSchema,
  chat_id: officialChatIdSchema.optional(),
  msg_type: z.string().min(1),
  create_time: z.string().regex(/^\d{13}$/u),
  sender: z.object({
    id: z.string().min(1),
    id_type: z.string().optional(),
    sender_type: z.enum(['user', 'app', 'anonymous', 'unknown']),
    tenant_key: z.string().optional(),
  }),
  body: z.object({
    content: z.string(),
  }),
  deleted: z.boolean().optional(),
  updated: z.boolean().optional(),
  update_time: z.string().regex(/^\d{13}$/u).optional(),
  parent_id: officialMessageIdSchema.optional(),
  root_id: officialMessageIdSchema.optional(),
  mentions: z.array(mentionSchema).optional(),
})

export type OfficialMessage = z.infer<typeof officialMessageSchema>
type OfficialMention = z.infer<typeof mentionSchema>

export interface NormalizeOfficialContext {
  tenant: string
  ownerOpenId: string
  stream: Ref
}

function asObject(value: unknown): Obj | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Obj
}

function parseJsonObject(raw: string): Obj | undefined {
  try {
    return asObject(JSON.parse(raw))
  } catch {
    return undefined
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function feishuRef(tenant: string, kind: 'conversation' | 'message' | 'participant' | 'entity', nativeId: string): Ref {
  return formatRef({ platform: 'feishu', tenant, kind, nativeId })
}

function formatMentionLabel(raw: string): string {
  const trimmed = raw.trim()
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`
}

function mentionOpenId(mention: OfficialMention): string | undefined {
  if (typeof mention.id === 'string') {
    return mention.id_type === 'open_id' ? mention.id : undefined
  }
  return mention.id?.open_id
}

function extractTextBody(raw: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return raw
  }
  if (typeof parsed === 'string') return parsed
  const obj = asObject(parsed)
  return typeof obj?.text === 'string' ? obj.text : ''
}

function textBlock(raw: string, mentions: readonly OfficialMention[] | undefined, tenant: string): Block {
  const body = extractTextBody(raw)
  const entries = new Map<string, Span>()
  for (const mention of mentions ?? []) {
    const openId = mentionOpenId(mention)
    if (!openId) continue
    const label = formatMentionLabel(nonEmptyString(mention.name) ?? mention.key)
    entries.set(mention.key, { type: 'mention', ref: feishuRef(tenant, 'participant', openId), label })
  }
  if (entries.size === 0) return { type: 'text', spans: [{ type: 'text', text: body }] }
  const keys = [...entries.keys()].sort((a, b) => b.length - a.length)
  const spans: Span[] = []
  let cursor = 0
  while (cursor < body.length) {
    let at = -1
    let matched = ''
    for (const key of keys) {
      const index = body.indexOf(key, cursor)
      if (index >= 0 && (at < 0 || index < at)) {
        at = index
        matched = key
      }
    }
    if (at < 0) {
      spans.push({ type: 'text', text: body.slice(cursor) })
      break
    }
    if (at > cursor) spans.push({ type: 'text', text: body.slice(cursor, at) })
    const replacement = entries.get(matched)
    if (replacement) spans.push(replacement)
    cursor = at + matched.length
  }
  return { type: 'text', spans: spans.length > 0 ? spans : [{ type: 'text', text: '' }] }
}

function selectPostLocale(data: Obj): Obj {
  const root = asObject(data.post) ?? data
  for (const locale of ['zh_cn', 'en_us', 'ja_jp']) {
    const candidate = asObject(root[locale])
    if (candidate) return candidate
  }
  if (Array.isArray(root.content) || typeof root.title === 'string') return root
  for (const value of Object.values(root)) {
    const candidate = asObject(value)
    if (candidate && (Array.isArray(candidate.content) || typeof candidate.title === 'string')) return candidate
  }
  return root
}

function postBlocks(raw: string, tenant: string, message: Ref): Block[] {
  const parsed = parseJsonObject(raw)
  if (!parsed) return [{ type: 'system', text: '[富文本]' }]
  const locale = selectPostLocale(parsed)
  const blocks: Block[] = []
  if (typeof locale.title === 'string' && locale.title.length > 0) {
    blocks.push({ type: 'text', spans: [{ type: 'text', text: locale.title }] })
  }
  const paragraphs = Array.isArray(locale.content) ? locale.content : []
  for (const paragraph of paragraphs) {
    if (!Array.isArray(paragraph)) continue
    let spans: Span[] = []
    const flush = () => {
      if (spans.length > 0) {
        blocks.push({ type: 'text', spans })
        spans = []
      }
    }
    for (const item of paragraph) {
      const node = asObject(item)
      if (!node) continue
      const label = typeof node.text === 'string' ? node.text : ''
      if (node.tag === 'text') {
        if (label.length > 0) spans.push({ type: 'text', text: label })
      } else if (node.tag === 'a') {
        const url = safeFeishuUrl(node.href)
        if (url) spans.push({ type: 'link', label: label || url, url })
        else if (label.length > 0) spans.push({ type: 'text', text: label })
      } else if (node.tag === 'at') {
        const id = nonEmptyString(node.open_id) ?? nonEmptyString(node.user_id)
        const name = formatMentionLabel(nonEmptyString(node.user_name) ?? nonEmptyString(label) ?? '同事')
        spans.push(id ? { type: 'mention', ref: feishuRef(tenant, 'participant', id), label: name } : { type: 'text', text: name })
      } else {
        flush()
        const key = nonEmptyString(node.tag === 'img' ? node.image_key ?? node.img_key : node.file_key)
        const ref = key ? feishuRef(tenant, 'entity', key) : message
        if (node.tag === 'img') blocks.push({ type: 'image', ref })
        else if (node.tag === 'media' || node.tag === 'file') blocks.push({ type: 'file', ref, name: nonEmptyString(node.file_name) ?? label })
        else blocks.push({ type: 'system', text: label })
      }
    }
    flush()
  }
  return blocks.length > 0 ? blocks : [{ type: 'system', text: '[富文本]' }]
}

function systemText(raw: string): string {
  const data = parseJsonObject(raw)
  if (!data) return '系统消息'
  const direct = nonEmptyString(data.text)
  if (direct) return direct
  const divider = nonEmptyString(asObject(data.divider_text)?.text)
  if (divider) return divider
  const template = nonEmptyString(data.template)
  if (!template) return '系统消息'
  const joinUsers = (value: unknown) =>
    Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).join('、')
      : ''
  const rendered = template
    .replace(/\{from_user\}/gu, joinUsers(data.from_user))
    .replace(/\{to_chatters\}/gu, joinUsers(data.to_chatters))
    .trim()
  return rendered || '系统消息'
}

function buildContent(row: OfficialMessage, tenant: string, messageRef: Ref): MessageContent {
  const raw = row.body.content
  switch (row.msg_type) {
    case 'text':
      return { blocks: [textBlock(raw, row.mentions, tenant)] }
    case 'interactive':
      return { blocks: [normalizeFeishuCard({ content_data: raw }, { platform: 'feishu', tenant })] }
    case 'post':
      return { blocks: postBlocks(raw, tenant, messageRef) }
    case 'image': {
      const data = parseJsonObject(raw)
      const key = nonEmptyString(data?.image_key) ?? nonEmptyString(data?.img_key)
      return { blocks: [{ type: 'image', ref: key ? feishuRef(tenant, 'entity', key) : messageRef }] }
    }
    case 'file': {
      const data = parseJsonObject(raw)
      const key = nonEmptyString(data?.file_key)
      const name = nonEmptyString(data?.file_name) ?? (!data && raw.trim() ? raw : '文件')
      return { blocks: [{ type: 'file', ref: key ? feishuRef(tenant, 'entity', key) : messageRef, name }] }
    }
    case 'merge_forward':
      return { blocks: [{ type: 'quote', ref: messageRef, text: parseJsonObject(raw) ? '' : raw }] }
    case 'system':
      return { blocks: [{ type: 'system', text: systemText(raw) }] }
    default:
      return { blocks: [{ type: 'system', text: `[不支持的消息类型: ${row.msg_type}]` }] }
  }
}

export function normalizeOfficialMessage(row: unknown, context: NormalizeOfficialContext): Change {
  const parsed = officialMessageSchema.parse(row)
  const stream = streamSchema.parse(context.stream)
  const id = feishuRef(context.tenant, 'message', parsed.message_id)
  const author = feishuRef(context.tenant, 'participant', parsed.sender.id)
  const kind: Change['kind'] = parsed.deleted === true ? 'message.recalled' : 'message.created'
  const authorKind: Change['authorKind'] = parsed.sender.sender_type === 'app' ? 'bot' : 'human'
  const isSelf = parsed.sender.sender_type === 'user' && parsed.sender.id === context.ownerOpenId
  const occurredAt = new Date(Number(parsed.create_time)).toISOString()

  return {
    id,
    kind,
    stream,
    author,
    occurredAt,
    ...(parsed.parent_id && parsed.parent_id !== parsed.message_id
      ? { replyTo: feishuRef(context.tenant, 'message', parsed.parent_id) }
      : {}),
    ...(parsed.root_id ? { thread: feishuRef(context.tenant, 'message', parsed.root_id) } : {}),
    isSelf,
    authorKind,
    ...(parsed.deleted === true ? {} : { content: buildContent(parsed, context.tenant, id) }),
  }
}

/** History returns an edited message's current content with `updated`. The created row carries it; this edit row,
 * with its own id, withdraws any earlier revision already archived and shows the message as it reads now. */
export function officialEdit(row: unknown, created: Change): Change | undefined {
  const parsed = officialMessageSchema.parse(row)
  if (parsed.updated !== true || created.kind !== 'message.created' || !created.content) return
  const rev = parsed.update_time ?? createHash('sha256').update(JSON.stringify(created.content)).digest('hex').slice(0, 16)
  const occurredAt = parsed.update_time ? new Date(Number(parsed.update_time)).toISOString() : created.occurredAt
  return { ...created, id: feishuRef(parseRef(created.id).tenant, 'message', parsed.message_id + '@' + rev),
    kind: 'message.edited', target: created.id, rev, occurredAt }
}
