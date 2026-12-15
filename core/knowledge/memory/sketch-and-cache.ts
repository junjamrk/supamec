import { ClaimsStore } from '../claims-store.ts'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import type { RelationKind } from '../../perception/types.ts'
import { segmentForCjkFts, splitCodeIdentifier } from '../cjk-fts.ts'
import { normalizePageSlug, parseDualZonePage, type ParsedDualZonePage } from '../dual-brain-pages.ts'
import { assertContainedPath } from '../memfs.ts'
import { canAccessBrainSensitivity, type BrainKind, type SensitivityLevel, type TrustTag } from '../trust.ts'
import { LOCAL_BILINGUAL_SYNONYMS } from './signals.ts'
import type { NLEmbeddingRerankCandidate, NLEmbeddingReranker } from './types.ts'

const execFileAsync = promisify(execFile)

export type SparseFeatureVector = ReadonlyMap<string, number>
export const BILINGUAL_PROJECTION_DIM = 256

export interface CachedPageSection { readonly title: string; readonly content: string; readonly appliesTo: readonly string[] }

export interface CachedParsedPageEntry {
  readonly brain: BrainKind; readonly slug: string; readonly contentHash: string; readonly mtimeMs: number; readonly size: number
  readonly parsed: ParsedDualZonePage; readonly sketch: SparseFeatureVector; readonly projection256: Float32Array
  readonly sections: readonly CachedPageSection[]
}

export interface CachedSectionHit {
  slug: string; title: string; sectionTitle: string; sectionContent: string; score: number; wikilinks: string[]
}

const MAX_PAGE_CACHE_ENTRIES = 2_048

function stemLatinToken(raw: string): string {
  let w = raw.toLowerCase()
  if (w.length <= 3) return w
  if (w.endsWith('ies') && w.length > 4) return `${w.slice(0, -3)}y`
  if (w.endsWith('ing') && w.length > 5) w = w.slice(0, -3)
  else if (w.endsWith('tion') && w.length > 6) w = w.slice(0, -3)
  else if (w.endsWith('ed') && w.length > 4) w = w.slice(0, -2)
  else if (w.endsWith('es') && w.length > 4) w = w.slice(0, -2)
  else if (w.endsWith('ly') && w.length > 4) w = w.slice(0, -2)
  else if (w.endsWith('s') && !w.endsWith('ss') && w.length > 3) w = w.slice(0, -1)
  return w
}

/**
 * Builds an L2-normalized sparse feature sketch over:
 * 1) Bilingual synonym concept IDs (`c:<idx>`),
 * 2) Word & camel/snake/kebab subword stems (`w:<stem>`),
 * 3) CJK 2-grams/3-grams & Latin 3-grams (`g:<gram>`) for typo/morphological resilience.
 * Zero `kb_vectors` table required (100% M7 vectorless compliant).
 */
export function buildBilingualSparseSketch(text: string, extraTerms: readonly string[] = []): SparseFeatureVector {
  const combined = extraTerms.length > 0 ? `${text}\n${extraTerms.join(' ')}` : text
  const lower = combined.trim().toLowerCase()
  if (!lower) return new Map()

  const weights = new Map<string, number>()
  const addFeat = (key: string, delta: number) => {
    weights.set(key, (weights.get(key) ?? 0) + delta)
  }

  LOCAL_BILINGUAL_SYNONYMS.forEach(([triggers, expansions], conceptIdx) => {
    const matched = triggers.some(t => lower.includes(t.toLowerCase()))
      || expansions.some(e => lower.includes(e.toLowerCase()))
    if (matched) {
      addFeat(`c:${conceptIdx}`, 1.85)
    }
  })

  for (const m of combined.matchAll(/[A-Za-z][A-Za-z0-9_-]{1,48}/gu)) {
    const rawTok = m[0]!
    const parts = [rawTok, ...splitCodeIdentifier(rawTok)]
      .map((s: string) => s.trim().toLowerCase())
      .filter((s: string) => s.length >= 2)
    for (const p of parts) {
      const stem = stemLatinToken(p)
      addFeat(`w:${stem}`, 1.0)
      if (p.length >= 4) {
        const padded = `^${p.slice(0, 18)}$`
        for (let i = 0; i <= padded.length - 3; i += 1) {
          addFeat(`g:${padded.slice(i, i + 3)}`, 0.35)
        }
      }
    }
  }

  for (const m of lower.matchAll(/[\u3400-\u9fff]{2,24}/gu)) {
    const seq = m[0]!
    if (seq.length <= 4) {
      addFeat(`w:${seq}`, 1.15)
    }
    for (let i = 0; i <= seq.length - 2; i += 1) {
      addFeat(`g:${seq.slice(i, i + 2)}`, 0.75)
      if (i <= seq.length - 3) {
        addFeat(`g:${seq.slice(i, i + 3)}`, 0.55)
      }
    }
  }

  if (weights.size === 0) return weights
  // Cap to top-160 highest-signal features per document/query and L2-normalize
  const entries = [...weights.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 160)
  let normSq = 0
  for (const [, v] of entries) {
    normSq += v * v
  }
  const invNorm = normSq > 0 ? 1 / Math.sqrt(normSq) : 1
  const normalized = new Map<string, number>()
  for (const [k, v] of entries) {
    normalized.set(k, v * invNorm)
  }
  return normalized
}

