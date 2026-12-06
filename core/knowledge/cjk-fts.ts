import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

/**
 * CJK Character Bigram + Code Identifier Hybrid Segmenter for SQLite FTS5.
 *
 * SQLite's built-in `unicode61` tokenizer treats contiguous Chinese text without spaces
 * as a single token, causing multi-word Chinese queries to miss substrings.
 * Pre-segmenting into overlapping CJK bigrams + code identifier subtokens (splitting
 * camelCase, snake_case, kebab-case, dot/slash/colon paths) with Chinese stopword
 * filtering on queries yields high-precision, high-recall embedding-free BM25 search.
 */

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u

const CJK_QUERY_STOP_TOKENS = new Set([
  '的',
  '了',
  '是',
  '在',
  '有',
  '和',
  '与',
  '吗',
  '呢',
  '吧',
  '啊',
  '什么',
  '多少',
  '怎么',
  '怎样',
  '是谁',
  '目前',
  '现在',
  '之前',
  '之后',
  '哪个',
  '哪些',
  '是否',
])

function isCjkChar(ch: string): boolean {
  return CJK_CHAR_RE.test(ch)
}

export function splitCodeIdentifier(ident: string): string[] {
  const out = new Set<string>()
  const lower = ident.toLowerCase()
  if (lower.length >= 2) out.add(lower)

  const normalized = ident
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[._/\-:!#]+/g, ' ')
  for (const part of normalized.split(/\s+/u)) {
    const clean = part.trim().toLowerCase()
    if (clean.length >= 2) {
      out.add(clean)
    }
  }
  return [...out]
}

/**
 * Converts arbitrary Chinese + English + code text into space-delimited FTS5 tokens.
 */
export function segmentForCjkFts(input: string, opts: { forQuery?: boolean } = {}): string {
  const text = (input ?? '').trim()
  if (!text) return ''

  const tokens: string[] = []
  let cjkRun = ''
  let asciiRun = ''

  const pushCjkToken = (tok: string) => {
    if (opts.forQuery && CJK_QUERY_STOP_TOKENS.has(tok)) return
    tokens.push(tok)
  }

  const flushCjk = () => {
    if (!cjkRun) return
    const cleanedRun = opts.forQuery ? cjkRun.replace(/[的了吗呢吧啊？?]/gu, ' ') : cjkRun
    for (const seg of cleanedRun.split(/\s+/u).filter(Boolean)) {
      const chars = [...seg]
      if (chars.length === 1) {
        pushCjkToken(chars[0]!)
      } else {
        for (let i = 0; i < chars.length - 1; i += 1) {
          pushCjkToken(`${chars[i]!}${chars[i + 1]!}`)
        }
      }
    }
    cjkRun = ''
  }

  const flushAscii = () => {
    if (!asciiRun) return
    for (const tok of splitCodeIdentifier(asciiRun)) {
      tokens.push(tok)
    }
    asciiRun = ''
  }

  for (const ch of text) {
    if (isCjkChar(ch)) {
      flushAscii()
      cjkRun += ch
    } else if (/[A-Za-z0-9._/\-:!#]/u.test(ch)) {
      flushCjk()
      asciiRun += ch
    } else {
      flushCjk()
      flushAscii()
    }
  }
  flushCjk()
  flushAscii()

  return tokens.join(' ')
}

/**
 * Builds a safe SQLite FTS5 `MATCH` query expression using OR- or AND-weighted tokens.
 */
export function buildCjkFtsMatchQuery(question: string, mode: 'AND' | 'OR' = 'OR'): string {
  const segmented = segmentForCjkFts(question, { forQuery: true })
  if (!segmented) return ''
  const unique = [...new Set(segmented.split(/\s+/u).filter(Boolean))].slice(0, 28)
  if (unique.length === 0) return ''
  return unique.map(t => `"${t.replace(/"/g, '""')}"`).join(` ${mode} `)
}

export const buildCjkFtsQuery = buildCjkFtsMatchQuery

export interface CjkFtsDocInput {
  docId: string
  slug: string
  title: string
  compiledTruth: string
  body: string
  updatedAt?: number
}

export interface CjkFtsHit {
  docId: string
  rankScore: number
  bm25Raw: number
}

export function computeFtsContentSha256(doc: Pick<CjkFtsDocInput, 'slug' | 'title' | 'compiledTruth' | 'body'>): string {
  return createHash('sha256')
    .update(JSON.stringify([doc.slug, doc.title, doc.compiledTruth, doc.body]), 'utf8')
    .digest('hex')
}

/**
 * Incremental CJK + Code Identifier SQLite FTS5 index backed by `kb_fts` and `kb_fts_state`.
 * Uses `content_sha256` change detection to avoid full boot-time FTS rebuilds.
 */
export class CjkFtsIndex {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
    this.ensureSchema()
  }

  ensureSchema(): void {
    this.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS kb_fts USING fts5(
        doc_id UNINDEXED,
        slug,
        title,
        compiled_truth,
        body,
        tokenize='unicode61'
      );
      CREATE TABLE IF NOT EXISTS kb_fts_state (
        doc_id TEXT PRIMARY KEY,
        content_sha256 TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `)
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
    const sha = computeFtsContentSha256(doc)
    if (this.hasSameHash(doc.docId, sha)) {
      return false
    }
    const segSlug = segmentForCjkFts(doc.slug)
    const segTitle = segmentForCjkFts(doc.title)
    const segTruth = segmentForCjkFts(doc.compiledTruth)
    const segBody = segmentForCjkFts(doc.body)
    const updatedAt = doc.updatedAt ?? Date.now()

    this.db.prepare('DELETE FROM kb_fts WHERE doc_id = ?').run(doc.docId)
    this.db.prepare(
      'INSERT INTO kb_fts(doc_id, slug, title, compiled_truth, body) VALUES (?, ?, ?, ?, ?)',
    ).run(doc.docId, segSlug, segTitle, segTruth, segBody)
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
    this.db.prepare('DELETE FROM kb_fts_state WHERE doc_id = ?').run(docId)
  }

  search(query: string, opts: { limit?: number, mode?: 'AND' | 'OR' } = {}): CjkFtsHit[] {
    const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 20)))
    const expr = buildCjkFtsMatchQuery(query, opts.mode ?? 'OR')
    if (!expr) return []
    try {
      const rows = this.db.prepare(`
        SELECT doc_id, bm25(kb_fts, 2.0, 4.0, 3.0, 1.0) AS rank_score
        FROM kb_fts
        WHERE kb_fts MATCH ?
        ORDER BY rank_score ASC
        LIMIT ?
      `).all(expr, limit) as Array<{ doc_id: string, rank_score: number }>
      return rows.map((row, idx) => ({
        docId: String(row.doc_id),
        bm25Raw: Number(row.rank_score),
        // SQLite bm25() returns negative scores where more negative = better match; normalize to positive [0..1]
        rankScore: 1 / (idx + 1) + Math.min(1, Math.abs(Number(row.rank_score)) * 0.1),
      }))
    } catch {
      return []
    }
  }
}
