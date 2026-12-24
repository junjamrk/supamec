import type { DatabaseSync } from 'node:sqlite'
import { CjkFtsIndex, segmentForCjkFts } from '../cjk-fts.ts'
import { documentRow, type DocumentExcerpt } from '../scoped-documents.ts'
import { focusPrefixes, type BrainFocus } from '../scope.ts'
import { reciprocalVote } from './fusion.ts'
import type { ScopedVectors } from './scoped-vectors.ts'
import { WRRF_WEIGHTS } from './signals.ts'
import type { PageCandidateAcc, RetrievalStage } from './types.ts'

import { normalizeTrustTag, type TrustTag } from '../trust.ts'

interface Match {
  slug: string
  excerpt: DocumentExcerpt
  trustTag: TrustTag
  score: number
  stages: Set<RetrievalStage>
}

function terms(text: string) {
  return new Set(segmentForCjkFts(text, { forQuery: true }).split(/\s+/u).filter(t => t.length > 1))
}

/** Visibility is applied inside each index query, before its top-k cutoff. */
export function scopedMatches(
  db: DatabaseSync,
  owner: string,
  focus: BrainFocus,
  query: string,
  limit: number,
  vectors?: ScopedVectors,
  allowedTags?: ReadonlySet<TrustTag> | null,
): Match[] {
  const scopedPrefixes = focusPrefixes(owner, focus)
  if (!scopedPrefixes.length || !query.trim()) return []
  const count = Math.min(100, Math.max(32, limit * 4))
  const fts = new CjkFtsIndex(db, { skipEnsureSchema: true })
  const votes = new Map<string, number>()
  for (const mode of ['OR', 'AND'] as const) {
    const hits = fts.search(query, { limit: count, mode, scopedPrefixes })
    hits.forEach(({ docId }, rank) => {
      const weight = mode === 'AND' ? 1.8 : WRRF_WEIGHTS.cjk_fts
      votes.set(docId, (votes.get(docId) ?? 0) + reciprocalVote(rank, weight))
    })
  }
  const projected = new Map<string, { hash: string; score: number }>()
  vectors?.search(db, scopedPrefixes, query, count).forEach(({ docId, hash }, rank) => {
    projected.set(docId, { hash, score: reciprocalVote(rank, WRRF_WEIGHTS.sparse_sketch) })
  })
  const read = db.prepare(`SELECT * FROM kb_docs WHERE doc_id = ?
    AND sensitivity = 'normal'
    AND (slug GLOB 'documents/*' OR trust_tag = 'third_party_untrusted')`)
  const tokens = [...terms(query)]
  const matches: Match[] = []
  for (const docId of new Set([...votes.keys(), ...projected.keys()])) {
    const row = read.get(docId)
    if (!row || !scopedPrefixes.some(prefix => String(row.slug).startsWith(prefix))) continue
    const resolvedTrust = normalizeTrustTag(row.trust_tag, 'third_party_untrusted')
    if (allowedTags && !allowedTags.has(resolvedTrust)) continue
    const excerpt = documentRow(row)
    const found = terms([excerpt.path, excerpt.title, excerpt.text].join(' '))
    const common = tokens.filter(term => found.has(term))
    const lexical = tokens.length && !common.length ? 0 : votes.get(docId) ?? 0
    const hit = projected.get(docId)
    const vector = hit && hit.hash === row.content_hash ? hit.score : 0
    if (!lexical && !vector) continue
    const stages = new Set<RetrievalStage>()
    if (lexical) stages.add('cjk_fts')
    if (vector) stages.add('sparse_sketch')
    const coverage = common.length / Math.max(tokens.length, 1)
    matches.push({
      slug: String(row.slug),
      excerpt,
      trustTag: resolvedTrust,
      stages,
      score: (lexical + vector) * (1 + 2 * coverage),
    })
  }
  return matches.sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug)).slice(0, limit)
}

export function pageOfMatch({ slug, excerpt, trustTag, score, stages }: Match): PageCandidateAcc {
  const { title, path, startLine, endLine, text, updatedAt } = excerpt
  return {
    brain: 'work', slug, title, sectionTitle: title, sectionContent: text,
    sourceRef: `${path}#L${startLine}-L${endLine}`, trustTag,
    sensitivity: 'normal', updatedAt, wikilinks: [], rrfScore: score, bestSectionScore: score,
    stages,
  }
}
