import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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

function tokenizeText(text: string): string[] {
  const out: string[] = []
  const lower = text.toLowerCase()
  for (const m of lower.matchAll(/[a-z0-9_./:@#-]{2,}/gu)) {
    out.push(m[0])
    const subParts = m[0].split(/[./:@_-]+/u).filter(p => p.length >= 2)
    for (const part of subParts) {
      out.push(part)
    }
  }
  for (const m of lower.matchAll(/\p{Script=Han}+/gu)) {
    const run = m[0]
    for (let i = 0; i < run.length; i += 1) {
      out.push(run[i]!)
      if (i + 1 < run.length) out.push(run.slice(i, i + 2))
      if (i + 2 < run.length) out.push(run.slice(i, i + 3))
    }
  }
  return out
}

export function computeLocalEmbedding(text: string, dims = DEFAULT_EMBEDDING_DIMS): Float32Array {
  const vec = new Float32Array(dims)
  const tokens = tokenizeText(text)
  if (tokens.length === 0) return vec

  for (const tok of tokens) {
    const digest = createHash('sha256').update(tok, 'utf8').digest()
    const bucketA = digest.readUInt16LE(0) % dims
    const signA = (digest[2]! & 1) === 0 ? 1 : -1
    const bucketB = digest.readUInt16LE(3) % dims
    const signB = (digest[5]! & 1) === 0 ? 1 : -1
    const weight = tok.length >= 3 ? 1.0 : 0.7
    vec[bucketA] = (vec[bucketA] ?? 0) + signA * weight
    vec[bucketB] = (vec[bucketB] ?? 0) + signB * weight * 0.5
  }

  let sumSq = 0
  for (let i = 0; i < dims; i += 1) {
    const v = vec[i] ?? 0
    sumSq += v * v
  }
  if (sumSq > 0) {
    const invNorm = 1 / Math.sqrt(sumSq)
    for (let i = 0; i < dims; i += 1) {
      vec[i] = (vec[i] ?? 0) * invNorm
    }
  }
  return vec
}

function toFloat32Array(input: Float32Array | number[]): Float32Array {
  if (input instanceof Float32Array) return input
  return Float32Array.from(input)
}

function vectorNorm(vec: Float32Array): number {
  let sumSq = 0
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i] ?? 0
    sumSq += v * v
  }
  return Math.sqrt(sumSq)
}

function encodeFloat32Blob(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength)
}

function decodeFloat32Blob(blob: Uint8Array, dims: number): Float32Array {
  const copy = new Uint8Array(blob.byteLength)
  copy.set(blob)
  const view = new Float32Array(copy.buffer)
  return view.length === dims ? view : view.subarray(0, dims)
}

export function cosineSimilarity(
  a: Float32Array,
  normA: number,
  b: Float32Array,
  normB: number,
): number {
  if (normA <= 0 || normB <= 0) return 0
  const len = Math.min(a.length, b.length)
  let dot = 0
  for (let i = 0; i < len; i += 1) {
    dot += (a[i] ?? 0) * (b[i] ?? 0)
  }
  return dot / (normA * normB)
}

