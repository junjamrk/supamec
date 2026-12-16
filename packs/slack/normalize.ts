import { type Block, type Change, formatRef, type Ref } from '../../core/sdk/index.ts'
import { immutableSet } from '../../core/sdk/collections.ts'
import type { SlackRecord } from './api.ts'

type Span = Extract<Block, { type: 'text' }>['spans'][number]
export interface SlackContext {
  readonly teamId: string
  readonly selfId: string
  name?(userId: string): string | undefined
}

const tsPattern = /^\d{9,11}\.\d{1,9}$/u
const idPattern = /^[A-Z0-9]{2,}$/u
/** Subtypes that carry conversation content. Membership and channel-settings notices are skipped. */
const contentSubtypes: ReadonlySet<string> = immutableSet(['file_share', 'thread_broadcast', 'bot_message', 'me_message'])

export const slackRef = (ctx: Pick<SlackContext, 'teamId'>, kind: 'conversation' | 'participant' | 'message' | 'entity', nativeId: string): Ref =>
  formatRef({ platform: 'slack', tenant: ctx.teamId, kind, nativeId })
export const slackMessageRef = (ctx: Pick<SlackContext, 'teamId'>, channel: string, ts: string) =>
  slackRef(ctx, 'message', channel + '/' + ts)

export const str = (value: unknown) => typeof value === 'string' ? value : undefined
export const records = (value: unknown): SlackRecord[] =>
  Array.isArray(value) ? value.filter((v): v is SlackRecord => Boolean(v) && typeof v === 'object') : []
const time = (ts: string) => new Date(Math.floor(Number(ts) * 1000)).toISOString()
export const unescape = (text: string) => text.replace(/&lt;/gu, '<').replace(/&gt;/gu, '>').replace(/&amp;/gu, '&')
const safeUrl = (value: string | undefined) => value && /^(?:https?|mailto):/iu.test(value) ? value : undefined

/** Slack mrkdwn keeps mentions and links as <...> tokens. Everything else is literal text. */
export function slackSpans(text: string, ctx: SlackContext): Span[] {
  const spans: Span[] = []
  let offset = 0
  for (const match of text.matchAll(/<([^<>]+)>/gu)) {
    if (match.index > offset) spans.push({ type: 'text', text: unescape(text.slice(offset, match.index)) })
    offset = match.index + match[0].length
    const [target = '', label] = match[1]!.split('|', 2)
    if (target.startsWith('@') && idPattern.test(target.slice(1))) {
      const id = target.slice(1)
      spans.push({ type: 'mention', ref: slackRef(ctx, 'participant', id), label: '@' + (label ?? ctx.name?.(id) ?? id) })
    } else if (target.startsWith('#')) {
      spans.push({ type: 'text', text: '#' + (label ?? target.slice(1)) })
    } else if (target.startsWith('!')) {
      spans.push({ type: 'text', text: label ?? '@' + target.slice(1).split('^', 1)[0] })
    } else {
      const url = safeUrl(unescape(target))
      spans.push(url ? { type: 'link', label: label ? unescape(label) : url, url } : { type: 'text', text: unescape(match[0]) })
    }
  }
  if (offset < text.length) spans.push({ type: 'text', text: unescape(text.slice(offset)) })
  return spans
}

function blocks(message: SlackRecord, ctx: SlackContext): Block[] {
  const out: Block[] = []
  const text = str(message.text)
  if (text?.trim()) out.push({ type: 'text', spans: slackSpans(text, ctx) })
  for (const file of records(message.files)) {
    const id = str(file.id)
    if (!id) continue
    const ref = slackRef(ctx, 'entity', 'file/' + id)
    const name = str(file.name) ?? str(file.title) ?? id
    out.push(str(file.mimetype)?.startsWith('image/') ? { type: 'image', ref, alt: name } : { type: 'file', ref, name })
  }
  for (const attachment of records(message.attachments)) {
    const url = safeUrl(str(attachment.title_link) ?? str(attachment.from_url) ?? str(attachment.original_url))
    const title = str(attachment.title) ?? str(attachment.fallback) ?? url
    if (!title) continue
    const body = str(attachment.text)
    out.push({ type: 'card', title, body: body?.trim() ? [{ type: 'text', spans: slackSpans(body, ctx) }] : [],
      fields: [], links: url ? [{ label: title, url }] : [] })
  }
  return out
}

