import { z } from 'zod'
import type { SourceService } from '../connectors/source-service.ts'
import type { Store } from '../storage/store.ts'
import type { OutboundIntentRecord } from '../outbound/intents.ts'
import type { StreamSeed } from './model.ts'

const channel = z.enum(['needs', 'suggest'])
const origin = z.union([
  z.tuple([z.literal('inbound'), z.string(), z.string(), channel]),
  z.tuple([z.literal('automation'), z.string(), z.string().min(1), z.string().min(1)]),
])
export type CardChannel = z.infer<typeof channel>

export function cardOf(intent: OutboundIntentRecord) {
  if (!intent.sendChannel?.startsWith('source.') || !intent.project.startsWith('session/')) return
  try {
    const parsed = origin.safeParse(JSON.parse(intent.sourceRef))
    if (!parsed.success || intent.project !== 'session/' + parsed.data[1]) return
    const [kind, sessionId, id, detail] = parsed.data
    return kind === 'inbound'
      ? { sessionId, messageId: id, channel: detail }
      : { sessionId, channel: 'needs' as const }
  } catch {
    return
  }
}

export function pauseSuggestions(store: Store, owner: string, id: string, nowMs: number) {
  store.rawDb.prepare(`INSERT INTO session_suggestion_pauses VALUES (?,?,?)
    ON CONFLICT(owner,session_id) DO UPDATE SET until_ms = excluded.until_ms`)
    .run(owner, id, nowMs + 30 * 86_400_000)
}

export function suggestionsPaused(store: Store, owner: string, id: string, nowMs: number) {
  return Boolean(store.rawDb.prepare(`SELECT 1 FROM session_suggestion_pauses
    WHERE owner = ? AND session_id = ? AND until_ms > ?`).get(owner, id, nowMs))
}

export function currentDelivery(sources: SourceService | undefined, seed: StreamSeed, intent: OutboundIntentRecord) {
  const member = seed.key[2]
  return Boolean(member && intent.sendChannel && seed.streams.length === 1 && seed.streams[0] === intent.target &&
    sources?.matchesDelivery(seed.readers ?? [seed.source.id], member, intent.target, intent.sendChannel, intent.grantVersion))
}

export function* pendingCards(store: Store, owner: string) {
  for (const intent of store.outbound.listIntents(owner, { state: 'draft', order: 'desc' })) {
    if (intent.autonomy === 'silent_auto' || intent.autonomy === 'observe') continue
    const card = cardOf(intent)
    if (!card) continue
    const attention = intent.autonomy === 'auto_undo' ? 'undoable' as const : card.channel
    yield { card, attention, intent }
  }
}
