import { askReason } from './ask-reasons.ts'
import { readingNotice } from './reading-notices.ts'
import { MAX_PULSE_GAP_MS } from '../outbound/undo.ts'
import { outboundStates } from '../domain.ts'
import { automationResult } from '../proactivity/automation-results.ts'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { autonomyLevelSchema } from '../policy/autonomy.ts'
import { sessionAvatarSchema } from './avatar.ts'

export const sessionKind = z.enum(['superagent', 'brain', 'assistant', 'person', 'group', 'connection', 'worktree', 'app'])
export const attentionKind = z.enum(['needs', 'undoable', 'suggest', 'working', 'quiet'])
export const sessionIdSchema = z.string().max(200).regex(/^[a-z0-9][a-z0-9._-]*:[a-z]+:[A-Za-z0-9_-]+$/)
export const sourceSchema = z.object({ id: z.string(), label: z.string() })
/** Why Core stopped an installed app. Clients say it in the owner's language. */
export const appStopped = z.enum(['repeated_crash', 'integrity_mismatch'])
const strings = z.array(z.string())
export const obligationReplySchema = z.object({
  id: z.string(), status: z.enum(['submitted', 'unknown', 'confirmed']),
})
export type ObligationReply = z.infer<typeof obligationReplySchema>
export const sessionRecordSchema = z.object({
  id: sessionIdSchema, owner: z.string(), scenario: z.string(), kind: sessionKind,
  title: z.string(), subtitle: z.string().optional(), source: sourceSchema.optional(),
  parent: z.string().optional(), surface: z.string(), attention: attentionKind,
  attentionCount: z.number().int().nonnegative(), level: autonomyLevelSchema.nullable(),
  aiLabel: z.boolean().optional(), canDeliver: z.boolean().optional(), remote: z.boolean().optional(),
  obligationReplies: z.array(obligationReplySchema).optional(),
  muted: z.boolean(), pinned: z.boolean(), updatedAt: z.number().int(),
  /** False for an assistant that waits behind "add". It can still be given work. */
  listed: z.literal(false).optional(),
  avatar: sessionAvatarSchema,
  /** Members of a group conversation, as its source last reported them. */
  memberCount: z.number().int().nonnegative().optional(),
  /** Set while a fault keeps an installed app from running. Absent for an app that can run. */
  stopped: appStopped.optional(),
  specId: z.string().optional(), packId: z.string().optional(), foregroundSpecId: z.string().optional(),
  runIds: strings.optional(), streams: strings.optional(), authors: strings.optional(), episodeIds: strings.optional(),
})
export type SessionRecord = z.infer<typeof sessionRecordSchema>
export const sessionPatchSchema = z.object({
  aiLabel: z.boolean().optional(),
  level: autonomyLevelSchema.nullable().optional(),
  muted: z.boolean().optional(),
  pinned: z.boolean().optional(),
  listed: z.boolean().optional(),
  foregroundSpecId: z.string().min(1).max(256).nullable().optional(),
}).strict()
export type SessionPatch = z.infer<typeof sessionPatchSchema>
/** A part of a message that is not text. Core sends the kind; clients say it in the owner's language. */
export const messagePartKind = z.enum(['image', 'file', 'card', 'quote'])
/** An app the message is about. `previewUrl` answers with its pages and what the owner still has to approve. */
export const appPreviewSchema = z.object({
  appId: z.string(), buildId: z.string().optional(), name: z.string(), description: z.string(),
  tabs: z.array(z.object({ id: z.string(), title: z.string() })),
  snapshotSha256: z.string(), previewUrl: z.string(), grantId: z.string().optional(),
})
export const messageSchema = z.object({
  id: z.string(), stream: z.string(), author: z.string(), name: z.string(),
  text: z.string(), isSelf: z.boolean(), at: z.number().int(),
  /** The kinds of the message's parts that are not text, in order. Absent when there are none. */
  parts: z.array(messagePartKind).optional(),
  reference: z.string().optional(), verificationBadge: z.string().optional(),
  appPreview: appPreviewSchema.optional(),
})
export type SessionMessage = z.infer<typeof messageSchema>
export const deliveryDecisionSchema = z.object({
  decision: z.enum(['approve', 'reject', 'pause_suggestions', 'visible']),
  version: z.number().int().positive(),
  acknowledgedRedLines: z.boolean().optional(),
  continuousMs: z.number().int().nonnegative().max(MAX_PULSE_GAP_MS).optional(),
}).strict()
export type DeliveryDecision = z.infer<typeof deliveryDecisionSchema>

