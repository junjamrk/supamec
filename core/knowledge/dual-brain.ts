import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import type { Store } from '../storage/store.ts'
import type { KbSessionCommitRecord } from '../storage/super-agent.ts'
import { AnchorIndex } from './anchors.ts'
import type { AsyncLocalEmbedder } from './apple-nl-embedder.ts'
import { createGBrainAdapter, type GBrainAdapterStats, type GBrainIndexAdapter } from './gbrain-adapter.ts'
import { MemFS, MemfsPreCommitError, validateMemfsWrite } from './memfs.ts'
import { PageIndex } from './page-index.ts'
import { PeopleIndex } from './people-index.ts'
import type { KBIndexDocument, KBSearchHit, LocalEmbedder } from './sqlite-vec-store.ts'
import {
  allowedBrainsForCaller,
  extractMemoryTrustTags,
  normalizeSensitivity,
  normalizeTrustTag,
  type BrainKind,
  type SensitivityLevel,
  type TrustTag,
} from './trust.ts'

export const TIMELINE_MARKER = '<!-- timeline -->'

export interface DualBrainPaths {
  baseDir: string
  privateBrainDir: string
  workBrainDir: string
  privateKbPath: string
  workKbPath: string
}

export interface DualBrainOptions {
  baseDir?: string
  privateKbPath?: string
  workKbPath?: string
  store?: Store
  preferBunGBrain?: boolean
  bunPath?: string
  gbrainEntrypoint?: string
  embedder?: LocalEmbedder
  asyncEmbedder?: AsyncLocalEmbedder
  embedderMode?: string
  onClose?: () => void
  nowMs?: () => number
}

export type BrainCallerKind = 'owner' | 'external'

export interface WritePageInput {
  brain: BrainKind
  slug: string
  title?: string
  compiledTruth?: string
  timelineEntry?: string
  appendTimeline?: boolean
  wikilinks?: readonly string[]
  trustTag?: TrustTag
  sensitivity?: SensitivityLevel
  sourceRef?: string
  caller?: BrainCallerKind
  commitMessage?: string
  nowMs?: number
  extraFrontmatter?: Record<string, string>
}

export interface WrittenPageResult {
  brain: BrainKind
  slug: string
  filePath: string
  relativePath: string
  commitSha: string
  compiledTruth: string
  timeline: string
  wikilinks: string[]
  trustTag: TrustTag
  sensitivity: SensitivityLevel
}

export interface DualBrainSearchInput {
  query: string
  limit?: number
  caller?: BrainCallerKind
  maxSensitivity?: SensitivityLevel
  includeTrustTags?: readonly TrustTag[]
  includeGraphExpansion?: boolean
  brains?: readonly BrainKind[]
  appliesTo?: readonly string[]
}

export interface TaskBriefCitation {
  brain: BrainKind
  slug: string
  title: string
  excerpt: string
  sectionContent?: string
  score: number
  trustTag: TrustTag
  sensitivity: SensitivityLevel
  sourceRef: string
  wikilinks: string[]
}

export interface TaskBriefResult {
  task: string
  caller: BrainCallerKind
  maxSensitivity: SensitivityLevel
  brainsQueried: BrainKind[]
  summary: string
  citations: TaskBriefCitation[]
  memoryTrustTags: TrustTag[]
  sessionCommits: KbSessionCommitRecord[]
  anchorWarnings?: string[]
  matchedPeople?: Array<{ openId: string, canonicalName: string, vipWeight: number }>
  truncated: boolean
}

export interface ParsedDualZonePage {
  slug: string
  title: string
  brain: BrainKind
  trustTag: TrustTag
  sensitivity: SensitivityLevel
  sourceRef: string
  updatedAt: number
  frontmatter: Record<string, string>
  compiledTruth: string
  timeline: string
  wikilinks: string[]
}

function offlineGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    AIU_NETWORK_DISABLED: '1',
    NO_PROXY: '*',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
}

