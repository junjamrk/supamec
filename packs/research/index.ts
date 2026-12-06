import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { McpShapeTool } from '../../core/chief/tools.ts'
import type { DualBrainKB, WrittenPageResult } from '../../core/knowledge/dual-brain.ts'
import type { TrustTag } from '../../core/knowledge/trust.ts'
import type { ScenarioPack } from '../types.ts'

export interface FetchedResearchDocument {
  title?: string
  content: string
  contentType?: string
}

export type ResearchDocumentFetcher = (
  sourceRef: string,
) => Promise<FetchedResearchDocument> | FetchedResearchDocument

export interface WatchedResearchSource {
  id: string
  sourceRef: string
  slug: string
  title?: string
  tags: string[]
  trustTag: TrustTag
  lastContentSha256: string | null
  lastCheckedAt: number | null
  lastChangedAt: number | null
}

export interface ResearchDigestCitation {
  index: number
  brain: 'work'
  slug: string
  title: string
  sourceRef: string
  trustTag: TrustTag
  excerpt: string
  score: number
  sectionTitle?: string
  startLine?: number
  endLine?: number
  wikilinks: string[]
}

export interface ResearchDigestResult {
  topic: string
  query: string
  generatedAt: string
  citationCount: number
  citations: ResearchDigestCitation[]
  summary: string
  markdown: string
  persistedPage?: WrittenPageResult
}

export interface ResearchPackServiceOptions {
  dualBrain: DualBrainKB
  allowedRoots?: readonly string[]
  fetcher?: ResearchDocumentFetcher
  nowMs?: () => number
}

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

function normalizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, '-')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '') || 'research-note'
}

