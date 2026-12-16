import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import type { Store } from '../storage/store.ts'
import type { KbSessionCommitRecord } from '../storage/super-agent.ts'
import { AnchorIndex } from './anchors.ts'
import type { AsyncLocalEmbedder } from './apple-nl-embedder.ts'
import { createGBrainAdapter, type GBrainAdapterStats, type GBrainIndexAdapter } from './gbrain-adapter.ts'
import {
  assertContainedPath,
  MEMFS_LIMITS,
  MemFS,
  MemfsPreCommitError,
  validateMemfsWrite,
  withBrainGitLock,
} from './memfs.ts'
import { PageIndex } from './page-index.ts'
import { PeopleIndex } from './people-index.ts'
import type {
  KBIndexDocument,
  KBSearchHit,
  LocalEmbedder,
  TypedWikilink,
  WikilinkRelation,
} from './sqlite-vec-store.ts'
import {
  allowedBrainsForCaller,
  extractMemoryTrustTags,
  normalizeSensitivity,
  normalizeTrustTag,
  type BrainKind,
  type SensitivityLevel,
  type TrustTag,
} from './trust.ts'

export { withBrainGitLock }
export type { TypedWikilink, WikilinkRelation }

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
  aliases?: readonly string[]
  bilingualTerms?: readonly string[]
  queries?: readonly string[]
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
  const clean: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('GIT_')) continue
    clean[k] = v
  }
  return {
    ...clean,
    SUPAMEC_NETWORK_DISABLED: '1',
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

export const WIKILINK_RELATION_WEIGHTS: Record<WikilinkRelation, number> = {
  supersedes: 1.0,
  owns: 0.9,
  depends_on: 0.8,
  decided_by: 0.8,
  related: 0.4,
}

export function normalizeWikilinkRelation(rawRel: string | undefined): WikilinkRelation {
  const r = (rawRel ?? '').trim().toLowerCase()
  if (r === 'supersedes' || r === 'owns' || r === 'depends_on' || r === 'decided_by' || r === 'related') {
    return r
  }
  return 'related'
}

export function extractTypedWikilinks(markdown: string): TypedWikilink[] {
  const bySlug = new Map<string, TypedWikilink>()
  for (const match of markdown.matchAll(/\[\[([^\]\r\n]+)\]\]/gu)) {
    const parts = (match[1] ?? '').split('|')
    const raw = parts[0]?.trim() ?? ''
    if (!raw) continue
    try {
      const slug = normalizePageSlug(raw)
      const relationType = normalizeWikilinkRelation(parts[1])
      const weight = WIKILINK_RELATION_WEIGHTS[relationType]
      const prev = bySlug.get(slug)
      if (!prev || weight > prev.weight) {
        bySlug.set(slug, { slug, relationType, weight })
      }
    } catch {
      // P0-5: strictly reject invalid / traversal wikilinks (never add raw)
    }
  }
  return [...bySlug.values()]
}

