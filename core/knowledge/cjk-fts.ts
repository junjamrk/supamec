import { ensureCjkFtsSchema } from '../storage/migrations/cjk-fts.ts'
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  buildCjkFtsMatchQuery,
  buildCjkFtsQuery,
  buildTrigramFtsQuery,
  segmentForCjkFts,
  splitCodeIdentifier,
} from '../perception/indexing/cjk-fts.ts'

export {
  buildCjkFtsMatchQuery,
  buildCjkFtsQuery,
  buildTrigramFtsQuery,
  segmentForCjkFts,
  splitCodeIdentifier,
}

export interface CjkFtsDocInput {
  docId: string
  slug: string
  title: string
  aliasesQueries?: string
  compiledTruth: string
  factsTable?: string
  bodyTimeline?: string
  body: string
  contentHash?: string
  updatedAt?: number
}

export interface CjkFtsHit {
  docId: string
  rankScore: number
  bm25Raw: number
}

export const FTS_BM25_WEIGHTS = [0.0, 2.0, 3.5, 4.0, 3.0, 2.5, 1.0] as const

export function computeFtsContentSha256(
  doc: Pick<CjkFtsDocInput, 'slug' | 'title' | 'aliasesQueries' | 'compiledTruth' | 'factsTable' | 'bodyTimeline' | 'body'>,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        doc.slug,
        doc.title,
        doc.aliasesQueries ?? '',
        doc.compiledTruth,
        doc.factsTable ?? '',
        doc.bodyTimeline ?? doc.body,
      ]),
      'utf8',
    )
    .digest('hex')
}

/**
 * Incremental CJK + Code Identifier SQLite FTS5 index backed by `kb_fts` and `kb_fts_state`.
 * Uses `content_sha256` change detection to avoid full boot-time FTS rebuilds.
 */