export function cosineSparseSketch(a: SparseFeatureVector, b: SparseFeatureVector): number {
  if (a.size === 0 || b.size === 0) return 0
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a]
  let dot = 0
  for (const [k, vA] of smaller.entries()) {
    const vB = larger.get(k)
    if (vB !== undefined) dot += vA * vB
  }
  return dot
}

function hashFeatureBucket(key: string): { bucket: number; sign: 1 | -1 } {
  let h = 2166136261
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  const bucket = (h >>> 0) % BILINGUAL_PROJECTION_DIM
  const sign: 1 | -1 = ((h >>> 8) & 1) === 0 ? 1 : -1
  return { bucket, sign }
}

/**
 * 256-dim L2-normalized bilingual feature-hashing projection fallback (`Float32Array(256)`).
 * Zero external vector DB, zero native subprocesses.
 */
export function projectSketchTo256(sketch: SparseFeatureVector): Float32Array {
  const vec = new Float32Array(BILINGUAL_PROJECTION_DIM)
  if (sketch.size === 0) return vec
  for (const [k, w] of sketch.entries()) {
    const { bucket, sign } = hashFeatureBucket(k)
    vec[bucket] = vec[bucket]! + sign * w
  }
  let normSq = 0
  for (let i = 0; i < BILINGUAL_PROJECTION_DIM; i += 1) {
    normSq += vec[i]! * vec[i]!
  }
  if (normSq > 0) {
    const invNorm = 1 / Math.sqrt(normSq)
    for (let i = 0; i < BILINGUAL_PROJECTION_DIM; i += 1) {
      vec[i] = vec[i]! * invNorm
    }
  }
  return vec
}

export function buildBilingual256Projection(text: string, extraTerms: readonly string[] = []): Float32Array {
  return projectSketchTo256(buildBilingualSparseSketch(text, extraTerms))
}

export function cosineDense256(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length)
  let dot = 0
  for (let i = 0; i < len; i += 1) {
    dot += a[i]! * b[i]!
  }
  return dot
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function parseJsonRecord(raw: unknown): Record<string, string> {
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v === null || v === undefined) continue
      out[k] = typeof v === 'string' ? v : Array.isArray(v) ? v.map(String).join(', ') : String(v)
    }
    return out
  } catch {
    return {}
  }
}

function parseAppliesToList(raw: string | undefined): string[] {
  if (!raw) return []
  return raw.replace(/^\[|\]$/gu, '').split(/[,;\s]+/u).map(s => s.trim().toLowerCase()).filter(Boolean)
}

