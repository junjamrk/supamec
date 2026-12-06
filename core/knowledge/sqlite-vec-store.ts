import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { CjkFtsIndex, segmentForCjkFts } from './cjk-fts.ts'
import {
  canAccessBrainSensitivity,
  normalizeSensitivity,
  normalizeTrustTag,
  trustWeight,
  type BrainKind,
  type SensitivityLevel,
  type TrustTag,
} from './trust.ts'

export const DEFAULT_EMBEDDING_DIMS = 128

export interface KBIndexDocument {
  slug: string
  title: string
  compiledTruth: string
  timeline: string
  body: string
  trustTag: TrustTag
  sensitivity: SensitivityLevel
  sourceRef: string
  wikilinks: readonly string[]
  frontmatter?: Record<string, unknown>
  updatedAt: number
}

export interface KBSearchQuery {
  query: string
  limit?: number
  maxSensitivity?: SensitivityLevel
  isExternalCaller?: boolean
  includeTrustTags?: readonly TrustTag[]
  includeGraphExpansion?: boolean
}

export interface KBSearchHit {
  brain: BrainKind
  slug: string
  title: string
  compiledTruth: string
  excerpt: string
  score: number
  lexicalScore: number
  vectorScore: number
  graphBoost: number
  trustTag: TrustTag
  sensitivity: SensitivityLevel
  sourceRef: string
  wikilinks: string[]
  frontmatter: Record<string, unknown>
  updatedAt: number
}

export type LocalEmbedder = (text: string) => Float32Array | number[]

/**
 * Compatibility no-op shim kept until M3-INT removes external callers.
 * SuperAgent v3 memory retrieval is strictly embedding-free.
 */
export function computeLocalEmbedding(_text: string, dims = DEFAULT_EMBEDDING_DIMS): Float32Array {
  return new Float32Array(dims)
}

/**
 * Compatibility no-op shim kept until M3-INT removes external callers.
 */
export function cosineSimilarity(
  _a: Float32Array,
  _normA: number,
  _b: Float32Array,
  _normB: number,
): number {
  return 0
}

function makeExcerpt(compiledTruth: string, body: string, query: string): string {
  const source = compiledTruth.trim() || body.trim()
  if (!source) return ''
  const lowerQuery = query.trim().toLowerCase()
  const lines = source.split(/\r?\n/u).map(l => l.trim()).filter(Boolean)
  if (lowerQuery) {
    const hit = lines.find(l => l.toLowerCase().includes(lowerQuery))
    if (hit) return hit.slice(0, 260)
  }
  return lines.slice(0, 3).join(' ').slice(0, 260)
}

function computeDocHash(doc: KBIndexDocument, trustTag: TrustTag, sensitivity: SensitivityLevel, wikilinks: readonly string[]): string {
  return createHash('sha256')
    .update(JSON.stringify([doc.slug.trim(), doc.title, doc.compiledTruth, doc.timeline, doc.body, trustTag, sensitivity, wikilinks]))
    .digest('hex')
}

/**
 * Embedding-Free SQLite FTS5 + `[[wikilink]]` Knowledge Store.
 *
 * Preserves the `SqliteVecStore` class name & method signatures as a compatibility shim
 * until `M3-INT` removes legacy callers, while operating 100% without vector embeddings.
 */
export class SqliteVecStore {
  readonly brain: BrainKind
  readonly dbPath: string
  private readonly db: DatabaseSync
  private readonly fts: CjkFtsIndex

