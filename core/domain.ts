import { z } from 'zod'
import { canonicalPlatform } from './legacy-ref-migration.ts'

const refKinds = ['conversation', 'message', 'participant', 'entity'] as const
type RefKind = typeof refKinds[number]
export type Ref = `ref:${string}/${string}/${RefKind}/${string}`
export interface RefParts {
  platform: string
  tenant: string
  kind: RefKind
  nativeId: string
}

export function parseRef(value: string): RefParts {
  const match = /^ref:([^/\s]+)\/([^/\s]+)\/(conversation|message|participant|entity)\/([^/\s]+)$/u.exec(value)
  if (!match) throw new TypeError('Invalid ref')
  return {
    platform: canonicalPlatform(decodeURIComponent(match[1]!)), tenant: decodeURIComponent(match[2]!),
    kind: match[3] as RefKind, nativeId: decodeURIComponent(match[4]!),
  }
}

export function formatRef({ platform, tenant, kind, nativeId }: RefParts): Ref {
  if (!platform || !tenant || !nativeId || !refKinds.includes(kind)) throw new TypeError('Invalid ref components')
  return `ref:${encodeURIComponent(canonicalPlatform(platform))}/${encodeURIComponent(tenant)}/${kind}/${encodeURIComponent(nativeId)}`
}

function refOf(kind?: RefKind) {
  return z.string().refine((value): value is Ref => {
    try {
      const parts = parseRef(value)
      return kind === undefined || parts.kind === kind
    } catch { return false }
  }, 'Invalid ref')
}

export const refSchema = refOf()
export const messageRefSchema = refOf('message')
export const streamSchema = refOf('conversation')
export const entityRefSchema = refOf('entity')
export const participantRefSchema = refOf('participant')
export const instantSchema = z.string().datetime({ offset: true }).transform(value => new Date(value).toISOString())
const authorKind = z.enum(['human', 'bot', 'agent'])
const inlineSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }).strict(),
  z.object({ type: z.literal('mention'), ref: participantRefSchema, label: z.string() }).strict(),
  z.object({ type: z.literal('link'), label: z.string(), url: z.string() }).strict(),
])
const leafSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), spans: z.array(inlineSchema) }).strict(),
  z.object({ type: z.literal('image'), ref: refSchema, alt: z.string().optional() }).strict(),
  z.object({ type: z.literal('file'), ref: refSchema, name: z.string() }).strict(),
  z.object({ type: z.literal('quote'), ref: refSchema, text: z.string() }).strict(),
  z.object({ type: z.literal('system'), text: z.string() }).strict(),
])
export type Block = z.infer<typeof leafSchema> | {
  type: 'card'
  title: string
  body: Block[]
  fields: { label: string, value: string }[]
  links: { label: string, url: string }[]
}
export const blockSchema: z.ZodType<Block, z.ZodTypeDef, unknown> = z.lazy(() => z.union([leafSchema, z.object({
  type: z.literal('card'), title: z.string(), body: z.array(blockSchema),
  fields: z.array(z.object({ label: z.string(), value: z.string() }).strict()),
  links: z.array(z.object({ label: z.string(), url: z.string() }).strict()),
}).strict()]))
export const messageContentSchema = z.object({ blocks: z.array(blockSchema) }).strict()
export type MessageContent = z.infer<typeof messageContentSchema>

export function plainText({ blocks }: MessageContent): string {
  function render(block: Block): string {
    switch (block.type) {
      case 'text': return block.spans.map(span => span.type === 'text' ? span.text : span.label).join('')
      case 'card': return [block.title, ...block.body.map(render),
        ...block.fields.map(f => `${f.label} ${f.value}`), ...block.links.map(link => link.label)].join(' ')
      case 'image': return block.alt ?? ''
      case 'file': return block.name
      case 'quote': case 'system': return block.text
    }
  }
  return blocks.map(render).join('\n')
}

