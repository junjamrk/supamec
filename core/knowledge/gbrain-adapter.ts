import { isProductEnvKey } from '../bootstrap/legacy-compat.ts'
import { execFile, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import {
  canAccessBrainSensitivity,
  normalizeSensitivity,
  normalizeTrustTag,
  type BrainKind,
} from './trust.ts'
import {
  VectorlessGBrainStore,
  type KBIndexDocument,
  type KBSearchHit,
  type KBSearchQuery,
  type TypedWikilink,
  type WikilinkRelation,
} from './vectorless-kb-store.ts'

export {
  VectorlessGBrainStore,
  type KBIndexDocument,
  type KBSearchHit,
  type KBSearchQuery,
  type TypedWikilink,
  type WikilinkRelation,
}

const execFileAsync = promisify(execFile)

export type GBrainBackend = 'gbrain_bun' | 'sqlite_fts'

export interface GBrainAdapterStats {
  brain: BrainKind
  backend: GBrainBackend
  dbPath: string
  repoDir: string
  docCount: number
  linkCount: number
}

/**
 * Canonical retrieval adapter contract shared by `garrytan/gbrain` (via Bun CLI when installed)
 * and the native TypeScript vectorless SQLite FTS5 + `[[wikilink]]` store.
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
  sensitiveEnvPrefixes?: () => readonly string[]
}

const SENSITIVE_ENV_PREFIXES = ['MEC_CORE_TOKEN', 'OPENAI_', 'ANTHROPIC_', 'GITHUB_TOKEN', 'AWS_']

function sanitizedOfflineChildEnv(prefixes: readonly string[] = [], extra: Record<string, string> = {}): Record<string, string> {
  const clean: Record<string, string> = {}
  const allPrefixes = [...SENSITIVE_ENV_PREFIXES, ...prefixes]
  for (const [k, v] of Object.entries(process.env)) {
    if (isProductEnvKey(k)) continue
    if (typeof v !== 'string') continue
    if (allPrefixes.some(prefix => k === prefix || k.startsWith(prefix))) continue
    clean[k] = v
  }
  return {
    ...clean,
    ...extra,
    MEC_NETWORK_DISABLED: '1',
    NO_PROXY: '*',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
}

export function resolveBunExecutable(explicitPath?: string, prefixes?: readonly string[]): string | null {
  const candidates = [
    explicitPath?.trim(),
    process.env.BUN_PATH?.trim(),
  ].filter((v): v is string => Boolean(v))

  for (const cand of candidates) {
    if (existsSync(cand)) return cand
  }

  const which = spawnSync('which', ['bun'], {
    encoding: 'utf8',
    timeout: 2_000,
    env: sanitizedOfflineChildEnv(prefixes),
  })
  const found = which.status === 0 ? which.stdout.trim() : ''
  if (found && existsSync(found)) return found

  const home = process.env.HOME?.trim()
  if (home) {
    const homeBun = join(home, '.bun', 'bin', 'bun')
    if (existsSync(homeBun)) return homeBun
  }
  return null
}

export class VectorlessGBrainAdapter implements GBrainIndexAdapter {
  readonly backend: GBrainBackend = 'sqlite_fts'
  readonly brain: BrainKind
  readonly dbPath: string
  readonly repoDir: string
  private readonly store: VectorlessGBrainStore

  constructor(options: {
    brain: BrainKind
    dbPath: string
    repoDir: string
  }) {
    this.brain = options.brain
    this.dbPath = options.dbPath
    this.repoDir = options.repoDir
    this.store = new VectorlessGBrainStore({
      brain: options.brain,
      dbPath: options.dbPath,
    })
  }

  getDatabase(): DatabaseSync {
    return this.store.getDatabase()
  }

  async init(): Promise<void> {
    // VectorlessGBrainStore initializes schema & brain isolation tag eagerly in constructor.
  }

  async upsertDocument(doc: KBIndexDocument): Promise<void> {
    this.store.upsert(doc)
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
    return this.store.search(query)
  }

  async reindexAll(docs: readonly KBIndexDocument[]): Promise<{ indexed: number }> {
    return this.store.replaceAll(docs)
  }

  async stats(): Promise<GBrainAdapterStats> {
    const s = this.store.stats()
    return {
      brain: this.brain,
      backend: this.backend,
      dbPath: this.dbPath,
      repoDir: this.repoDir,
      docCount: s.docCount,
      linkCount: s.linkCount,
    }
  }

  close(): void {
    this.store.close()
  }
}

export function probeBunGBrainAvailability(options: {
  bunPath?: string
  gbrainEntrypoint?: string
  sensitiveEnvPrefixes?: () => readonly string[]
} = {}): {
  bunInstalled: boolean
  bunPath: string | null
  gbrainInstalled: boolean
  gbrainEntrypoint: string | null
  reason: string
} {
  const prefixes = options.sensitiveEnvPrefixes?.()
  const bunPath = resolveBunExecutable(options.bunPath, prefixes)
  if (!bunPath) {
    return {
      bunInstalled: false,
      bunPath: null,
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
      env: sanitizedOfflineChildEnv(prefixes),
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

  const which = spawnSync('which', ['gbrain'], {
    encoding: 'utf8',
    timeout: 2_000,
    env: sanitizedOfflineChildEnv(prefixes),
  })
  const cliPath = which.status === 0 ? which.stdout.trim() : ''
  if (cliPath && existsSync(cliPath)) {
    const help = spawnSync(bunPath, [cliPath, '--help'], {
      encoding: 'utf8',
      timeout: 3_000,
      env: sanitizedOfflineChildEnv(prefixes),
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
 * maintaining an isolated local SQLite FTS5 fallback cache for exact offline reads/sync.
 */
export class BunGBrainCliAdapter implements GBrainIndexAdapter {
  readonly backend: GBrainBackend = 'gbrain_bun'
  readonly brain: BrainKind
  readonly dbPath: string
  readonly repoDir: string
  private readonly bunPath: string
  private readonly sensitiveEnvPrefixes?: () => readonly string[]
  private readonly entrypoint: string
  private readonly mirror: VectorlessGBrainStore

  constructor(options: {
    brain: BrainKind
    dbPath: string
    repoDir: string
    bunPath: string
    entrypoint: string
    sensitiveEnvPrefixes?: () => readonly string[]
  }) {
    this.brain = options.brain
    this.dbPath = options.dbPath
    this.repoDir = options.repoDir
    this.bunPath = options.bunPath
    this.sensitiveEnvPrefixes = options.sensitiveEnvPrefixes
    this.entrypoint = options.entrypoint
    this.mirror = new VectorlessGBrainStore({
      brain: options.brain,
      dbPath: options.dbPath,
    })
  }

  getDatabase(): DatabaseSync {
    return this.mirror.getDatabase()
  }

  private cliEnv(): Record<string, string> {
    return sanitizedOfflineChildEnv(this.sensitiveEnvPrefixes?.(), {
      GBRAIN_BRAIN: this.brain,
      GBRAIN_REPO_DIR: this.repoDir,
      GBRAIN_DB_PATH: join(this.repoDir, '.gbrain-pglite'),
    })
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
      // Fallback cleanly to isolated FTS5 mirror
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
      sensitiveEnvPrefixes: options.sensitiveEnvPrefixes,
    })
    if (probe.bunInstalled && probe.bunPath && probe.gbrainInstalled && probe.gbrainEntrypoint) {
      return new BunGBrainCliAdapter({
        brain: options.brain,
        dbPath: options.dbPath,
        repoDir: options.repoDir,
        bunPath: probe.bunPath,
        entrypoint: probe.gbrainEntrypoint,
        sensitiveEnvPrefixes: options.sensitiveEnvPrefixes,
      })
    }
  }
  return new VectorlessGBrainAdapter({
    brain: options.brain,
    dbPath: options.dbPath,
    repoDir: options.repoDir,
  })
}