export function runGit(repoDir: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repoDir, ...args], {
    encoding: 'utf8',
    env: offlineGitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

export function normalizePageSlug(rawSlug: string): string {
  const cleaned = rawSlug
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/u, '')
    .replace(/\.md$/iu, '')
  if (!cleaned || cleaned.includes('..') || cleaned.startsWith('.')) {
    throw new Error(`Invalid KB page slug: '${rawSlug}'`)
  }
  const parts = cleaned.split('/').filter(Boolean)
  if (parts.length === 0 || parts.some(p => p === '.' || p === '..' || p.startsWith('.'))) {
    throw new Error(`Invalid KB page slug: '${rawSlug}'`)
  }
  return parts.join('/')
}

export function extractWikilinks(markdown: string): string[] {
  const links = new Set<string>()
  for (const match of markdown.matchAll(/\[\[([^\]\r\n]+)\]\]/gu)) {
    const raw = (match[1] ?? '').split('|')[0]?.trim() ?? ''
    if (!raw) continue
    try {
      links.add(normalizePageSlug(raw))
    } catch {
      links.add(raw)
    }
  }
  return [...links]
}

export function parseDualZonePage(
  markdown: string,
  defaults: {
    slug: string
    brain: BrainKind
    mtimeMs?: number
  },
): ParsedDualZonePage {
  let content = markdown
  const fm: Record<string, string> = {}
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(markdown)
  if (fmMatch) {
    const rawFm = fmMatch[1] ?? ''
    content = markdown.slice(fmMatch[0].length)
    for (const line of rawFm.split(/\r?\n/u)) {
      const idx = line.indexOf(':')
      if (idx <= 0) continue
      const k = line.slice(0, idx).trim()
      const v = line.slice(idx + 1).trim().replace(/^["']|["']$/gu, '')
      if (k) fm[k] = v
    }
  }

  const markerIdx = content.indexOf(TIMELINE_MARKER)
  const rawTop = (markerIdx >= 0 ? content.slice(0, markerIdx) : content).trim()
  const timeline = (markerIdx >= 0 ? content.slice(markerIdx + TIMELINE_MARKER.length) : '').trim()

  let title = fm.title?.trim() || ''
  let compiledTruth = rawTop
  const h1Match = /^#\s+(.+)$/mu.exec(compiledTruth)
  if (h1Match) {
    if (!title) title = (h1Match[1] ?? '').trim()
    compiledTruth = compiledTruth.replace(/^#\s+.+\r?\n?/mu, '').trim()
  }
  compiledTruth = compiledTruth.replace(/^##\s+Compiled Truth\s*\r?\n?/imu, '').trim()

  const slug = fm.slug ? normalizePageSlug(fm.slug) : normalizePageSlug(defaults.slug)
  if (!title) title = slug.split('/').at(-1) ?? slug

  const brain: BrainKind = fm.brain === 'private' || fm.brain === 'work' ? fm.brain : defaults.brain
  const trustTag = normalizeTrustTag(fm.trust_tag ?? fm.trustTag, 'owner_verified')
  const sensitivity = normalizeSensitivity(
    fm.sensitivity,
    brain === 'private' ? 'l4' : 'normal',
  )
  const sourceRef = fm.source_ref ?? fm.sourceRef ?? `${brain}:${slug}`
  const parsedUpdated = fm.updated_at ? Date.parse(fm.updated_at) : NaN
  const updatedAt = Number.isFinite(parsedUpdated) ? parsedUpdated : (defaults.mtimeMs ?? 0)
  const wikilinks = extractWikilinks(`${compiledTruth}\n${timeline}`)

  return {
    slug,
    title,
    brain,
    trustTag,
    sensitivity,
    sourceRef,
    updatedAt,
    frontmatter: fm,
    compiledTruth,
    timeline,
    wikilinks,
  }
}

export function renderDualZonePage(input: {
  slug: string
  title: string
  brain: BrainKind
  trustTag: TrustTag
  sensitivity: SensitivityLevel
  sourceRef: string
  updatedAtIso: string
  compiledTruth: string
  timeline: string
  wikilinks?: readonly string[]
  extraFrontmatter?: Record<string, string>
}): string {
  const extraLines = Object.entries(input.extraFrontmatter ?? {})
    .filter(([k]) => !['title', 'slug', 'brain', 'trust_tag', 'sensitivity', 'source_ref', 'updated_at'].includes(k))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}: ${v}`)

  const frontmatter = [
    '---',
    `title: ${input.title.replace(/\r?\n/g, ' ')}`,
    `slug: ${input.slug}`,
    `brain: ${input.brain}`,
    `trust_tag: ${input.trustTag}`,
    `sensitivity: ${input.sensitivity}`,
    `source_ref: ${input.sourceRef.replace(/\r?\n/g, ' ')}`,
    `updated_at: ${input.updatedAtIso}`,
    ...extraLines,
    '---',
  ].join('\n')

  const existingLinks = extractWikilinks(`${input.compiledTruth}\n${input.timeline}`)
  const extraLinks = (input.wikilinks ?? [])
    .map(w => w.trim())
    .filter(w => w.length > 0 && !existingLinks.includes(w))
  const truthSection = extraLinks.length > 0
    ? `${input.compiledTruth.trim()}\n\nRelated: ${extraLinks.map(l => `[[${l}]]`).join(' ')}`.trim()
    : input.compiledTruth.trim()

  const timelineSection = input.timeline.trim()
  return [
    frontmatter,
    '',
    `# ${input.title}`,
    '',
    '## Compiled Truth',
    truthSection || '_No compiled truth yet._',
    '',
    TIMELINE_MARKER,
    timelineSection || `- ${input.updatedAtIso} | Page initialized`,
    '',
  ].join('\n')
}

export function resolveDefaultDualBrainPaths(baseDir?: string, privateKbPath?: string, workKbPath?: string): DualBrainPaths {
  const root = resolve(baseDir ?? join(homedir(), '.aiu-spy', 'brains'))
  return {
    baseDir: root,
    privateBrainDir: join(root, 'private-brain'),
    workBrainDir: join(root, 'work-brain'),
    privateKbPath: resolve(privateKbPath ?? join(root, 'private-kb.sqlite')),
    workKbPath: resolve(workKbPath ?? join(root, 'work-kb.sqlite')),
  }
}

export class DualBrainKB {
  readonly paths: DualBrainPaths
  readonly baseDir: string
  readonly privateBrainDir: string
  readonly workBrainDir: string
  readonly privateAdapter: GBrainIndexAdapter
  readonly workAdapter: GBrainIndexAdapter
  readonly memfs: MemFS
  readonly privatePageIndex: PageIndex
  readonly workPageIndex: PageIndex
  private readonly store?: Store
  private readonly anchors?: AnchorIndex
  private readonly people?: PeopleIndex
  private readonly nowMs: () => number
  private initialized = false

  constructor(options: DualBrainOptions = {}) {
    this.paths = resolveDefaultDualBrainPaths(options.baseDir, options.privateKbPath, options.workKbPath)
    this.baseDir = this.paths.baseDir
    this.privateBrainDir = this.paths.privateBrainDir
    this.workBrainDir = this.paths.workBrainDir
    this.store = options.store
    this.nowMs = options.nowMs ?? (() => Date.now())

    // Loophole 6 invariant: two strictly separate physical paths & adapter instances.
    if (this.paths.privateKbPath === this.paths.workKbPath) {
      throw new Error('Loophole 6 violation: private-kb and work-kb must never share a database file')
    }
    if (resolve(this.paths.privateKbPath).startsWith(resolve(this.workBrainDir) + '/')) {
      throw new Error('Loophole 6 violation: private-kb.sqlite must never reside inside work-brain/')
    }

    mkdirSync(this.baseDir, { recursive: true, mode: 0o700 })
    mkdirSync(this.privateBrainDir, { recursive: true, mode: 0o700 })
    mkdirSync(this.workBrainDir, { recursive: true, mode: 0o755 })

    this.memfs = new MemFS(this.baseDir)
    this.privatePageIndex = new PageIndex(this.privateBrainDir)
    this.workPageIndex = new PageIndex(this.workBrainDir)

    this.privateAdapter = createGBrainAdapter({
      brain: 'private',
      dbPath: this.paths.privateKbPath,
      repoDir: this.privateBrainDir,
      preferBunGBrain: options.preferBunGBrain,
      bunPath: options.bunPath,
      gbrainEntrypoint: options.gbrainEntrypoint,
      embedderMode: options.embedderMode ?? 'fts5_pageindex',
    })
    this.workAdapter = createGBrainAdapter({
      brain: 'work',
      dbPath: this.paths.workKbPath,
      repoDir: this.workBrainDir,
      preferBunGBrain: options.preferBunGBrain,
      bunPath: options.bunPath,
      gbrainEntrypoint: options.gbrainEntrypoint,
      embedderMode: options.embedderMode ?? 'fts5_pageindex',
    })

    if (this.store) {
      this.anchors = new AnchorIndex({ store: this.store, nowMs: this.nowMs })
      this.people = new PeopleIndex({ store: this.store, dualBrain: this, nowMs: this.nowMs })
    }
    this.onClose = options.onClose
  }

  private readonly onClose?: () => void

  adapterFor(brain: BrainKind): GBrainIndexAdapter {
    return brain === 'private' ? this.privateAdapter : this.workAdapter
  }

  repoDirFor(brain: BrainKind): string {
    return brain === 'private' ? this.privateBrainDir : this.workBrainDir
  }

  pageIndexFor(brain: BrainKind): PageIndex {
    return brain === 'private' ? this.privatePageIndex : this.workPageIndex
  }

  async init(): Promise<void> {
    if (this.initialized) return
    this.ensureGitRepo('private')
    this.ensureGitRepo('work')
    await this.privateAdapter.init()
    await this.workAdapter.init()
    await this.reindexBrain('private')
    await this.reindexBrain('work')
    this.initialized = true
  }

  private ensureGitRepo(brain: BrainKind): void {
    this.memfs.ensureInitialized(brain)
    const repoDir = this.repoDirFor(brain)
    const gitignorePath = join(repoDir, '.gitignore')
    if (!existsSync(gitignorePath)) {
      writeFileSync(gitignorePath, 'index/\n.gbrain-pglite/\n', 'utf8')
      runGit(repoDir, ['add', '.gitignore'])
      const st = runGit(repoDir, ['status', '--porcelain'])
      if (st.length > 0) {
        runGit(repoDir, ['commit', '-m', `chore(memfs): gitignore derived index cache in ${brain}-brain`])
      }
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
          if (rel === 'MEMORY.md' || rel === 'SOUL.md' || rel === 'ARCHIVE.md') continue
          files.push(full)
        }
      }
    }
    walk(repoDir)
    files.sort()
    return files
  }

  private toIndexDocument(parsed: ParsedDualZonePage, rawMarkdown: string): KBIndexDocument {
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
      frontmatter: parsed.frontmatter,
      updatedAt: parsed.updatedAt,
    }
  }

  refreshMemoryIndex(brain: BrainKind): string {
    const repoDir = this.repoDirFor(brain)
    const files = this.collectMarkdownFiles(repoDir)
    const entries: string[] = []
    for (const fullPath of files) {
      const rel = relative(repoDir, fullPath).replace(/\\/g, '/')
      if (rel.startsWith('system/')) continue
      const slug = rel.replace(/\.md$/iu, '')
      const raw = readFileSync(fullPath, 'utf8')
      const parsed = parseDualZonePage(raw, {
        slug,
        brain,
        mtimeMs: statSync(fullPath).mtimeMs,
      })
      const snippet = parsed.compiledTruth.replace(/\s+/g, ' ').trim().slice(0, 120)
      entries.push(`- [[${parsed.slug}]] — **${parsed.title}** (${parsed.trustTag}, ${parsed.sensitivity})${snippet ? `: ${snippet}` : ''}`)
    }

    const content = [
      `# MEMORY (${brain === 'private' ? 'Private Brain' : 'Work Brain'})`,
      '',
      'Progressive disclosure index. Follow `[[wikilinks]]` to inspect full dual-zone pages.',
      '',
      '## Pages',
      ...(entries.length > 0 ? entries : ['_No pages indexed yet._']),
      '',
    ].join('\n')
    const memPath = join(repoDir, 'MEMORY.md')
    writeFileSync(memPath, content, 'utf8')
    return memPath
  }

  async reindexBrain(brain: BrainKind): Promise<{ indexed: number }> {
    this.ensureGitRepo(brain)
    const repoDir = this.repoDirFor(brain)
    const files = this.collectMarkdownFiles(repoDir)
    const docs: KBIndexDocument[] = []
    const treeInputs: Array<{ slug: string, relPath: string, markdown: string, updatedAtIso?: string }> = []
    for (const fullPath of files) {
      const rel = relative(repoDir, fullPath).replace(/\\/g, '/')
      const slug = rel.replace(/\.md$/iu, '')
      const raw = readFileSync(fullPath, 'utf8')
      const parsed = parseDualZonePage(raw, {
        slug,
        brain,
        mtimeMs: statSync(fullPath).mtimeMs,
      })
      docs.push(this.toIndexDocument(parsed, raw))
      treeInputs.push({
        slug,
        relPath: rel,
        markdown: raw,
        updatedAtIso: new Date(parsed.updatedAt || this.nowMs()).toISOString(),
      })
    }
    this.pageIndexFor(brain).syncRepoTrees(treeInputs)
    return this.adapterFor(brain).reindexAll(docs)
  }

  readPage(brain: BrainKind, rawSlug: string, caller: BrainCallerKind = 'owner'): ParsedDualZonePage | null {
    if (caller === 'external' && brain === 'private') {
      throw new Error('Loophole 6 blocked: external caller cannot read private-brain')
    }
    const slug = normalizePageSlug(rawSlug)
    const repoDir = this.repoDirFor(brain)
    const filePath = join(repoDir, `${slug}.md`)
    if (!existsSync(filePath)) return null
    const raw = readFileSync(filePath, 'utf8')
    return parseDualZonePage(raw, { slug, brain, mtimeMs: statSync(filePath).mtimeMs })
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
    const repoDir = this.repoDirFor(input.brain)
    const relativePath = `${slug}.md`
    const filePath = join(repoDir, relativePath)

    const now = input.nowMs ?? this.nowMs()
    const nowIso = new Date(now).toISOString()

    const existingRaw = existsSync(filePath) ? readFileSync(filePath, 'utf8') : null
    const existing = existingRaw
      ? parseDualZonePage(existingRaw, { slug, brain: input.brain, mtimeMs: now })
      : null

    const title = (input.title ?? existing?.title ?? slug.split('/').at(-1) ?? slug).trim()
    const trustTag = normalizeTrustTag(input.trustTag ?? existing?.trustTag, 'owner_verified')
    const sourceRef = (input.sourceRef ?? existing?.sourceRef ?? `${input.brain}:${slug}`).trim()

    const compiledTruth = input.compiledTruth !== undefined
      ? input.compiledTruth.trim()
      : (existing?.compiledTruth ?? '')

    let timeline = existing?.timeline ?? ''
    if (input.timelineEntry && input.timelineEntry.trim()) {
      const entryLine = `- ${nowIso} | ${input.timelineEntry.trim()}`
      if (input.appendTimeline !== false && timeline.trim()) {
        timeline = `${timeline.trim()}\n${entryLine}`
      } else {
        timeline = entryLine
      }
    }

    const mergedWikilinks = [
      ...new Set([
        ...(existing?.wikilinks ?? []),
        ...(input.wikilinks ?? []),
      ].map(w => w.trim()).filter(Boolean)),
    ]

    const rendered = renderDualZonePage({
      slug,
      title,
      brain: input.brain,
      trustTag,
      sensitivity,
      sourceRef,
      updatedAtIso: nowIso,
      compiledTruth,
      timeline,
      wikilinks: mergedWikilinks,
      extraFrontmatter: {
        ...(existing?.frontmatter ?? {}),
        ...(input.extraFrontmatter ?? {}),
      },
    })

    const writerKind = caller === 'external' ? 'external' : (trustTag === 'agent_dreamed' ? 'dream' : 'owner')
    const violations = validateMemfsWrite({
      brain: input.brain,
      repoDir,
      relPath: relativePath,
      nextContent: rendered,
      previousContent: existingRaw,
      writer: writerKind,
    })
    if (violations.length > 0) {
      throw new MemfsPreCommitError(violations)
    }

    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, rendered, 'utf8')
    this.refreshMemoryIndex(input.brain)
    this.pageIndexFor(input.brain).indexFile(slug, relativePath, rendered, nowIso)

    runGit(repoDir, ['add', relativePath, 'MEMORY.md'])
    const statusOut = runGit(repoDir, ['status', '--porcelain'])
    if (statusOut.length > 0) {
      const commitMsg = input.commitMessage?.trim() || `kb(${input.brain}): update ${slug}`
      runGit(repoDir, ['commit', '-m', commitMsg])
    }
    const commitSha = this.getHeadSha(input.brain)

    const parsed = parseDualZonePage(rendered, { slug, brain: input.brain, mtimeMs: now })
    await this.adapterFor(input.brain).upsertDocument(this.toIndexDocument(parsed, rendered))

    return {
      brain: input.brain,
      slug,
      filePath,
      relativePath,
      commitSha,
      compiledTruth: parsed.compiledTruth,
      timeline: parsed.timeline,
      wikilinks: parsed.wikilinks,
      trustTag: parsed.trustTag,
      sensitivity: parsed.sensitivity,
    }
  }

  async deletePage(brain: BrainKind, rawSlug: string, commitMessage?: string): Promise<boolean> {
    await this.init()
    const slug = normalizePageSlug(rawSlug)
    const repoDir = this.repoDirFor(brain)
    const relativePath = `${slug}.md`
    const filePath = join(repoDir, relativePath)
    if (!existsSync(filePath)) return false

    rmSync(filePath)
    this.refreshMemoryIndex(brain)
    this.pageIndexFor(brain).removeTree(slug)
    runGit(repoDir, ['add', '-A', relativePath, 'MEMORY.md'])
    const statusOut = runGit(repoDir, ['status', '--porcelain'])
    if (statusOut.length > 0) {
      runGit(repoDir, ['commit', '-m', commitMessage?.trim() || `kb(${brain}): remove ${slug}`])
    }
    await this.adapterFor(brain).deleteDocument(slug)
    return true
  }

  /**
   * Loophole 6 query boundary (100% Embedding-Free):
   * - External callers (`caller === 'external'`) and non-L4 `maxSensitivity` queries access ONLY `work-kb.sqlite`.
   * - Owner queries with `maxSensitivity === 'l4'` query both isolated adapters and merge hits at read time.
   * - Fuses PageIndex hierarchical navigation with CJK FTS5 + `[[wikilink]]` graph expansion.
   */
  async search(input: DualBrainSearchInput): Promise<{
    brainsQueried: BrainKind[]
    hits: KBSearchHit[]
  }> {
    await this.init()
    const caller: BrainCallerKind = input.caller ?? 'external'
    const isExternal = caller === 'external'
    const maxSensitivity: SensitivityLevel = isExternal
      ? (input.maxSensitivity === 'unknown' ? 'unknown' : 'normal')
      : (input.maxSensitivity ?? 'l4')

    const permittedBrains = allowedBrainsForCaller(maxSensitivity, isExternal)
    const requestedBrains = input.brains && input.brains.length > 0
      ? input.brains.filter(b => permittedBrains.includes(b))
      : permittedBrains

    const brainsQueried: BrainKind[] = [...new Set(requestedBrains)]
    const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 10)))

    const perBrainHits = await Promise.all(
      brainsQueried.map(async (brain) => {
        const ftsHits = await this.adapterFor(brain).query({
          query: input.query,
          limit: Math.max(limit, 12),
          maxSensitivity,
          isExternalCaller: isExternal,
          includeTrustTags: input.includeTrustTags,
          includeGraphExpansion: input.includeGraphExpansion,
        })

        // Stage 2 PageIndex navigation inside this isolated brain
        const navHits = this.pageIndexFor(brain).navigate(input.query, {
          limit: Math.max(limit, 8),
          appliesTo: input.appliesTo,
        })
        if (navHits.length === 0) return ftsHits

        const bySlug = new Map<string, KBSearchHit>()
        for (const h of ftsHits) {
          bySlug.set(h.slug, h)
        }
        for (let idx = 0; idx < navHits.length; idx += 1) {
          const nav = navHits[idx]!
          const existing = bySlug.get(nav.slug)
          const page = this.readPage(brain, nav.slug, caller)
          if (!page) continue
          if (isExternal && page.sensitivity !== 'normal') continue
          if (maxSensitivity === 'normal' && page.sensitivity !== 'normal') continue
          if (maxSensitivity === 'unknown' && page.sensitivity === 'l4') continue
          if (input.includeTrustTags && !input.includeTrustTags.includes(page.trustTag)) continue

          const navBoost = (1 / (60 + idx + 1)) * 1.4
          if (existing) {
            existing.score = Number(Math.max(existing.score, existing.score + navBoost).toFixed(6))
            existing.excerpt = nav.sectionContent.slice(0, 320)
          } else {
            bySlug.set(nav.slug, {
              brain,
              slug: nav.slug,
              title: page.title,
              compiledTruth: page.compiledTruth,
              excerpt: nav.sectionContent.slice(0, 320),
              score: Number((navBoost + nav.score * 0.05).toFixed(6)),
              lexicalScore: nav.score,
              vectorScore: 0,
              graphBoost: 0,
              trustTag: page.trustTag,
              sensitivity: page.sensitivity,
              sourceRef: page.sourceRef,
              wikilinks: page.wikilinks,
              frontmatter: page.frontmatter,
              updatedAt: page.updatedAt,
            })
          }
        }
        return [...bySlug.values()]
      }),
    )

    const merged = perBrainHits.flat()
    merged.sort((a, b) =>
      b.score - a.score
      || b.updatedAt - a.updatedAt
      || a.slug.localeCompare(b.slug),
    )

    return {
      brainsQueried,
      hits: merged.slice(0, limit),
    }
  }

  /**
   * Surpass 3: Cross-CLI local session-to-commit pointer persisted in SQLite (`kb_session_commits`).
   */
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
    return this.store.superAgent.recordSessionCommit({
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
    return this.store.superAgent.listSessionCommits(owner, opts)
  }

  /**
   * Surpass 3: Bounded `brief(task)` / `assembleTaskBrief(task)` retrieval with citation trustTags,
   * AnchorIndex verification, PeopleIndex exact resolution, and session-to-commit pointers.
   */
  async brief(
    task: string,
    opts: {
      owner?: string
      caller?: BrainCallerKind
      maxSensitivity?: SensitivityLevel
      limit?: number
      maxChars?: number
      sessionId?: string
      workspaceRoot?: string
    } = {},
  ): Promise<TaskBriefResult> {
    const caller: BrainCallerKind = opts.caller ?? 'external'
    const maxSensitivity: SensitivityLevel = caller === 'external'
      ? 'normal'
      : (opts.maxSensitivity ?? 'l4')
    const maxChars = Math.max(200, Math.min(8_000, Math.floor(opts.maxChars ?? 1_800)))
    const limit = Math.max(1, Math.min(20, Math.floor(opts.limit ?? 6)))

    const { brainsQueried, hits } = await this.search({
      query: task,
      limit,
      caller,
      maxSensitivity,
    })

    const citations: TaskBriefCitation[] = []
    const lines: string[] = []
    let usedChars = 0
    let truncated = false
    const anchorWarnings: string[] = []
    const matchedPeople: Array<{ openId: string, canonicalName: string, vipWeight: number }> = []

    for (const hit of hits) {
      const fullPage = this.readPage(hit.brain, hit.slug, caller)
      const sectionContent = fullPage?.compiledTruth || hit.compiledTruth
      const citation: TaskBriefCitation = {
        brain: hit.brain,
        slug: hit.slug,
        title: hit.title,
        excerpt: hit.excerpt || hit.compiledTruth.slice(0, 200),
        sectionContent,
        score: hit.score,
        trustTag: hit.trustTag,
        sensitivity: hit.sensitivity,
        sourceRef: hit.sourceRef,
        wikilinks: hit.wikilinks,
      }
      const line = `- [${hit.brain}/${hit.slug}] (${hit.trustTag}) ${hit.title}: ${citation.excerpt}`
      if (usedChars + line.length > maxChars) {
        truncated = true
        break
      }
      usedChars += line.length + 1
      lines.push(line)
      citations.push(citation)

      if (this.anchors && opts.owner && opts.workspaceRoot) {
        for (const anc of this.anchors.listByPage(opts.owner, hit.brain, hit.slug)) {
          const verified = this.anchors.verifyAndHeal(opts.owner, anc.anchorId, {
            workspaceRoot: opts.workspaceRoot,
          })
          if (verified.status === 'stale' || verified.status === 'drifted') {
            anchorWarnings.push(`⚠️ ${verified.status} anchor ${anc.codeAnchor ?? anc.anchorId} (${verified.reason})`)
          }
        }
      }
    }

    if (this.people && opts.owner) {
      for (const m of task.matchAll(/\bou_[a-zA-Z0-9_-]{2,}\b/gu)) {
        const resolved = this.people.resolveByOpenId(opts.owner, m[0]!)
        if (resolved) {
          matchedPeople.push({
            openId: resolved.openId,
            canonicalName: resolved.canonicalName,
            vipWeight: resolved.vipWeight,
          })
        }
      }
    }

    const rawCommits = opts.owner
      ? this.getSessionCommits(opts.owner, {
          ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
          limit: 5,
        })
      : []
    const sessionCommits = caller === 'external'
      ? rawCommits.filter(c => c.brain === 'work')
      : rawCommits

    const memoryTrustTags = extractMemoryTrustTags(citations)
    const summary = lines.length > 0
      ? lines.join('\n')
      : `No KB citations found for task: ${task}`

    return {
      task,
      caller,
      maxSensitivity,
      brainsQueried,
      summary,
      citations,
      memoryTrustTags,
      sessionCommits,
      ...(anchorWarnings.length > 0 ? { anchorWarnings } : {}),
      ...(matchedPeople.length > 0 ? { matchedPeople } : {}),
      truncated,
    }
  }

  assembleTaskBrief(
    task: string,
    opts: {
      owner?: string
      caller?: BrainCallerKind
      maxSensitivity?: SensitivityLevel
      limit?: number
      maxChars?: number
      sessionId?: string
      workspaceRoot?: string
    } = {},
  ): Promise<TaskBriefResult> {
    return this.brief(task, opts)
  }

  async stats(): Promise<{ private: GBrainAdapterStats, work: GBrainAdapterStats }> {
    await this.init()
    const [priv, work] = await Promise.all([
      this.privateAdapter.stats(),
      this.workAdapter.stats(),
    ])
    return { private: priv, work }
  }

  close(): void {
    try {
      this.privateAdapter.close()
      this.workAdapter.close()
    } finally {
      this.onClose?.()
    }
  }
}