const conversationKind = z.enum(['dm', 'group', 'topic', 'agent'])
export const publicChangeSchema = z.object({
  id: refSchema, kind: z.enum(['message.created', 'message.recalled', 'reaction.added', 'read.updated', 'message.edited', 'source.observed']),
  stream: streamSchema, author: participantRefSchema, occurredAt: instantSchema,
  conversationKind: conversationKind.optional(),
  forwardedFrom:messageRefSchema.optional(),replyTo:messageRefSchema.optional(), thread: refSchema.optional(), target: messageRefSchema.optional(), rev: z.string().optional(), cursor: z.string().min(1).optional(),
  isSelf: z.boolean(), authorKind, content: messageContentSchema.optional(),
})
export const changeSchema = publicChangeSchema.extend({ raw: z.unknown().optional() })
export type Change = z.infer<typeof changeSchema>
export const conversationSchema = z.object({
  ref: streamSchema, kind: conversationKind, title: z.string(),
  members: z.array(participantRefSchema).optional(),
})
export type Conversation = z.infer<typeof conversationSchema>
/** Exact keys a directory reports for a person; people sharing one are merged automatically. */
export const participantKeysSchema = z.object({
  email: z.string().min(1), phone: z.string().min(1), directory: z.string().min(1), union_id: z.string().min(1),
}).partial()
export const participantSchema = z.object({
  ref: participantRefSchema, displayName: z.string(), kind: authorKind, keys: participantKeysSchema.optional(),
})
export type Participant = z.infer<typeof participantSchema>

type Json = null | string | boolean | number | Json[] | { [key: string]: Json }
const jsonSchema: z.ZodType<Json> = z.lazy(() => z.union([
  z.null(), z.string(), z.boolean(), z.number().finite(), z.array(jsonSchema), z.record(jsonSchema),
]))
export const fieldsSchema = z.record(jsonSchema)
export const freshnessSchema = z.object({
  maxAgeSec: z.number().nonnegative().finite(), swrSec: z.number().nonnegative().finite(),
  sieSec: z.number().nonnegative().finite(),
})
export type Freshness = z.infer<typeof freshnessSchema>
export const observationErrorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('auth_missing_scope'), scope: z.string().min(1), message: z.string() }),
  z.object({ kind: z.literal('not_found'), message: z.string() }),
  z.object({ kind: z.literal('timeout'), message: z.string() }),
  z.object({ kind: z.literal('unavailable'), message: z.string() }),
])
export type ObservationError = z.infer<typeof observationErrorSchema>
const observationBase = z.object({
  entityKey: z.string().min(1), entityType: z.string().min(1), fields: fieldsSchema, observedAt: instantSchema,
  evidenceVersion: z.string().min(1).max(64).optional(),
  source: z.object({ capability: z.string(), command: z.string(), args: z.array(z.string()) }),
  freshness: freshnessSchema,
})
export const observationSchema = z.discriminatedUnion('status', [
  observationBase.extend({ status: z.literal('ok') }),
  observationBase.extend({ status: z.literal('error'), error: observationErrorSchema }),
])
export type Observation = z.infer<typeof observationSchema>

export const obligationStates = ['pending_me', 'waiting_other', 'done', 'ignored', 'snoozed'] as const
const evidenceSchema = z.object({ kind: z.enum(['event', 'observation', 'reply', 'manual']), ref: z.string() })
const doneEvidenceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('observation'), ref: z.string(), terminal: z.literal(true), scope:z.enum(['personal-step','final-instance']).optional() }),
  z.object({ kind: z.literal('reply'), ref: refSchema }),
  z.object({ kind: z.literal('manual'), ref: z.string() }),
])
export const obligationHistorySchema = z.object({
  state: z.enum([...obligationStates, 'released']), occurredAt: instantSchema, reason: z.string(), reasonEn:z.string().optional(), evidence: z.array(evidenceSchema),
})
export const BUILTIN_CATEGORIES = ['approval', 'security', 'incident', 'build', 'mr', 'request', 'commitment', 'waiting', 'life'] as const
export const categories = BUILTIN_CATEGORIES
export type BuiltinCategory = typeof BUILTIN_CATEGORIES[number]
export type Category = BuiltinCategory | (string & {})
export const categorySchema: z.ZodType<Category> = z.string().trim().regex(/^[a-z][a-z0-9_.:-]{0,63}$/u)
export interface CardSignal {
  id: string
  events: [Ref]
  kind: 'notification'
  category: z.infer<typeof categorySchema>
  entityKey: Ref
  via: { recognizer: 'card-url-v1' | (string & {}) }
  occurredAt: string
}
const obligationBase = z.object({
  id: z.string(), direction: z.enum(['owe_other', 'owed_by_other', 'waiting']),
  category: categorySchema,
  conclusion: z.string(), conclusionEn:z.string().optional(), systemOfRecord: z.string(), entityKey: z.string(), dueAt: instantSchema.optional(),
  slaSec: z.number().optional(), pendingSince: instantSchema,
  evidence: z.array(evidenceSchema), streams: z.array(streamSchema),
  priority: z.enum(['P0', 'P1', 'P2', 'P3']), priorityReason: z.string(), history: z.array(obligationHistorySchema),
})
export const obligationSchema = z.discriminatedUnion('state', [
  obligationBase.extend({ state: z.enum(['pending_me', 'waiting_other', 'ignored']) }),
  obligationBase.extend({ state: z.literal('done'), resolution: doneEvidenceSchema }),
  obligationBase.extend({ state: z.literal('snoozed'), resumeState: z.enum(['pending_me', 'waiting_other']),
    until: z.union([z.object({ time: instantSchema }), z.object({ condition: z.string() })]) }),
])
export type Obligation = z.infer<typeof obligationSchema>
export const opSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('send'), text: z.string(), mentions: z.array(participantRefSchema).optional() }),
  z.object({ kind: z.literal('reply'), text: z.string(), target: messageRefSchema.optional(), inThread: z.boolean().optional(), mentions: z.array(participantRefSchema).optional() }),
  z.object({ kind: z.literal('edit'), text: z.string(), target: messageRefSchema.optional() }),
  z.object({ kind: z.literal('recall'), target: messageRefSchema }),
  z.object({ kind: z.literal('react'), emoji: z.string(), target: messageRefSchema.optional() }),
  z.object({ kind: z.literal('markRead'), target: messageRefSchema.optional() }),
])
export type Op = z.infer<typeof opSchema>