export function extractWikilinks(markdown: string): string[] {
  return extractTypedWikilinks(markdown).map(w => w.slug)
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
    let currentListKey: string | null = null
    const listAcc: string[] = []
    const flushList = () => {
      if (currentListKey && listAcc.length > 0) {
        fm[currentListKey] = `[${listAcc.join(', ')}]`
      }
      currentListKey = null
      listAcc.length = 0
    }
    for (const line of rawFm.split(/\r?\n/u)) {
      const listItem = /^\s*-\s+(.+)$/u.exec(line)
      if (listItem && currentListKey) {
        const val = listItem[1]!.trim().replace(/^["']|["']$/gu, '')
        if (val) listAcc.push(val)
        continue
      }
      flushList()
      const idx = line.indexOf(':')
      if (idx <= 0) continue
      const k = line.slice(0, idx).trim()
      const v = line.slice(idx + 1).trim().replace(/^["']|["']$/gu, '')
      if (!k) continue
      if (v === '') {
        currentListKey = k
      } else {
        fm[k] = v
      }
    }
    flushList()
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
  // P0-5: Fail-closed default on missing/invalid trust_tag
  const trustTag = normalizeTrustTag(fm.trust_tag ?? fm.trustTag, 'third_party_untrusted')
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
  aliases?: readonly string[]
  bilingualTerms?: readonly string[]
  queries?: readonly string[]
  extraFrontmatter?: Record<string, string>
}): string {
  const extraFm: Record<string, string> = { ...(input.extraFrontmatter ?? {}) }
  if (input.aliases && input.aliases.length > 0) {
    extraFm.aliases = `[${[...new Set(input.aliases.map(a => a.trim()).filter(Boolean))].join(', ')}]`
  }
  if (input.bilingualTerms && input.bilingualTerms.length > 0) {
    extraFm.bilingual_terms = `[${[...new Set(input.bilingualTerms.map(t => t.trim()).filter(Boolean))].join(', ')}]`
  }
  if (input.queries && input.queries.length > 0) {
    extraFm.queries = `[${[...new Set(input.queries.map(q => q.trim()).filter(Boolean))].slice(0, 12).join(', ')}]`
  }

  const extraLines = Object.entries(extraFm)
    .filter(([k]) => !['title', 'slug', 'brain', 'trust_tag', 'sensitivity', 'source_ref', 'updated_at'].includes(k))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}: ${String(v).replace(/\r?\n/g, ' ')}`)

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
  const extraLinks: string[] = []
  for (const rawLink of input.wikilinks ?? []) {
    const firstPart = rawLink.split('|')[0]?.trim() ?? ''
    if (!firstPart) continue
    try {
      const normalized = normalizePageSlug(firstPart)
      if (!existingLinks.includes(normalized)) {
        extraLinks.push(rawLink.trim())
      }
    } catch {
      // Drop invalid wikilink slugs
    }
  }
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

/**
 * Builds a capped `MEMORY.md` (strictly `<= 120` lines & `<= 25KB`), spilling overflow into
 * `topics/<domain>/INDEX.md` signposts so 195+ pages never trigger a pre-commit deadlock.
 */
export function buildCappedMemoryIndex(repoDir: string, brain: BrainKind): {
  memoryPath: string
  writtenRelPaths: string[]
} {
  const files: string[] = []
  const walk = (dir: string) => {
    if (!existsSync(dir)) return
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
          || rel.startsWith('system/')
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

  interface EntryMeta {
    slug: string
    title: string
    line: string
    domain: string
    pinned: boolean
  }

  const allEntries: EntryMeta[] = []
  for (const fullPath of files) {
    const rel = relative(repoDir, fullPath).replace(/\\/g, '/')
    const slug = rel.replace(/\.md$/iu, '')
    const raw = readFileSync(fullPath, 'utf8')
    const parsed = parseDualZonePage(raw, {
      slug,
      brain,
      mtimeMs: statSync(fullPath).mtimeMs,
    })
    const snippet = parsed.compiledTruth.replace(/\s+/g, ' ').trim().slice(0, 96)
    const isPinned = parsed.frontmatter.pinned === 'true'
      || parsed.frontmatter.priority?.toUpperCase() === 'P0'
      || parsed.frontmatter.p0 === 'true'
    const domain = (slug.includes('/') ? slug.split('/')[0]! : 'general').replace(/[^a-zA-Z0-9_-]+/gu, '-').toLowerCase() || 'general'
    allEntries.push({
      slug: parsed.slug,
      title: parsed.title,
      line: `- [[${parsed.slug}]] — **${parsed.title}** (${parsed.trustTag}, ${parsed.sensitivity})${snippet ? `: ${snippet}` : ''}`,
      domain,
      pinned: isPinned,
    })
  }

  const writtenRelPaths: string[] = ['MEMORY.md']
  const headerLines = [
    `# MEMORY (${brain === 'private' ? 'Private Brain' : 'Work Brain'})`,
    '',
    'Progressive disclosure index. Follow `[[wikilinks]]` or `topics/<domain>/INDEX.md` signposts.',
    '',
  ]

  const MAX_INLINE_ENTRIES = 95
  let bodyLines: string[]

  if (allEntries.length <= MAX_INLINE_ENTRIES) {
    bodyLines = [
      '## Pages',
      ...(allEntries.length > 0 ? allEntries.map(e => e.line) : ['_No pages indexed yet._']),
    ]
  } else {
    const pinnedEntries = allEntries.filter(e => e.pinned).slice(0, 30)
    const byDomain = new Map<string, EntryMeta[]>()
    for (const entry of allEntries) {
      const list = byDomain.get(entry.domain) ?? []
      list.push(entry)
      byDomain.set(entry.domain, list)
    }

    const signpostLines: string[] = []
    for (const [domain, list] of [...byDomain.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const idxRel = `topics/${domain}/INDEX.md`
      const idxPath = assertContainedPath(repoDir, join(repoDir, idxRel))
      mkdirSync(dirname(idxPath), { recursive: true })
      const idxContent = [
        `# Topic Index: ${domain}`,
        '',
        `Total pages: ${list.length}`,
        '',
        ...list.map(e => e.line),
        '',
      ].join('\n').slice(0, MEMFS_LIMITS.maxFileChars - 32)
      const prevIdxContent = existsSync(idxPath) ? readFileSync(idxPath, 'utf8') : null
      if (prevIdxContent !== idxContent) {
        writeFileSync(idxPath, idxContent, 'utf8')
      }
      writtenRelPaths.push(idxRel)
      signpostLines.push(`- [[topics/${domain}/INDEX]] — **${domain}** (${list.length} pages)`)
    }

    bodyLines = []
    if (pinnedEntries.length > 0) {
      bodyLines.push('## P0 Pinned Pages', ...pinnedEntries.map(e => e.line), '')
    }
    bodyLines.push('## Domain Signposts', ...signpostLines)
  }

  const maxLines = MEMFS_LIMITS.maxMemoryIndexLines
  let finalLines = [...headerLines, ...bodyLines, '']
  if (finalLines.length > maxLines) {
    finalLines = [...finalLines.slice(0, maxLines - 2), `- _...(${allEntries.length} total pages indexed via topics/*/INDEX.md)_`, '']
  }
  let content = finalLines.join('\n')
  if (Buffer.byteLength(content, 'utf8') > MEMFS_LIMITS.maxMemoryIndexBytes) {
    while (finalLines.length > 8 && Buffer.byteLength(finalLines.join('\n'), 'utf8') > MEMFS_LIMITS.maxMemoryIndexBytes) {
      finalLines.splice(finalLines.length - 2, 1)
    }
    content = finalLines.join('\n')
  }

  const memPath = join(repoDir, 'MEMORY.md')
  const prevMemContent = existsSync(memPath) ? readFileSync(memPath, 'utf8') : null
  if (prevMemContent !== content) {
    writeFileSync(memPath, content, 'utf8')
  }
  return { memoryPath: memPath, writtenRelPaths }
}

export function resolveDefaultDualBrainPaths(baseDir?: string, privateKbPath?: string, workKbPath?: string): DualBrainPaths {
  const root = resolve(baseDir ?? join(homedir(), '.supamec', 'brains'))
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
      typedWikilinks: extractTypedWikilinks(`${parsed.compiledTruth}\n${parsed.timeline}`),
      frontmatter: parsed.frontmatter,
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
    const safePath = assertContainedPath(repoDir, filePath)
    const raw = readFileSync(safePath, 'utf8')
    return parseDualZonePage(raw, { slug, brain, mtimeMs: statSync(safePath).mtimeMs })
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

    return withBrainGitLock(input.brain, async () => {
      const filePath = assertContainedPath(repoDir, join(repoDir, relativePath))
      const now = input.nowMs ?? this.nowMs()
      const nowIso = new Date(now).toISOString()

      const existingRaw = existsSync(filePath) ? readFileSync(filePath, 'utf8') : null
      const existing = existingRaw
        ? parseDualZonePage(existingRaw, { slug, brain: input.brain, mtimeMs: now })
        : null

      const title = (input.title ?? existing?.title ?? slug.split('/').at(-1) ?? slug).trim()
      const defaultTrust: TrustTag = caller === 'external' ? 'third_party_untrusted' : 'owner_verified'
      const trustTag = normalizeTrustTag(input.trustTag ?? existing?.trustTag, defaultTrust)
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
        aliases: input.aliases,
        bilingualTerms: input.bilingualTerms,
        queries: input.queries,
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
      const indexRes = buildCappedMemoryIndex(repoDir, input.brain)
      this.pageIndexFor(input.brain).indexFile(slug, relativePath, rendered, nowIso)

      runGit(repoDir, ['add', relativePath, ...indexRes.writtenRelPaths])
      const statusOut = runGit(repoDir, ['status', '--porcelain'])
      if (statusOut.length > 0) {
        const commitMsg = input.commitMessage?.trim() || `kb(${input.brain}): update ${slug}`
        runGit(repoDir, ['commit', '--no-verify', '-m', commitMsg])
      }
      const commitSha = runGit(repoDir, ['rev-parse', 'HEAD'])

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
    }, repoDir)
  }

  async deletePage(brain: BrainKind, rawSlug: string, commitMessage?: string): Promise<boolean> {
    await this.init()
    const slug = normalizePageSlug(rawSlug)
    const repoDir = this.repoDirFor(brain)
    const relativePath = `${slug}.md`
    return withBrainGitLock(brain, async () => {
      const filePath = join(repoDir, relativePath)
      if (!existsSync(filePath)) return false
      const safePath = assertContainedPath(repoDir, filePath)

      rmSync(safePath)
      const indexRes = buildCappedMemoryIndex(repoDir, brain)
      this.pageIndexFor(brain).removeTree(slug)
      runGit(repoDir, ['add', '-A', relativePath, ...indexRes.writtenRelPaths])
      const statusOut = runGit(repoDir, ['status', '--porcelain'])
      if (statusOut.length > 0) {
        runGit(repoDir, ['commit', '--no-verify', '-m', commitMessage?.trim() || `kb(${brain}): remove ${slug}`])
      }
      await this.adapterFor(brain).deleteDocument(slug)
      return true
    }, repoDir)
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
