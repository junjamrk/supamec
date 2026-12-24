import { z } from 'zod'
import { formatRef, refSchema, type Ref } from '../domain.ts'
import type { ChatLine } from '../derive/chat-intake-types.ts'
import type { ChatLane } from '../derive/chat-cross-room.ts'
import type { Store } from '../storage/store.ts'
import { extractSpecificTokens } from '../perception/indexing/cjk-fts.ts'
import { UnifiedMatterLedger, type MatterSimilarityPort } from '../personal/matters.ts'
import { isNativeMatterVisible } from '../personal/matters-projection.ts'
import { rubricVersion } from './rubric.ts'

const row = z.object({
  event: refSchema,
  scope: z.string(),
  version: z.string(),
  occurred: z.string(),
  summary: z.string(),
  quote: z.string(),
})

export type ReferenceCandidate = {
  event: Ref
  scope: string
  version: string
  occurred: string
  summary: string
  quote: string
  messages: ChatLine['id'][]
  matterId?: string
  kind?: 'reading' | 'matter'
  trusted?: boolean
  via: 'literal_anchor' | 'fts5_facets' | 'hybrid'
}

/** A literal shared reference only nominates a candidate. It never establishes an association. */
function identifiers(text: string) {
  return new Set(
    text.match(/\b[A-Z][A-Z0-9_]{1,20}-\d{1,12}\b|\b[\w.-]+\/[\w.-]+#\d{1,12}\b|https?:\/\/[^\s<>"'\u3000-\u303f]{1,256}/gu) ?? [],
  )
}

/**
 * Plan-to-Nine C2 & C3: Cross-Session & Cross-App Candidate Nomination.
 * 1. Literal shared identifiers (ticket keys, repo#PR, URLs) nominate exact candidates first.
 * 2. When no literal ID matches (ID-less messages such as "蓝桥合同" across chat & email),
 *    nominates top cross-session / cross-app open candidates via CJK FTS5 + normalized write-time
 *    matter facet tags (+ optional similarity port), so the Agent's `same_matter` AND
 *    `wait / order / conflict` rubric always sees cross-app candidates!
 */
export function references(
  store: Store,
  lane: ChatLane,
  messages: ChatLine[],
  opts: { readonly similarityPort?: MatterSimilarityPort; readonly includeSameConnector?: boolean; readonly allowL4?: boolean } = {},
): ReferenceCandidate[] {
  if (!messages.length) return []
  const { owner, connector } = lane.scope
  const latest = messages.map(m => m.at).sort().at(-1)!
  const results: ReferenceCandidate[] = []
  const seenEvents = new Set<string>()

  // 1. Literal identifier recall (cross-app and cross-session)
  const terms = new Map(messages.map(m => [m.id, identifiers(m.text)]))
  const wanted = new Set([...terms.values()].flatMap(set => [...set]))
  if (wanted.size > 0) {
    const scopeClause = opts.includeSameConnector !== false ? 'i.scope<>?' : 'i.source<>?'
    const scopeParam = opts.includeSameConnector !== false ? lane.key : connector
    const candidates = store.rawDb.prepare(`SELECT f.event,f.scope,f.version,i.occurred,f.summary,f.quote
      FROM reading_findings f JOIN reading_items i USING(scope,version,event)
      WHERE f.owner=? AND ${scopeClause} AND i.rules IS NULL AND i.occurred<=? AND i.rubric=?
        AND f.kind IN ('task','commitment','change','decision','knowledge')
        AND EXISTS(SELECT 1 FROM json_each(?) WHERE instr(f.quote,value)>0)
      ORDER BY i.occurred DESC,f.recorded DESC LIMIT 12`)
      .all(owner, scopeParam, latest, rubricVersion, JSON.stringify([...wanted]))
    for (const raw of candidates) {
      const item = row.parse(raw)
      const common = [...identifiers(item.quote)].filter(word => wanted.has(word))
      const matches = messages.filter(m => m.at >= item.occurred && common.some(word => terms.get(m.id)?.has(word)))
      if (!matches.length || seenEvents.has(item.event)) continue
      seenEvents.add(item.event)
      results.push({ ...item, messages: matches.map(m => m.id), via: 'literal_anchor' })
    }
  }

  // 2. ID-less cross-session & cross-app candidate nomination via CJK FTS5 + normalized facets
  const msgFacets = new Map(messages.map(m => [m.id, new Set(extractSpecificTokens(m.text))]))
  const allTokens = [...new Set([...msgFacets.values()].flatMap(s => [...s]))]
  if (allTokens.length === 0) return results

  // 2a. Query Unified Matter Ledger FTS5 + facets for cross-app open matters linked to reading items
  const hasMatters = Boolean(
    store.rawDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='matters'").get(),
  )
  if (hasMatters) {
    const ledger = new UnifiedMatterLedger(store.rawDb, { similarityPort: opts.similarityPort })
    const combinedQuery = messages.map(m => m.text).join('\n')
    const currentSessionId = lane.scope.session ?? lane.scope.stream
    const nominated = ledger.nominateCrossAppCandidates(owner, {
      text: combinedQuery,
      excludeSessionId: currentSessionId,
      limit: 6,
    })
    const lookupFinding = store.rawDb.prepare(`
      SELECT f.event,f.scope,f.version,i.occurred,f.summary,f.quote
      FROM reading_findings f JOIN reading_items i USING(scope,version,event)
      WHERE f.owner=? AND i.scope<>? AND i.rules IS NULL AND i.occurred<=? AND i.rubric=?
        AND (f.event=? OR EXISTS(SELECT 1 FROM json_each(?) WHERE value=f.event))
      ORDER BY i.occurred DESC LIMIT 1
    `)
    for (const cand of nominated) {
      // Never nominate a matter belonging exclusively to the current stream/session as a cross-app outside candidate!
      if (
        cand.matter.primarySessionId === lane.scope.stream
        || cand.matter.primarySessionId === lane.scope.session
        || (cand.matter.sessionIds.includes(lane.scope.stream) && cand.matter.sessionIds.length <= 1)
      ) {
        continue
      }
      const candidateRefs = cand.matter.evidence.map(e => String(e.ref)).concat(cand.matter.entityRefs.map(String))
      const raw = candidateRefs.length
        ? lookupFinding.get(
            owner, lane.key, latest, rubricVersion, candidateRefs[0]!, JSON.stringify(candidateRefs),
          )
        : undefined
      const parsed = raw ? row.safeParse(raw) : null
      if (parsed?.success) {
        if (seenEvents.has(parsed.data.event)) continue
        const matchedMsgs = messages.filter(m => {
          if (m.at < parsed.data.occurred) return false
          const toks = msgFacets.get(m.id)
          if (!toks?.size) return false
          return cand.matchedFacets.some(f => toks.has(f)) || extractSpecificTokens(cand.matter.title).some(t => toks.has(t))
        })
        if (!matchedMsgs.length) continue
        seenEvents.add(parsed.data.event)
        results.push({
          ...parsed.data,
          messages: matchedMsgs.map(m => m.id),
          matterId: cand.matter.matterId,
          kind: 'reading',
          trusted: !cand.matter.touchedByUntrustedSource,
          via: cand.via === 'hybrid' ? 'hybrid' : 'fts5_facets',
        })
        continue
      }

      // Blocker #6 fix: Centralize origin (`chat`/`chat_signals`/`responsibility_loops`),
      // mute, and L4 sensitivity verification via `isNativeMatterVisible`!
      if (!isNativeMatterVisible(store.rawDb, owner, cand.matter, {
        isMuted: q => Boolean(store.funnel.isMuted(owner, {
          ...(q.stream ? { stream: q.stream } : {}),
          ...(q.sender ? { sender: q.sender } : {}),
        })),
        allowL4: opts.allowL4,
      })) {
        continue
      }

      const occurredIso = new Date(cand.matter.createdAtMs).toISOString()
      const matchedMsgs = messages.filter(m => {
        if (m.at < occurredIso) return false
        const toks = msgFacets.get(m.id)
        if (!toks?.size) return false
        return cand.matchedFacets.some(f => toks.has(f))
          || extractSpecificTokens(`${cand.matter.title} ${cand.matter.summary}`).some(t => toks.has(t))
      })
      if (!matchedMsgs.length) continue
      const firstRef = candidateRefs.find(r => refSchema.safeParse(r).success)
      const eventRef: Ref = firstRef
        ? (firstRef as Ref)
        : formatRef({ platform: 'matters', tenant: 'default', kind: 'entity', nativeId: cand.matter.matterId })
      const dedupeKey = `matter:${cand.matter.matterId}`
      if (seenEvents.has(dedupeKey) || seenEvents.has(eventRef)) continue
      seenEvents.add(dedupeKey)
      seenEvents.add(eventRef)
      results.push({
        event: eventRef,
        scope: `matter:${cand.matter.matterId}`,
        version: 'matter-v1',
        occurred: occurredIso,
        summary: cand.matter.title,
        quote: (cand.matter.evidence[0]?.excerpt ?? cand.matter.summary) || cand.matter.title,
        messages: matchedMsgs.map(m => m.id),
        matterId: cand.matter.matterId,
        kind: 'matter',
        trusted: !cand.matter.touchedByUntrustedSource,
        via: cand.via === 'hybrid' ? 'hybrid' : 'fts5_facets',
      })
    }
  }

  // 2b. Fallback lexical + facet nomination across recent cross-session/cross-app reading_findings
  const recentFindings = store.rawDb.prepare(`
    SELECT f.event,f.scope,f.version,i.occurred,f.summary,f.quote
    FROM reading_findings f JOIN reading_items i USING(scope,version,event)
    WHERE f.owner=? AND i.scope<>? AND i.rules IS NULL AND i.occurred<=? AND i.rubric=?
      AND f.kind IN ('task','commitment','change','decision','knowledge')
    ORDER BY i.occurred DESC,f.recorded DESC LIMIT 40
  `).all(owner, lane.key, latest, rubricVersion)

  const scoredFindings: Array<{ item: z.infer<typeof row>; score: number; matches: ChatLine['id'][] }> = []
  for (const raw of recentFindings) {
    const parsed = row.safeParse(raw)
    if (!parsed.success || seenEvents.has(parsed.data.event)) continue
    const itemTokens = new Set(extractSpecificTokens(`${parsed.data.summary} ${parsed.data.quote}`))
    if (!itemTokens.size) continue
    let bestOverlap = 0
    const matches: ChatLine['id'][] = []
    for (const m of messages) {
      if (m.at < parsed.data.occurred) continue
      const mToks = msgFacets.get(m.id)
      if (!mToks?.size) continue
      let overlap = 0
      for (const t of mToks) if (itemTokens.has(t)) overlap += 1
      if (overlap > 0) {
        matches.push(m.id)
        if (overlap > bestOverlap) bestOverlap = overlap
      }
    }
    if (matches.length > 0 && bestOverlap >= 1) {
      scoredFindings.push({ item: parsed.data, score: bestOverlap / Math.max(1, Math.min(itemTokens.size, 6)), matches })
    }
  }

  scoredFindings.sort((a, b) => b.score - a.score || b.item.occurred.localeCompare(a.item.occurred))
  for (const hit of scoredFindings.slice(0, 6)) {
    if (seenEvents.has(hit.item.event)) continue
    seenEvents.add(hit.item.event)
    results.push({ ...hit.item, messages: hit.matches, via: 'fts5_facets' })
  }

  return results
}
