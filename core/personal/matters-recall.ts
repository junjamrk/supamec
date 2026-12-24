import type { DatabaseSync } from 'node:sqlite'
import type { MatterRecord } from '../contracts/plan-to-nine.ts'
import { extractSpecificTokens } from '../perception/indexing/cjk-fts.ts'
import {
  hasTable,
  parseJsonArray,
  type MatterCandidateMatch,
  type MatterSimilarityPort,
} from './matters-types.ts'
import { isSourceBackedMatterOrigin } from './matters-projection.ts'

export interface RecallHost {
  readonly db: DatabaseSync
  readonly similarityPort?: MatterSimilarityPort
  mapMatter(row: Record<string, unknown>): MatterRecord
}

/**
 * Plan-to-Nine C2 & C3: Cross-App ID-Less Candidate Nomination.
 * Combines:
 * 1. SQLite FTS5 (`matter_fts`) with CJK bigram + English tokens
 * 2. Normalized write-time matter facet overlap (`facets_json`)
 * 3. Optional similarity port (`MatterSimilarityPort`)
 */
export function nominateCrossAppMatterCandidates(
  host: RecallHost,
  owner: string,
  input: {
    readonly text: string
    readonly excludeMatterIds?: readonly string[]
    readonly excludeSessionId?: string
    readonly limit?: number
  },
): readonly MatterCandidateMatch[] {
  const limit = Math.max(1, Math.min(20, input.limit ?? 8))
  const excluded = new Set(input.excludeMatterIds ?? [])
  const queryTokens = extractSpecificTokens(input.text)
  if (!queryTokens.length) return []

  const scores = new Map<
    string,
    {
      matter: MatterRecord
      ftsScore: number
      facetScore: number
      simScore: number
      matchedFacets: Set<string>
    }
  >()

  // Stage 1: FTS5 lexical recall (CJK bigrams + alphanumeric tokens)
  if (hasTable(host.db, 'matter_fts')) {
    const ftsQuery = queryTokens
      .slice(0, 12)
      .map(tok => `"${tok.replace(/"/g, '""')}"`)
      .join(' OR ')
    if (ftsQuery) {
      try {
        const ftsRows = host.db.prepare(`
          SELECT m.*, bm25(matter_fts) AS rank
          FROM matter_fts
          JOIN matters m ON m.matter_id = matter_fts.matter_id AND m.owner = matter_fts.owner
          WHERE matter_fts.owner = ?
            AND matter_fts MATCH ?
            AND m.status NOT IN ('resolved', 'cancelled', 'ignored')
          ORDER BY rank ASC
          LIMIT ?
        `).all(owner, ftsQuery, limit * 3) as Array<Record<string, unknown>>

        for (const row of ftsRows) {
          const matter = host.mapMatter(row)
          if (excluded.has(matter.matterId)) continue
          if (input.excludeSessionId && matter.primarySessionId === input.excludeSessionId && matter.sessionIds.length <= 1) {
            continue
          }
          const bm25 = Math.abs(Number(row.rank ?? 1))
          const ftsScore = 1 / (1 + bm25)
          const facets = parseJsonArray<string>(row.facets_json)
          const matched = new Set(queryTokens.filter(t => facets.includes(t) || matter.title.toLowerCase().includes(t)))
          scores.set(matter.matterId, {
            matter,
            ftsScore,
            facetScore: 0,
            simScore: 0,
            matchedFacets: matched,
          })
        }
      } catch {
        // Malformed FTS5 query syntax falls through cleanly to Stage 2 facet matching.
      }
    }
  }

  // Stage 2: Write-time normalized facet overlap across all open matters
  const openRows = host.db.prepare(`
    SELECT * FROM matters
    WHERE owner = ? AND status NOT IN ('resolved', 'cancelled', 'ignored')
    ORDER BY updated_at_ms DESC
    LIMIT 200
  `).all(owner) as Array<Record<string, unknown>>

  const queryTokenSet = new Set(queryTokens)
  for (const row of openRows) {
    const matterId = String(row.matter_id)
    if (excluded.has(matterId)) continue
    const facets = parseJsonArray<string>(row.facets_json)
    const matched: string[] = []
    for (const f of facets) {
      if (queryTokenSet.has(f)) matched.push(f)
    }
    if (matched.length === 0) continue
    const matter = host.mapMatter(row)
    if (input.excludeSessionId && matter.primarySessionId === input.excludeSessionId && matter.sessionIds.length <= 1) {
      continue
    }
    const facetScore = matched.length / Math.max(1, Math.min(queryTokenSet.size, facets.length))
    const existing = scores.get(matterId)
    if (existing) {
      existing.facetScore = Math.max(existing.facetScore, facetScore)
      for (const m of matched) existing.matchedFacets.add(m)
    } else {
      scores.set(matterId, {
        matter,
        ftsScore: 0,
        facetScore,
        simScore: 0,
        matchedFacets: new Set(matched),
      })
    }
  }

  // Stage 3: Optional similarity port reranking/augmentation
  // Blocker #7 fix: Filter out excluded, current-session, source-backed unverified, and L4 `life`
  // matters BEFORE passing candidate titles/summaries to `similarityPort.score()`!
  if (host.similarityPort && openRows.length > 0) {
    const simEligibleRows = openRows.filter(r => {
      const mId = String(r.matter_id)
      if (excluded.has(mId)) return false
      if (String(r.category ?? 'work') === 'life') return false
      if (isSourceBackedMatterOrigin(typeof r.legacy_origin === 'string' ? r.legacy_origin : null)) return false
      if (input.excludeSessionId) {
        const sIds = parseJsonArray<string>(r.session_ids_json)
        if (String(r.primary_session_id ?? '') === input.excludeSessionId && sIds.length <= 1) return false
      }
      return true
    })
    const simCandidates = simEligibleRows
      .map(r => ({ id: String(r.matter_id), text: `${String(r.title ?? '')} ${String(r.summary ?? '')}` }))
    const simScores = simCandidates.length > 0 ? host.similarityPort.score(input.text, simCandidates) : new Map<string, number>()
    for (const [matterId, sim] of simScores) {
      if (sim <= 0.15) continue
      const existing = scores.get(matterId)
      if (existing) {
        existing.simScore = sim
      } else {
        const raw = openRows.find(r => String(r.matter_id) === matterId)
        if (!raw) continue
        const matter = host.mapMatter(raw)
        if (input.excludeSessionId && matter.primarySessionId === input.excludeSessionId && matter.sessionIds.length <= 1) {
          continue
        }
        scores.set(matterId, {
          matter,
          ftsScore: 0,
          facetScore: 0,
          simScore: sim,
          matchedFacets: new Set(),
        })
      }
    }
  }

  return [...scores.values()]
    .map(entry => {
      const combined = entry.ftsScore * 0.45 + entry.facetScore * 0.4 + entry.simScore * 0.35
      const activeChannels = Number(entry.ftsScore > 0) + Number(entry.facetScore > 0) + Number(entry.simScore > 0)
      const via: MatterCandidateMatch['via'] =
        activeChannels > 1 ? 'hybrid'
          : entry.ftsScore > 0 ? 'fts5'
            : entry.simScore > 0 ? 'similarity'
              : 'facets'
      return {
        matter: entry.matter,
        score: Number(combined.toFixed(4)),
        matchedFacets: [...entry.matchedFacets],
        via,
      }
    })
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || b.matter.updatedAtMs - a.matter.updatedAtMs)
    .slice(0, limit)
}