// Only the outbound ledger accepts action descriptors. Session connectors
// continue to accept the narrower chat Op. The digest binds the full writer input.
export const outboundOpSchema = z.union([opSchema, z.object({
  kind: z.literal('action'), action: z.string().min(1), digest: z.string().regex(/^[a-f0-9]{64}$/u),
  summary: z.string(),
}).strict()])
export type OutboundOp = z.infer<typeof outboundOpSchema>
export const outboundStates = ['draft', 'approved', 'submitted', 'confirmed', 'unknown', 'denied', 'unsupported'] as const
export const redLineCodes = [
  'sensitive_disclosure',
  'business_write',
  'git_push_or_mr',
  'first_contact',
  'commitment',
  'large_audience',
] as const
export const redLineCodeSchema = z.enum(redLineCodes)
export type RedLineCode = z.infer<typeof redLineCodeSchema>
export const initiativeLevels = [0, 1, 2, 3, 4] as const
export type InitiativeLevel = typeof initiativeLevels[number]
export const legacyInitiatives = ['strict', 'normal', 'proactive'] as const
export type LegacyInitiative = typeof legacyInitiatives[number]
export const initiatives = legacyInitiatives
export const initiativeLevelSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
])
export const initiativeSchema = z.union([initiativeLevelSchema, z.enum(legacyInitiatives)])
export type Initiative = z.infer<typeof initiativeSchema>

export function normalizeInitiative(value: Initiative | number | string): InitiativeLevel {
  if (value === 0 || value === 'strict') return 0
  if (value === 1 || value === 'normal') return 1
  if (value === 2 || value === 'proactive') return 2
  if (value === 3) return 3
  if (value === 4) return 4
  throw new RangeError(`Invalid initiative value: ${String(value)}`)
}

export function legacyInitiativeFromLevel(level: InitiativeLevel): LegacyInitiative {
  if (level <= 0) return 'strict'
  if (level === 1) return 'normal'
  return 'proactive'
}

export const BUILTIN_SEND_CHANNELS: readonly string[] = []
export const sendChannels = BUILTIN_SEND_CHANNELS
export type BuiltinSendChannel = string
export type SendChannel = BuiltinSendChannel
export type ExtensibleSendChannel = BuiltinSendChannel | (string & {})
export const sendChannelSchema: z.ZodType<ExtensibleSendChannel> = z.string().trim().regex(/^[a-z][a-z0-9_.:-]{0,63}$/u)

export const actionReversibilities = ['reversible', 'irreversible'] as const
export type ActionReversibility = typeof actionReversibilities[number]

export const DOMAIN_ACTION_INTENT_KINDS = [
  'im.message',
  'calendar.event',
  'doc.patch',
  'forge.pr',
  'ticket.transition',
  'mail.send',
] as const
export type DomainActionIntentKind = typeof DOMAIN_ACTION_INTENT_KINDS[number]

