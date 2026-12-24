import { publicBrainPath } from './memfs-guards.ts'
import { recoverDocuments } from './scoped-documents.ts'
import { isScopedPage } from './scope.ts'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Store } from '../storage/store.ts'
import type { KbSessionCommitRecord } from '../storage/knowledge-journal.ts'
import type { ClaimsStore } from './claims-store.ts'
import {
  buildCappedMemoryIndex,
  computeBrainBootFingerprint,
  extractStructuredClaimsFromPage,
  extractTypedWikilinks,
  extractWikilinks,
  normalizePageSlug,
  normalizeWikilinkRelation,
  parseDualZonePage,
  persistBrainBootFingerprint,
  renderDualZonePage,
  resolveDefaultDualBrainPaths,
  runGit,
  runGitAsync,
  TIMELINE_MARKER,
  WIKILINK_RELATION_WEIGHTS,
  type BrainCallerKind,
  type DualBrainOptions,
  type DualBrainPaths,
  type DualBrainSearchInput,
  type ExtractedMarkdownClaim,
  type ParsedDualZonePage,
  type TaskBriefCitation,
  type TaskBriefResult,
  type WritePageInput,
  type WrittenPageResult,
} from './dual-brain-pages.ts'
import {
  PageSearch,
  type PageIndexStats,
  type KBIndexDocument,
  type KBSearchHit,
  type TypedWikilink,
  type WikilinkRelation,
} from './page-search.ts'
import {
  atomicWriteFileSync,
  MemFS,
  MemfsPreCommitError,
  validateMemfsWrite,
} from './memfs.ts'
import { generateBilingualDoc2Query, persistDoc2QueryRow } from './memory/signals.ts'
import { ParsedPageCache } from './memory/sketch-and-cache.ts'
import { PageIndex } from './memory/page-index.ts'
import {
  normalizeSensitivity,
  normalizeTrustTag,
  type BrainKind,
  type SensitivityLevel,
  type TrustTag,
} from './trust.ts'

export {
  buildCappedMemoryIndex,
  computeBrainBootFingerprint,
  extractStructuredClaimsFromPage,
  extractTypedWikilinks,
  extractWikilinks,
  normalizePageSlug,
  normalizeWikilinkRelation,
  parseDualZonePage,
  persistBrainBootFingerprint,
  renderDualZonePage,
  resolveDefaultDualBrainPaths,
  runGit,
  runGitAsync,
  TIMELINE_MARKER,
  WIKILINK_RELATION_WEIGHTS,
  type BrainCallerKind,
  type DualBrainOptions,
  type DualBrainPaths,
  type DualBrainSearchInput,
  type ExtractedMarkdownClaim,
  type ParsedDualZonePage,
  type TaskBriefCitation,
  type TaskBriefResult,
  type TypedWikilink,
  type WikilinkRelation,
  type WritePageInput,
  type WrittenPageResult,
}

export class DualBrainKB {
  readonly paths: DualBrainPaths
  readonly baseDir: string
  readonly privateBrainDir: string
  readonly workBrainDir: string
  readonly privateAdapter: PageSearch
  readonly workAdapter: PageSearch
  readonly pageCache = new ParsedPageCache()
  readonly memfs: MemFS
  readonly privatePageIndex: PageIndex
  readonly workPageIndex: PageIndex
  private readonly store?: Store
  private claimsStore?: ClaimsStore
  private readonly claimExtractor?: DualBrainOptions['claimExtractor']
  private readonly doc2QueryModel?: DualBrainOptions['doc2QueryModel']
  private readonly nowMs: () => number
  private initialization?: Promise<void>
  private closed = false
  private readonly closing = new AbortController()
  private readonly brainWriteQueues = new Map<BrainKind, Promise<void>>()
  private readonly versionPages: boolean
  private readonly writeFailures = new Map<BrainKind, unknown>()
  private writeQueueSeq = 0
  private readonly onClose?: () => void