function splitMarkdownSections(parsed: ParsedDualZonePage): Array<{ title: string; content: string; appliesTo: string[] }> {
  const pageApplies = parseAppliesToList(parsed.frontmatter.applies_to ?? parsed.frontmatter.appliesTo)
  const raw = parsed.compiledTruth.trim()
  if (!raw) return [{ title: parsed.title, content: parsed.timeline || parsed.title, appliesTo: pageApplies }]
  const lines = raw.split(/\r?\n/u)
  const sections: Array<{ title: string; lines: string[]; appliesTo: string[] }> = []
  let current: { title: string; lines: string[]; appliesTo: string[] } | null = null
  for (const line of lines) {
    const hm = /^(#{1,4})\s+(.+?)\s*#*$/u.exec(line)
    if (hm) {
      if (current) sections.push(current)
      current = { title: hm[2]!.trim(), lines: [line], appliesTo: [...pageApplies] }
      continue
    }
    if (!current) current = { title: parsed.title, lines: [], appliesTo: [...pageApplies] }
    const ap = /^<!--\s*applies_to:\s*([^\r\n]+?)\s*-->$/iu.exec(line.trim())
    if (ap?.[1]) {
      for (const s of parseAppliesToList(ap[1])) {
        if (!current.appliesTo.includes(s)) current.appliesTo.push(s)
      }
    }
    current.lines.push(line)
  }
  if (current) sections.push(current)
  return sections
    .map(s => ({ title: s.title, content: s.lines.join('\n').trim(), appliesTo: s.appliesTo }))
    .filter(s => s.content.length > 0)
}

/**
 * In-memory `mtime + content_hash` invalidated parsed page & sparse-sketch cache.
 * Eliminates synchronous `readFileSync` + YAML/Markdown re-parsing on `MemoryRouter.retrieve` hot paths.
 */
export class ParsedPageCache {
  private readonly entries = new Map<string, CachedParsedPageEntry>()
  private readonly epochByBrain: Record<BrainKind, number> = { work: 0, private: 0 }
  private readonly docManifestByBrain = new Map<BrainKind, {
    stamp: string
    rows: Array<{ slug: string; sensitivity: SensitivityLevel; trust_tag: TrustTag; content_hash?: string }>
    hashBySlug: Map<string, string>
  }>()

  private key(brain: BrainKind, slug: string): string {
    return `${brain}\0${slug}`
  }

  getMutationEpoch(brain: BrainKind): number {
    return this.epochByBrain[brain]
  }

  private put(entry: CachedParsedPageEntry): CachedParsedPageEntry {
    const k = this.key(entry.brain, entry.slug)
    if (this.entries.has(k)) this.entries.delete(k)
    else if (this.entries.size >= MAX_PAGE_CACHE_ENTRIES) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    this.entries.set(k, entry)
    return entry
  }

  invalidate(brain: BrainKind, rawSlug?: string): void {
    this.epochByBrain[brain] += 1
    this.docManifestByBrain.delete(brain)
    if (!rawSlug) {
      for (const k of [...this.entries.keys()]) {
        if (k.startsWith(`${brain}\0`)) this.entries.delete(k)
      }
      return
    }
    try {
      this.entries.delete(this.key(brain, normalizePageSlug(rawSlug)))
    } catch { /* ignore invalid slug */ }
  }

  warm(brain: BrainKind, parsed: ParsedDualZonePage, rawContent?: string, extraTerms: readonly string[] = []): CachedParsedPageEntry {
    this.epochByBrain[brain] += 1
    this.docManifestByBrain.delete(brain)
    const contentBasis = rawContent ?? `${parsed.title}\n${parsed.compiledTruth}\n${parsed.timeline}`
    const contentHash = createHash('sha256').update(contentBasis, 'utf8').digest('hex')
    const sketch = buildBilingualSparseSketch(`${parsed.title}\n${parsed.compiledTruth}`, extraTerms)
    return this.put({
      brain,
      slug: parsed.slug,
      contentHash,
      mtimeMs: parsed.updatedAt,
      size: Buffer.byteLength(contentBasis, 'utf8'),
      parsed,
      sketch,
      projection256: projectSketchTo256(sketch),
      sections: splitMarkdownSections(parsed),
    })
  }

  getOrLoad(params: {
    brain: BrainKind
    rawSlug: string
    repoDir: string
    adapterDb?: DatabaseSync
  }): CachedParsedPageEntry | null {
    let slug: string
    try {
      slug = normalizePageSlug(params.rawSlug)
    } catch {
      return null
    }
    const k = this.key(params.brain, slug)
    const cached = this.entries.get(k)

    // Fast path 1: check SQLite `kb_docs` content_hash without touching filesystem `readFileSync`
    if (params.adapterDb) {
      try {
        if (cached && this.getDocManifest(params.brain, params.adapterDb).hashBySlug.get(slug) === cached.contentHash) {
          return cached
        }
        const row = params.adapterDb.prepare(`
          SELECT d.title, d.compiled_truth, d.timeline, d.trust_tag, d.sensitivity, d.source_ref,
                 d.wikilinks_json, d.frontmatter_json, d.content_hash, d.updated_at,
                 q.queries_json, q.bilingual_terms_json
          FROM kb_docs d
          LEFT JOIN kb_doc2query q ON q.brain = ? AND q.slug = d.slug
          WHERE d.slug = ?
          LIMIT 1
        `).get(params.brain, slug) as Record<string, unknown> | undefined
        if (row && typeof row.content_hash === 'string') {
          if (cached && cached.contentHash === row.content_hash) {
            return this.put(cached)
          }
          const filePath = join(params.repoDir, `${slug}.md`)
          if (existsSync(filePath)) {
            const parsed: ParsedDualZonePage = {
              slug,
              brain: params.brain,
              title: String(row.title ?? slug),
              compiledTruth: String(row.compiled_truth ?? ''),
              timeline: String(row.timeline ?? ''),
              trustTag: String(row.trust_tag ?? 'owner_verified') as TrustTag,
              sensitivity: String(row.sensitivity ?? (params.brain === 'private' ? 'l4' : 'normal')) as SensitivityLevel,
              sourceRef: String(row.source_ref ?? `${params.brain}:${slug}`),
              wikilinks: parseJsonStringArray(row.wikilinks_json),
              frontmatter: parseJsonRecord(row.frontmatter_json),
              updatedAt: Number(row.updated_at ?? 0),
            }
            const extraTerms = [
              ...parseJsonStringArray(row.queries_json),
              ...parseJsonStringArray(row.bilingual_terms_json),
              ...(parsed.frontmatter.aliases ? [parsed.frontmatter.aliases] : []),
            ]
            const sketch = buildBilingualSparseSketch(`${parsed.title}\n${parsed.compiledTruth}`, extraTerms)
            return this.put({
              brain: params.brain,
              slug,
              contentHash: row.content_hash,
              mtimeMs: parsed.updatedAt,
              size: parsed.compiledTruth.length,
              parsed,
              sketch,
              projection256: projectSketchTo256(sketch),
              sections: splitMarkdownSections(parsed),
            })
          }
        }
      } catch {
        // Fallback to stat + file load if kb_docs schema not yet initialized
      }
    }

    // Fast path 2: stat-gated filesystem cache (only reads disk if mtime/size changed)
    const filePath = join(params.repoDir, `${slug}.md`)
    if (!existsSync(filePath)) {
      this.entries.delete(k)
      return null
    }
    let safePath: string
    try {
      safePath = assertContainedPath(params.repoDir, filePath)
    } catch {
      return null
    }
    const st = statSync(safePath)
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return this.put(cached)
    }
    const raw = readFileSync(safePath, 'utf8')
    const contentHash = createHash('sha256').update(raw, 'utf8').digest('hex')
    const parsed = parseDualZonePage(raw, { slug, brain: params.brain, mtimeMs: st.mtimeMs })
    const extraTerms = [
      ...(parsed.frontmatter.aliases ? [parsed.frontmatter.aliases] : []),
      ...(parsed.frontmatter.bilingual_terms ? [parsed.frontmatter.bilingual_terms] : []),
      ...(parsed.frontmatter.queries ? [parsed.frontmatter.queries] : []),
    ]
    const sketch = buildBilingualSparseSketch(`${parsed.title}\n${parsed.compiledTruth}`, extraTerms)
    return this.put({
      brain: params.brain,
      slug,
      contentHash,
      mtimeMs: st.mtimeMs,
      size: st.size,
      parsed,
      sketch,
      projection256: projectSketchTo256(sketch),
      sections: splitMarkdownSections(parsed),
    })
  }

  private getDocManifest(brain: BrainKind, adapterDb: DatabaseSync) {
    const stamp = `${this.epochByBrain[brain]}:${readDbMutationStamp(adapterDb)}`
    const prev = this.docManifestByBrain.get(brain)
    if (prev && prev.stamp === stamp) return prev
    const rows = adapterDb.prepare('SELECT slug, sensitivity, trust_tag, content_hash FROM kb_docs ORDER BY updated_at DESC LIMIT 600')
      .all() as Array<{ slug: string; sensitivity: SensitivityLevel; trust_tag: TrustTag; content_hash?: string }>
    const hashBySlug = new Map<string, string>()
    for (const r of rows) if (typeof r.content_hash === 'string') hashBySlug.set(String(r.slug), r.content_hash)
    const next = { stamp, rows, hashBySlug }
    this.docManifestByBrain.set(brain, next)
    return next
  }

  hasIndexedDocs(brain: BrainKind, adapterDb?: DatabaseSync): boolean {
    if (!adapterDb) return false
    try { return this.getDocManifest(brain, adapterDb).rows.length > 0 } catch { return true }
  }

  private collectPermittedEntries(params: {
    brain: BrainKind
    repoDir: string
    adapterDb?: DatabaseSync
    isExternal: boolean
    maxSensitivity: SensitivityLevel
    allowedTags: ReadonlySet<TrustTag> | null
  }): CachedParsedPageEntry[] {
    if (!params.adapterDb) return []
    let rows: Array<{ slug: string; sensitivity: SensitivityLevel; trust_tag: TrustTag; content_hash?: string }>
    try {
      rows = this.getDocManifest(params.brain, params.adapterDb).rows
    } catch {
      return []
    }
    const out: CachedParsedPageEntry[] = []
    for (const r of rows) {
      if (!canAccessBrainSensitivity(r.sensitivity, params.maxSensitivity, params.isExternal)) continue
      if (params.allowedTags && !params.allowedTags.has(r.trust_tag)) continue
      const slug = String(r.slug)
      const cached = this.entries.get(this.key(params.brain, slug))
      if (cached && typeof r.content_hash === 'string' && cached.contentHash === r.content_hash) {
        out.push(cached)
        continue
      }
      const loaded = this.getOrLoad({
        brain: params.brain,
        rawSlug: slug,
        repoDir: params.repoDir,
        adapterDb: params.adapterDb,
      })
      if (loaded) out.push(loaded)
    }
    return out
  }

  /**
   * 5th Vectorless WRRF Lane: scores all permitted KB pages against `querySketch`
   * using cached L2-normalized bilingual subword/trigram sparse sketches + 256-dim projection fallback.
   */
  searchSparseSketchLane(params: {
    brain: BrainKind
    repoDir: string
    adapterDb?: DatabaseSync
    querySketch: SparseFeatureVector
    queryProjection256?: Float32Array
    isExternal: boolean
    maxSensitivity: SensitivityLevel
    allowedTags: ReadonlySet<TrustTag> | null
    limit: number
    minCosine?: number
  }): Array<{ slug: string; cosine: number }> {
    if (params.querySketch.size === 0 || !params.adapterDb) return []
    const minCos = params.minCosine ?? 0.14
    const queryProj = params.queryProjection256 ?? projectSketchTo256(params.querySketch)
    const entries = this.collectPermittedEntries(params)

    const hits: Array<{ slug: string; cosine: number }> = []
    for (const entry of entries) {
      const sparseCos = cosineSparseSketch(params.querySketch, entry.sketch)
      const denseCos = sparseCos >= minCos ? 0 : cosineDense256(queryProj, entry.projection256)
      const cos = sparseCos >= minCos ? sparseCos : (denseCos >= 0.28 ? denseCos * 0.85 : 0)
      if (cos >= minCos) {
        hits.push({ slug: entry.slug, cosine: cos })
      }
    }
    hits.sort((a, b) => b.cosine - a.cosine || a.slug.localeCompare(b.slug))
    return hits.slice(0, params.limit)
  }

  /**
   * Zero-globbing in-memory section navigation for `fast_path` (`<= 15ms`).
   */
  searchCachedSectionsLane(params: {
    brain: BrainKind
    repoDir: string
    adapterDb?: DatabaseSync
    query: string
    queryTokens?: readonly string[]
    appliesTo?: readonly string[]
    isExternal: boolean
    maxSensitivity: SensitivityLevel
    allowedTags: ReadonlySet<TrustTag> | null
    limit: number
  }): CachedSectionHit[] {
    const trimmed = params.query.trim()
    if (!trimmed || !params.adapterDb) return []
    const lowerQuery = trimmed.toLowerCase()
    const queryTerms = params.queryTokens && params.queryTokens.length > 0
      ? params.queryTokens
      : [...new Set(
          segmentForCjkFts(trimmed, { forQuery: true })
            .split(/\s+/u)
            .filter(t => t.length >= 2 || /[\u3400-\u9fff]/u.test(t)),
        )]
    const scopeSet = params.appliesTo && params.appliesTo.length > 0
      ? new Set(params.appliesTo.map(s => s.trim().toLowerCase()).filter(Boolean))
      : null
    const entries = this.collectPermittedEntries(params)
    const hits: CachedSectionHit[] = []

    for (const entry of entries) {
      const p = entry.parsed
      const slugTitleLower = `${p.slug} ${p.title}`.toLowerCase()
      for (const sec of entry.sections) {
        if (scopeSet && sec.appliesTo.length > 0) {
          const hasAll = sec.appliesTo.includes('*') || sec.appliesTo.includes('global')
          if (!hasAll && !sec.appliesTo.some(s => scopeSet.has(s))) continue
        }
        const titleLower = sec.title.toLowerCase()
        const bodyLower = sec.content.toLowerCase()
        let score = 0
        if (titleLower.includes(lowerQuery)) score += 3.0
        else if (bodyLower.includes(lowerQuery)) score += 2.0
        else if (slugTitleLower.includes(lowerQuery)) score += 1.5
        let matchedCount = 0
        for (const term of queryTerms) {
          const tl = term.toLowerCase()
          let hit = false
          if (titleLower.includes(tl)) { score += 1.4; hit = true }
          if (bodyLower.includes(tl)) { score += 0.85; hit = true }
          if (slugTitleLower.includes(tl)) { score += 0.35; hit = true }
          if (hit) matchedCount += 1
        }
        if (scopeSet && sec.appliesTo.some(s => scopeSet.has(s))) score += 0.5
        if (score <= 0 || (matchedCount === 0 && !titleLower.includes(lowerQuery) && !bodyLower.includes(lowerQuery))) continue
        hits.push({
          slug: entry.slug,
          title: p.title,
          sectionTitle: sec.title,
          sectionContent: sec.content,
          score: Number(score.toFixed(6)),
          wikilinks: p.wikilinks,
        })
      }
    }
    hits.sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug))
    return hits.slice(0, params.limit)
  }
}

