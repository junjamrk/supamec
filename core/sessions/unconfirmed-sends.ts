import { isChatDelivery } from '../outbound/gate-helpers.ts'
import { UNCONFIRMED_SEND_MS, type OutboundIntentRecord } from '../outbound/intent-types.ts'
import type { AutomationResult } from '../proactivity/automation-results.ts'
import type { Store } from '../storage/store.ts'
import { sessionId, type StreamSeed, type UnconfirmedSend } from './model.ts'
import { ownerSpoke } from './reply-context.ts'
import { sessionChanges } from './streams.ts'

/** Messages in the owner's name that may or may not have arrived. Once the owner's own words show up later in the
 * conversation, whether this message or another, there is nothing left to tell. */
export function unconfirmedSends(store: Store, seed: StreamSeed, unknown: readonly OutboundIntentRecord[], now: number) {
  const open = unknown.filter(row => seed.streams.includes(row.target) && (row.op.kind === 'send' || row.op.kind === 'reply') &&
    isChatDelivery({ store: store.outbound }, row) &&
    row.submittedAt !== null && now - row.submittedAt <= UNCONFIRMED_SEND_MS)
  if (!open.length) return []
  const spoken = Math.max(0, ...sessionChanges(store, seed).filter(ownerSpoke).map(({ message }) => message.at))
  return open.filter(row => spoken < row.submittedAt! - 5000)
}

export function unconfirmedNotices(store: Store, owner: string, seed: StreamSeed, now: number): (AutomationResult & { unconfirmedSend: UnconfirmedSend })[] {
  const id = sessionId(seed)
  const unknown = store.outbound.listIntents(owner, { project: 'session/' + id, state: 'unknown' })
  return unconfirmedSends(store, seed, unknown, now).map(row => {
    const text = row.effectiveText ?? (row.op.kind === 'send' || row.op.kind === 'reply' ? row.op.text : '')
    const accepted = row.evidence?.kind === 'provider_accepted'
    const known = accepted ? '来源说已经收下，但没能读回来核对。' : '发送时中断了，没能确认对方有没有收到。'
    return {
      kind: 'result', id: 'send-unconfirmed/' + row.idempotencyKey, sessionId: id, routineId: 'outbound', agentSpecId: '',
      at: row.submittedAt!, title: '这条消息可能已经发出', session: true, briefing: false, lines: [],
      text: `「${text}」${known}请先看一眼原会话：已经在那里就不用管，没有的话再发一次。`,
      unconfirmedSend: { id: row.idempotencyKey, text, accepted },
    }
  })
}