  constructor(options: {
    brain: BrainKind
    dbPath: string
    embedder?: LocalEmbedder
  }) {
    this.brain = options.brain
    this.dbPath = options.dbPath
    if (this.dbPath !== ':memory:') {
      mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 })
    }
    this.db = new DatabaseSync(this.dbPath)
    try {
      this.initSchema()
      this.fts = new CjkFtsIndex(this.db)
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  getDatabase(): DatabaseSync {
    return this.db
  }

  private initSchema(): void {
    const main = this.db.prepare('PRAGMA database_list').all().find(r => r.name === 'main')
    if (main?.file !== '') {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;')
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kb_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kb_docs (
        doc_id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        compiled_truth TEXT NOT NULL,
        timeline TEXT NOT NULL,
        body TEXT NOT NULL,
        trust_tag TEXT NOT NULL CHECK (trust_tag IN ('owner_verified','agent_dreamed','third_party_untrusted','repo_declared')),
        sensitivity TEXT NOT NULL CHECK (sensitivity IN ('normal','l4','unknown')),
        source_ref TEXT NOT NULL,
        wikilinks_json TEXT NOT NULL DEFAULT '[]',
        frontmatter_json TEXT NOT NULL DEFAULT '{}',
        content_hash TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS kb_docs_slug ON kb_docs(slug);
      CREATE INDEX IF NOT EXISTS kb_docs_sens ON kb_docs(sensitivity, trust_tag);

      CREATE TABLE IF NOT EXISTS kb_links (
        from_slug TEXT NOT NULL,
        to_slug TEXT NOT NULL,
        PRIMARY KEY (from_slug, to_slug)
      );
      CREATE INDEX IF NOT EXISTS kb_links_to ON kb_links(to_slug);
    `)
    this.db.exec('PRAGMA foreign_keys=ON')

    const existingBrain = this.db.prepare("SELECT value FROM kb_meta WHERE key = 'brain'").get() as { value?: string } | undefined
    if (existingBrain && existingBrain.value !== this.brain) {
      throw new Error(
        `Brain isolation violation: DB at ${this.dbPath} belongs to '${existingBrain.value}', cannot open as '${this.brain}'`,
      )
    }
    this.db.prepare("INSERT OR IGNORE INTO kb_meta(key, value) VALUES ('brain', ?)").run(this.brain)
  }

  private withTx<T>(work: () => T): T {
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT kb_fts_tx' : 'BEGIN IMMEDIATE')
    try {
      const res = work()
      this.db.exec(nested ? 'RELEASE kb_fts_tx' : 'COMMIT')
      return res
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO kb_fts_tx; RELEASE kb_fts_tx' : 'ROLLBACK')
      throw error
    }
  }

  upsert(doc: KBIndexDocument, _precomputedEmbedding?: Float32Array | number[]): void {
    const slug = doc.slug.trim()
    if (!slug) throw new Error('KB document slug must be non-empty')
    const docId = `${this.brain}:${slug}`
    const trustTag = normalizeTrustTag(doc.trustTag)
    const sensitivity = normalizeSensitivity(
      doc.sensitivity,
      this.brain === 'private' ? 'l4' : 'normal',
    )
    const wikilinks = [...new Set(doc.wikilinks.map(w => w.trim()).filter(Boolean))]
    const frontmatter = doc.frontmatter ?? {}
    const contentHash = computeDocHash(doc, trustTag, sensitivity, wikilinks)

    const existing = this.db.prepare('SELECT content_hash FROM kb_docs WHERE doc_id = ?').get(docId) as { content_hash?: string } | undefined
    if (existing?.content_hash === contentHash && this.fts.hasSameHash(docId, contentHash)) {
      return
    }

    this.withTx(() => {
      this.db.prepare(`
        INSERT INTO kb_docs(
          doc_id, slug, title, compiled_truth, timeline, body,
          trust_tag, sensitivity, source_ref, wikilinks_json, frontmatter_json, content_hash, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(doc_id) DO UPDATE SET
          title = excluded.title,
          compiled_truth = excluded.compiled_truth,
          timeline = excluded.timeline,
          body = excluded.body,
          trust_tag = excluded.trust_tag,
          sensitivity = excluded.sensitivity,
          source_ref = excluded.source_ref,
          wikilinks_json = excluded.wikilinks_json,
          frontmatter_json = excluded.frontmatter_json,
          content_hash = excluded.content_hash,
          updated_at = excluded.updated_at
      `).run(
        docId,
        slug,
        doc.title,
        doc.compiledTruth,
        doc.timeline,
        doc.body,
        trustTag,
        sensitivity,
        doc.sourceRef,
        JSON.stringify(wikilinks),
        JSON.stringify(frontmatter),
        contentHash,
        doc.updatedAt,
      )

      this.fts.indexDocument({
        docId,
        slug,
        title: doc.title,
        compiledTruth: doc.compiledTruth,
        body: doc.body,
        updatedAt: doc.updatedAt,
      })

      this.db.prepare('DELETE FROM kb_links WHERE from_slug = ?').run(slug)
      const insertLink = this.db.prepare('INSERT OR IGNORE INTO kb_links(from_slug, to_slug) VALUES (?, ?)')
      for (const target of wikilinks) {
        insertLink.run(slug, target)
      }
    })
  }

  remove(slug: string): boolean {
    const clean = slug.trim()
    const docId = `${this.brain}:${clean}`
    return this.withTx(() => {
      this.fts.removeDocument(docId)
      this.db.prepare('DELETE FROM kb_links WHERE from_slug = ?').run(clean)
      const res = this.db.prepare('DELETE FROM kb_docs WHERE doc_id = ?').run(docId)
      return Number(res.changes) > 0
    })
  }

  /**
   * Incremental content_sha256 sync (replaces legacy full-wipe rebuild so unchanged pages are skipped on boot).
   */
  replaceAll(
    docs: readonly KBIndexDocument[],
    _precomputedEmbeddings?: ReadonlyMap<string, Float32Array | number[]>,
  ): { indexed: number } {
    return this.withTx(() => {
      const seenDocIds = new Set<string>()
      for (const doc of docs) {
        const slug = doc.slug.trim()
        if (!slug) continue
        seenDocIds.add(`${this.brain}:${slug}`)
        this.upsert(doc)
      }
      const existingRows = this.db.prepare('SELECT doc_id, slug FROM kb_docs').all() as Array<{ doc_id: string, slug: string }>
      for (const row of existingRows) {
        if (!seenDocIds.has(row.doc_id)) {
          this.remove(row.slug)
        }
      }
      return { indexed: docs.length }
    })
  }

  get(slug: string): KBSearchHit | null {
    const row = this.db.prepare('SELECT * FROM kb_docs WHERE slug = ?').get(slug.trim())
    if (!row) return null
    return this.rowToHit(row, { score: 1, lexicalScore: 1, vectorScore: 0, graphBoost: 0 }, '')
  }

  list(opts: { maxSensitivity?: SensitivityLevel, isExternalCaller?: boolean } = {}): KBSearchHit[] {
    const rows = this.db.prepare('SELECT * FROM kb_docs ORDER BY updated_at DESC, slug ASC').all()
    const out: KBSearchHit[] = []
    for (const row of rows) {
      const sens = normalizeSensitivity(row.sensitivity)
      if (!canAccessBrainSensitivity(sens, opts.maxSensitivity ?? 'l4', opts.isExternalCaller ?? false)) {
        continue
      }
      out.push(this.rowToHit(row, { score: 1, lexicalScore: 0, vectorScore: 0, graphBoost: 0 }, ''))
    }
    return out
  }

  search(queryInput: KBSearchQuery, _precomputedQueryEmbedding?: Float32Array | number[]): KBSearchHit[] {
    const query = queryInput.query.trim()
    const limit = Math.max(1, Math.min(50, Math.floor(queryInput.limit ?? 10)))
    const maxSensitivity = queryInput.maxSensitivity ?? 'normal'
    const isExternalCaller = queryInput.isExternalCaller ?? false
    const allowedTags = queryInput.includeTrustTags ? new Set(queryInput.includeTrustTags) : null
    if (!query) return []

    const allRows = this.db.prepare('SELECT * FROM kb_docs').all()
    const rowById = new Map<string, Record<string, unknown>>()
    const rowBySlug = new Map<string, Record<string, unknown>>()
    for (const row of allRows) {
      const sens = normalizeSensitivity(row.sensitivity)
      if (!canAccessBrainSensitivity(sens, maxSensitivity, isExternalCaller)) continue
      const trust = normalizeTrustTag(row.trust_tag)
      if (allowedTags && !allowedTags.has(trust)) continue
      const docId = String(row.doc_id)
      const slug = String(row.slug)
      rowById.set(docId, row)
      rowBySlug.set(slug, row)
    }
    if (rowById.size === 0) return []

    const ftsScores = new Map<string, number>()
    for (const hit of this.fts.search(query, { limit: 50, mode: 'OR' })) {
      if (rowById.has(hit.docId)) {
        ftsScores.set(hit.docId, hit.rankScore)
      }
    }

    const lexicalScores = new Map<string, number>()
    const queryTokens = [...new Set(
      segmentForCjkFts(query, { forQuery: true })
        .split(/\s+/u)
        .filter(Boolean),
    )]
    const lowerQuery = query.toLowerCase()
    for (const [docId, row] of rowById.entries()) {
      const slug = String(row.slug).toLowerCase()
      const title = String(row.title).toLowerCase()
      const truth = String(row.compiled_truth).toLowerCase()
      const body = String(row.body).toLowerCase()
      let bonus = 0
      if (slug.includes(lowerQuery)) bonus += 1.5
      if (title.includes(lowerQuery)) bonus += 1.2
      if (truth.includes(lowerQuery)) bonus += 1.0
      if (body.includes(lowerQuery)) bonus += 0.6
      if (queryTokens.length > 0) {
        let matchedTokens = 0
        for (const tok of queryTokens) {
          if (title.includes(tok) || truth.includes(tok) || slug.includes(tok)) {
            matchedTokens += 1.2
          } else if (body.includes(tok)) {
            matchedTokens += 0.7
          }
        }
        bonus += matchedTokens / queryTokens.length
      }
      const ftsRank = ftsScores.get(docId) ?? 0
      const combinedLex = ftsRank + bonus
      if (combinedLex > 0) {
        lexicalScores.set(docId, combinedLex)
      }
    }

    // RRF (k = 60) across FTS5 BM25 and exact/CJK lexical rankings
    const ftsRanked = [...ftsScores.entries()].sort((a, b) => b[1] - a[1])
    const lexRanked = [...lexicalScores.entries()].sort((a, b) => b[1] - a[1])
    const rrfK = 60
    const rrfScores = new Map<string, number>()
    ftsRanked.forEach(([docId], idx) => {
      rrfScores.set(docId, (rrfScores.get(docId) ?? 0) + 1 / (rrfK + idx + 1))
    })
    lexRanked.forEach(([docId], idx) => {
      rrfScores.set(docId, (rrfScores.get(docId) ?? 0) + 1 / (rrfK + idx + 1))
    })

    // 1-hop [[wikilink]] graph expansion from top-3 seeds
    const graphBoosts = new Map<string, number>()
    if (queryInput.includeGraphExpansion !== false) {
      const seeds = [...rrfScores.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([docId]) => String(rowById.get(docId)?.slug ?? ''))
        .filter(Boolean)

      const linkStmt = this.db.prepare(`
        SELECT to_slug AS linked FROM kb_links WHERE from_slug = ?
        UNION
        SELECT from_slug AS linked FROM kb_links WHERE to_slug = ?
      `)
      for (const seedSlug of seeds) {
        const linkedRows = linkStmt.all(seedSlug, seedSlug)
        for (const lr of linkedRows) {
          const targetSlug = String(lr.linked)
          const targetRow = rowBySlug.get(targetSlug)
          if (!targetRow) continue
          const targetId = String(targetRow.doc_id)
          const currentBoost = graphBoosts.get(targetId) ?? 0
          graphBoosts.set(targetId, Math.max(currentBoost, 0.015))
        }
      }
    }

    const combined: Array<{
      row: Record<string, unknown>
      score: number
      lexicalScore: number
      vectorScore: number
      graphBoost: number
    }> = []

    const candidateIds = new Set([...rrfScores.keys(), ...graphBoosts.keys()])
    for (const docId of candidateIds) {
      const row = rowById.get(docId)
      if (!row) continue
      const lex = lexicalScores.get(docId) ?? 0
      const graphBoost = graphBoosts.get(docId) ?? 0
      if (lex <= 0 && graphBoost <= 0) continue
      const trust = normalizeTrustTag(row.trust_tag)
      const baseScore = (rrfScores.get(docId) ?? 0) + graphBoost + lex * 0.05
      const weightedScore = baseScore * trustWeight(trust)
      combined.push({
        row,
        score: Number(weightedScore.toFixed(6)),
        lexicalScore: Number(lex.toFixed(6)),
        vectorScore: 0,
        graphBoost: Number(graphBoost.toFixed(6)),
      })
    }

    combined.sort((a, b) =>
      b.score - a.score
      || Number(b.row.updated_at) - Number(a.row.updated_at)
      || String(a.row.slug).localeCompare(String(b.row.slug)),
    )

    return combined.slice(0, limit).map(entry =>
      this.rowToHit(entry.row, entry, query),
    )
  }

  stats(): { brain: BrainKind, dbPath: string, docCount: number, vectorCount: number, linkCount: number } {
    const docs = this.db.prepare('SELECT COUNT(*) AS n FROM kb_docs').get()
    const links = this.db.prepare('SELECT COUNT(*) AS n FROM kb_links').get()
    return {
      brain: this.brain,
      dbPath: this.dbPath,
      docCount: Number(docs?.n ?? 0),
      vectorCount: 0,
      linkCount: Number(links?.n ?? 0),
    }
  }

  close(): void {
    this.db.close()
  }

  private rowToHit(
    row: Record<string, unknown>,
    scores: { score: number, lexicalScore: number, vectorScore: number, graphBoost: number },
    query: string,
  ): KBSearchHit {
    const compiledTruth = String(row.compiled_truth ?? '')
    const body = String(row.body ?? '')
    return {
      brain: this.brain,
      slug: String(row.slug),
      title: String(row.title),
      compiledTruth,
      excerpt: makeExcerpt(compiledTruth, body, query),
      score: scores.score,
      lexicalScore: scores.lexicalScore,
      vectorScore: scores.vectorScore,
      graphBoost: scores.graphBoost,
      trustTag: normalizeTrustTag(row.trust_tag),
      sensitivity: normalizeSensitivity(row.sensitivity),
      sourceRef: String(row.source_ref ?? ''),
      wikilinks: JSON.parse(String(row.wikilinks_json ?? '[]')) as string[],
      frontmatter: JSON.parse(String(row.frontmatter_json ?? '{}')) as Record<string, unknown>,
      updatedAt: Number(row.updated_at ?? 0),
    }
  }
}