function resolveAllowedLocalFile(sourceRef: string, allowedRoots: readonly string[]): string | null {
  let targetPath = sourceRef
  if (sourceRef.startsWith('file://')) {
    try {
      targetPath = fileURLToPath(sourceRef)
    } catch {
      return null
    }
  }
  if (!targetPath || targetPath.includes('\0') || allowedRoots.length === 0) return null
  if (!isAbsolute(targetPath) && !targetPath.startsWith('./')) {
    // Try relative to first allowed root
    for (const root of allowedRoots) {
      const rootReal = realpathSync(resolve(root))
      const candidate = resolve(rootReal, targetPath)
      if (!existsSync(candidate)) continue
      const real = realpathSync(candidate)
      const rel = relative(rootReal, real)
      if (rel !== '' && !rel.startsWith('..') && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
        return real
      }
    }
    return null
  }

  if (!existsSync(targetPath)) return null
  const realTarget = realpathSync(resolve(targetPath))
  for (const root of allowedRoots) {
    const rootReal = realpathSync(resolve(root))
    const rel = relative(rootReal, realTarget)
    if (rel === '' || (!rel.startsWith('..') && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
      return realTarget
    }
  }
  return null
}

function defaultLocalFetcher(allowedRoots: readonly string[]): ResearchDocumentFetcher {
  return (sourceRef: string): FetchedResearchDocument => {
    const localPath = resolveAllowedLocalFile(sourceRef, allowedRoots)
    if (!localPath) {
      throw new Error(
        `Offline research fetcher cannot resolve source '${sourceRef}' (provide an injectable fetcher or an allowed local path)`,
      )
    }
    const st = statSync(localPath)
    if (!st.isFile()) {
      throw new Error(`Research source is not a file: ${localPath}`)
    }
    const content = readFileSync(localPath, 'utf8')
    const headingMatch = /^#\s+(.+)$/mu.exec(content)
    return {
      title: headingMatch?.[1]?.trim(),
      content,
      contentType: 'text/markdown',
    }
  }
}

export class ResearchPackService {
  private readonly dualBrain: DualBrainKB
  private readonly fetcher: ResearchDocumentFetcher
  private readonly nowMs: () => number
  private readonly watched = new Map<string, WatchedResearchSource>()

  constructor(options: ResearchPackServiceOptions) {
    this.dualBrain = options.dualBrain
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.fetcher = options.fetcher ?? defaultLocalFetcher(options.allowedRoots ?? [])
  }

  async ingestDocument(input: {
    slug: string
    title?: string
    sourceRef: string
    content?: string
    trustTag?: TrustTag
    tags?: readonly string[]
    wikilinks?: readonly string[]
    nowMs?: number
  }): Promise<{ page: WrittenPageResult; contentSha256: string }> {
    let rawContent = input.content
    let fetchedTitle: string | undefined
    if (rawContent === undefined) {
      const fetched = await this.fetcher(input.sourceRef)
      rawContent = fetched.content
      fetchedTitle = fetched.title
    }

    const cleanSlug = normalizeSlug(input.slug.startsWith('research/') ? input.slug : `research/${input.slug}`)
    const title = (input.title ?? fetchedTitle ?? cleanSlug.split('/').at(-1) ?? cleanSlug).trim()
    const isRemote = /^https?:\/\//iu.test(input.sourceRef)
    const storedSourceRef = (input.sourceRef.startsWith('/') || input.sourceRef.startsWith('file://'))
      ? `local:${basename(input.sourceRef)}`
      : input.sourceRef
    const trustTag: TrustTag = input.trustTag ?? (isRemote ? 'third_party_untrusted' : 'repo_declared')
    const contentSha256 = sha256Hex(rawContent)

    const page = await this.dualBrain.writePage({
      brain: 'work',
      slug: cleanSlug,
      title,
      compiledTruth: rawContent.trim(),
      timelineEntry: `Ingested from ${storedSourceRef} (sha256:${contentSha256.slice(0, 12)})`,
      appendTimeline: true,
      wikilinks: input.wikilinks,
      trustTag,
      sensitivity: 'normal',
      sourceRef: storedSourceRef,
      caller: 'owner',
      nowMs: input.nowMs ?? this.nowMs(),
      ...(input.tags && input.tags.length > 0 ? { extraFrontmatter: { tags: input.tags.join(', ') } } : {}),
    })

    return { page, contentSha256 }
  }

  watchSource(input: {
    id?: string
    sourceRef: string
    slug: string
    title?: string
    tags?: readonly string[]
    trustTag?: TrustTag
  }): WatchedResearchSource {
    const id = input.id?.trim() || `watch_${sha256Hex(`${input.sourceRef}\0${input.slug}`).slice(0, 12)}`
    const cleanSlug = normalizeSlug(input.slug.startsWith('research/') ? input.slug : `research/${input.slug}`)
    const isRemote = /^https?:\/\//iu.test(input.sourceRef)
    const entry: WatchedResearchSource = {
      id,
      sourceRef: input.sourceRef,
      slug: cleanSlug,
      ...(input.title ? { title: input.title } : {}),
      tags: [...(input.tags ?? [])],
      trustTag: input.trustTag ?? (isRemote ? 'third_party_untrusted' : 'repo_declared'),
      lastContentSha256: null,
      lastCheckedAt: null,
      lastChangedAt: null,
    }
    this.watched.set(id, entry)
    return { ...entry, tags: [...entry.tags] }
  }

  unwatchSource(id: string): boolean {
    return this.watched.delete(id)
  }

  listWatchedSources(): WatchedResearchSource[] {
    return [...this.watched.values()].map(w => ({ ...w, tags: [...w.tags] }))
  }

  async pollWatchedSources(nowMsInput?: number): Promise<{
    checked: number
    updated: Array<{ id: string; slug: string; contentSha256: string }>
    unchanged: string[]
  }> {
    const now = nowMsInput ?? this.nowMs()
    const updated: Array<{ id: string; slug: string; contentSha256: string }> = []
    const unchanged: string[] = []

    for (const source of this.watched.values()) {
      const fetched = await this.fetcher(source.sourceRef)
      const sha = sha256Hex(fetched.content)
      source.lastCheckedAt = now
      if (source.lastContentSha256 === sha) {
        unchanged.push(source.id)
        continue
      }
      await this.ingestDocument({
        slug: source.slug,
        title: source.title ?? fetched.title,
        sourceRef: source.sourceRef,
        content: fetched.content,
        trustTag: source.trustTag,
        tags: source.tags,
        nowMs: now,
      })
      source.lastContentSha256 = sha
      source.lastChangedAt = now
      updated.push({ id: source.id, slug: source.slug, contentSha256: sha })
    }

    return {
      checked: this.watched.size,
      updated,
      unchanged,
    }
  }

  async generateDigest(input: {
    topic: string
    query?: string
    limit?: number
    writePage?: boolean
    slug?: string
    nowMs?: number
  }): Promise<ResearchDigestResult> {
    const query = (input.query ?? input.topic).trim()
    const limit = Math.max(1, Math.min(20, Math.floor(input.limit ?? 6)))
    const now = input.nowMs ?? this.nowMs()
    const generatedAt = new Date(now).toISOString()

    // Strict Loophole 6: research digests query ONLY work-brain with maxSensitivity='normal'
    const searchRes = await this.dualBrain.search({
      query,
      limit,
      caller: 'external',
      maxSensitivity: 'normal',
      brains: ['work'],
      includeGraphExpansion: true,
    })

    const navHits = this.dualBrain.workPageIndex.navigate(query, { limit })
    const navBySlug = new Map(navHits.map(n => [n.slug, n]))

    const citations: ResearchDigestCitation[] = searchRes.hits.map((hit, idx) => {
      const nav = navBySlug.get(hit.slug)
      return {
        index: idx + 1,
        brain: 'work',
        slug: hit.slug,
        title: hit.title,
        sourceRef: hit.sourceRef,
        trustTag: hit.trustTag,
        excerpt: hit.excerpt || hit.compiledTruth.slice(0, 240),
        score: hit.score,
        ...(nav ? {
          sectionTitle: nav.sectionTitle,
          startLine: nav.startLine,
          endLine: nav.endLine,
        } : {}),
        wikilinks: hit.wikilinks,
      }
    })

    const summary = citations.length === 0
      ? `No matching work-brain research documents found for "${input.topic}".`
      : citations
          .map(c => `[${c.index}] ${c.title} (${c.slug}): ${c.excerpt.replace(/\s+/g, ' ').trim()}`)
          .join('\n')

    const citationLines = citations.map(c => {
      const loc = c.startLine !== undefined && c.endLine !== undefined
        ? ` (L${c.startLine}-L${c.endLine})`
        : ''
      return `- [${c.index}] [[${c.slug}]] — **${c.title}**${loc} | source: \`${c.sourceRef}\` | trust: \`${c.trustTag}\``
    })

    const markdown = [
      `# Research Digest: ${input.topic}`,
      '',
      `Generated at: ${generatedAt}`,
      `Query: \`${query}\``,
      '',
      '## Key Findings',
      ...(citations.length > 0
        ? citations.map(c => `- **[${c.index}] ${c.title}**: ${c.excerpt.replace(/\s+/g, ' ').trim()} [[${c.slug}]]`)
        : ['_No matching findings in work-brain._']),
      '',
      '## Citations',
      ...(citationLines.length > 0 ? citationLines : ['_None_']),
      '',
    ].join('\n')

    let persistedPage: WrittenPageResult | undefined
    if (input.writePage) {
      const digestSlug = normalizeSlug(
        input.slug
          ? (input.slug.startsWith('digests/') ? input.slug : `digests/${input.slug}`)
          : `digests/${input.topic}`,
      )
      persistedPage = await this.dualBrain.writePage({
        brain: 'work',
        slug: digestSlug,
        title: `Research Digest: ${input.topic}`,
        compiledTruth: markdown,
        timelineEntry: `Generated digest with ${citations.length} citation(s)`,
        appendTimeline: true,
        wikilinks: citations.map(c => c.slug),
        trustTag: 'agent_dreamed',
        sensitivity: 'normal',
        sourceRef: `research_digest:${digestSlug}`,
        caller: 'owner',
        nowMs: now,
      })
    }

    return {
      topic: input.topic,
      query,
      generatedAt,
      citationCount: citations.length,
      citations,
      summary,
      markdown,
      ...(persistedPage ? { persistedPage } : {}),
    }
  }
}

export function createResearchTools(service?: ResearchPackService): readonly McpShapeTool[] {
  const requireService = (ctxService?: ResearchPackService): ResearchPackService => {
    if (ctxService) return ctxService
    throw new Error('ResearchPackService is not configured on this host')
  }

  const researchIngest: McpShapeTool<{
    slug: string
    title?: string
    sourceRef: string
    content?: string
    tags?: string[]
    wikilinks?: string[]
  }> = {
    name: 'research_ingest',
    description: 'Ingest a local or fetched document into work-brain DualBrainKB + PageIndex (offline-safe, never writes private-brain).',
    readOnly: false,
    inputSchema: z.object({
      slug: z.string().trim().min(1).max(160),
      title: z.string().trim().min(1).max(200).optional(),
      sourceRef: z.string().trim().min(1).max(500),
      content: z.string().max(100_000).optional(),
      tags: z.array(z.string().trim().min(1)).max(20).optional(),
      wikilinks: z.array(z.string().trim().min(1)).max(24).optional(),
    }).strict(),
    async execute(input, ctx) {
      const svc = service ?? (ctx.dualBrain ? new ResearchPackService({
        dualBrain: ctx.dualBrain,
        nowMs: () => ctx.clock.now().getTime(),
      }) : undefined)
      const active = requireService(svc)
      const res = await active.ingestDocument({
        ...input,
        nowMs: ctx.clock.now().getTime(),
      })
      ctx.onCitation?.(`${res.page.brain}:${res.page.slug}`)
      return { ok: true, ...res }
    },
  }

  const researchWatch: McpShapeTool<{
    action: 'add' | 'list' | 'poll' | 'remove'
    id?: string
    sourceRef?: string
    slug?: string
    title?: string
    tags?: string[]
  }> = {
    name: 'research_watch',
    description: 'Track watchable research sources and poll for updates into DualBrainKB.',
    readOnly: false,
    inputSchema: z.object({
      action: z.enum(['add', 'list', 'poll', 'remove']),
      id: z.string().trim().min(1).optional(),
      sourceRef: z.string().trim().min(1).optional(),
      slug: z.string().trim().min(1).optional(),
      title: z.string().trim().min(1).optional(),
      tags: z.array(z.string().trim().min(1)).optional(),
    }).strict(),
    async execute(input, ctx) {
      const active = requireService(service)
      if (input.action === 'list') {
        const sources = active.listWatchedSources()
        return { ok: true, count: sources.length, sources }
      }
      if (input.action === 'remove') {
        if (!input.id) return { ok: false, error: 'id is required for remove' }
        return { ok: active.unwatchSource(input.id), id: input.id }
      }
      if (input.action === 'poll') {
        const report = await active.pollWatchedSources(ctx.clock.now().getTime())
        return { ok: true, ...report }
      }
      if (!input.sourceRef || !input.slug) {
        return { ok: false, error: 'sourceRef and slug are required for add' }
      }
      const source = active.watchSource({
        id: input.id,
        sourceRef: input.sourceRef,
        slug: input.slug,
        title: input.title,
        tags: input.tags,
      })
      return { ok: true, source }
    },
  }

  const researchDigest: McpShapeTool<{
    topic: string
    query?: string
    limit?: number
    writePage?: boolean
    slug?: string
  }> = {
    name: 'research_digest',
    description: 'Generate a citations-backed research digest from DualBrainKB work-brain & PageIndex.',
    readOnly: false,
    inputSchema: z.object({
      topic: z.string().trim().min(1).max(200),
      query: z.string().trim().min(1).max(300).optional(),
      limit: z.number().int().min(1).max(20).optional(),
      writePage: z.boolean().optional(),
      slug: z.string().trim().min(1).max(160).optional(),
    }).strict(),
    async execute(input, ctx) {
      const svc = service ?? (ctx.dualBrain ? new ResearchPackService({
        dualBrain: ctx.dualBrain,
        nowMs: () => ctx.clock.now().getTime(),
      }) : undefined)
      const active = requireService(svc)
      const digest = await active.generateDigest({
        ...input,
        nowMs: ctx.clock.now().getTime(),
      })
      for (const c of digest.citations) {
        ctx.onCitation?.(`work:${c.slug}`)
      }
      return { ok: true, ...digest }
    },
  }

  return [
    researchIngest as McpShapeTool,
    researchWatch as McpShapeTool,
    researchDigest as McpShapeTool,
  ]
}

export function createResearchPack(service?: ResearchPackService): ScenarioPack {
  return {
    id: 'research',
    displayName: 'Research & Living Wiki Pack',
    version: '3.0.0',
    description: 'Offline-verifiable document ingestion into work-brain DualBrainKB/PageIndex, watchable source polling, and citations-backed research digests.',
    channels: [
      {
        channelId: 'research_digest',
        kind: 'digest',
        displayName: 'Research Digest',
        requiresRedlineCheck: false,
      },
    ],
    categories: [
      { id: 'research', label: 'Research & Wiki', description: 'Ingested sources, watch monitors, and citations-backed digests' },
    ],
    commands: [
      { id: 'research_ingest', description: 'Ingest document into work-brain wiki', readOnly: false },
      { id: 'research_watch', description: 'Manage and poll watched research sources', readOnly: false },
      { id: 'research_digest', description: 'Generate citations-backed research digest', readOnly: false },
    ],
    recognizers: [],
    capabilities: [],
    connectors: [],
    tools: createResearchTools(service),
    uiLabels: {
      'pack.research.name': 'Research & Wiki',
      'channel.research_digest': 'Research Digest',
      'category.research': '研究与知识库',
    },
  }
}

export const researchPack: ScenarioPack = createResearchPack()