export function createNoopNlEmbeddingReranker(): NLEmbeddingReranker {
  return {
    name: 'noop_256d_fallback',
    isAvailable: () => false,
    expandSynonyms: () => [],
    rerank: () => ({}),
  }
}

/**
 * Optional zero-residence macOS `NaturalLanguage` (`NLEmbedding`) synonym reranker.
 * Gracefully no-ops on Linux/headless or when disabled (or skipped in `fast_path`).
 */
export function createMacOsNlEmbeddingReranker(opts: {
  enabled?: boolean
  runner?: (script: string, args: readonly string[], timeoutMs: number) => Promise<string>
} = {}): NLEmbeddingReranker {
  const available = opts.enabled === true && (process.platform === 'darwin' || typeof opts.runner === 'function')
  if (!available) return createNoopNlEmbeddingReranker()

  const runHelper = opts.runner ?? (async (script: string, args: readonly string[], timeoutMs: number) => {
    const { stdout } = await execFileAsync('swift', ['-e', script, ...args], {
      encoding: 'utf8',
      timeout: timeoutMs,
      env: { ...process.env, NO_PROXY: '*' },
    })
    return stdout
  })

  return {
    name: 'macos_nl_embedding',
    isAvailable: () => true,
    async expandSynonyms(query: string, expandOpts?: { maxTerms?: number; timeoutMs?: number }): Promise<string[]> {
      const clean = query.trim()
      if (!clean) return []
      const maxTerms = Math.max(1, Math.min(8, expandOpts?.maxTerms ?? 4))
      const timeoutMs = Math.max(150, Math.min(2_000, expandOpts?.timeoutMs ?? 800))
      const swiftScript = [
        'import Foundation',
        'import NaturalLanguage',
        'let args = CommandLine.arguments.dropFirst()',
        'guard let q = args.first, let emb = NLEmbedding.wordEmbedding(for: .english) ?? NLEmbedding.wordEmbedding(for: .simplifiedChinese) else { print("[]"); exit(0) }',
        'var out: [String] = []',
        'for tok in q.split(separator: " ").prefix(4) {',
        '  for (w, _) in emb.neighbors(for: String(tok).lowercased(), maximumCount: 2) { if !out.contains(w) { out.append(w) } }',
        '}',
        'let data = try JSONSerialization.data(withJSONObject: Array(out.prefix(' + String(maxTerms) + ')))',
        'print(String(data: data, encoding: .utf8) ?? "[]")',
      ].join('\n')
      try {
        const raw = await runHelper(swiftScript, [clean], timeoutMs)
        const parsed = JSON.parse(raw.trim()) as unknown
        return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, maxTerms) : []
      } catch {
        return []
      }
    },
    async rerank(query: string, candidates: readonly NLEmbeddingRerankCandidate[], rerankOpts?: { timeoutMs?: number }): Promise<Record<string, number>> {
      const clean = query.trim()
      if (!clean || candidates.length === 0) return {}
      const timeoutMs = Math.max(150, Math.min(2_000, rerankOpts?.timeoutMs ?? 800))
      const payload = JSON.stringify({
        query: clean,
        docs: candidates.slice(0, 12).map(c => ({ key: `${c.brain}:${c.slug}`, text: `${c.title}\n${c.sectionContent.slice(0, 240)}` })),
      })
      const swiftScript = [
        'import Foundation',
        'import NaturalLanguage',
        'guard CommandLine.arguments.count > 1, let data = CommandLine.arguments[1].data(using: .utf8), let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let q = obj["query"] as? String, let docs = obj["docs"] as? [[String: String]], let emb = NLEmbedding.sentenceEmbedding(for: .english) ?? NLEmbedding.sentenceEmbedding(for: .simplifiedChinese) else { print("{}"); exit(0) }',
        'var res: [String: Double] = [:]',
        'for d in docs { if let k = d["key"], let t = d["text"] { let dist = emb.distance(between: q, and: t); if dist.isFinite { res[k] = max(0.0, 1.0 - dist / 2.0) } } }',
        'let out = try JSONSerialization.data(withJSONObject: res)',
        'print(String(data: out, encoding: .utf8) ?? "{}")',
      ].join('\n')
      try {
        const raw = await runHelper(swiftScript, [payload], timeoutMs)
        const parsed = JSON.parse(raw.trim()) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
        const out: Record<string, number> = {}
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
        }
        return out
      } catch {
        return {}
      }
    },
  }
}

