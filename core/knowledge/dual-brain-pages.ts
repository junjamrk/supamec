import { readBrainFile } from './memfs-guards.ts'
import { isScopedPage } from './scope.ts'
import { isProductEnvKey } from '../bootstrap/legacy-compat.ts'
import { createHash } from 'node:crypto'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import type { ChatModelPort } from '../ports.ts'
import type { Store } from '../storage/store.ts'
import type { KbSessionCommitRecord } from '../storage/knowledge-journal.ts'
import {
  isValidClaimPredicate,
  type ClaimCardinality,
  type ClaimDecayTier,
  type ClaimReconcileEffect,
} from './claims-store.ts'
import type { TypedWikilink, WikilinkRelation } from './page-search.ts'
import {
  assertContainedPath,
  atomicWriteFileSync,
  MEMFS_LIMITS,
} from './memfs.ts'
import {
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

export interface ExtractedMarkdownClaim {
  subjectId?: string
  predicate: string
  qualifier?: string
  value: unknown
  cardinality?: ClaimCardinality
  decayTier?: ClaimDecayTier
  effect?: ClaimReconcileEffect
  sourceQuote?: string
}

export interface DualBrainOptions {
  baseDir?: string
  privateKbPath?: string
  versionPages?: boolean
  workKbPath?: string
  store?: Store
  claimExtractor?: (input: {
    brain: BrainKind
    slug: string
    title: string
    compiledTruth: string
    frontmatter: Record<string, string>
  }) => Promise<readonly ExtractedMarkdownClaim[]> | readonly ExtractedMarkdownClaim[]
  doc2QueryModel?: ChatModelPort & { firstParty?: boolean }
  onClose?: () => void
  nowMs?: () => number
}

export type BrainCallerKind = 'owner' | 'external'

export interface WritePageInput {
  brain: BrainKind
  slug: string
  owner?: string
  title?: string
  compiledTruth?: string
  timelineEntry?: string
  appendTimeline?: boolean
  clearTimeline?: boolean
  replaceMetadata?: boolean
  wikilinks?: readonly string[]
  aliases?: readonly string[]
  bilingualTerms?: readonly string[]
  queries?: readonly string[]
  claims?: readonly ExtractedMarkdownClaim[]
  syncClaims?: boolean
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
  trustTag: Exclude<TrustTag, 'agent_consolidated'>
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
    if (isProductEnvKey(k)) continue
    if (k.startsWith('GIT_')) continue
    clean[k] = v
  }
  return {
    ...clean,
    MEC_NETWORK_DISABLED: '1',
    NO_PROXY: '*',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
}

const execFileAsync = promisify(execFile)

export function runGit(repoDir: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repoDir, ...args], {
    encoding: 'utf8',
    env: offlineGitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

export async function runGitAsync(repoDir: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', repoDir, ...args], {
    encoding: 'utf8',
    env: offlineGitEnv(),
  })
  return stdout.trim()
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

export function extractStructuredClaimsFromPage(input: {
  slug: string
  frontmatter?: Record<string, string>
  compiledTruth: string
  explicitClaims?: readonly ExtractedMarkdownClaim[]
}): ExtractedMarkdownClaim[] {
  const out: ExtractedMarkdownClaim[] = []
  const seen = new Set<string>()
  const pushClaim = (c: ExtractedMarkdownClaim) => {
    const pred = (c.predicate ?? '').trim().toLowerCase()
    if (!pred || !isValidClaimPredicate(pred)) return
    const subjectId = (c.subjectId?.trim() || input.slug).trim()
    const qualifier = (c.qualifier ?? '').trim()
    const valStr = typeof c.value === 'string' ? c.value.trim() : JSON.stringify(c.value)
    if (!valStr) return
    const dedupeKey = `${subjectId}\0${pred}\0${qualifier}\0${valStr}`
    if (seen.has(dedupeKey)) return
    seen.add(dedupeKey)
    out.push({
      ...c,
      subjectId,
      predicate: pred,
      qualifier,
    })
  }

  for (const c of input.explicitClaims ?? []) {
    pushClaim(c)
  }

  const fm = input.frontmatter ?? {}
  const fmSubject = fm.subject_id?.trim() || fm.subjectId?.trim() || input.slug
  if (fm.claims) {
    try {
      const parsedClaims = JSON.parse(fm.claims) as unknown
      if (Array.isArray(parsedClaims)) {
        for (const item of parsedClaims) {
          if (item && typeof item === 'object') {
            const rec = item as Record<string, unknown>
            if (typeof rec.predicate === 'string' && rec.value !== undefined) {
              pushClaim({
                subjectId: typeof rec.subjectId === 'string' ? rec.subjectId : (typeof rec.subject_id === 'string' ? rec.subject_id : fmSubject),
                predicate: rec.predicate,
                qualifier: typeof rec.qualifier === 'string' ? rec.qualifier : undefined,
                value: rec.value,
                cardinality: rec.cardinality === 'single' || rec.cardinality === 'multi' ? rec.cardinality : undefined,
                decayTier: typeof rec.decayTier === 'string' ? rec.decayTier as ClaimDecayTier : undefined,
              })
            }
          }
        }
      }
    } catch {
      // ignore non-JSON claims frontmatter
    }
  }

  for (const [rawKey, rawVal] of Object.entries(fm)) {
    const key = rawKey.trim().toLowerCase()
    if (!isValidClaimPredicate(key)) continue
    const val = String(rawVal ?? '').trim()
    if (!val) continue
    pushClaim({
      subjectId: fmSubject,
      predicate: key,
      value: val,
      sourceQuote: `${rawKey}: ${val}`,
    })
  }

  for (const rawLine of input.compiledTruth.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line) continue

    const eqBullet = /^[-*+]\s+\(([^)]+)\)\s+([a-z0-9_.:-]+?)(?:\[([^\]]+)\]|(?::([a-z0-9_.-]+)))?\s*=\s*(.+)$/iu.exec(line)
    if (eqBullet) {
      const subj = eqBullet[1]!.trim()
      const pred = eqBullet[2]!.trim().toLowerCase()
      const qual = (eqBullet[3] ?? eqBullet[4] ?? '').trim()
      const val = eqBullet[5]!.trim()
      if (isValidClaimPredicate(pred)) {
        pushClaim({ subjectId: subj, predicate: pred, qualifier: qual, value: val, sourceQuote: line })
        continue
      }
    }

    const kvBullet = /^[-*+]\s+(?:\*\*([a-z0-9_.:-]+)\*\*|([a-z0-9_.:-]+))(?:\s*\(([^)]+)\)|\[([^\]]+)\])?\s*:\s*(.+)$/iu.exec(line)
    if (kvBullet) {
      const pred = (kvBullet[1] ?? kvBullet[2] ?? '').trim().toLowerCase()
      const qual = (kvBullet[3] ?? kvBullet[4] ?? '').trim()
      const val = kvBullet[5]!.trim()
      if (isValidClaimPredicate(pred)) {
        pushClaim({ subjectId: fmSubject, predicate: pred, qualifier: qual, value: val, sourceQuote: line })
        continue
      }
    }

    if (line.startsWith('|') && line.endsWith('|') && !/^\|[\s:-]+\|$/u.test(line)) {
      const cells = line.slice(1, -1).split('|').map(c => c.trim())
      if (cells.length >= 3 && isValidClaimPredicate(cells[1]!)) {
        pushClaim({
          subjectId: cells[0] || fmSubject,
          predicate: cells[1]!,
          value: cells[2]!,
          ...(cells[3] ? { qualifier: cells[3] } : {}),
          sourceQuote: line,
        })
      } else if (cells.length === 2 && isValidClaimPredicate(cells[0]!)) {
        pushClaim({
          subjectId: fmSubject,
          predicate: cells[0]!,
          value: cells[1]!,
          sourceQuote: line,
        })
      }
    }
  }

  return out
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
  const rawTrust = normalizeTrustTag(fm.trust_tag ?? fm.trustTag, 'third_party_untrusted')
  const trustTag: TrustTag = rawTrust === 'agent_dreamed' && fm.consolidation_scope === 'agent_consolidated'
    ? 'agent_consolidated'
    : rawTrust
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
  const wireTrustTag = input.trustTag === 'agent_consolidated' ? 'agent_dreamed' : input.trustTag
  if (input.trustTag === 'agent_consolidated') {
    extraFm.consolidation_scope = 'agent_consolidated'
  }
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
    `trust_tag: ${wireTrustTag}`,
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
        const relDir = relative(repoDir, full).replace(/\\/g, '/')
        if (!isScopedPage(relDir) && relDir !== 'documents' && !relDir.startsWith('documents/')) walk(full)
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
    const raw = readBrainFile(repoDir, fullPath)
    if (raw === null) continue
    const parsed = parseDualZonePage(raw, {
      slug,
      brain,
      mtimeMs: statSync(fullPath).mtimeMs,
    })
    if (isScopedPage(parsed.slug)) continue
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
      if (prevIdxContent !== idxContent) atomicWriteFileSync(idxPath, idxContent)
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
  if (prevMemContent !== content) atomicWriteFileSync(memPath, content)
  return { memoryPath: memPath, writtenRelPaths }
}