  constructor(options: DualBrainOptions = {}) {
    this.paths = resolveDefaultDualBrainPaths(options.baseDir, options.privateKbPath, options.workKbPath)
    this.baseDir = this.paths.baseDir
    this.privateBrainDir = this.paths.privateBrainDir
    this.workBrainDir = this.paths.workBrainDir
    this.versionPages = options.versionPages !== false
    this.store = options.store
    this.claimExtractor = options.claimExtractor
    this.doc2QueryModel = options.doc2QueryModel
    this.nowMs = options.nowMs ?? (() => Date.now())

    if (this.paths.privateKbPath === this.paths.workKbPath) {
      throw new Error('Loophole 6 violation: private-kb and work-kb must never share a database file')
    }
    if (resolve(this.paths.privateKbPath).startsWith(resolve(this.workBrainDir) + '/')) {
      throw new Error('Loophole 6 violation: private-kb.sqlite must never reside inside work-brain/')
    }

    mkdirSync(this.baseDir, { recursive: true, mode: 0o700 })
    mkdirSync(this.privateBrainDir, { recursive: true, mode: 0o700 })
    mkdirSync(this.workBrainDir, { recursive: true, mode: 0o755 })

    this.memfs = new MemFS(this.baseDir, options.store?.context.brainGitLocks, options.store?.context.styleLearningHistory, this.versionPages)
    this.privatePageIndex = new PageIndex(this.privateBrainDir)
    this.workPageIndex = new PageIndex(this.workBrainDir)

    this.privateAdapter = new PageSearch({
      brain: 'private',
      dbPath: this.paths.privateKbPath,
      repoDir: this.privateBrainDir,
    })
    this.workAdapter = new PageSearch({
      brain: 'work',
      dbPath: this.paths.workKbPath,
      repoDir: this.workBrainDir,
    })

    this.claimsStore = this.store?.claims
    this.onClose = options.onClose
  }

  /** For a brain built without a Store (tests): write claims through the given shared instance. */
  useClaims(claims: ClaimsStore): void {
    this.claimsStore = claims
  }

  adapterFor(brain: BrainKind): PageSearch {
    return brain === 'private' ? this.privateAdapter : this.workAdapter
  }

  repoDirFor(brain: BrainKind): string {
    return brain === 'private' ? this.privateBrainDir : this.workBrainDir
  }

  pageIndexFor(brain: BrainKind): PageIndex {
    return brain === 'private' ? this.privatePageIndex : this.workPageIndex
  }

  init(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Knowledge store is closed'))
    this.initialization ??= this.initialize().catch(error => {
      this.initialization = undefined
      throw error
    })
    return this.initialization
  }

  private async initialize(): Promise<void> {
    for (const brain of ['private', 'work'] as const) {
      await this.memfs.gitLocks.run(brain, () => this.ensureGitRepo(brain), this.repoDirFor(brain), this.closing.signal)
    }
    await this.privateAdapter.init()
    await this.workAdapter.init()
    await this.reindexBrainIfChanged('private')
    await this.reindexBrainIfChanged('work')
  }

  private computeBrainBootFingerprint(brain: BrainKind): string {
    return computeBrainBootFingerprint(this.repoDirFor(brain), brain)
  }

  private async reindexBrainIfChanged(brain: BrainKind): Promise<void> {
    const repoDir = this.repoDirFor(brain)
    if (brain === 'work') recoverDocuments(repoDir)
    const fp = this.computeBrainBootFingerprint(brain)
    const adapterDb = this.adapterFor(brain).getDatabase()
    try {
      const row = adapterDb.prepare("SELECT value FROM kb_meta WHERE key = 'boot_index_fingerprint'")
        .get() as { value?: string } | undefined
      if (row?.value === fp) {
        const docs = adapterDb.prepare("SELECT slug, body, updated_at FROM kb_docs WHERE slug NOT GLOB 'scoped/*'")
          .all() as Array<{ slug: string; body: string; updated_at: number }>
        this.pageIndexFor(brain).syncRepoTrees(
          docs.map(d => ({
            slug: String(d.slug),
            relPath: `${String(d.slug)}.md`,
            markdown: String(d.body),
            updatedAtIso: new Date(Number(d.updated_at || this.nowMs())).toISOString(),
          })),
        )
        return
      }
    } catch {
      // Fall back to full reindex
    }
    await this.reindexBrain(brain)
  }