export const sessionDeliverySchema = z.object({
  id: z.string(), state: z.enum(outboundStates), level: autonomyLevelSchema,
  text: z.string(), redLines: z.array(z.string()),
  reasons: z.array(askReason).optional().describe('Why this waits for the owner, when there is more to say than the level.'),
  version: z.number().int(),
  createdAt: z.number().int(), receipt: z.string().optional(), evidence: z.string().optional(),
  channel: z.enum(['needs', 'suggest']).optional(), messageId: z.string().optional(),
  undo: z.object({
    phase: z.enum(['waiting', 'counting', 'elapsed', 'closed']),
    remainingMs: z.number().int().nonnegative(), visibleMs: z.number().int().nonnegative(),
  }).optional(),
})
const sessionCard = z.object({
  displayName: z.string(), aliases: strings, title: z.string().optional(), organization: z.string().optional(),
  waitingOnMe: z.number().int(), waitingOnThem: z.number().int(),
  received: z.number().int(), sent: z.number().int(),
  evidence: z.array(z.object({ id: z.string(), at: z.number().int(), direction: z.enum(['inbound', 'outbound']) })),
})

/** `id` settles it (`resolveIntent`). `accepted` means the source took the message but could not be read back. */
export const unconfirmedSendSchema = z.object({ id: z.string(), text: z.string(), accepted: z.boolean() })
export type UnconfirmedSend = z.infer<typeof unconfirmedSendSchema>

export const sessionDetailSchema = z.object({
  person: sessionCard.optional(),
  delivery: sessionDeliverySchema.optional(),
  replyRevision: z.string().optional(),
  results: z.array(automationResult.extend({
    unconfirmedSend: unconfirmedSendSchema.optional().describe('The message a notice about an unconfirmed send is about.'),
  })),
  reading: z.array(readingNotice).optional().describe('What reading could not do for the newest messages, and why.'),
  session: sessionRecordSchema, messages: z.array(messageSchema), related: z.array(sessionIdSchema),
  cwd: z.string().optional(),
})
type Projection = {
  scenario: string
  key: readonly string[]
  title: string
  subtitle?: string
  source?: z.infer<typeof sourceSchema>
  parent?: string
  surface: string
  updatedAt: number
  signals?: Partial<Record<Exclude<SessionRecord['attention'], 'quiet'>, number>>
  episodeIds?: string[]
  pendingObligations?: { id: string; actionVersion: string }[]
  obligationReplies?: ObligationReply[]
  entityKeys?: string[]
  runIds?: string[]
  /** The picture an assistant's spec declares. */
  specAvatar?: string | null
  memberCount?: number
}
export type SessionSeed = Projection & (
  | { kind: 'superagent'; specId: string }
  /** `supplied` marks an assistant that came with the product and that the owner has not changed. */
  | { kind: 'assistant'; specId: string; supplied?: boolean }
  | { kind: 'brain' }
  | { kind: 'person' | 'group' | 'connection'; streams: string[]; authors: string[]; readers?: string[]; source: z.infer<typeof sourceSchema>
    /** An earlier release silenced it with a quick mute, which still applies. */
    quickMuted?: boolean }
  | { kind: 'worktree'; cwd: string; runIds: string[]; foregroundSpecId?: string }
  | { kind: 'app'; packId: string; stopped?: z.infer<typeof appStopped> }
)
export type StreamSeed = Extract<SessionSeed, { streams: string[] }>
export type SessionAttribution = { stream?: string; author?: string; runId?: string; entityKey?: string }
export type SessionProvider = { list: (owner: string) => readonly SessionSeed[] }

export function sessionId(seed: Pick<SessionSeed, 'scenario' | 'kind' | 'key'>): string {
  const digest = createHash('sha256').update(JSON.stringify(seed.key)).digest('base64url')
  return `${seed.scenario}:${seed.kind}:${digest}`
}

type Signals = NonNullable<SessionSeed['signals']>
export type AttentionState = { attention: 'quiet'; attentionCount: 0 }
  | { attention: keyof Signals; attentionCount: number }
export type AttentionEvent = { type: 'reconcile'; signals: Signals } | { type: 'clear' }
const priority = ['needs', 'undoable', 'suggest', 'working'] as const

export function transitionAttention(event: AttentionEvent): AttentionState {
  if (event.type === 'reconcile') {
    for (const attention of priority) {
      const count = event.signals[attention] ?? 0
      if (count > 0) return { attention, attentionCount: count }
    }
  }
  return { attention: 'quiet', attentionCount: 0 }
}
