import { z } from 'zod'
import { refSchema } from '../domain.ts'
import type { ChatLine } from '../derive/chat-intake-types.ts'
import type { ChatLane } from '../derive/chat-cross-room.ts'
import type { Store } from '../storage/store.ts'
import { rubricVersion } from './rubric.ts'

const row = z.object({
  event: refSchema, scope: z.string(), version: z.string(), occurred: z.string(),
  summary: z.string(), quote: z.string(),
})

/** A literal shared reference only nominates a candidate. It never establishes an association. */
function identifiers(text: string) {
  return new Set(text.match(/\b[A-Z][A-Z0-9_]{1,20}-\d{1,12}\b|\b[\w.-]+\/[\w.-]+#\d{1,12}\b|https?:\/\/[^\s<>"'\u3000-\u303f]{1,256}/gu) ?? [])
}

export function references(store: Store, lane: ChatLane, messages: ChatLine[]) {
  const terms = new Map(messages.map(m => [m.id, identifiers(m.text)]))
  const wanted = new Set([...terms.values()].flatMap(set => [...set]))
  if (!wanted.size) return []
  const { owner, connector } = lane.scope
  const latest = messages.map(m => m.at).sort().at(-1)!
  const candidates = store.rawDb.prepare(`SELECT f.event,f.scope,f.version,i.occurred,f.summary,f.quote
    FROM reading_findings f JOIN reading_items i USING(scope,version,event)
    WHERE f.owner=? AND i.source<>? AND i.rules IS NULL AND i.occurred<=? AND i.rubric=?
      AND f.kind IN ('task','commitment','change','decision','knowledge')
      AND EXISTS(SELECT 1 FROM json_each(?) WHERE instr(f.quote,value)>0)
    ORDER BY i.occurred DESC,f.recorded DESC LIMIT 12`)
    .all(owner, connector, latest, rubricVersion, JSON.stringify([...wanted]))
  return candidates.flatMap(raw => {
    const item = row.parse(raw)
    const common = [...identifiers(item.quote)].filter(word => wanted.has(word))
    const matches = messages.filter(m => m.at >= item.occurred && common.some(word => terms.get(m.id)?.has(word)))
    return matches.length ? [{ ...item, messages: matches.map(m => m.id) }] : []
  })
}