  private ensureGitRepo(brain: BrainKind): void {
    this.memfs.ensureInitialized(brain)
    const repoDir = this.repoDirFor(brain)
    const gitignorePath = join(repoDir, '.gitignore')
    if (!existsSync(gitignorePath)) {
      this.memfs.gitLocks.runSync(repoDir, () => {
        if (existsSync(gitignorePath)) return
        writeFileSync(gitignorePath, 'index/\n', 'utf8')
        runGit(repoDir, ['add', '.gitignore'])
        if (runGit(repoDir, ['status', '--porcelain', '--', '.gitignore'])) {
          runGit(repoDir, ['commit', '--only', '-m', `chore(memfs): gitignore derived index cache in ${brain}-brain`, '--', '.gitignore'])
        }
      })
    }
  }

  getHeadSha(brain: BrainKind): string {
    this.ensureGitRepo(brain)
    return runGit(this.repoDirFor(brain), ['rev-parse', 'HEAD'])
  }

  getCurrentBranch(brain: BrainKind): string {
    this.ensureGitRepo(brain)
    return runGit(this.repoDirFor(brain), ['rev-parse', '--abbrev-ref', 'HEAD'])
  }

  private collectMarkdownFiles(repoDir: string): string[] {
    const files: string[] = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.name === 'index') continue
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          walk(full)
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          const rel = relative(repoDir, full).replace(/\\/g, '/')
          if (
            rel === 'MEMORY.md'
            || rel === 'SOUL.md'
            || rel === 'ARCHIVE.md'
            || (rel.startsWith('system/') && rel !== 'system/about-you.md')
            || /^topics\/[^/]+\/INDEX\.md$/iu.test(rel)
          ) {
            continue
          }
          files.push(full)
        }
      }
    }
    walk(repoDir)
    files.sort()
    return files
  }

  private toIndexDocument(
    parsed: ParsedDualZonePage,
    rawMarkdown: string,
    doc2q?: { queries: readonly string[]; bilingualTerms: readonly string[] },
  ): KBIndexDocument {
    const fm: Record<string, unknown> = { ...parsed.frontmatter }
    if (doc2q && doc2q.queries.length > 0 && !fm.queries) fm.queries = [...doc2q.queries]
    if (doc2q && doc2q.bilingualTerms.length > 0 && !fm.bilingual_terms) fm.bilingual_terms = [...doc2q.bilingualTerms]
    return {
      slug: parsed.slug,
      title: parsed.title,
      compiledTruth: parsed.compiledTruth,
      timeline: parsed.timeline,
      body: rawMarkdown,
      trustTag: parsed.trustTag,
      sensitivity: parsed.sensitivity,
      sourceRef: parsed.sourceRef,
      wikilinks: parsed.wikilinks,
      typedWikilinks: extractTypedWikilinks(`${parsed.compiledTruth}\n${parsed.timeline}`),
      frontmatter: fm,
      updatedAt: parsed.updatedAt,
    }
  }

  refreshMemoryIndex(brain: BrainKind): string {
    const repoDir = this.repoDirFor(brain)
    return buildCappedMemoryIndex(repoDir, brain).memoryPath
  }

  async reindexBrain(brain: BrainKind): Promise<{ indexed: number }> {
    this.ensureGitRepo(brain)
    const repoDir = this.repoDirFor(brain)
    if (brain === 'work') recoverDocuments(repoDir)
    const files = this.collectMarkdownFiles(repoDir)
    const docs: KBIndexDocument[] = []
    const treeInputs: Array<{ slug: string, relPath: string, markdown: string, updatedAtIso?: string }> = []
    const adapterDb = (this.adapterFor(brain) as unknown as { getDatabase?: () => DatabaseSync }).getDatabase?.()
    const doc2qBySlug = new Map<string, { queries: string[]; bilingualTerms: string[] }>()
    try {
      if (adapterDb?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='kb_doc2query'").get()) {
        for (const r of adapterDb.prepare('SELECT slug, queries_json, bilingual_terms_json FROM kb_doc2query WHERE brain = ?').all(brain) as Array<{ slug: string; queries_json: string; bilingual_terms_json: string }>) {
          doc2qBySlug.set(String(r.slug), {
            queries: JSON.parse(String(r.queries_json || '[]')) as string[],
            bilingualTerms: JSON.parse(String(r.bilingual_terms_json || '[]')) as string[],
          })
        }
      }
    } catch { /* ignore */ }
    for (const fullPath of files) {
      const rel = relative(repoDir, fullPath).replace(/\\/g, '/')
      const slug = rel.replace(/\.md$/iu, '')
      const raw = isScopedPage(slug) ? readFileSync(fullPath, 'utf8') : this.memfs.readFile(brain, rel)
      if (raw === null) continue
      const parsed = parseDualZonePage(raw, {
        slug,
        brain,
        mtimeMs: statSync(fullPath).mtimeMs,
      })
      if (isScopedPage(slug) || isScopedPage(parsed.slug)) {
        if (brain === 'work' && slug === parsed.slug) {
          docs.push({ ...this.toIndexDocument(parsed, raw), trustTag: 'third_party_untrusted', wikilinks: [], typedWikilinks: [] })
        }
        continue
      }
      docs.push(this.toIndexDocument(parsed, raw, doc2qBySlug.get(slug)))
      treeInputs.push({
        slug,
        relPath: rel,
        markdown: raw,
        updatedAtIso: new Date(parsed.updatedAt || this.nowMs()).toISOString(),
      })
    }
    this.pageIndexFor(brain).syncRepoTrees(treeInputs)
    const result = await this.adapterFor(brain).reindexAll(docs)
    persistBrainBootFingerprint(this.repoDirFor(brain), brain, this.adapterFor(brain).getDatabase())
    return result
  }

  readPage(brain: BrainKind, rawSlug: string, caller: BrainCallerKind = 'owner'): ParsedDualZonePage | null {
    if (caller === 'external' && brain === 'private') {
      throw new Error('Loophole 6 blocked: external caller cannot read private-brain')
    }
    const slug = normalizePageSlug(rawSlug)
    if (isScopedPage(slug)) return null
    const repoDir = this.repoDirFor(brain)
    const filePath = join(repoDir, `${slug}.md`)
    if (!existsSync(filePath)) return null
    const raw = this.memfs.readFile(brain, slug + '.md')
    if (!raw) return null
    const page = parseDualZonePage(raw, { slug, brain, mtimeMs: statSync(filePath).mtimeMs })
    return isScopedPage(page.slug) ? null : page
  }

  private enqueueBrainWrite(brain: BrainKind, task: () => Promise<void>): number {
    const seq = ++this.writeQueueSeq
    const repoDir = this.repoDirFor(brain)
    const prev = this.brainWriteQueues.get(brain) ?? Promise.resolve()
    const next: Promise<void> = prev
      .catch(() => undefined)
      .then(() => this.memfs.gitLocks.run(brain, async () => {
        if (this.closed || !existsSync(repoDir)) return
        try {
          await task()
        } catch (err) {
          if (!this.closed && existsSync(repoDir)) throw err
        }
      }, repoDir, this.closing.signal))
      .catch(err => {
        if (!this.closed && !this.writeFailures.has(brain)) this.writeFailures.set(brain, err)
      })
      .finally(() => {
        if (this.brainWriteQueues.get(brain) === next) {
          this.brainWriteQueues.delete(brain)
        }
      })
    this.brainWriteQueues.set(brain, next)
    return seq
  }

  hasPendingBrainWrites(brain?: BrainKind): boolean {
    return brain ? this.brainWriteQueues.has(brain) : this.brainWriteQueues.size > 0
  }

  async flushBrainWrites(brain?: BrainKind): Promise<void> {
    const targets: BrainKind[] = brain ? [brain] : ['private', 'work']
    for (const b of targets) {
      let pending = this.brainWriteQueues.get(b)
      while (pending) {
        await pending
        const current = this.brainWriteQueues.get(b)
        if (current === pending) break
        pending = current
      }
      if (this.writeFailures.has(b)) {
        const error = this.writeFailures.get(b)
        this.writeFailures.delete(b)
        throw error
      }
    }
  }

  async writePage(input: WritePageInput): Promise<WrittenPageResult> {
    await this.init()
    const caller = input.caller ?? 'owner'
    if (caller === 'external' && input.brain === 'private') {
      throw new Error('Loophole 6 blocked: external caller cannot write to private-brain')
    }
    const defaultSens: SensitivityLevel = input.brain === 'private' ? 'l4' : 'normal'
    const sensitivity = normalizeSensitivity(input.sensitivity ?? defaultSens, defaultSens)
    if (input.brain === 'work' && sensitivity === 'l4') {
      throw new Error('Loophole 6 blocked: L4 content cannot be stored in work-brain/')
    }
    const slug = normalizePageSlug(input.slug)
    if (isScopedPage(slug)) throw new Error('Scoped writes require a session or assistant')
    const repoDir = this.repoDirFor(input.brain)
    const relativePath = `${slug}.md`
    const filePath = publicBrainPath(repoDir, join(repoDir, relativePath))
    const now = input.nowMs ?? this.nowMs()
    const nowIso = new Date(now).toISOString()

    const existingRaw = existsSync(filePath) ? readFileSync(filePath, 'utf8') : null
    const existing = existingRaw ? parseDualZonePage(existingRaw, { slug, brain: input.brain, mtimeMs: now }) : null
    const title = (input.title ?? existing?.title ?? slug.split('/').at(-1) ?? slug).trim()
    const defaultTrust: TrustTag = caller === 'external' ? 'third_party_untrusted' : 'owner_verified'
    const trustTag = normalizeTrustTag(input.trustTag ?? existing?.trustTag, defaultTrust)
    const sourceRef = (input.sourceRef ?? existing?.sourceRef ?? `${input.brain}:${slug}`).trim()
    const compiledTruth = input.compiledTruth !== undefined ? input.compiledTruth.trim() : (existing?.compiledTruth ?? '')

    let timeline = input.clearTimeline ? '' : (existing?.timeline ?? '')
    if (input.timelineEntry !== undefined) {
      const cleanEntry = input.timelineEntry.trim()
      if (!cleanEntry && input.appendTimeline === false) {
        timeline = ''
      } else if (cleanEntry) {
        const entryLine = /^-\s+\d{4}-\d{2}-\d{2}T/u.test(cleanEntry) ? cleanEntry : `- ${nowIso} | ${cleanEntry}`
        timeline = input.appendTimeline !== false && timeline.trim() ? `${timeline.trim()}\n${entryLine}` : entryLine
      }
    }
    const mergedWikilinks = input.replaceMetadata
      ? [...new Set((input.wikilinks ?? []).map(w => w.trim()).filter(Boolean))]
      : [...new Set([...(existing?.wikilinks ?? []), ...(input.wikilinks ?? [])].map(w => w.trim()).filter(Boolean))]
    const mergedExtraFm = input.replaceMetadata
      ? { ...(input.extraFrontmatter ?? {}) }
      : { ...(existing?.frontmatter ?? {}), ...(input.extraFrontmatter ?? {}) }
    const rendered = renderDualZonePage({
      slug, title, brain: input.brain, trustTag, sensitivity, sourceRef, updatedAtIso: nowIso, compiledTruth, timeline,
      wikilinks: mergedWikilinks, aliases: input.aliases, bilingualTerms: input.bilingualTerms, queries: input.queries,
      extraFrontmatter: mergedExtraFm,
    })

    const writerKind = caller === 'external' ? 'external' : (trustTag === 'agent_dreamed' || trustTag === 'agent_consolidated' ? 'dream' : 'owner')
    const violations = validateMemfsWrite({ brain: input.brain, repoDir, relPath: relativePath, nextContent: rendered, previousContent: existingRaw, writer: writerKind })
    if (violations.length > 0) throw new MemfsPreCommitError(violations)

    atomicWriteFileSync(filePath, rendered)
    const parsed = parseDualZonePage(rendered, { slug, brain: input.brain, mtimeMs: now })

    if (this.claimsStore && input.syncClaims !== false) {
      const extracted = extractStructuredClaimsFromPage({ slug, frontmatter: parsed.frontmatter, compiledTruth: parsed.compiledTruth, explicitClaims: input.claims })
      if (this.claimExtractor) {
        for (const ec of await this.claimExtractor({ brain: input.brain, slug, title: parsed.title, compiledTruth: parsed.compiledTruth, frontmatter: parsed.frontmatter })) {
          extracted.push(ec)
        }
      }
      const owner = input.owner?.trim() || 'owner'
      for (const claimItem of extracted) {
        this.claimsStore.reconcileClaim({
          owner, brain: input.brain, subjectId: claimItem.subjectId?.trim() || slug, predicate: claimItem.predicate,
          qualifier: claimItem.qualifier, value: claimItem.value, cardinality: claimItem.cardinality, decayTier: claimItem.decayTier,
          effect: claimItem.effect ?? 'changes', trustTag: parsed.trustTag, sensitivity: parsed.sensitivity,
          occurredAt: nowIso, recordedAt: nowIso, sourceRef: parsed.sourceRef || `${input.brain}:${slug}`, sourceQuote: claimItem.sourceQuote,
        })
      }
    }

    const doc2q = await generateBilingualDoc2Query({
      brain: input.brain,
      slug,
      title: parsed.title,
      compiledTruth: parsed.compiledTruth,
      aliases: input.aliases,
      explicitQueries: input.queries,
      explicitBilingualTerms: input.bilingualTerms,
      modelPort: this.doc2QueryModel,
    })
    const adapterDb = (this.adapterFor(input.brain) as unknown as { getDatabase?: () => DatabaseSync }).getDatabase?.()
    persistDoc2QueryRow(adapterDb, { brain: input.brain, slug, ...doc2q, updatedAt: now })
    // Private pages stay in the private brain's own file; only work pages are indexed in the shared database.
    if (input.brain !== 'private') persistDoc2QueryRow(this.store?.rawDb, { brain: input.brain, slug, ...doc2q, updatedAt: now })
    this.pageCache.warm(input.brain, parsed, rendered, [...doc2q.queries, ...doc2q.bilingualTerms])

    const seq = this.enqueueBrainWrite(input.brain, async () => {
      if (this.closed || !existsSync(join(repoDir, '.git'))) return
      const indexRes = buildCappedMemoryIndex(repoDir, input.brain)
      this.pageIndexFor(input.brain).indexFile(slug, relativePath, rendered, nowIso)
      if (this.closed) return
      await this.adapterFor(input.brain).upsertDocument(this.toIndexDocument(parsed, rendered, doc2q))
      if (!this.versionPages || this.closed || !existsSync(join(repoDir, '.git'))) return
      await runGitAsync(repoDir, ['add', relativePath, ...indexRes.writtenRelPaths])
      const statusOut = await runGitAsync(repoDir, ['status', '--porcelain'])
      if (statusOut.length > 0 && !this.closed) {
        const commitMsg = input.commitMessage?.trim() || `kb(${input.brain}): update ${slug}`
        await runGitAsync(repoDir, ['commit', '--no-verify', '-m', commitMsg])
      }
      persistBrainBootFingerprint(repoDir, input.brain, this.adapterFor(input.brain).getDatabase())
    })

    return {
      brain: input.brain, slug, filePath, relativePath, commitSha: `queued:${input.brain}:${seq}`,
      compiledTruth: parsed.compiledTruth, timeline: parsed.timeline, wikilinks: parsed.wikilinks,
      trustTag: parsed.trustTag === 'agent_consolidated' ? 'agent_dreamed' : parsed.trustTag, sensitivity: parsed.sensitivity,
    }
  }

  writeKnowledgePage(input: WritePageInput): Promise<WrittenPageResult> {
    return this.writePage(input)
  }

  async publishWorkPage(input: { slug: string; title: string; content: string; source: string }) {
    const written = await this.writePage({
      brain: 'work', slug: input.slug, title: input.title, compiledTruth: input.content,
      timelineEntry: input.source, trustTag: 'agent_dreamed', sensitivity: 'normal', caller: 'owner',
      sourceRef: input.source,
    })
    await this.flushBrainWrites('work')
    const version = this.getHeadSha('work')
    const content = runGit(this.repoDirFor('work'), ['show', `${version}:${written.relativePath}`])
    const page = parseDualZonePage(content, { brain: 'work', slug: written.slug, mtimeMs: this.nowMs() })
    if (page.compiledTruth.trim() !== input.content.trim() || page.sourceRef !== input.source) {
      throw new Error('Committed knowledge page does not match the requested publication')
    }
    return { slug: written.slug, version }
  }

  async deletePage(brain: BrainKind, rawSlug: string, commitMessage?: string): Promise<boolean> {
    await this.init()
    const slug = normalizePageSlug(rawSlug)
    if (isScopedPage(slug)) return false
    const repoDir = this.repoDirFor(brain)
    const relativePath = `${slug}.md`
    await this.flushBrainWrites(brain)
    return this.memfs.gitLocks.run(brain, async () => {
      const filePath = join(repoDir, relativePath)
      if (!existsSync(filePath)) return false
      const safePath = publicBrainPath(repoDir, filePath)

      rmSync(safePath)
      this.pageCache.invalidate(brain, slug)
      const indexRes = buildCappedMemoryIndex(repoDir, brain)
      this.pageIndexFor(brain).removeTree(slug)
      await runGitAsync(repoDir, ['add', '-A', relativePath, ...indexRes.writtenRelPaths])
      const statusOut = await runGitAsync(repoDir, ['status', '--porcelain'])
      if (statusOut.length > 0) {
        await runGitAsync(repoDir, ['commit', '--no-verify', '-m', commitMessage?.trim() || `kb(${brain}): remove ${slug}`])
      }
      await this.adapterFor(brain).deleteDocument(slug)
      persistBrainBootFingerprint(repoDir, brain, this.adapterFor(brain).getDatabase())
      return true
    }, repoDir, this.closing.signal)
  }

  recordSessionCommit(input: {
    owner: string
    sessionId: string
    cliKind: string
    brain: BrainKind
    commitSha?: string
    branchName?: string | null
    summary?: string
    at?: number
  }): KbSessionCommitRecord {
    if (!this.store) {
      throw new Error('DualBrainKB requires Store to persist kb_session_commits')
    }
    this.ensureGitRepo(input.brain)
    const commitSha = input.commitSha?.trim() || this.getHeadSha(input.brain)
    const branchName = input.branchName !== undefined ? input.branchName : this.getCurrentBranch(input.brain)
    return this.store.knowledgeJournal.recordSessionCommit({
      owner: input.owner,
      sessionId: input.sessionId,
      cliKind: input.cliKind,
      brain: input.brain,
      commitSha,
      branchName,
      summary: input.summary,
      createdAt: input.at ?? this.nowMs(),
    })
  }

  getSessionCommits(
    owner: string,
    opts: { sessionId?: string, brain?: BrainKind, limit?: number } = {},
  ): KbSessionCommitRecord[] {
    if (!this.store) return []
    return this.store.knowledgeJournal.listSessionCommits(owner, opts)
  }

  async stats(): Promise<{ private: PageIndexStats, work: PageIndexStats }> {
    await this.init()
    await this.flushBrainWrites()
    const [priv, work] = await Promise.all([
      this.privateAdapter.stats(),
      this.workAdapter.stats(),
    ])
    return { private: priv, work }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.closing.abort()
    try {
      this.privateAdapter.close()
      this.workAdapter.close()
    } finally {
      this.onClose?.()
    }
  }
}
