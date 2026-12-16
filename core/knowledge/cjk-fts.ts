import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

/**
 * Vectorless-5 Gear 2:
 * CJK `Intl.Segmenter('zh-CN')` + Character Bigram + Code Identifier Hybrid Segmenter for SQLite FTS5.
 *
 * - Strips Chinese & English question stopwords while preserving 2-char tech tokens
 *   (`db`, `mr`, `pr`, `ci`, `cd`, `ui`, `go`, `ts`, `ai`, `l4`, `p0`, `p1`, `id`).
 * - Emits `Intl.Segmenter('zh-CN', { granularity: 'word' })` words + overlapping CJK bigrams
 *   so both 3-char Chinese names (`王小明`) and multi-word queries hit cleanly.
 * - Splits `camelCase`, `snake_case`, `kebab-case`, dot/slash/colon paths and enables FTS5 `porter unicode61`.
 * - Aligns `bm25(kb_fts, 0.0, 2.0, 3.5, 4.0, 3.0, 2.5, 1.0)` strictly with the 7 table columns.
 */

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u

const zhWordSegmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })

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
  '呀',
  '哦',
  '什么',
  '多少',
  '怎么',
  '怎样',
  '如何',
  '为何',
  '为什么',
  '是谁',
  '目前',
  '现在',
  '之前',
  '之后',
  '哪个',
  '哪些',
  '哪里',
  '是否',
  '以及',
  '可以',
  '请问',
  '告诉',
  '一下',
  '一个',
  '这个',
  '那个',
])

const PRESERVED_2CHAR_TECH_TOKENS = new Set([
  'db', 'mr', 'pr', 'ci', 'cd', 'ui', 'go', 'ts', 'js', 'ai', 'ml',
  'l0', 'l1', 'l2', 'l3', 'l4', 'p0', 'p1', 'p2', 'id', 'ip', 'io',
  'os', 'vm', 'qa', 'hr', 'ok', 'v1', 'v2', 'v3', 'v4',
])