export function readTotalChanges(db: DatabaseSync | undefined): number {
  if (!db) return -1
  try { return Number((db.prepare('SELECT total_changes() AS c').get() as { c?: number } | undefined)?.c ?? 0) } catch { return -1 }
}

export function readDbMutationStamp(db: DatabaseSync | undefined): string {
  if (!db) return 'none'
  try {
    const tc = Number((db.prepare('SELECT total_changes() AS c').get() as { c?: number } | undefined)?.c ?? 0)
    const dv = Number((db.prepare('PRAGMA data_version').get() as { data_version?: number } | undefined)?.data_version ?? 0)
    return `${tc}:${dv}`
  } catch { return 'err' }
}

function hasTable(db: DatabaseSync, tableName: string): boolean {
  try { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tableName)) } catch { return false }
}

export function readCsrGraphVersionStamp(params: { brain: BrainKind; owner: string; coreDb: DatabaseSync; adapterDb: DatabaseSync | undefined }): string {
  const { brain, owner, coreDb, adapterDb } = params
  const q = (db: DatabaseSync | undefined, tbl: string, sql: string, args: unknown[]) => {
    if (!db || !hasTable(db, tbl)) return ''
    try { const r = db.prepare(sql).get(...(args as never[])) as { s?: string } | undefined; return r?.s ?? '' } catch { return '' }
  }
  const links = q(adapterDb, 'kb_links', "SELECT COUNT(*) || ':' || COALESCE(MAX(rowid),0) AS s FROM kb_links", [])
  const people = brain === 'work' ? q(coreDb, 'kb_people_v2', "SELECT COUNT(*) || ':' || COALESCE(MAX(rowid),0) AS s FROM kb_people_v2 WHERE owner=?", [owner]) : ''
  const claims = ClaimsStore.openExisting(coreDb)?.graphSignature(owner, brain) ?? '0'
  const edges = q(coreDb, 'situation_edges', "SELECT COUNT(*) || ':' || COALESCE(MAX(rowid),0) || ':' || COALESCE(MAX(t_valid_to),0) || ':' || COALESCE(MAX(t_expired_at),0) AS s FROM situation_edges WHERE owner=?", [owner])
  const tombs = q(coreDb, 'blocked_edge_tombstones', "SELECT COUNT(*) || ':' || COALESCE(MAX(rowid),0) AS s FROM blocked_edge_tombstones WHERE owner=?", [owner])
  return `${links}|${people}|${claims}|${edges}|${tombs}`
}

