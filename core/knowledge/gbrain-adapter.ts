import { execFile, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { AsyncLocalEmbedder } from './apple-nl-embedder.ts'
import {
  SqliteVecStore,
  type KBIndexDocument,
  type KBSearchHit,
  type KBSearchQuery,
  type LocalEmbedder,
} from './sqlite-vec-store.ts'
import {
  canAccessBrainSensitivity,
  normalizeSensitivity,
  normalizeTrustTag,
  type BrainKind,
} from './trust.ts'

const execFileAsync = promisify(execFile)

export const DEFAULT_BUN_PATH = '/Users/bytedance/.bun/bin/bun'

export type GBrainBackend = 'gbrain_bun' | 'sqlite_vec'

export interface GBrainAdapterStats {
  brain: BrainKind
  backend: GBrainBackend
  dbPath: string
  repoDir: string
  docCount: number
  vectorCount: number
  linkCount: number
  embedderMode?: string
}

/**
 * Canonical retrieval adapter contract shared by `garrytan/gbrain` (via Bun CLI when installed)
 * and the native TypeScript `SQLite FTS5 + sqlite-vec` cosine vector store.
 *
 * Loophole 6 invariant:
 * Each instance binds to ONE brain (`private` OR `work`) with its own dedicated SQLite DB
 * (`private-kb.sqlite` vs `work-kb.sqlite`) and NEVER pools both brains into a single index.
 */
export interface GBrainIndexAdapter {
  readonly backend: GBrainBackend
  readonly brain: BrainKind
  readonly dbPath: string
  readonly repoDir: string
  init(): Promise<void>
  upsertDocument(doc: KBIndexDocument): Promise<void>
  deleteDocument(slug: string): Promise<boolean>
  getDocument(slug: string): Promise<KBSearchHit | null>
  listDocuments(opts?: { maxSensitivity?: 'normal' | 'l4' | 'unknown', isExternalCaller?: boolean }): Promise<KBSearchHit[]>
  query(query: KBSearchQuery): Promise<KBSearchHit[]>
  reindexAll(docs: readonly KBIndexDocument[]): Promise<{ indexed: number }>
  stats(): Promise<GBrainAdapterStats>
  close(): void
}

export interface GBrainAdapterOptions {
  brain: BrainKind
  dbPath: string
  repoDir: string
  preferBunGBrain?: boolean
  bunPath?: string
  gbrainEntrypoint?: string
  embedder?: LocalEmbedder
  asyncEmbedder?: AsyncLocalEmbedder
  embedderMode?: string
}

async function safeAsyncEmbed(
  asyncEmbedder: AsyncLocalEmbedder | undefined,
  text: string,
): Promise<Float32Array | undefined> {
  if (!asyncEmbedder) return undefined
  try {
    const vec = await asyncEmbedder(text)
    return vec.length > 0 ? vec : undefined
  } catch {
    return undefined
  }
}

export class SqliteVecGBrainAdapter implements GBrainIndexAdapter {
  readonly backend: GBrainBackend = 'sqlite_vec'
  readonly brain: BrainKind
  readonly dbPath: string
  readonly repoDir: string
  private readonly store: SqliteVecStore
  private readonly asyncEmbedder?: AsyncLocalEmbedder
  private readonly embedderMode: string

  constructor(options: {
    brain: BrainKind
    dbPath: string
    repoDir: string
    embedder?: LocalEmbedder
    asyncEmbedder?: AsyncLocalEmbedder
    embedderMode?: string
  }) {
    this.brain = options.brain
    this.dbPath = options.dbPath
    this.repoDir = options.repoDir
    this.asyncEmbedder = options.asyncEmbedder
    this.embedderMode = options.embedderMode ?? (options.asyncEmbedder ? 'async_local' : (options.embedder ? 'custom' : 'hash_128'))
    this.store = new SqliteVecStore({
      brain: options.brain,
      dbPath: options.dbPath,
      embedder: options.embedder,
    })
  }

  async init(): Promise<void> {
    // SqliteVecStore initializes schema & brain isolation tag eagerly in constructor.
  }

  async upsertDocument(doc: KBIndexDocument): Promise<void> {
    const combinedText = `${doc.title}\n${doc.compiledTruth}\n${doc.body}`
    const precomputed = await safeAsyncEmbed(this.asyncEmbedder, combinedText)
    this.store.upsert(doc, precomputed)
  }

  async deleteDocument(slug: string): Promise<boolean> {
    return this.store.remove(slug)
  }

  async getDocument(slug: string): Promise<KBSearchHit | null> {
    return this.store.get(slug)
  }

  async listDocuments(opts?: { maxSensitivity?: 'normal' | 'l4' | 'unknown', isExternalCaller?: boolean }): Promise<KBSearchHit[]> {
    return this.store.list(opts)
  }

  async query(query: KBSearchQuery): Promise<KBSearchHit[]> {
    const precomputed = await safeAsyncEmbed(this.asyncEmbedder, query.query)
    return this.store.search(query, precomputed)
  }

  async reindexAll(docs: readonly KBIndexDocument[]): Promise<{ indexed: number }> {
    if (!this.asyncEmbedder) {
      return this.store.replaceAll(docs)
    }
    const vectors = new Map<string, Float32Array>()
    for (const doc of docs) {
      const combinedText = `${doc.title}\n${doc.compiledTruth}\n${doc.body}`
      const vec = await safeAsyncEmbed(this.asyncEmbedder, combinedText)
      if (vec) vectors.set(doc.slug.trim(), vec)
    }
    return this.store.replaceAll(docs, vectors)
  }

  async stats(): Promise<GBrainAdapterStats> {
    const s = this.store.stats()
    return {
      brain: this.brain,
      backend: this.backend,
      dbPath: this.dbPath,
      repoDir: this.repoDir,
      docCount: s.docCount,
      vectorCount: s.vectorCount,
      linkCount: s.linkCount,
      embedderMode: this.embedderMode,
    }
  }

  close(): void {
    this.store.close()
  }
}

export function probeBunGBrainAvailability(options: {
  bunPath?: string
  gbrainEntrypoint?: string
} = {}): {
  bunInstalled: boolean
  bunPath: string
  gbrainInstalled: boolean
  gbrainEntrypoint: string | null
  reason: string
} {
  const bunPath = options.bunPath ?? DEFAULT_BUN_PATH
  const bunInstalled = existsSync(bunPath)
  if (!bunInstalled) {
    return {
      bunInstalled: false,
      bunPath,
      gbrainInstalled: false,
      gbrainEntrypoint: null,
      reason: 'bun_not_found',
    }
  }

  const entrypoint = options.gbrainEntrypoint?.trim() || null
  if (entrypoint && existsSync(entrypoint)) {
    const probe = spawnSync(bunPath, [entrypoint, '--help'], {
      encoding: 'utf8',
      timeout: 3_000,
      env: { ...process.env, AIU_NETWORK_DISABLED: '1', NO_PROXY: '*' },
    })
    if (probe.status === 0) {
      return {
        bunInstalled: true,
        bunPath,
        gbrainInstalled: true,
        gbrainEntrypoint: entrypoint,
        reason: 'ok',
      }
    }
  }

  // Check if a `gbrain` CLI binary is available locally (never triggering network downloads)
  const which = spawnSync('which', ['gbrain'], { encoding: 'utf8', timeout: 2_000 })
  const cliPath = which.status === 0 ? which.stdout.trim() : ''
  if (cliPath && existsSync(cliPath)) {
    const help = spawnSync(bunPath, [cliPath, '--help'], {
      encoding: 'utf8',
      timeout: 3_000,
      env: { ...process.env, AIU_NETWORK_DISABLED: '1', NO_PROXY: '*' },
    })
    const combined = `${help.stdout ?? ''}\n${help.stderr ?? ''}`
    if (help.status === 0 && /query|sync|brain|pages/iu.test(combined)) {
      return {
        bunInstalled: true,
        bunPath,
        gbrainInstalled: true,
        gbrainEntrypoint: cliPath,
        reason: 'ok',
      }
    }
  }

  return {
    bunInstalled: true,
    bunPath,
    gbrainInstalled: false,
    gbrainEntrypoint: null,
    reason: 'garrytan_gbrain_cli_not_installed',
  }
}

/**
 * Adapter wrapper targeting `garrytan/gbrain` CLI via Bun when installed,
 * maintaining an isolated local SQLite fallback cache for exact offline reads/sync.
 */
export class BunGBrainCliAdapter implements GBrainIndexAdapter {
  readonly backend: GBrainBackend = 'gbrain_bun'
  readonly brain: BrainKind
  readonly dbPath: string
  readonly repoDir: string
  private readonly bunPath: string
  private readonly entrypoint: string
  private readonly mirror: SqliteVecStore

  constructor(options: {
    brain: BrainKind
    dbPath: string
    repoDir: string
    bunPath: string
    entrypoint: string
    embedder?: LocalEmbedder
  }) {
    this.brain = options.brain
    this.dbPath = options.dbPath
    this.repoDir = options.repoDir
    this.bunPath = options.bunPath
    this.entrypoint = options.entrypoint
    this.mirror = new SqliteVecStore({
      brain: options.brain,
      dbPath: options.dbPath,
      embedder: options.embedder,
    })
  }

  private cliEnv(): Record<string, string> {
    return {
      ...Object.fromEntries(Object.entries(process.env).filter((kv): kv is [string, string] => typeof kv[1] === 'string')),
      GBRAIN_BRAIN: this.brain,
      GBRAIN_REPO_DIR: this.repoDir,
      GBRAIN_DB_PATH: join(this.repoDir, '.gbrain-pglite'),
      AIU_NETWORK_DISABLED: '1',
      NO_PROXY: '*',
    }
  }

  async init(): Promise<void> {
    // No network call; verifies mirror DB is ready.
  }

  async upsertDocument(doc: KBIndexDocument): Promise<void> {
    this.mirror.upsert(doc)
    try {
      await execFileAsync(
        this.bunPath,
        [this.entrypoint, 'sync', '--brain', this.brain, '--dir', this.repoDir],
        { env: this.cliEnv(), timeout: 10_000 },
      )
    } catch {
      // Keep local isolated mirror authoritative if CLI sync exits non-zero
    }
  }

  async deleteDocument(slug: string): Promise<boolean> {
    return this.mirror.remove(slug)
  }

  async getDocument(slug: string): Promise<KBSearchHit | null> {
    return this.mirror.get(slug)
  }

  async listDocuments(opts?: { maxSensitivity?: 'normal' | 'l4' | 'unknown', isExternalCaller?: boolean }): Promise<KBSearchHit[]> {
    return this.mirror.list(opts)
  }

  async query(query: KBSearchQuery): Promise<KBSearchHit[]> {
    const maxSens = query.maxSensitivity ?? 'normal'
    const isExternal = query.isExternalCaller ?? false
    try {
      const { stdout } = await execFileAsync(
        this.bunPath,
        [
          this.entrypoint,
          'query',
          query.query,
          '--brain',
          this.brain,
          '--limit',
          String(query.limit ?? 10),
          '--json',
        ],
        { env: this.cliEnv(), timeout: 10_000 },
      )
      const parsed = JSON.parse(stdout) as { results?: Array<Record<string, unknown>> }
      if (Array.isArray(parsed.results) && parsed.results.length > 0) {
        const hits: KBSearchHit[] = []
        for (const r of parsed.results) {
          const slug = String(r.slug ?? r.path ?? '').trim()
          if (!slug) continue
          const existing = this.mirror.get(slug)
          const sens = existing?.sensitivity ?? normalizeSensitivity(r.sensitivity, this.brain === 'private' ? 'l4' : 'normal')
          if (!canAccessBrainSensitivity(sens, maxSens, isExternal)) continue
          const trust = existing?.trustTag ?? normalizeTrustTag(r.trustTag)
          hits.push({
            brain: this.brain,
            slug,
            title: String(r.title ?? existing?.title ?? slug),
            compiledTruth: String(r.compiledTruth ?? existing?.compiledTruth ?? ''),
            excerpt: String(r.excerpt ?? existing?.excerpt ?? ''),
            score: Number(r.score ?? 1),
            lexicalScore: Number(r.lexicalScore ?? 1),
            vectorScore: Number(r.vectorScore ?? 0),
            graphBoost: Number(r.graphBoost ?? 0),
            trustTag: trust,
            sensitivity: sens,
            sourceRef: String(r.sourceRef ?? existing?.sourceRef ?? ''),
            wikilinks: existing?.wikilinks ?? [],
            frontmatter: existing?.frontmatter ?? {},
            updatedAt: existing?.updatedAt ?? Date.now(),
          })
        }
        return hits.slice(0, query.limit ?? 10)
      }
    } catch {
      // Fallback cleanly to isolated SqliteVecStore mirror
    }
    return this.mirror.search(query)
  }

  async reindexAll(docs: readonly KBIndexDocument[]): Promise<{ indexed: number }> {
    return this.mirror.replaceAll(docs)
  }

  async stats(): Promise<GBrainAdapterStats> {
    const s = this.mirror.stats()
    return {
      brain: this.brain,
      backend: this.backend,
      dbPath: this.dbPath,
      repoDir: this.repoDir,
      docCount: s.docCount,
      vectorCount: s.vectorCount,
      linkCount: s.linkCount,
    }
  }

  close(): void {
    this.mirror.close()
  }
}

export function createGBrainAdapter(options: GBrainAdapterOptions): GBrainIndexAdapter {
  if (options.preferBunGBrain === true) {
    const probe = probeBunGBrainAvailability({
      bunPath: options.bunPath,
      gbrainEntrypoint: options.gbrainEntrypoint,
    })
    if (probe.bunInstalled && probe.gbrainInstalled && probe.gbrainEntrypoint) {
      return new BunGBrainCliAdapter({
        brain: options.brain,
        dbPath: options.dbPath,
        repoDir: options.repoDir,
        bunPath: probe.bunPath,
        entrypoint: probe.gbrainEntrypoint,
        embedder: options.embedder,
      })
    }
  }
  return new SqliteVecGBrainAdapter({
    brain: options.brain,
    dbPath: options.dbPath,
    repoDir: options.repoDir,
    embedder: options.embedder,
    asyncEmbedder: options.asyncEmbedder,
    embedderMode: options.embedderMode,
  })
}