export function resolveDefaultDualBrainPaths(baseDir?: string, privateKbPath?: string, workKbPath?: string): DualBrainPaths {
  const root = resolve(baseDir ?? join(homedir(), '.mec', 'brains'))
  return {
    baseDir: root,
    privateBrainDir: join(root, 'private-brain'),
    workBrainDir: join(root, 'work-brain'),
    privateKbPath: resolve(privateKbPath ?? join(root, 'private-kb.sqlite')),
    workKbPath: resolve(workKbPath ?? join(root, 'work-kb.sqlite')),
  }
}

const BOOT_FP_SCHEMA_VERSION = 'v2'

export function computeBrainBootFingerprint(repoDir: string, brain: BrainKind): string {
  let head = ''
  let status = ''
  try {
    head = runGit(repoDir, ['rev-parse', 'HEAD'])
    status = runGit(repoDir, ['status', '--porcelain'])
  } catch { /* uninitialized repo */ }
  const fileStats: string[] = []
  const walkStats = (dir: string, hashContents: boolean) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      const rel = relative(repoDir, full).replace(/\\/g, '/')
      if (entry.isDirectory()) {
        walkStats(full, hashContents)
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const st = statSync(full)
        const contentDigest = hashContents || !head || status.includes(rel)
          ? createHash('sha256').update(readFileSync(full)).digest('hex').slice(0, 16)
          : ''
        fileStats.push(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}:${contentDigest}`)
      }
    }
  }
  walkStats(repoDir, !head)
  return createHash('sha256').update(JSON.stringify([BOOT_FP_SCHEMA_VERSION, brain, head, status, fileStats])).digest('hex')
}

export function persistBrainBootFingerprint(repoDir: string, brain: BrainKind, db: DatabaseSync | undefined): void {
  if (!db) return
  try {
    const fp = computeBrainBootFingerprint(repoDir, brain)
    db.prepare("INSERT OR REPLACE INTO kb_meta(key, value) VALUES ('boot_index_fingerprint', ?)").run(fp)
  } catch {
    // kb_meta optional in custom test adapters
  }
}