const EN_QUERY_STOP_TOKENS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'am', 'do', 'does', 'did', 'has', 'have', 'had', 'and', 'or', 'but',
  'if', 'so', 'as', 'at', 'by', 'for', 'from', 'in', 'into', 'of', 'on',
  'to', 'with', 'it', 'its', 'this', 'that', 'these', 'those', 'what',
  'which', 'who', 'whom', 'where', 'when', 'why', 'how',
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
    const clean = tok.trim()
    if (!clean) return
    if (CJK_QUERY_STOP_TOKENS.has(clean)) {
      if (opts.forQuery) return
    }
    tokens.push(clean)
  }

  const flushCjk = () => {
    if (!cjkRun) return
    const cleanedRun = opts.forQuery ? cjkRun.replace(/[的了吗呢吧啊呀哦？?]/gu, ' ') : cjkRun
    for (const seg of cleanedRun.split(/\s+/u).filter(Boolean)) {
      // 1. Intl.Segmenter word tokens (preserves compounds + merges 1+2 char Chinese names like 王+小明)
      let prevSegToken = ''
      for (const part of zhWordSegmenter.segment(seg)) {
        const w = part.segment.trim()
        if (!w || !part.isWordLike) {
          prevSegToken = ''
          continue
        }
        if (CJK_QUERY_STOP_TOKENS.has(w)) {
          prevSegToken = ''
          continue
        }
        const wChars = [...w]
        if (prevSegToken && [...prevSegToken].length === 1 && wChars.length === 2) {
          pushCjkToken(`${prevSegToken}${w}`)
        }
        if (wChars.length >= 2) {
          pushCjkToken(w)
        } else if (!opts.forQuery) {
          pushCjkToken(w)
        }
        prevSegToken = w
      }
      // 2. Overlapping CJK bigrams for substring & boundary-free recall
      const chars = [...seg]
      if (chars.length === 1) {
        if (!CJK_QUERY_STOP_TOKENS.has(chars[0]!)) {
          pushCjkToken(chars[0]!)
        }
      } else {
        for (let i = 0; i < chars.length - 1; i += 1) {
          const bi = `${chars[i]!}${chars[i + 1]!}`
          if (opts.forQuery && CJK_QUERY_STOP_TOKENS.has(bi)) continue
          pushCjkToken(bi)
        }
      }
    }
    cjkRun = ''
  }

  const flushAscii = () => {
    if (!asciiRun) return
    for (const tok of splitCodeIdentifier(asciiRun)) {
      if (opts.forQuery && !PRESERVED_2CHAR_TECH_TOKENS.has(tok) && EN_QUERY_STOP_TOKENS.has(tok)) {
        continue
      }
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
  const unique = [...new Set(segmented.split(/\s+/u).filter(Boolean))].slice(0, 32)
  if (unique.length === 0) return ''
  return unique.map(t => `"${t.replace(/"/g, '""')}"`).join(` ${mode} `)
}

export const buildCjkFtsQuery = buildCjkFtsMatchQuery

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

const FTS_SCHEMA_VERSION = 'v4_7col_porter'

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
      CREATE TABLE IF NOT EXISTS kb_fts_state (
        doc_id TEXT PRIMARY KEY,
        content_sha256 TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `)
    const existingCols = this.db.prepare('PRAGMA table_info(kb_fts)').all().map(r => String(r.name))
    const expectedCols = ['doc_id', 'slug', 'title', 'aliases_queries', 'compiled_truth', 'facts_table', 'body_timeline']
    const needsUpgrade = existingCols.length > 0 && (
      existingCols.length !== expectedCols.length
      || expectedCols.some((c, i) => existingCols[i] !== c)
    )
    if (needsUpgrade) {
      this.db.exec('DROP TABLE IF EXISTS kb_fts; DELETE FROM kb_fts_state;')
    }

    this.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS kb_fts USING fts5(
        doc_id UNINDEXED,
        slug,
        title,
        aliases_queries,
        compiled_truth,
        facts_table,
        body_timeline,
        tokenize='porter unicode61'
      );
    `)
    // Record schema marker if kb_meta exists
    try {
      const hasMeta = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kb_meta'").get()
      if (hasMeta) {
        const cur = this.db.prepare("SELECT value FROM kb_meta WHERE key = 'fts_schema_version'").get() as { value?: string } | undefined
        if (cur?.value !== FTS_SCHEMA_VERSION) {
          this.db.prepare("INSERT OR REPLACE INTO kb_meta(key, value) VALUES ('fts_schema_version', ?)").run(FTS_SCHEMA_VERSION)
        }
      }
    } catch {
      // kb_meta optional in standalone CjkFtsIndex tests
    }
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

    this.db.prepare('DELETE FROM kb_fts WHERE doc_id = ?').run(doc.docId)
    this.db.prepare(
      'INSERT INTO kb_fts(doc_id, slug, title, aliases_queries, compiled_truth, facts_table, body_timeline) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(doc.docId, segSlug, segTitle, segAliases, segTruth, segFacts, segBody)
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
        SELECT doc_id, bm25(kb_fts, 0.0, 2.0, 3.5, 4.0, 3.0, 2.5, 1.0) AS rank_score
        FROM kb_fts
        WHERE kb_fts MATCH ?
        ORDER BY rank_score ASC
        LIMIT ?
      `).all(expr, limit) as Array<{ doc_id: string, rank_score: number }>
      return rows.map((row, idx) => ({
        docId: String(row.doc_id),
        bm25Raw: Number(row.rank_score),
        // SQLite bm25() returns negative scores where more negative = better match; normalize to positive
        rankScore: 1 / (idx + 1) + Math.min(1, Math.abs(Number(row.rank_score)) * 0.1),
      }))
    } catch {
      return []
    }
  }
}