function mapWikilinkRelationToKind(rel: string | undefined): RelationKind {
  switch ((rel ?? '').toLowerCase()) {
    case 'supersedes': return 'SUPERSEDES'
    case 'owns': return 'BOTTLENECK_OWNER'
    case 'depends_on': return 'BLOCKS'
    case 'decided_by': return 'DECISION_MAKER'
    default: return 'REFERENCES'
  }
}

export function populateCsrGraphDb(params: {
  brain: BrainKind
  owner: string
  graphDb: DatabaseSync
  coreDb: DatabaseSync
  adapterDb: DatabaseSync | undefined
  oneHopBySlug: Map<string, Set<string>>
}): void {
  const { brain, owner, graphDb, coreDb, adapterDb, oneHopBySlug } = params
  const addOneHop = (a: string, b: string) => {
    if (a === b) return
    let sA = oneHopBySlug.get(a); if (!sA) { sA = new Set(); oneHopBySlug.set(a, sA) }; sA.add(b)
    let sB = oneHopBySlug.get(b); if (!sB) { sB = new Set(); oneHopBySlug.set(b, sB) }; sB.add(a)
  }
  oneHopBySlug.clear()
  graphDb.exec('BEGIN IMMEDIATE')
  try {
    graphDb.exec('DELETE FROM situation_edges; DELETE FROM blocked_edge_tombstones;')
    const insEdge = graphDb.prepare(`
      INSERT OR REPLACE INTO situation_edges(
        edge_id, owner, src_node, dst_node, relation_kind, trust_tier, confidence,
        rationale, source_episode_id, source_audience_scope, sensitivity, t_valid_from, t_valid_to, t_created_at, t_expired_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '', NULL, 'system:kb', ?, 0, NULL, 0, NULL)
    `)
    const insTomb = graphDb.prepare('INSERT OR IGNORE INTO blocked_edge_tombstones(owner, node_a, node_b, reason, created_at) VALUES (?, ?, ?, ?, 0)')
    let edgeSeq = 0
    const knownSlugs = new Set<string>()
    const sens = brain === 'private' ? 'l4' : 'normal'
    if (adapterDb && hasTable(adapterDb, 'kb_docs')) {
      for (const d of adapterDb.prepare('SELECT slug FROM kb_docs LIMIT 2000').all() as Array<{ slug: string }>) knownSlugs.add(String(d.slug))
    }
    if (adapterDb && hasTable(adapterDb, 'kb_links')) {
      for (const l of adapterDb.prepare('SELECT from_slug, to_slug, relation_type, weight FROM kb_links').all() as Array<{ from_slug: string; to_slug: string; relation_type?: string; weight?: number }>) {
        try {
          const fromSlug = normalizePageSlug(String(l.from_slug))
          const toSlug = normalizePageSlug(String(l.to_slug))
          const conf = Math.min(1.0, Math.max(0.72, 0.60 + Number(l.weight ?? 0.4) * 0.40))
          insEdge.run(`wl_${++edgeSeq}`, owner, `page:${fromSlug}`, `page:${toSlug}`, mapWikilinkRelationToKind(l.relation_type), 'hard_structural', conf, sens)
          addOneHop(fromSlug, toSlug)
        } catch { /* ignore invalid slug */ }
      }
    }
    if (brain === 'work' && hasTable(coreDb, 'kb_people_v2')) {
      for (const p of coreDb.prepare('SELECT person_id, page_slug FROM kb_people_v2 WHERE owner = ?').all(owner) as Array<{ person_id: string; page_slug: string }>) {
        try {
          const slug = normalizePageSlug(String(p.page_slug))
          insEdge.run(`pe_${++edgeSeq}`, owner, `person:${p.person_id}`, `page:${slug}`, 'BELONGS_TO', 'hard_structural', 0.95, 'normal')
          if (slug.startsWith('people/')) insEdge.run(`pe_${++edgeSeq}`, owner, `person:${slug.slice(7)}`, `page:${slug}`, 'BELONGS_TO', 'hard_structural', 0.95, 'normal')
        } catch { /* ignore */ }
      }
    }
    {
      const brainPrefix = `${brain}:`
      for (const cl of ClaimsStore.openExisting(coreDb)?.graphEdges(owner, brain) ?? []) {
        if (!cl.source_ref.startsWith(brainPrefix)) continue
        try {
          const slug = normalizePageSlug(cl.source_ref.slice(brainPrefix.length))
          const sub = String(cl.subject_id).trim()
          if (!sub || sub === slug) continue
          const srcNode = /^(?:sit|person|page):/u.test(sub) ? sub : (sub.startsWith('ou_') ? `person:${sub}` : (knownSlugs.has(sub) ? `page:${sub}` : `subject:${sub}`))
          insEdge.run(`cl_${++edgeSeq}`, owner, srcNode, `page:${slug}`, 'REFERENCES', 'soft_inferred', 0.85, sens)
        } catch { /* ignore */ }
      }
    }
    const normNode = (raw: string) => (/^(?:page|sit|ep|art|person|meeting|subject):/u.test(raw) ? raw : (knownSlugs.has(raw) ? `page:${raw}` : raw))
    if (hasTable(coreDb, 'situation_edges')) {
      for (const se of coreDb.prepare("SELECT edge_id, src_node, dst_node, relation_kind, trust_tier, confidence, sensitivity FROM situation_edges WHERE owner = ? AND t_valid_to IS NULL AND t_expired_at IS NULL AND trust_tier != 'candidate_weak' AND confidence >= 0.70").all(owner) as Array<{ edge_id: string; src_node: string; dst_node: string; relation_kind: string; trust_tier: string; confidence: number; sensitivity: string }>) {
        if (brain === 'work' && se.sensitivity === 'l4') continue
        const srcNode = normNode(String(se.src_node)); const dstNode = normNode(String(se.dst_node))
        insEdge.run(`se_${se.edge_id}`, owner, srcNode, dstNode, se.relation_kind, se.trust_tier, Number(se.confidence), se.sensitivity || sens)
        if (srcNode.startsWith('page:') && dstNode.startsWith('page:')) addOneHop(srcNode.slice(5), dstNode.slice(5))
      }
    }
    if (hasTable(coreDb, 'blocked_edge_tombstones')) {
      for (const tb of coreDb.prepare('SELECT node_a, node_b, reason FROM blocked_edge_tombstones WHERE owner = ?').all(owner) as Array<{ node_a: string; node_b: string; reason: string }>) {
        const [a0, b0] = tb.node_a <= tb.node_b ? [tb.node_a, tb.node_b] : [tb.node_b, tb.node_a]
        insTomb.run(owner, a0, b0, tb.reason)
        const a1 = normNode(tb.node_a); const b1 = normNode(tb.node_b)
        const [ca, cb] = a1 <= b1 ? [a1, b1] : [b1, a1]
        if (ca !== a0 || cb !== b0) insTomb.run(owner, ca, cb, tb.reason)
      }
    }
    graphDb.exec('COMMIT')
  } catch (err) {
    graphDb.exec('ROLLBACK')
    throw err
  }
}
