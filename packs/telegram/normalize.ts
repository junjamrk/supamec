import { createHash } from 'node:crypto'
import { type Block, type Change, formatRef, type Ref } from '../../core/sdk/index.ts'
import type { TelegramEntity, TelegramMedia, TelegramMessage } from './api.ts'

type Span = Extract<Block, { type: 'text' }>['spans'][number]
export interface TelegramContext { readonly selfId: string }

export const telegramRef = (ctx: TelegramContext, kind: 'conversation' | 'participant' | 'message' | 'entity', nativeId: string): Ref =>
  formatRef({ platform: 'telegram', tenant: ctx.selfId, kind, nativeId })
export const telegramMessageRef = (ctx: TelegramContext, peer: string, id: number) => telegramRef(ctx, 'message', peer + '/' + id)

const iso = (seconds: number) => new Date(seconds * 1000).toISOString()
const safeUrl = (value: string) => {
  const url = /^[a-z][a-z0-9+.-]*:/iu.test(value) ? value : 'https://' + value
  return /^(?:https?|tg|mailto):/iu.test(url) ? url : undefined
}

/** Entity offsets are UTF-16 code units, the same unit as JavaScript string indices. */
export function telegramSpans(text: string, entities: readonly TelegramEntity[], ctx: TelegramContext): Span[] {
  const spans: Span[] = []
  let offset = 0
  for (const e of [...entities].sort((a, b) => a.offset - b.offset)) {
    if (e.offset < offset || e.offset + e.length > text.length || e.length <= 0) continue
    if (e.offset > offset) spans.push({ type: 'text', text: text.slice(offset, e.offset) })
    const label = text.slice(e.offset, e.offset + e.length)
    const url = e.kind === 'url' ? safeUrl(label) : e.kind === 'text_url' ? safeUrl(e.url) : undefined
    if (e.kind === 'mention') spans.push({ type: 'mention', ref: telegramRef(ctx, 'participant', e.userId), label })
    else spans.push(url ? { type: 'link', label, url } : { type: 'text', text: label })
    offset = e.offset + e.length
  }
  if (offset < text.length) spans.push({ type: 'text', text: text.slice(offset) })
  return spans
}

function mediaBlock(media: TelegramMedia, ctx: TelegramContext): Block {
  switch (media.kind) {
    case 'photo': return { type: 'image', ref: telegramRef(ctx, 'entity', 'photo/' + media.id) }
    case 'document': {
      const ref = telegramRef(ctx, 'entity', 'document/' + media.id)
      const name = media.name ?? media.mimeType ?? 'file'
      return media.mimeType?.startsWith('image/') ? { type: 'image', ref, alt: name } : { type: 'file', ref, name }
    }
    case 'webpage': {
      const url = safeUrl(media.url)
      return { type: 'card', title: media.title ?? media.url, body: [], fields: [], links: url ? [{ label: media.title ?? url, url }] : [] }
    }
    case 'other': return { type: 'system', text: '[' + media.label + ']' }
  }
}

/** Forum topics and reply threads keep Telegram's own ids: the topic root, or the top of the reply chain. */
function threading(m: TelegramMessage, ctx: TelegramContext): Pick<Change, 'thread' | 'replyTo'> {
  const r = m.replyTo
  if (!r) return {}
  const peer = r.peer ?? m.peer
  if (r.forumTopic) {
    const topic = r.topId ?? r.msgId
    return {
      ...(topic ? { thread: telegramMessageRef(ctx, peer, topic) } : {}),
      ...(r.topId && r.msgId && r.msgId !== r.topId ? { replyTo: telegramMessageRef(ctx, peer, r.msgId) } : {}),
    }
  }
  const top = r.topId ?? r.msgId
  return {
    ...(r.msgId ? { replyTo: telegramMessageRef(ctx, peer, r.msgId) } : {}),
    ...(top ? { thread: telegramMessageRef(ctx, peer, top) } : {}),
  }
}

/** A message as stored now. An edited message also yields its latest revision. */
export function normalizeTelegramMessage(m: TelegramMessage, ctx: TelegramContext): Change[] {
  const blocks: Block[] = []
  const id = telegramMessageRef(ctx, m.peer, m.id)
  if (m.service) blocks.push({ type: 'system', text: m.service })
  // A copied excerpt can differ from the current parent. The message itself carries this quote,
  // including forwards without an accessible original message ID.
  if (m.replyTo?.quoteText !== undefined) blocks.push({ type: 'quote', ref: id, text: m.replyTo.quoteText })
  if (m.forwarded) blocks.push({ type: 'quote', ref: id, text: m.text })
  else if (m.text.trim()) blocks.push({ type: 'text', spans: telegramSpans(m.text, m.entities, ctx) })
  if (m.media) blocks.push(mediaBlock(m.media, ctx))
  const common = {
    stream: telegramRef(ctx, 'conversation', m.peer), author: telegramRef(ctx, 'participant', m.sender),
    isSelf: m.out || m.sender === ctx.selfId, authorKind: m.senderBot ? 'bot' as const : 'human' as const,
    content: { blocks }, raw: m, ...threading(m, ctx),
  }
  const created: Change = { ...common, id, kind: 'message.created', occurredAt: iso(m.date), cursor: JSON.stringify([m.peer, m.id, id]) }
  if (!m.editDate) return [created]
  // Telegram stamps edits to the second, so an edit in the same second as the send or as another edit is told
  // apart by its content.
  const rev = m.editDate + '.' + createHash('sha256').update(JSON.stringify(blocks)).digest('hex').slice(0, 12)
  return [created, { ...common, id: telegramRef(ctx, 'message', m.peer + '/' + m.id + '@' + rev), kind: 'message.edited',
    target: id, rev, occurredAt: iso(m.editDate) }]
}

export function telegramDeletion(ctx: TelegramContext, peer: string, id: number, author: string, at: string): Change {
  return {
    id: telegramRef(ctx, 'message', peer + '/' + id + '#deleted'), kind: 'message.recalled',
    stream: telegramRef(ctx, 'conversation', peer), author: telegramRef(ctx, 'participant', author),
    isSelf: author === ctx.selfId, authorKind: 'human', target: telegramMessageRef(ctx, peer, id), occurredAt: at,
  }
}
