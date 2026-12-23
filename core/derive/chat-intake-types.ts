import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { instantSchema, plainText, type Change, type Obligation, type Ref } from '../domain.ts'
import type { HookBus } from '../hooks/bus.ts'
import type { ConfidenceLevel, FunnelTier, UrgencyLevel } from './funnel.ts'
import { hostTimeZone } from '../clock.ts'

export { rubricVersion as chatPromptVersion } from '../reading/rubric.ts'
export const DEFAULT_TIME_ZONE = hostTimeZone()

export const chatOutput = z.object({
  items: z.array(z.object({
    kind: z.enum(['request', 'commitment', 'waiting', 'resolution', 'life', 'none']),
    anchor: z.string(),
    refersTo: z.string().nullable(),
    summary: z.string().max(80),
    quote: z.string().max(240),
    counterparty: z.string().nullable(),
    dueAt: instantSchema.nullable(),
    confidence: z.enum(['high', 'medium', 'low']).nullable().optional(),
    urgency: z.enum(['immediate', 'today', 'soon', 'fyi']).nullable().optional(),
    reason: z.string().max(160).nullable().optional(),
  }).strict()).max(120),
}).strict()

export type ChatVerdict = z.infer<typeof chatOutput>['items'][number] & { progress?: ChatProgress }
export type ChatScope = {
  listening?: 'every_message' | 'mentions_only'
  owner: string
  project: string
  connector: string
  sessionOwner: Ref
  stream: Ref
  aliases: string[]
  sensitivity: 'normal' | 'unknown' | 'l4'
  reminders?: boolean
  timeZone?: string
  session?: string
  direct?: boolean
  muted?: boolean
  /** DeepSeek-style observe mode: record shadow verdicts without emitting live notifications. */
  observeOnly?: boolean
  /** Optional SQLite DB containing `outbound_echo_registry` for 1-hop anti-ping-pong checks. */
  echoDb?: DatabaseSync
  /** Optional HookBus for emitting `outbound.owner_replied` when owner lines arrive. */
  hookBus?: HookBus
}

export interface IntakeEntityAlias {
  ref?: string
  name: string
  aliases: string[]
  source: string
}

export interface IntakeMemoryItem {
  section: string
  project: string
  key: string
  value: string
}

export interface IntakeRuleHint {
  id: string
  project: string
  description: string
}

export interface IntakeOpenLoop { direction: 'i_owe' | 'owed_to_me' | 'waiting_on', state: string, title: string, openedAt: number }
export interface IntakeMemoryContext {
  ownerAliases: string[]
  entityAliases: IntakeEntityAlias[]
  memories: IntakeMemoryItem[]
  activeRules: IntakeRuleHint[]
  /** Unfinished work already tracked for this conversation, from any source. */
  openLoops?: IntakeOpenLoop[]
  echoDb?: DatabaseSync
}
export type ChatLine = {
  id: Ref
  author: Ref
  own: boolean
  at: string
  text: string
  mentions: Ref[]
  mentionLabels?: string[]
  isCardFallback?: boolean
  position?: number
  replyTo?: Ref
  thread?: Ref
  authorKind?: 'human' | 'bot' | 'agent'
}
export type DeadlineBasis = 'explicit' | 'next_day_end' | 'relative' | 'inferred'
export type ChatProgress = 'done' | 'progress' | 'rescheduled'
export type ChatItem = {
  progress?: { kind: ChatProgress; event: Ref; quote: string }
  peer: Ref
  anchor: Ref
  deadlineBasis?: DeadlineBasis
  confidence?: ConfidenceLevel
  urgency?: UrgencyLevel
  tier?: FunnelTier
  data: Obligation
}
export type ChatSignal = {
  progress?: ChatProgress
  id: string
  anchor: Ref
  item: string
  peer: Ref
  kind: Exclude<ChatVerdict['kind'], 'none'>
  summary: string
  quote: string
  dueAt: string | null
  dueBasis?: DeadlineBasis
  confidence?: ConfidenceLevel
  urgency?: UrgencyLevel
  tier?: FunnelTier
  reason?: string
  at: string
  position?: number
  model: string
  promptVersion: string
}

export type Eligibility = 'direct' | 'broadcast' | 'ambient_mention' | 'unaddressed' | 'suppressed'

export function digest(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

export interface LineOptions {
  /** Flatten card blocks into structured text instead of dropping them (for unrecognized bot cards). */
  includeCards?: boolean
  /** Allow bot-authored messages (only when flattening unrecognized bot cards). */
  includeBots?: boolean
}

const QUOTE_HEADER = /^(?:On .{3,200} wrote:|-{2,}\s*Original Message\s*-{2,}|在.{2,120}写道[:：]|From: .+)$/iu

/** The author's own words: inline quotes (`> …`) and quoted reply tails are someone else's text. */
export function authoredText(raw: string): string {
  const own: string[] = []
  for (const current of raw.split('\n')) {
    if (QUOTE_HEADER.test(current.trim())) break
    if (!/^\s*>/u.test(current)) own.push(current)
  }
  const text = own.join('\n').trim()
  return text || raw.trim()
}

export function line(row: Change, options: LineOptions = {}): ChatLine | null {
  if (row.kind !== 'message.created' || !row.content) return null
  const hasCard = row.content.blocks.some(b => b.type === 'card')
  if (hasCard && !options.includeCards) return null
  if (row.authorKind !== 'human' && !(options.includeBots && row.authorKind === 'bot')) return null

  const textBlocks = row.content.blocks.filter(b => b.type === 'text')
  const text = hasCard
    ? plainText(row.content).replace(/\s+/g, ' ').trim()
    : authoredText(textBlocks.map(b => b.spans.map(s => s.type === 'text' ? s.text : s.label).join('')).join('\n'))
  if (!text) return null

  let position: number | undefined
  try {
    const cursor: unknown = JSON.parse(row.cursor ?? 'null')
    if (Array.isArray(cursor) && cursor[2] === row.id && Number.isSafeInteger(Number(cursor[1])) && Number(cursor[1]) > 0) {
      position = Number(cursor[1])
    }
  } catch { /* Non-positioned connectors use timestamp and event ID. */ }

  const mentions = textBlocks.flatMap(b => b.spans.flatMap(s => s.type === 'mention' ? [s.ref] : []))
  const mentionLabels = textBlocks.flatMap(b => b.spans.flatMap(s => s.type === 'mention' ? [s.label] : []))

  return {
    id: row.id,
    position,
    author: row.author,
    own: row.isSelf,
    at: row.occurredAt,
    text,
    mentions,
    ...(mentionLabels.length ? { mentionLabels } : {}),
    ...(hasCard ? { isCardFallback: true } : {}),
    ...(row.replyTo && { replyTo: row.replyTo }),
    ...(row.thread && { thread: row.thread }),
    ...(row.authorKind !== 'human' ? { authorKind: row.authorKind } : {}),
  }
}
