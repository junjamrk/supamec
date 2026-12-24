import { followUpActive } from '../reading/follow-up.ts'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { participantRefSchema, type Change } from '../domain.ts'
import type { SourceService } from '../connectors/source-service.ts'
import type { OutboundIntentRecord, SourceReply } from '../outbound/intent-types.ts'
import type { Store } from '../storage/store.ts'
import { unresolvedEdit } from './archive.ts'
import { cardOf, currentDelivery } from './cards.ts'
import type { Conversation } from './delivery.ts'
import type { SessionMessage, StreamSeed } from './model.ts'
import { pendingReply } from './reply-obligations.ts'
import { sessionChanges, sessionMessages } from './streams.ts'

/**
 * E2 fix: A plain URL string in human-typed chat history does NOT mean untrusted third-party
 * prompt injection! Only forwarded payloads, embedded bot cards/attachments, or explicitly
 * untrusted 3rd-party sources (`F6`) downgrade automatic sending to `ask`.
 */
export function typedBySender(change: Change, opts: { readonly trustedSource?: boolean } = {}): boolean {
  if (opts.trustedSource === false) return false
  return !change.forwardedFrom && !!change.content?.blocks.length && change.content.blocks.every(block =>
    block.type === 'text' && block.spans.every(span =>
      span.type === 'mention' || span.type === 'text' || span.type === 'link'))
}

const UNANSWERED_LIMIT = 20

function digest(values: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex')
}

// A service action attributed to the owner (e.g. changing an expiry timer) is not a reply.
export function ownerSpoke({ message, change }: { message: SessionMessage; change: Change }): boolean {
  return message.isSelf && !!change.content?.blocks.some(block => block.type !== 'system')
}

/** A single window for new messages and older messages edited since the owner spoke. Read one extra row
 * to distinguish exactly twenty messages from a truncated history. Keep referenced parents in the same
 * account and room. They may have been written before the last answer or arrive during the undo period. */
export function unansweredSpan(store: Store, seed: StreamSeed) {
  const recent = sessionChanges(store, seed, UNANSWERED_LIMIT + 1)
  const answeredAt = recent.findLast(ownerSpoke)?.message.at
  const incoming = answeredAt === undefined ? recent : sessionChanges(store, seed, UNANSWERED_LIMIT + 1, answeredAt)
  const span = incoming.filter(item => !item.message.isSelf).slice(-UNANSWERED_LIMIT)
  const ids = new Set(span.map(({ change }) => change.id))
  const parents: Change[] = []
  const member = participantRefSchema.safeParse(seed.key[2]).data
  let missingParent = false
  for (const { change, message } of span) {
    const ref = change.replyTo
    if (!ref || ids.has(ref)) continue
    ids.add(ref)
    const parent = member && (seed.readers ?? [seed.source.id])
      .map(connector => store.archive.current(ref, { connector, sessionOwner: member }))
      .find(row => row?.stream === message.stream && row.content)
    if (parent) parents.push(parent)
    else missingParent = true
  }
  const edit = unresolvedEdit(store, seed, answeredAt ?? 0)
  return { last: recent.at(-1)?.message, span, parents, missingParent, edit, backlog: incoming.length > UNANSWERED_LIMIT }
}

/** Bind the review to the content, not just its text. A file, quote or card may render exactly like
 * the text it replaces. An edit or a parent found during delivery must invalidate the earlier review. */
export function replyHead(store: Store, seed: StreamSeed): string {
  const { last, span, parents, missingParent, edit, backlog } = unansweredSpan(store, seed)
  const fields = (row: Change) => [row.id, row.stream, row.author, row.occurredAt, row.content, row.forwardedFrom, row.replyTo, row.thread]
  return digest([last?.id, last?.text, backlog, edit, missingParent,
    span.map(({ change }) => fields(change)), parents.map(fields)])
}

export function replyContext(store: Store, sources: SourceService | undefined, { record, seed }: Conversation) {
  // The card can outlive any number of cancelled previews. Never search just the latest N intents.
  const card = store.outbound.listIntents(record.owner, {
    project: 'session/' + record.id, state: 'draft', order: 'desc',
  }).find(row => cardOf(row) && currentDelivery(sources, seed, row))
  const sourceReply: SourceReply = {
    head: replyHead(store, seed),
    ...(card && { replaces: { id: card.idempotencyKey, version: card.draftRevision } }),
  }
  const revision = digest([record.owner, record.id, sourceReply, card?.grantVersion])
  return { card, sourceReply, revision }
}

export function currentReply(
  store: Store, sources: SourceService, entry: Conversation, intent: OutboundIntentRecord,
): boolean {
  if (!currentDelivery(sources, entry.seed, intent)) return false
  const card = cardOf(intent)
  if (card && !card.messageId) return true // Scheduled publications have no inbound message.
  const last = sessionMessages(store, entry.seed, 1)[0]
  if (!intent.sourceReply || intent.sourceReply.head !== replyHead(store, entry.seed)) return false
  const followUp = intent.sourceReply.followUp
  if (followUp && (followUp.event !== card?.messageId || !followUpActive(store, intent.owner, entry.record.id, followUp))) return false
  if (card) return followUp?.timerId ? card.messageId === followUp.event : card.messageId === last?.id
  const current = replyContext(store, sources, entry)
  if (!isDeepStrictEqual(current.sourceReply.replaces, intent.sourceReply.replaces)) return false
  const obligations = intent.sourceReply.obligations
  if (obligations && (current.card || !pendingReply(store, entry, obligations))) return false
  const original = current.card
  if (!original) return true
  if (original.autonomy !== 'ask' && original.autonomy !== 'draft') return false
  const messageId = cardOf(original)?.messageId
  return !messageId || (messageId === last?.id && original.sourceReply?.head === intent.sourceReply.head)
}