export class CjkFtsIndex {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync, opts?: { skipEnsureSchema?: boolean }) {
    this.db = db
    if (!opts?.skipEnsureSchema) this.ensureSchema()
  }

  ensureSchema(): void {
    ensureCjkFtsSchema(this.db)
  }

  hasSameHash(docId: string, contentSha256: string): boolean {
    const row = this.db.prepare('SELECT content_sha256 FROM kb_fts_state WHERE doc_id = ?').get(docId) as { content_sha256?: string } | undefined
    return row?.content_sha256 === contentSha256
  }

  /**
   * Indexes or updates a single document ONLY if `content_sha256` differs from `kb_fts_state`.
   * Returns `true` if `kb_fts` was written, `false` if skipped as unchanged.
   */
  indexDocument(doc: CjkFtsDocInput): boolean {
    const sha = doc.contentHash ?? computeFtsContentSha256(doc)
    if (this.hasSameHash(doc.docId, sha)) {
      return false
    }
    const segSlug = segmentForCjkFts(doc.slug)
    const segTitle = segmentForCjkFts(doc.title)
    const segAliases = segmentForCjkFts(doc.aliasesQueries ?? '')
    const segTruth = segmentForCjkFts(doc.compiledTruth)
    const segFacts = segmentForCjkFts(doc.factsTable ?? '')
    const segBody = segmentForCjkFts(doc.bodyTimeline ?? doc.body)
    const updatedAt = doc.updatedAt ?? Date.now()

    const rawTrigramText = [
      doc.slug,
      doc.title,
      doc.aliasesQueries ?? '',
      doc.compiledTruth,
      doc.factsTable ?? '',
      doc.bodyTimeline ?? doc.body,
    ].filter(Boolean).join('\n')

    this.db.prepare('DELETE FROM kb_fts WHERE doc_id = ?').run(doc.docId)
    this.db.prepare(
      'INSERT INTO kb_fts(doc_id, slug, title, aliases_queries, compiled_truth, facts_table, body_timeline) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(doc.docId, segSlug, segTitle, segAliases, segTruth, segFacts, segBody)
    this.db.prepare('DELETE FROM kb_fts_trigram WHERE doc_id = ?').run(doc.docId)
    this.db.prepare('INSERT INTO kb_fts_trigram(doc_id, text) VALUES (?, ?)').run(doc.docId, rawTrigramText)
    this.db.prepare(`
      INSERT INTO kb_fts_state(doc_id, content_sha256, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(doc_id) DO UPDATE SET
        content_sha256 = excluded.content_sha256,
        updated_at = excluded.updated_at
    `).run(doc.docId, sha, updatedAt)
    return true
  }

  /**
   * Incrementally synchronizes `kb_fts` against a batch of documents:
   * skips unchanged documents, updates changed ones, and prunes deleted ones when `pruneMissing` is true.
   */
  syncDocuments(
    docs: readonly CjkFtsDocInput[],
    opts: { pruneMissing?: boolean } = {},
  ): { updated: number, skipped: number, removed: number } {
    let updated = 0
    let skipped = 0
    let removed = 0
    const seenIds = new Set<string>()
    for (const doc of docs) {
      seenIds.add(doc.docId)
      if (this.indexDocument(doc)) {
        updated += 1
      } else {
        skipped += 1
      }
    }
    if (opts.pruneMissing !== false) {
      const existing = this.db.prepare('SELECT doc_id FROM kb_fts_state').all() as Array<{ doc_id: string }>
      for (const row of existing) {
        if (!seenIds.has(row.doc_id)) {
          this.removeDocument(row.doc_id)
          removed += 1
        }
      }
    }
    return { updated, skipped, removed }
  }

  removeDocument(docId: string): void {
    this.db.prepare('DELETE FROM kb_fts WHERE doc_id = ?').run(docId)
    this.db.prepare('DELETE FROM kb_fts_trigram WHERE doc_id = ?').run(docId)
    this.db.prepare('DELETE FROM kb_fts_state WHERE doc_id = ?').run(docId)
  }

  search(query: string, opts: { limit?: number, mode?: 'AND' | 'OR', skipTrigramIfMatched?: boolean, scopedPrefixes?: readonly string[] } = {}): CjkFtsHit[] {
    const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 20)))
    const prefixes = opts.scopedPrefixes
    if (prefixes && !prefixes.length) return []
    const where = prefixes
      ? '(' + prefixes.map(() => 'doc_id GLOB ?').join(' OR ') + ')'
      : "doc_id NOT GLOB '*:scoped/*'"
    const filters = prefixes?.map(prefix => 'work:' + prefix + '*') ?? []
    const expr = buildCjkFtsMatchQuery(query, opts.mode ?? 'OR')
    const byDoc = new Map<string, CjkFtsHit>()
    if (expr) {
      try {
        const rows = this.db.prepare(`
          SELECT doc_id, bm25(kb_fts, 0.0, 2.0, 3.5, 4.0, 3.0, 2.5, 1.0) AS rank_score
          FROM kb_fts
          WHERE kb_fts MATCH ? AND ${where}
          ORDER BY rank_score ASC
          LIMIT ?
        `).all(expr, ...filters, limit) as Array<{ doc_id: string, rank_score: number }>
        rows.forEach((row, idx) => {
          const docId = String(row.doc_id)
          const bm25Raw = Number(row.rank_score)
          byDoc.set(docId, {
            docId,
            bm25Raw,
            // SQLite bm25() returns negative scores where more negative = better match; normalize to positive
            rankScore: 1 / (idx + 1) + Math.min(1, Math.abs(bm25Raw) * 0.1),
          })
        })
      } catch {
        // ignore FTS syntax edge cases
      }
    }

    const shouldRunTrigram = opts.mode !== 'AND' && (!opts.skipTrigramIfMatched || byDoc.size === 0)
    const trigramExpr = shouldRunTrigram ? buildTrigramFtsQuery(query) : ''
    if (trigramExpr) {
      try {
        const triRows = this.db.prepare(`
          SELECT doc_id, bm25(kb_fts_trigram) AS rank_score
          FROM kb_fts_trigram
          WHERE kb_fts_trigram MATCH ? AND ${where}
          ORDER BY rank_score ASC
          LIMIT ?
        `).all(trigramExpr, ...filters, limit) as Array<{ doc_id: string, rank_score: number }>
        triRows.forEach((row, idx) => {
          const docId = String(row.doc_id)
          const bm25Raw = Number(row.rank_score)
          const triScore = (1 / (idx + 1) + Math.min(1, Math.abs(bm25Raw) * 0.1)) * 0.65
          const prev = byDoc.get(docId)
          if (prev) {
            prev.rankScore = Number((prev.rankScore + triScore * 0.4).toFixed(6))
          } else {
            byDoc.set(docId, {
              docId,
              bm25Raw,
              rankScore: Number(triScore.toFixed(6)),
            })
          }
        })
      } catch {
        // trigram query optional
      }
    }

    return [...byDoc.values()]
      .sort((a, b) => b.rankScore - a.rankScore)
      .slice(0, limit)
  }
}
