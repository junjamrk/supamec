import { immutableSet } from '../../sdk/collections.ts'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { segmentForCjkFts, splitCodeIdentifier } from '../cjk-fts.ts'
import { assertContainedPath } from '../memfs.ts'

export interface PageIndexAnchor {
  file_path: string
  start_line: number
  end_line: number
  section?: string
}

export interface PageIndexNode {
  node_id: string
  level: number
  title: string
  summary: string
  keywords: string[]
  applies_to: string[]
  wikilinks: string[]
  anchor: PageIndexAnchor
  children: PageIndexNode[]
}

export interface PageIndexTree {
  slug: string
  title: string
  summary: string
  tags: string[]
  applies_to: string[]
  wiki_links: string[]
  content_sha256: string
  updated_at: string
  nodes: PageIndexNode[]
}

export interface MemorySignpost {
  slug: string
  title: string
  summary: string
  rawLine: string
}

export interface PageIndexNavigationHit {
  slug: string
  nodeId: string
  title: string
  summary: string
  sectionTitle: string
  filePath: string
  startLine: number
  endLine: number
  score: number
  matchedKeywords: string[]
  appliesTo: string[]
  wikilinks: string[]
  /** Full Markdown section content extracted directly from disk (never compressed). */
  sectionContent: string
}