function author(message: SlackRecord) {
  const user = str(message.user), bot = str(message.bot_id)
  return { id: user ?? bot ?? 'USLACKBOT', bot: Boolean(bot) || message.subtype === 'bot_message' || !user }
}

function base(message: SlackRecord, channel: string, ctx: SlackContext) {
  const ts = str(message.ts), thread = str(message.thread_ts)
  if (!ts || !tsPattern.test(ts)) throw new Error('Slack message without a valid ts')
  const who = author(message)
  const common = {
    stream: slackRef(ctx, 'conversation', channel), author: slackRef(ctx, 'participant', who.id),
    isSelf: !who.bot && who.id === ctx.selfId, authorKind: who.bot ? 'bot' as const : 'human' as const,
    ...(thread && tsPattern.test(thread) && thread !== ts
      ? { thread: slackMessageRef(ctx, channel, thread), replyTo: slackMessageRef(ctx, channel, thread) } : {}),
  }
  return { ts, common }
}

/** Current message state as returned by conversations.history/replies. An edited message also
 * yields its latest revision, matching the live message_changed event id. */
export function normalizeSlackMessage(message: SlackRecord, channel: string, ctx: SlackContext): Change[] {
  const subtype = str(message.subtype)
  const { ts, common } = base(message, channel, ctx)
  const id = slackMessageRef(ctx, channel, ts)
  if (subtype === 'tombstone') {
    return [{ ...common, id: slackRef(ctx, 'message', channel + '/' + ts + '#deleted'), kind: 'message.recalled',
      target: id, occurredAt: time(ts), raw: message }]
  }
  if (subtype && !contentSubtypes.has(subtype)) return []
  const content = { blocks: blocks(message, ctx) }
  const created: Change = { ...common, id, kind: 'message.created', occurredAt: time(ts), content, raw: message }
  const edited = message.edited && typeof message.edited === 'object' ? str((message.edited as SlackRecord).ts) : undefined
  if (!edited || !tsPattern.test(edited) || edited === ts) return [created]
  return [created, { ...common, id: slackRef(ctx, 'message', channel + '/' + ts + '@' + edited), kind: 'message.edited',
    target: id, rev: edited, occurredAt: time(edited), content, raw: message }]
}

/** Socket Mode `message` event, including message_changed and message_deleted. */
export function normalizeSlackEvent(event: SlackRecord, ctx: SlackContext): Change[] {
  const channel = str(event.channel)
  if (!channel || !idPattern.test(channel)) return []
  switch (str(event.subtype)) {
    case 'message_changed': {
      const message = event.message && typeof event.message === 'object' ? event.message as SlackRecord : undefined
      // Unfurls and reply counters also arrive as message_changed, without an edit stamp.
      if (!message?.edited) return []
      return normalizeSlackMessage(message, channel, ctx).filter(row => row.kind === 'message.edited')
    }
    case 'message_deleted': {
      const ts = str(event.deleted_ts)
      if (!ts || !tsPattern.test(ts)) return []
      const previous = event.previous_message && typeof event.previous_message === 'object'
        ? event.previous_message as SlackRecord : { ts }
      const { common } = base({ ...previous, ts }, channel, ctx)
      const at = str(event.event_ts) ?? str(event.ts) ?? ts
      return [{ ...common, id: slackRef(ctx, 'message', channel + '/' + ts + '#deleted'), kind: 'message.recalled',
        target: slackMessageRef(ctx, channel, ts), occurredAt: time(tsPattern.test(at) ? at : ts), raw: event }]
    }
    default:
      return normalizeSlackMessage(event, channel, ctx)
  }
}