export const imMessageDomainIntentSchema = z.object({
  kind: z.literal('im.message'),
  channel: sendChannelSchema,
  target: z.string().trim().min(1),
  op: opSchema.optional(),
  text: z.string().optional(),
  replyTo: messageRefSchema.optional(),
  inThread: z.boolean().optional(),
  mentions: z.array(participantRefSchema).optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
  reversibility: z.enum(actionReversibilities).optional(),
  redLines: z.array(redLineCodeSchema).default([]),
}).strict()

export const calendarEventDomainIntentSchema = z.object({
  kind: z.literal('calendar.event'),
  channel: sendChannelSchema,
  target: z.string().trim().min(1),
  operation: z.enum(['create', 'update', 'cancel', 'rsvp']),
  eventId: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1).optional(),
  startIso: instantSchema.optional(),
  endIso: instantSchema.optional(),
  attendees: z.array(z.string().trim().min(1)).optional(),
  description: z.string().optional(),
  location: z.string().optional(),
  rsvpStatus: z.enum(['accept', 'decline', 'tentative']).optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
  reversibility: z.enum(actionReversibilities).optional(),
  redLines: z.array(redLineCodeSchema).default([]),
}).strict()

export const docPatchDomainIntentSchema = z.object({
  kind: z.literal('doc.patch'),
  channel: sendChannelSchema,
  target: z.string().trim().min(1),
  docId: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1).optional(),
  operation: z.enum(['append', 'replace', 'patch', 'create']).default('patch'),
  markdown: z.string().optional(),
  patch: z.string().optional(),
  section: z.string().optional(),
  expectedRevision: z.string().optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
  reversibility: z.enum(actionReversibilities).optional(),
  redLines: z.array(redLineCodeSchema).default([]),
}).strict()

export const forgePrDomainIntentSchema = z.object({
  kind: z.literal('forge.pr'),
  channel: sendChannelSchema,
  target: z.string().trim().min(1),
  operation: z.enum(['git_push', 'open_pr', 'open_mr', 'pr_comment', 'pr_merge']),
  repo: z.string().trim().min(1),
  number: z.number().int().positive().optional(),
  title: z.string().optional(),
  body: z.string().optional(),
  headBranch: z.string().trim().min(1).optional(),
  baseBranch: z.string().trim().min(1).optional(),
  remote: z.string().trim().min(1).optional(),
  method: z.enum(['merge', 'squash', 'rebase']).optional(),
  worktreePath: z.string().trim().min(1).optional(),
  expectedHeadSha: z.string().trim().min(1).optional(),
  expectedBranch: z.string().trim().min(1).optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
  reversibility: z.enum(actionReversibilities).optional(),
  redLines: z.array(redLineCodeSchema).default(['git_push_or_mr']),
}).strict()

export const ticketTransitionDomainIntentSchema = z.object({
  kind: z.literal('ticket.transition'),
  channel: sendChannelSchema,
  target: z.string().trim().min(1),
  system: z.string().trim().min(1),
  ticketId: z.string().trim().min(1),
  transition: z.string().trim().min(1),
  comment: z.string().optional(),
  fields: z.record(z.string(), z.unknown()).optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
  reversibility: z.enum(actionReversibilities).optional(),
  redLines: z.array(redLineCodeSchema).default(['business_write']),
}).strict()

export const mailSendDomainIntentSchema = z.object({
  kind: z.literal('mail.send'),
  channel: sendChannelSchema,
  target: z.string().trim().min(1),
  to: z.array(z.string().trim().min(1)).min(1),
  cc: z.array(z.string().trim().min(1)).optional(),
  subject: z.string().trim().min(1),
  body: z.string(),
  replyToMessageId: z.string().trim().min(1).optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
  reversibility: z.enum(actionReversibilities).optional(),
  redLines: z.array(redLineCodeSchema).default([]),
}).strict()

export const domainActionIntentSchema = z.discriminatedUnion('kind', [
  imMessageDomainIntentSchema,
  calendarEventDomainIntentSchema,
  docPatchDomainIntentSchema,
  forgePrDomainIntentSchema,
  ticketTransitionDomainIntentSchema,
  mailSendDomainIntentSchema,
])
export type DomainActionIntent = z.infer<typeof domainActionIntentSchema>
export type DomainActionIntentInput = z.input<typeof domainActionIntentSchema>