export interface PageIndexGrepHit {
  slug: string
  filePath: string
  lineNumber: number
  lineText: string
  sectionTitle: string
  startLine: number
  endLine: number
  sectionContent: string
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function parseFrontmatter(markdown: string): { frontmatter: Record<string, string>, bodyStartLine: number } {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(markdown)
  if (!fmMatch) {
    return { frontmatter: {}, bodyStartLine: 1 }
  }
  const frontmatter: Record<string, string> = {}
  for (const line of (fmMatch[1] ?? '').split(/\r?\n/u)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const k = line.slice(0, idx).trim()
    const v = line.slice(idx + 1).trim().replace(/^["']|["']$/gu, '')
    if (k) frontmatter[k] = v
  }
  const prefixLines = fmMatch[0].split(/\r?\n/u).length - 1
  return { frontmatter, bodyStartLine: prefixLines + 1 }
}

function parseListField(raw: string | undefined): string[] {
  if (!raw) return []
  const cleaned = raw.trim().replace(/^\[|\]$/gu, '')
  if (!cleaned) return []
  return [...new Set(
    cleaned
      .split(/[,;\s]+/u)
      .map(s => s.trim().replace(/^["']|["']$/gu, ''))
      .filter(Boolean),
  )]
}

function extractWikilinksFromText(text: string): string[] {
  const links = new Set<string>()
  for (const m of text.matchAll(/\[\[([^\]\r\n]+)\]\]/gu)) {
    const target = (m[1] ?? '').split('|')[0]?.trim().replace(/\\/g, '/').replace(/^\/+/u, '').replace(/\.md$/iu, '') ?? ''
    if (!target || target.includes('..') || target.startsWith('.')) continue
    const parts = target.split('/').filter(Boolean)
    if (parts.length === 0 || parts.some(p => p === '.' || p === '..' || p.startsWith('.'))) continue
    links.add(parts.join('/'))
  }
  return [...links]
}

const EN_STOPWORDS = immutableSet([
  'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'am', 'do', 'does', 'did', 'has', 'have', 'had',
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'so', 'as', 'at', 'by', 'for', 'from',
  'in', 'into', 'of', 'on', 'to', 'with', 'no', 'not', 'nor', 'it', 'its', 'this',
  'that', 'these', 'those', 'can', 'could', 'may', 'might', 'will', 'would', 'shall',
  'should', 'must', 'all', 'any', 'both', 'each', 'few', 'more', 'most', 'other',
  'some', 'such', 'than', 'then', 'too', 'very', 'via', 'per', 'vs',
])

const CJK_STOPWORDS = immutableSet([
  '的', '了', '是', '在', '有', '和', '与', '吗', '呢', '吧', '啊',
  '什么', '多少', '怎么', '怎样', '是谁', '目前', '现在', '之前', '之后', '哪个', '哪些', '是否',
])

const PRESERVED_2CHAR_TECH = immutableSet([
  'db', 'mr', 'pr', 'ci', 'cd', 'ui', 'go', 'ts', 'js', 'ai', 'ml',
  'l0', 'l1', 'l2', 'l3', 'l4', 'p0', 'p1', 'p2', 'id', 'ip', 'io',
  'os', 'vm', 'qa', 'hr', 'v1', 'v2', 'v3', 'v4',
])

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u

function isStopwordOrTooShort(tok: string): boolean {
  const lower = tok.trim().toLowerCase()
  if (!lower) return true
  if (CJK_CHAR_RE.test(lower)) {
    return CJK_STOPWORDS.has(lower) || [...lower].length < 2
  }
  if (PRESERVED_2CHAR_TECH.has(lower)) return false
  if (lower.length < 3) return true
  return EN_STOPWORDS.has(lower)
}

function extractKeywordsFromText(title: string, bodyText: string): string[] {
  const cjkKw = new Set<string>()
  const asciiKw = new Set<string>()
  const addToken = (raw: string) => {
    const clean = raw.trim().toLowerCase()
    if (isStopwordOrTooShort(clean)) return
    if (CJK_CHAR_RE.test(clean)) {
      if (cjkKw.size < 32) cjkKw.add(clean)
    } else {
      if (asciiKw.size < 32) asciiKw.add(clean)
    }
  }

  const titleTokens = segmentForCjkFts(title, { forQuery: true }).split(/\s+/u).filter(Boolean)
  for (const tok of titleTokens) {
    addToken(tok)
  }
  // Extract code identifiers, backticked symbols, and key terms from section body
  for (const m of bodyText.matchAll(/`([^`\r\n]{2,80})`/gu)) {
    for (const sub of splitCodeIdentifier(m[1]!)) {
      addToken(sub)
    }
  }
  for (const m of bodyText.matchAll(/\b[A-Za-z_][A-Za-z0-9_./:-]{1,64}\b/gu)) {
    for (const sub of splitCodeIdentifier(m[0]!)) {
      addToken(sub)
    }
  }
  const cjkTokens = segmentForCjkFts(bodyText.slice(0, 2000), { forQuery: true }).split(/\s+/u).filter(Boolean)
  for (const tok of cjkTokens) {
    addToken(tok)
    if (cjkKw.size >= 32 && asciiKw.size >= 32) break
  }
  return [...cjkKw, ...asciiKw]
}

function summarizeSection(lines: readonly string[]): string {
  const prose: string[] = []
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (trimmed.startsWith('#')) continue
    if (trimmed.startsWith('<!--') && trimmed.endsWith('-->')) continue
    if (trimmed === '---') continue
    prose.push(trimmed.replace(/^[-*+]\s+/u, ''))
    if (prose.join(' ').length >= 240) break
  }
  return prose.join(' ').slice(0, 260)
}

function sanitizeNodeId(raw: string, fallbackIdx: number): string {
  const clean = raw
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
  return clean || `sec_${fallbackIdx}`
}

/**
 * Parses a Markdown page into a hierarchical `PageIndexTree` (modeled on `memory-ingest/SKILL.md`),
 * preserving exact 1-based line ranges (`anchor.start_line .. anchor.end_line`) for full-section retrieval.
 */
export function buildPageIndexTree(input: {
  slug: string
  filePath: string
  markdown: string
  updatedAtIso?: string
}): PageIndexTree {
  const { frontmatter, bodyStartLine } = parseFrontmatter(input.markdown)
  const lines = input.markdown.split(/\r?\n/u)
  const totalLines = lines.length
  const contentSha256 = sha256Hex(input.markdown)

  const pageAppliesTo = parseListField(frontmatter.applies_to ?? frontmatter.appliesTo)
  const pageTags = parseListField(frontmatter.tags)
  const allWikiLinks = extractWikilinksFromText(input.markdown)

  interface RawHeading {
    level: number
    title: string
    line: number
  }

  const headings: RawHeading[] = []
  let inCodeFence = false
  for (let i = bodyStartLine - 1; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (/^\s*```/u.test(line)) {
      inCodeFence = !inCodeFence
      continue
    }
    if (inCodeFence) continue
    const hm = /^(#{1,4})\s+(.+?)\s*#*$/u.exec(line)
    if (hm) {
      headings.push({
        level: hm[1]!.length,
        title: hm[2]!.trim(),
        line: i + 1,
      })
    }
  }

  const pageTitle = frontmatter.title?.trim()
    || headings.find(h => h.level === 1)?.title
    || input.slug.split('/').at(-1)
    || input.slug

  if (headings.length === 0) {
    const sectionLines = lines.slice(Math.max(0, bodyStartLine - 1))
    const bodyText = sectionLines.join('\n')
    const inlineApplies = [...bodyText.matchAll(/<!--\s*applies_to:\s*([^>]+?)\s*-->/giu)]
      .flatMap(m => parseListField(m[1]))
    const appliesTo = [...new Set([...pageAppliesTo, ...inlineApplies])]
    const rootNode: PageIndexNode = {
      node_id: sanitizeNodeId(input.slug, 1),
      level: 1,
      title: pageTitle,
      summary: summarizeSection(sectionLines) || pageTitle,
      keywords: extractKeywordsFromText(pageTitle, bodyText),
      applies_to: appliesTo,
      wikilinks: extractWikilinksFromText(bodyText),
      anchor: {
        file_path: input.filePath,
        start_line: bodyStartLine,
        end_line: Math.max(bodyStartLine, totalLines),
        section: pageTitle,
      },
      children: [],
    }
    return {
      slug: input.slug,
      title: pageTitle,
      summary: rootNode.summary,
      tags: pageTags,
      applies_to: appliesTo,
      wiki_links: allWikiLinks,
      content_sha256: contentSha256,
      updated_at: input.updatedAtIso ?? frontmatter.updated_at ?? new Date().toISOString(),
      nodes: [rootNode],
    }
  }

  // Build hierarchical nodes with proper end_line per heading scope
  const flatNodes: Array<{ heading: RawHeading, node: PageIndexNode }> = []
  const usedIds = new Map<string, number>()

  for (let idx = 0; idx < headings.length; idx += 1) {
    const h = headings[idx]!
    // Section spans until the next heading of same or higher level (smaller/equal level number), or EOF
    let endLine = totalLines
    for (let j = idx + 1; j < headings.length; j += 1) {
      if (headings[j]!.level <= h.level) {
        endLine = headings[j]!.line - 1
        break
      }
    }
    // Own prose lines stop at the very next heading (even a child heading) for accurate summary/keywords
    const nextAnyHeadingLine = idx + 1 < headings.length ? headings[idx + 1]!.line - 1 : totalLines
    const sectionLines = lines.slice(h.line - 1, Math.max(h.line, endLine))
    const ownLines = lines.slice(h.line, Math.max(h.line, nextAnyHeadingLine))
    const sectionText = sectionLines.join('\n')
    const ownText = ownLines.join('\n')

    const inlineApplies = [...sectionText.matchAll(/<!--\s*applies_to:\s*([^>]+?)\s*-->/giu)]
      .flatMap(m => parseListField(m[1]))
    const appliesTo = [...new Set([...pageAppliesTo, ...inlineApplies])]

    const baseId = sanitizeNodeId(h.title, idx + 1)
    const count = (usedIds.get(baseId) ?? 0) + 1
    usedIds.set(baseId, count)
    const nodeId = count === 1 ? baseId : `${baseId}_${count}`

    const summary = summarizeSection(ownLines) || summarizeSection(sectionLines) || h.title
    const keywords = extractKeywordsFromText(h.title, ownText || sectionText)
    const wikilinks = extractWikilinksFromText(sectionText)

    flatNodes.push({
      heading: h,
      node: {
        node_id: nodeId,
        level: h.level,
        title: h.title,
        summary,
        keywords,
        applies_to: appliesTo,
        wikilinks,
        anchor: {
          file_path: input.filePath,
          start_line: h.line,
          end_line: Math.max(h.line, endLine),
          section: h.title,
        },
        children: [],
      },
    })
  }

  const roots: PageIndexNode[] = []
  const stack: Array<{ level: number, node: PageIndexNode }> = []
  for (const entry of flatNodes) {
    while (stack.length > 0 && stack[stack.length - 1]!.level >= entry.heading.level) {
      stack.pop()
    }
    if (stack.length === 0) {
      roots.push(entry.node)
    } else {
      stack[stack.length - 1]!.node.children.push(entry.node)
    }
    stack.push({ level: entry.heading.level, node: entry.node })
  }

  const pageSummary = roots.map(r => r.summary).filter(Boolean).join(' ').slice(0, 320) || pageTitle
  return {
    slug: input.slug,
    title: pageTitle,
    summary: pageSummary,
    tags: pageTags,
    applies_to: pageAppliesTo,
    wiki_links: allWikiLinks,
    content_sha256: contentSha256,
    updated_at: input.updatedAtIso ?? frontmatter.updated_at ?? new Date().toISOString(),
    nodes: roots,
  }
}

export function parseMemorySignposts(memoryMarkdown: string): MemorySignpost[] {
  const signposts: MemorySignpost[] = []
  for (const rawLine of memoryMarkdown.split(/\r?\n/u)) {
    const trimmed = rawLine.trim()
    if (!trimmed.startsWith('- ')) continue
    const linkMatch = /\[\[([^\]|\r\n]+)(?:\|[^\]]+)?\]\]/u.exec(trimmed)
    if (!linkMatch) continue
    const slug = linkMatch[1]!.trim().replace(/\.md$/iu, '')
    const boldTitle = /\*\*([^*]+)\*\*/u.exec(trimmed)?.[1]?.trim() ?? slug.split('/').at(-1) ?? slug
    const colonIdx = trimmed.indexOf(':')
    const summary = colonIdx >= 0 ? trimmed.slice(colonIdx + 1).trim() : trimmed
    signposts.push({
      slug,
      title: boldTitle,
      summary,
      rawLine: trimmed,
    })
  }
  return signposts
}

function flattenTreeNodes(nodes: readonly PageIndexNode[]): PageIndexNode[] {
  const out: PageIndexNode[] = []
  const walk = (list: readonly PageIndexNode[]) => {
    for (const n of list) {
      out.push(n)
      if (n.children.length > 0) walk(n.children)
    }
  }
  walk(nodes)
  return out
}

export function extractMarkdownSection(
  repoDir: string,
  filePath: string,
  startLine: number,
  endLine: number,
): string {
  const full = join(repoDir, filePath)
  if (!existsSync(full)) return ''
  let safeFull: string
  try {
    safeFull = assertContainedPath(repoDir, full)
  } catch {
    return ''
  }
  const lines = readFileSync(safeFull, 'utf8').split(/\r?\n/u)
  const s = Math.max(1, startLine) - 1
  const e = Math.min(lines.length, Math.max(startLine, endLine))
  return lines.slice(s, e).join('\n').trim()
}

export class PageIndex {
  readonly repoDir: string
  readonly indexDir: string
  private readonly treeCache = new Map<string, { mtimeMs: number, tree: PageIndexTree }>()

  constructor(repoDir: string) {
    this.repoDir = repoDir
    this.indexDir = join(repoDir, 'index')
  }

  treePathForSlug(slug: string): string {
    const normalized = slug.trim().replace(/^\/+/u, '').replace(/\.md$/iu, '')
    if (!normalized || normalized.includes('..') || normalized.startsWith('.')) {
      throw new Error(`Invalid PageIndex slug: '${slug}'`)
    }
    return join(this.indexDir, `${normalized}.tree.json`)
  }

  readSection(slug: string, startLine: number, endLine: number): string {
    const normalized = slug.trim().replace(/^\/+/u, '').replace(/\.md$/iu, '')
    if (!normalized || normalized.includes('..') || normalized.startsWith('.')) {
      return ''
    }
    return extractMarkdownSection(this.repoDir, `${normalized}.md`, startLine, endLine)
  }

  readSignposts(): MemorySignpost[] {
    const signposts: MemorySignpost[] = []
    const memPath = join(this.repoDir, 'MEMORY.md')
    if (existsSync(memPath)) {
      const memSignposts = parseMemorySignposts(readFileSync(memPath, 'utf8'))
      signposts.push(...memSignposts)
      // Traverse domain INDEX.md signposts (MEMORY.md -> topics/<domain>/INDEX.md)
      for (const sp of memSignposts) {
        if (/^topics\/[^/]+\/INDEX$/iu.test(sp.slug)) {
          const idxFile = join(this.repoDir, `${sp.slug}.md`)
          if (existsSync(idxFile)) {
            try {
              const safeIdx = assertContainedPath(this.repoDir, idxFile)
              signposts.push(...parseMemorySignposts(readFileSync(safeIdx, 'utf8')))
            } catch {
              // ignore uncontained signpost
            }
          }
        }
      }
    }
    return signposts
  }

  private readTreeFileCached(fullPath: string): PageIndexTree | null {
    if (!existsSync(fullPath)) return null
    try {
      const st = statSync(fullPath)
      const cached = this.treeCache.get(fullPath)
      if (cached && cached.mtimeMs === st.mtimeMs) {
        return cached.tree
      }
      const tree = JSON.parse(readFileSync(fullPath, 'utf8')) as PageIndexTree
      this.treeCache.set(fullPath, { mtimeMs: st.mtimeMs, tree })
      return tree
    } catch {
      return null
    }
  }

  readTree(slug: string): PageIndexTree | null {
    const p = this.treePathForSlug(slug)
    return this.readTreeFileCached(p)
  }

  /**
   * Builds and writes `index/<slug>.tree.json` ONLY when `content_sha256` changed.
   */
  indexFile(slug: string, relFilePath: string, markdown: string, updatedAtIso?: string): { tree: PageIndexTree, updated: boolean } {
    const sha = sha256Hex(markdown)
    const existing = this.readTree(slug)
    if (existing && existing.content_sha256 === sha) {
      return { tree: existing, updated: false }
    }
    const tree = buildPageIndexTree({
      slug,
      filePath: relFilePath,
      markdown,
      updatedAtIso,
    })
    const outPath = this.treePathForSlug(slug)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, `${JSON.stringify(tree, null, 2)}\n`, 'utf8')
    try {
      const st = statSync(outPath)
      this.treeCache.set(outPath, { mtimeMs: st.mtimeMs, tree })
    } catch {
      this.treeCache.delete(outPath)
    }
    return { tree, updated: true }
  }

  removeTree(slug: string): void {
    const p = this.treePathForSlug(slug)
    this.treeCache.delete(p)
    if (existsSync(p)) {
      rmSync(p, { force: true })
    }
  }

  listAllTrees(): PageIndexTree[] {
    if (!existsSync(this.indexDir)) return []
    const trees: PageIndexTree[] = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          walk(full)
        } else if (entry.isFile() && entry.name.endsWith('.tree.json')) {
          const tree = this.readTreeFileCached(full)
          if (tree) trees.push(tree)
        }
      }
    }
    walk(this.indexDir)
    trees.sort((a, b) => a.slug.localeCompare(b.slug))
    return trees
  }

  /**
   * Incrementally synchronizes `index/*.tree.json` against markdown files in `repoDir`.
   */
  syncRepoTrees(markdownFiles: readonly { slug: string, relPath: string, markdown: string, updatedAtIso?: string }[]): {
    updated: number
    skipped: number
    removed: number
  } {
    let updated = 0
    let skipped = 0
    let removed = 0
    const activeSlugs = new Set<string>()
    for (const file of markdownFiles) {
      activeSlugs.add(file.slug)
      const res = this.indexFile(file.slug, file.relPath, file.markdown, file.updatedAtIso)
      if (res.updated) updated += 1
      else skipped += 1
    }
    if (existsSync(this.indexDir)) {
      const walkRemove = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name)
          if (entry.isDirectory()) {
            walkRemove(full)
          } else if (entry.isFile() && entry.name.endsWith('.tree.json')) {
            const rel = relative(this.indexDir, full).replace(/\\/g, '/')
            const slug = rel.replace(/\.tree\.json$/iu, '')
            if (!activeSlugs.has(slug)) {
              rmSync(full, { force: true })
              removed += 1
            }
          }
        }
      }
      walkRemove(this.indexDir)
    }
    return { updated, skipped, removed }
  }

  /**
   * Stage 2 Embedding-Free Retrieval:
   * Deterministic structural + keyword + signpost + `applies_to` navigation across `MEMORY.md` and `.tree.json`.
   * Returns matched nodes with their FULL Markdown section content (never compressed snippets).
   */
  navigate(
    query: string,
    opts: {
      limit?: number
      appliesTo?: readonly string[]
      allowedSlugs?: ReadonlySet<string>
    } = {},
  ): PageIndexNavigationHit[] {
    const trimmed = query.trim()
    if (!trimmed) return []
    const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 10)))
    const lowerQuery = trimmed.toLowerCase()
    const queryTerms = [...new Set(
      segmentForCjkFts(trimmed, { forQuery: true })
        .split(/\s+/u)
        .filter(t => !isStopwordOrTooShort(t)),
    )]

    // Also inspect MEMORY.md signposts for top-level routing boost
    const signpostBoostBySlug = new Map<string, number>()
    for (const sp of this.readSignposts()) {
      const hay = `${sp.slug} ${sp.title} ${sp.summary}`.toLowerCase()
      let hits = 0
      if (hay.includes(lowerQuery)) hits += 2
      for (const term of queryTerms) {
        if (hay.includes(term)) hits += 1
      }
      if (hits > 0) {
        signpostBoostBySlug.set(sp.slug, Math.min(0.6, hits * 0.12))
      }
    }

    const scopeSet = opts.appliesTo && opts.appliesTo.length > 0
      ? new Set(opts.appliesTo.map(s => s.toLowerCase()))
      : null

    const candidates: PageIndexNavigationHit[] = []
    for (const tree of this.listAllTrees()) {
      if (opts.allowedSlugs && !opts.allowedSlugs.has(tree.slug)) continue
      const treeBoost = signpostBoostBySlug.get(tree.slug) ?? 0
      const treeTitleLower = `${tree.slug} ${tree.title} ${tree.tags.join(' ')}`.toLowerCase()

      for (const node of flattenTreeNodes(tree.nodes)) {
        // Scope filter: if caller specifies `appliesTo` and node declares `applies_to`, require intersection (unless universal `*`/`global`)
        if (scopeSet && node.applies_to.length > 0) {
          const nodeScopes = node.applies_to.map(s => s.toLowerCase())
          const hasAll = nodeScopes.includes('*') || nodeScopes.includes('global')
          const overlaps = nodeScopes.some(s => scopeSet.has(s))
          if (!hasAll && !overlaps) continue
        }

        const titleLower = node.title.toLowerCase()
        const summaryLower = node.summary.toLowerCase()
        const kwSet = new Set(node.keywords.map(k => k.toLowerCase()))
        const matchedKeywords: string[] = []
        let score = treeBoost

        if (titleLower.includes(lowerQuery)) score += 3.0
        else if (summaryLower.includes(lowerQuery)) score += 2.0
        else if (treeTitleLower.includes(lowerQuery)) score += 1.5

        for (const term of queryTerms) {
          const termLower = term.toLowerCase()
          let matched = false
          if (titleLower.includes(termLower)) {
            score += 1.4
            matched = true
          }
          if (kwSet.has(termLower)) {
            score += 1.2
            matched = true
          } else if (termLower.length >= 4) {
            for (const k of kwSet) {
              if (k.length >= 4 && (k.includes(termLower) || termLower.includes(k))) {
                score += 0.65
                matched = true
                break
              }
            }
          }
          if (summaryLower.includes(termLower)) {
            score += 0.7
            matched = true
          }
          if (treeTitleLower.includes(termLower)) {
            score += 0.35
            matched = true
          }
          if (matched) matchedKeywords.push(term)
        }

        if (scopeSet && node.applies_to.some(s => scopeSet.has(s.toLowerCase()))) {
          score += 0.5
        }

        if (score <= 0 || matchedKeywords.length === 0 && !titleLower.includes(lowerQuery) && !summaryLower.includes(lowerQuery)) {
          continue
        }

        const sectionContent = extractMarkdownSection(
          this.repoDir,
          node.anchor.file_path,
          node.anchor.start_line,
          node.anchor.end_line,
        )
        if (!sectionContent) continue

        candidates.push({
          slug: tree.slug,
          nodeId: node.node_id,
          title: tree.title,
          summary: node.summary,
          sectionTitle: node.title,
          filePath: node.anchor.file_path,
          startLine: node.anchor.start_line,
          endLine: node.anchor.end_line,
          score: Number(score.toFixed(6)),
          matchedKeywords: [...new Set(matchedKeywords)],
          appliesTo: node.applies_to,
          wikilinks: node.wikilinks.length > 0 ? node.wikilinks : tree.wiki_links,
          sectionContent,
        })
      }
    }

    candidates.sort((a, b) =>
      b.score - a.score
      || a.slug.localeCompare(b.slug)
      || a.startLine - b.startLine,
    )
    return candidates.slice(0, limit)
  }

  grep(pattern: string, opts: { limit?: number; caseSensitive?: boolean; allowedSlugs?: ReadonlySet<string> } = {}): PageIndexGrepHit[] {
    const trimmed = pattern.trim()
    if (!trimmed || !existsSync(this.repoDir)) return []
    const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 20)))
    let matcher: ((line: string) => boolean) | null = null
    if (trimmed.length <= 160) {
      try { const re = new RegExp(trimmed, opts.caseSensitive ? 'u' : 'iu'); matcher = (line) => re.test(line) } catch { matcher = null }
    }
    if (!matcher) {
      const needle = opts.caseSensitive ? trimmed : trimmed.toLowerCase()
      matcher = (line) => (opts.caseSensitive ? line : line.toLowerCase()).includes(needle)
    }
    const mdFiles: string[] = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.name === 'index') continue
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile() && entry.name.endsWith('.md')) {
          const rel = relative(this.repoDir, full).replace(/\\/g, '/')
          if (rel !== 'ARCHIVE.md' && !rel.startsWith('system/')) mdFiles.push(rel)
        }
      }
    }
    walk(this.repoDir)
    mdFiles.sort()
    const hits: PageIndexGrepHit[] = []
    for (const rel of mdFiles) {
      if (hits.length >= limit) break
      const slug = rel.replace(/\.md$/iu, '')
      if (opts.allowedSlugs && !opts.allowedSlugs.has(slug)) continue
      let safeFull: string
      try { safeFull = assertContainedPath(this.repoDir, join(this.repoDir, rel)) } catch { continue }
      const raw = readFileSync(safeFull, 'utf8')
      const lines = raw.split(/\r?\n/u)
      const tree = this.readTree(slug) ?? buildPageIndexTree({ slug, filePath: rel, markdown: raw })
      const flatNodes = flattenTreeNodes(tree.nodes)
      for (let i = 0; i < lines.length && hits.length < limit; i += 1) {
        if (!matcher(lines[i]!)) continue
        const lineNum = i + 1
        const enclosing = flatNodes.filter(n => lineNum >= n.anchor.start_line && lineNum <= n.anchor.end_line).sort((a, b) => b.level - a.level)[0]
        const startLine = enclosing?.anchor.start_line ?? Math.max(1, lineNum - 3)
        const endLine = enclosing?.anchor.end_line ?? Math.min(lines.length, lineNum + 3)
        hits.push({
          slug, filePath: rel, lineNumber: lineNum, lineText: lines[i]!, sectionTitle: enclosing?.title ?? tree.title,
          startLine, endLine, sectionContent: lines.slice(startLine - 1, endLine).join('\n').trim(),
        })
      }
    }
    return hits
  }
}
