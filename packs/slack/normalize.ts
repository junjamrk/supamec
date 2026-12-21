import { type Block, type Change, formatRef, type Ref } from '../../core/sdk/index.ts'
import { immutableSet } from '../../core/sdk/collections.ts'
import type { SlackRecord } from './api.ts'

type Span = Extract<Block, { type: 'text' }>['spans'][number]
export interface SlackContext {
  readonly teamId: string
  readonly selfId: string
  name?(userId: string): string | undefined
}

export const tsPattern = /^\d{9,11}\.\d{1,9}$/u
const idPattern = /^[A-Z0-9]{2,}$/u
/** Subtypes that carry conversation content. Membership and channel-settings notices are skipped. */
const contentSubtypes: ReadonlySet<string> = immutableSet(['file_share', 'thread_broadcast', 'bot_message', 'me_message'])

export const slackRef = (ctx: Pick<SlackContext, 'teamId'>, kind: 'conversation' | 'participant' | 'message' | 'entity', nativeId: string): Ref =>
  formatRef({ platform: 'slack', tenant: ctx.teamId, kind, nativeId })
export const slackMessageRef = (ctx: Pick<SlackContext, 'teamId'>, channel: string, ts: string) =>
  slackRef(ctx, 'message', channel + '/' + ts)

export const str = (value: unknown) => typeof value === 'string' ? value : undefined
export const isRecord = (value: unknown): value is SlackRecord => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
export const records = (value: unknown): SlackRecord[] => Array.isArray(value) ? value.filter(isRecord) : []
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

function blocks(message: SlackRecord, ctx: SlackContext, messageRef: Ref): Block[] {
  const out: Block[] = []
  const text = str(message.text)
  if (text?.trim()) out.push({ type: 'text', spans: slackSpans(text, ctx) })
  const files = records(message.files)
  if (message.subtype === 'file_share' && !files.length) out.push({ type: 'file', ref: messageRef, name: '' })
  for (const file of files) {
    const id = str(file.id)
    const ref = id ? slackRef(ctx, 'entity', 'file/' + id) : messageRef
    const name = str(file.name) ?? str(file.title) ?? id ?? ''
    out.push(str(file.mimetype)?.startsWith('image/') ? { type: 'image', ref, alt: name } : { type: 'file', ref, name })
  }
  for (const attachment of records(message.attachments)) {
    const url = safeUrl(str(attachment.title_link) ?? str(attachment.from_url) ?? str(attachment.original_url))
    const body = str(attachment.text)
    const title = str(attachment.title) || str(attachment.fallback) || url || body || ''
    out.push({ type: 'card', title, body: body?.trim() && body !== title ? [{ type: 'text', spans: slackSpans(body, ctx) }] : [],
      fields: [], links: url ? [{ label: title, url }] : [] })
  }
  return out
}

function author(message: SlackRecord) {
  const user = str(message.user), bot = str(message.bot_id)
  if (bot && idPattern.test(bot)) return { id: bot, bot: true }
  if (!user || !idPattern.test(user)) return { id: 'USLACKBOT', bot: true }
  return { id: user, bot: Boolean(bot || message.bot_profile) || message.subtype === 'bot_message' || user === 'USLACKBOT' }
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
  if (message.channel && message.channel !== channel) return []
  const subtype = str(message.subtype)
  const { ts, common } = base(message, channel, ctx)
  const id = slackMessageRef(ctx, channel, ts)
  if (subtype === 'tombstone') {
    return [{ ...common, id: slackRef(ctx, 'message', channel + '/' + ts + '#deleted'), kind: 'message.recalled',
      target: id, occurredAt: time(ts) }]
  }
  if (subtype && !contentSubtypes.has(subtype)) return []
  if (!common.thread && (subtype === 'thread_broadcast' || (message.thread_ts !== undefined && message.thread_ts !== ts))) return []
  const content = { blocks: blocks(message, ctx, id) }
  const created: Change = { ...common, id, kind: 'message.created', occurredAt: time(ts), content }
  const edited = isRecord(message.edited) ? str(message.edited.ts) : undefined
  if (!edited || !tsPattern.test(edited) || edited === ts) return [created]
  return [created, { ...common, id: slackRef(ctx, 'message', channel + '/' + ts + '@' + edited), kind: 'message.edited',
    target: id, rev: edited, occurredAt: time(edited), content }]
}

/** Socket Mode `message` event, including message_changed and message_deleted. */
export function normalizeSlackEvent(event: SlackRecord, ctx: SlackContext): Change[] {
  const channel = str(event.channel)
  if (!channel || !idPattern.test(channel)) return []
  switch (str(event.subtype)) {
    case 'message_changed': {
      const message = isRecord(event.message) ? event.message : undefined
      if (!message) return []
      // A late preview is new content even if the sender did not edit the text. A reply count alone isn't.
      const previous = isRecord(event.previous_message) ? event.previous_message : undefined
      const stamp = str(event.event_ts) ?? str(event.ts)
      const media = records(message.attachments).length || records(message.files).length || message.subtype === 'file_share'
      const changed = media && (!previous || JSON.stringify([message.attachments, message.files]) !==
        JSON.stringify([previous.attachments, previous.files]))
      if (!changed || !stamp || !tsPattern.test(stamp)) {
        if (!message.edited) return []
        return normalizeSlackMessage(message, channel, ctx).filter(row => row.kind === 'message.edited')
      }
      // Preserve the live event ID. History keeps the text revision but loses
      // the separate preview time, so bind both clocks in the revision token.
      const edited = isRecord(message.edited) ? str(message.edited.ts) : undefined
      const revision = { ...message, edited: { ts: stamp } }
      const rows = normalizeSlackMessage(revision, channel, ctx).filter(row => row.kind === 'message.edited')
      if (edited === stamp) return rows
      const textVersion = message.edited === undefined ? 'initial' : edited && tsPattern.test(edited) ? edited : 'invalid'
      return rows.map(row => ({ ...row, rev: 'preview:' + stamp + ':' + textVersion }))
    }
    case 'message_deleted': {
      const ts = str(event.deleted_ts)
      if (!ts || !tsPattern.test(ts)) return []
      const previous = isRecord(event.previous_message) ? event.previous_message : { ts }
      if (previous.channel && previous.channel !== channel) return []
      const { common } = base({ ...previous, ts }, channel, ctx)
      const at = str(event.event_ts) ?? str(event.ts) ?? ts
      return [{ ...common, id: slackRef(ctx, 'message', channel + '/' + ts + '#deleted'), kind: 'message.recalled',
        target: slackMessageRef(ctx, channel, ts), occurredAt: time(tsPattern.test(at) ? at : ts) }]
    }
    default:
      return normalizeSlackMessage(event, channel, ctx)
  }
}
