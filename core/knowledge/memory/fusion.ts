// Adapted from src/core/search/{hybrid,rrf-page-fusion}.ts, MIT, adab2626.
// Copyright (c) 2026 Garry Tan. See third_party/memory-search/LICENSE.
// Use the local trust marker, a single vote per lane, and visible backlinks only.
import type { DatabaseSync } from 'node:sqlite'
import type { PageCandidateAcc } from './types.ts'

export const RRF_K = 60

export function reciprocalVote(rank: number, weight: number) {
  return weight / (RRF_K + rank + 1)
}

export function pageBoost(page: PageCandidateAcc) {
  const verified = page.compiled && page.trustTag === 'owner_verified'
  return (verified ? 2 : 1) * (1 + 0.05 * Math.log1p(page.backlinks ?? 0))
}

export function countBacklinks(db: DatabaseSync, pages: ReadonlyMap<string, PageCandidateAcc>) {
  if (!pages.size) return
  const query = db.prepare(`SELECT count(*) AS n FROM kb_links AS links
    JOIN kb_docs AS docs ON docs.slug = links.from_slug
    WHERE links.to_slug = ? AND links.from_slug <> links.to_slug
      AND docs.sensitivity = 'normal' AND docs.trust_tag = 'owner_verified'
      AND docs.slug NOT GLOB 'scoped/*'`)
  for (const page of pages.values()) {
    page.backlinks = Number(query.get(page.slug)?.n ?? 0)
  }
}
