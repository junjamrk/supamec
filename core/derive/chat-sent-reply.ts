import type { Ref } from '../domain.ts'
import type { SourceReply } from '../outbound/intent-types.ts'
import type { Store } from '../storage/store.ts'
import { readingEvidence, readingLine } from '../reading/artifacts.ts'
import type { ChatLane } from './chat-cross-room.ts'
import { chatPromptVersion, digest, type ChatItem } from './chat-intake.ts'

/** The delivery behind this message, once the source has confirmed it. */
function deliveredReply(store: Store, owner: string, event: Ref) {
  const row = store.rawDb.prepare(`SELECT idempotency_key FROM personal_outbound_intents
    WHERE owner=? AND state='confirmed' AND data->>'receipt'=?`).get(owner, event)
  const intent = row && store.outbound.getIntent(owner, String(row.idempotency_key))
  return intent && (intent.op.kind === 'send' || intent.op.kind === 'reply')
    ? { reply: intent.sourceReply, text: intent.op.text } : undefined
}

/**
 * A reply drafted for a matter has left. The agent that drafted it already said whether it leaves anything owed, so
 * the matter closes or moves on without another question. The confirmation and the message come back in either order;
 * this runs on both and does nothing until it has the two, or when the matter is already closed.
 *
 * Returns the matter to rewrite.
 */
export function recordSentReply(store: Store, lane: ChatLane, version: string, event: Ref,
  itemOf: (id: string) => ChatItem | undefined): string | undefined {
  const row = readingEvidence(store, lane, event)
  const line = row?.isSelf ? readingLine(lane, row) : undefined
  const sent = line && deliveredReply(store, lane.scope.owner, event)
  const task: SourceReply['task'] = sent?.reply?.task
  if (!line || !sent || !task || sent.reply?.followUp || task.scope !== lane.key || task.version !== version) return
  const item = itemOf(task.item)
  const quote = sent.text.trim().slice(0, 240)
  if (!item || item.data.state === 'done' || item.data.pendingSince > line.at || !line.text.includes(quote)
    || store.chats.signals(lane.key, version, task.item).some(({ signal }) => signal.anchor === event)) return
  const settled = sent.reply?.settles === true
  const kind = settled ? 'resolution' : 'commitment'
  store.chats.save(lane.key, version, { root: item.anchor, proofs: [], signal: {
    id: digest([task.item, event, kind]), anchor: event, item: task.item, peer: item.peer, kind,
    progress: settled ? 'done' : 'progress', summary: quote.slice(0, 80), quote, dueAt: null, confidence: 'high',
    urgency: item.urgency, tier: settled ? 'L0' : item.tier, at: line.at, position: line.position,
    model: 'reply_draft', promptVersion: chatPromptVersion,
  } })
  return task.item
}