const actionIntentShapeSchema = z.object({
  channel: sendChannelSchema,
  kind: z.string().trim().min(1).optional(),
  action: z.string().trim().min(1).optional(),
  target: z.string().trim().min(1).optional(),
  targetRef: z.string().trim().min(1).optional(),
  payload: z.record(z.string(), z.unknown()).default({}),
  idempotencyKey: z.string().trim().min(1).optional(),
  reversibility: z.enum(actionReversibilities).optional(),
  redLines: z.array(redLineCodeSchema).default([]),
  op: opSchema.optional(),
  domainIntent: domainActionIntentSchema.optional(),
}).strict()

export interface ActionIntent {
  channel: ExtensibleSendChannel
  kind: string
  target: string
  payload: Record<string, unknown>
  redLines: RedLineCode[]
  action?: string
  targetRef?: string
  idempotencyKey?: string
  reversibility?: ActionReversibility
  op?: Op
  domainIntent?: DomainActionIntent
}

const baseActionIntentSchema: z.ZodType<ActionIntent, z.ZodTypeDef, unknown> = actionIntentShapeSchema.superRefine((data, ctx) => {
  if (!data.kind && !data.action && !data.op && !data.domainIntent) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['kind'],
      message: 'ActionIntent requires kind, action, or op',
    })
  }
  if (!data.target && !data.targetRef && !data.domainIntent?.target) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['target'],
      message: 'ActionIntent requires target or targetRef',
    })
  }
}).transform((data): ActionIntent => {
  const resolvedKind = data.kind ?? data.action ?? data.domainIntent?.kind ?? data.op?.kind ?? 'action'
  const resolvedTarget = data.target ?? data.targetRef ?? data.domainIntent?.target ?? ''
  return {
    channel: data.channel,
    kind: resolvedKind,
    target: resolvedTarget,
    payload: data.payload,
    redLines: data.redLines,
    ...(data.action !== undefined ? { action: data.action } : {}),
    ...(data.targetRef !== undefined ? { targetRef: data.targetRef } : {}),
    ...(data.idempotencyKey !== undefined ? { idempotencyKey: data.idempotencyKey } : {}),
    ...(data.reversibility !== undefined ? { reversibility: data.reversibility } : {}),
    ...(data.op !== undefined ? { op: data.op } : {}),
    ...(data.domainIntent !== undefined ? { domainIntent: data.domainIntent } : {}),
  }
})

export function domainActionIntentToActionIntent(input: DomainActionIntent | DomainActionIntentInput): ActionIntent {
  const domainIntent = domainActionIntentSchema.parse(input)
  const { channel, kind, target, idempotencyKey, reversibility, redLines, ...rest } = domainIntent
  const resolvedKind = domainIntent.kind === 'forge.pr' ? domainIntent.operation : kind
  const payload: Record<string, unknown> = { ...rest }
  if (domainIntent.kind === 'im.message') {
    const op = domainIntent.op ?? (
      domainIntent.replyTo
        ? {
            kind: 'reply' as const,
            text: domainIntent.text ?? '',
            target: domainIntent.replyTo,
            ...(domainIntent.inThread !== undefined ? { inThread: domainIntent.inThread } : {}),
            ...(domainIntent.mentions !== undefined ? { mentions: domainIntent.mentions } : {}),
          }
        : {
            kind: 'send' as const,
            text: domainIntent.text ?? '',
            ...(domainIntent.mentions !== undefined ? { mentions: domainIntent.mentions } : {}),
          }
    )
    return {
      channel,
      kind: resolvedKind,
      target,
      payload,
      redLines,
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      ...(reversibility !== undefined ? { reversibility } : {}),
      op,
      domainIntent,
    }
  }
  return {
    channel,
    kind: resolvedKind,
    target,
    payload,
    redLines,
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    ...(reversibility !== undefined ? { reversibility } : {}),
    domainIntent,
  }
}

export const actionIntentSchema: z.ZodType<ActionIntent, z.ZodTypeDef, unknown> = z.union([
  baseActionIntentSchema,
  domainActionIntentSchema.transform(domainActionIntentToActionIntent),
])
export const replyWaitStatuses = ['waiting', 'answered', 'answered_unverified', 'expired'] as const
export const replyWaitStatusSchema = z.enum(replyWaitStatuses)
export type ReplyWaitStatus = z.infer<typeof replyWaitStatusSchema>
export const outboundIntentSchema = z.object({
  idempotencyKey: z.string().min(1), target: streamSchema, op: opSchema, grant: z.string(), state: z.enum(outboundStates),
  occurredAt: instantSchema, receipt: refSchema.optional(), deeplink: z.string().optional(),
})
export type OutboundIntent = z.infer<typeof outboundIntentSchema>
export type { Verdict } from './contract/verdict.ts'