function buildFtsQuery(raw: string): string | null {
  const terms = [...new Set(
    raw
      .toLowerCase()
      .split(/[\s,;:!?()[\]{}"'`]+/u)
      .map(s => s.trim())
      .filter(s => s.length >= 2),
  )]
  if (terms.length === 0) return null
  return terms.map(t => `"${t.replace(/"/g, '""')}"`).join(' OR ')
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

export class SqliteVecStore {
  readonly brain: BrainKind
  readonly dbPath: string
  private readonly db: DatabaseSync
  private readonly embedder: LocalEmbedder

  constructor(options: {
    brain: BrainKind
    dbPath: string
    embedder?: LocalEmbedder
  }) {
    this.brain = options.brain
    this.dbPath = options.dbPath
    this.embedder = options.embedder ?? computeLocalEmbedding
    if (this.dbPath !== ':memory:') {
      mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 })
    }
    this.db = new DatabaseSync(this.dbPath)
    try {
      this.initSchema()
    } catch (error) {
      this.db.close()
      throw error
    }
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

      CREATE VIRTUAL TABLE IF NOT EXISTS kb_fts USING fts5(
        doc_id UNINDEXED,
        slug,
        title,
        compiled_truth,
        body,
        tokenize='unicode61'
      );

      CREATE TABLE IF NOT EXISTS kb_vectors (
        doc_id TEXT PRIMARY KEY REFERENCES kb_docs(doc_id) ON DELETE CASCADE,
        dim INTEGER NOT NULL,
        norm REAL NOT NULL,
        embedding_blob BLOB NOT NULL
      );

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
    this.db.exec(nested ? 'SAVEPOINT kb_vec_tx' : 'BEGIN IMMEDIATE')
    try {
      const res = work()
      this.db.exec(nested ? 'RELEASE kb_vec_tx' : 'COMMIT')
      return res
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO kb_vec_tx; RELEASE kb_vec_tx' : 'ROLLBACK')
      throw error
    }
  }

  upsert(doc: KBIndexDocument, precomputedEmbedding?: Float32Array | number[]): void {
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
    const combinedText = `${doc.title}\n${doc.compiledTruth}\n${doc.body}`
    const contentHash = createHash('sha256')
      .update(JSON.stringify([slug, doc.title, doc.compiledTruth, doc.timeline, doc.body, trustTag, sensitivity, wikilinks]))
      .digest('hex')
    const embedding = toFloat32Array(precomputedEmbedding ?? this.embedder(combinedText))
    const norm = vectorNorm(embedding)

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

      this.db.prepare('DELETE FROM kb_fts WHERE doc_id = ?').run(docId)
      this.db.prepare('INSERT INTO kb_fts(doc_id, slug, title, compiled_truth, body) VALUES (?, ?, ?, ?, ?)')
        .run(docId, slug, doc.title, doc.compiledTruth, doc.body)

      this.db.prepare(`
        INSERT INTO kb_vectors(doc_id, dim, norm, embedding_blob)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(doc_id) DO UPDATE SET
          dim = excluded.dim,
          norm = excluded.norm,
          embedding_blob = excluded.embedding_blob
      `).run(docId, embedding.length, norm, encodeFloat32Blob(embedding))

      this.db.prepare('DELETE FROM kb_links WHERE from_slug = ?').run(slug)
      const insertLink = this.db.prepare('INSERT OR IGNORE INTO kb_links(from_slug, to_slug) VALUES (?, ?)')
      for (const target of wikilinks) {
        insertLink.run(slug, target)
      }
    })
  }

  remove(slug: string): boolean {
    const docId = `${this.brain}:${slug.trim()}`
    return this.withTx(() => {
      this.db.prepare('DELETE FROM kb_fts WHERE doc_id = ?').run(docId)
      this.db.prepare('DELETE FROM kb_links WHERE from_slug = ?').run(slug.trim())
      const res = this.db.prepare('DELETE FROM kb_docs WHERE doc_id = ?').run(docId)
      return Number(res.changes) > 0
    })
  }

  replaceAll(
    docs: readonly KBIndexDocument[],
    precomputedEmbeddings?: ReadonlyMap<string, Float32Array | number[]>,
  ): { indexed: number } {
    return this.withTx(() => {
      this.db.exec('DELETE FROM kb_fts; DELETE FROM kb_vectors; DELETE FROM kb_links; DELETE FROM kb_docs;')
      for (const doc of docs) {
        this.upsert(doc, precomputedEmbeddings?.get(doc.slug.trim()))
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

  search(queryInput: KBSearchQuery, precomputedQueryEmbedding?: Float32Array | number[]): KBSearchHit[] {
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

    const lexicalScores = new Map<string, number>()
    const ftsExpr = buildFtsQuery(query)
    if (ftsExpr) {
      try {
        const ftsRows = this.db.prepare(`
          SELECT doc_id, bm25(kb_fts, 1.0, 4.0, 3.0, 1.0) AS rank_score
          FROM kb_fts
          WHERE kb_fts MATCH ?
          ORDER BY rank_score ASC
          LIMIT 50
        `).all(ftsExpr)
        ftsRows.forEach((r, idx) => {
          const id = String(r.doc_id)
          if (!rowById.has(id)) return
          lexicalScores.set(id, 1 / (idx + 1))
        })
      } catch {
        // Fallback below handles special syntax queries
      }
    }

    // Supplement with CJK bigram / exact substring & symbol matching
    const queryTokens = [...new Set(tokenizeText(query))]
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
      if (bonus > 0) {
        lexicalScores.set(docId, (lexicalScores.get(docId) ?? 0) + bonus)
      }
    }

    // Cosine vector similarity (strictly match vector dimensionality across embedder upgrades)
    const qVec = toFloat32Array(precomputedQueryEmbedding ?? this.embedder(query))
    const qNorm = vectorNorm(qVec)
    const vectorScores = new Map<string, number>()
    if (qNorm > 0) {
      const vecRows = this.db.prepare('SELECT doc_id, dim, norm, embedding_blob FROM kb_vectors').all()
      for (const vr of vecRows) {
        const docId = String(vr.doc_id)
        if (!rowById.has(docId)) continue
        const dim = Number(vr.dim)
        if (dim !== qVec.length) continue
        const blob = vr.embedding_blob as Uint8Array
        const vec = decodeFloat32Blob(blob, dim)
        const sim = cosineSimilarity(qVec, qNorm, vec, Number(vr.norm))
        if (sim > 0.05) {
          vectorScores.set(docId, sim)
        }
      }
    }

    // RRF fusion across lexical and vector rankings
    const lexicalRanked = [...lexicalScores.entries()].sort((a, b) => b[1] - a[1])
    const vectorRanked = [...vectorScores.entries()].sort((a, b) => b[1] - a[1])
    const rrfK = 30
    const rrfScores = new Map<string, number>()
    lexicalRanked.forEach(([docId], idx) => {
      rrfScores.set(docId, (rrfScores.get(docId) ?? 0) + 1 / (rrfK + idx + 1))
    })
    vectorRanked.forEach(([docId], idx) => {
      rrfScores.set(docId, (rrfScores.get(docId) ?? 0) + 0.85 / (rrfK + idx + 1))
    })

    // 1-hop [[wikilink]] graph expansion from top seeds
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
      const vec = vectorScores.get(docId) ?? 0
      const graphBoost = graphBoosts.get(docId) ?? 0
      if (lex <= 0 && vec <= 0.12 && graphBoost <= 0) continue
      const trust = normalizeTrustTag(row.trust_tag)
      const baseScore = (rrfScores.get(docId) ?? 0) + graphBoost + lex * 0.05 + vec * 0.1
      const weightedScore = baseScore * trustWeight(trust)
      combined.push({
        row,
        score: Number(weightedScore.toFixed(6)),
        lexicalScore: Number(lex.toFixed(6)),
        vectorScore: Number(vec.toFixed(6)),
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
    const vecs = this.db.prepare('SELECT COUNT(*) AS n FROM kb_vectors').get()
    const links = this.db.prepare('SELECT COUNT(*) AS n FROM kb_links').get()
    return {
      brain: this.brain,
      dbPath: this.dbPath,
      docCount: Number(docs?.n ?? 0),
      vectorCount: Number(vecs?.n ?? 0),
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
