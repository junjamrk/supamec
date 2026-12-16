import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import {
  type CanonicalToolDescriptor,
  type DualBrainKB,
  type ResearchRetrievalPort,
  formatRef,
  type GroundingReceipt,
  type McpShapeTool,
  type PackHostStorePort,
  type TrustTag,
  type WriteResult,
  type WrittenPageResult,
} from '../../core/sdk/index.ts'
import type { WorkPagePublisher, ChannelWriter, PackKVStore, BuiltinScenarioPack } from '../types.ts'
import {
  decodeHttpChunkedBody,
  fetchWebDocument,
  HARD_FETCH_MAX_BYTES,
} from './egress-fetch.ts'
import {
  assertSafeResearchUrl,
  extractPdfText,
  htmlToMarkdown,
  normalizeResearchEgressBroker,
  normalizeSlug,
  rssToMarkdown,
  sha256Hex,
  type EgressBrokerLike,
  type FetchedResearchDocument,
  type ResearchDocumentFetcher,
  type ResearchEgressProxyConfig,
} from './transforms.ts'

export {
  assertSafeResearchUrl,
  decodeHttpChunkedBody,
  extractPdfText,
  fetchWebDocument,
  htmlToMarkdown,
  normalizeResearchEgressBroker,
  rssToMarkdown,
}
export type {
  EgressBrokerLike,
  FetchedResearchDocument,
  ResearchDocumentFetcher,
  ResearchEgressProxyConfig,
}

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
  memoryRouter?: ResearchRetrievalPort
  dualBrain?: Pick<DualBrainKB, 'writePage' | 'publishWorkPage'>
  store?: PackHostStorePort
  packKv?: PackKVStore
  owner?: string
  allowedRoots?: readonly string[]
  fetcher?: ResearchDocumentFetcher
  fetchImpl?: typeof fetch
  egressBroker?: ResearchEgressProxyConfig
  dnsResolver?: (hostname: string) => Promise<string[]>
  allowLoopbackForTest?: boolean
  nowMs?: () => number
}

const RESEARCH_PACK_ID = 'research'
const WATCH_KEY_PREFIX = 'watch:'

function resolveAllowedLocalFile(sourceRef: string, allowedRoots: readonly string[]): string | null {
  let targetPath = sourceRef
  if (sourceRef.startsWith('file://')) {
    try { targetPath = fileURLToPath(sourceRef) } catch { return null }
  }
  if (!targetPath || targetPath.includes('\0') || allowedRoots.length === 0) return null
  if (!isAbsolute(targetPath) && !targetPath.startsWith('./')) {
    for (const root of allowedRoots) {
      const rootReal = realpathSync(resolve(root))
      const candidate = resolve(rootReal, targetPath)
      if (!existsSync(candidate)) continue
      const real = realpathSync(candidate)
      const rel = relative(rootReal, real)
      if (rel !== '' && !rel.startsWith('..') && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return real
    }
    return null
  }
  if (!existsSync(targetPath)) return null
  const realTarget = realpathSync(resolve(targetPath))
  for (const root of allowedRoots) {
    const rootReal = realpathSync(resolve(root))
    const rel = relative(rootReal, realTarget)
    if (rel === '' || (!rel.startsWith('..') && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) return realTarget
  }
  return null
}

function defaultResearchFetcher(opts: {
  allowedRoots: readonly string[]
  fetchImpl?: typeof fetch
  egressBroker?: ResearchEgressProxyConfig
  dnsResolver?: (hostname: string) => Promise<string[]>
  allowLoopbackForTest?: boolean
}): ResearchDocumentFetcher {
  return async (sourceRef: string): Promise<FetchedResearchDocument> => {
    if (/^https?:\/\//iu.test(sourceRef)) {
      return fetchWebDocument({
        url: sourceRef,
        fetchImpl: opts.fetchImpl,
        egressBroker: opts.egressBroker,
        dnsResolver: opts.dnsResolver,
        allowLoopbackForTest: opts.allowLoopbackForTest,
      })
    }
    const localPath = resolveAllowedLocalFile(sourceRef, opts.allowedRoots)
    if (!localPath) {
      throw new Error(`Offline research fetcher cannot resolve source '${sourceRef}' (provide an injectable fetcher, HTTP(S) URL, or an allowed local path)`)
    }
    if (!statSync(localPath).isFile()) throw new Error(`Research source is not a file: ${localPath}`)
    if (localPath.toLowerCase().endsWith('.pdf')) {
      const content = extractPdfText(readFileSync(localPath))
      return { title: basename(localPath), content: content || '[PDF document contained no extractable text streams]', contentType: 'application/pdf' }
    }
    const content = readFileSync(localPath, 'utf8')
    const headingMatch = /^#\s+(.+)$/mu.exec(content)
    return { title: headingMatch?.[1]?.trim(), content, contentType: 'text/markdown' }
  }
}

export class ResearchPackService {
  private readonly memoryRouter?: ResearchRetrievalPort
  private readonly dualBrain?: Pick<DualBrainKB, 'writePage' | 'publishWorkPage'>
  private readonly packKv?: PackKVStore
  private readonly owner: string
  private readonly fetcher: ResearchDocumentFetcher
  private readonly nowMs: () => number
  private readonly watched = new Map<string, WatchedResearchSource>()

  constructor(options: ResearchPackServiceOptions) {
    this.memoryRouter = options.memoryRouter
    this.dualBrain = options.dualBrain
    this.packKv = options.packKv ?? options.store?.packKv
    this.owner = options.owner?.trim() || 'owner'
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.fetcher = options.fetcher ?? defaultResearchFetcher({
      allowedRoots: options.allowedRoots ?? [],
      fetchImpl: options.fetchImpl,
      egressBroker: options.egressBroker,
      dnsResolver: options.dnsResolver,
      allowLoopbackForTest: options.allowLoopbackForTest,
    })
  }

  private requireDualBrain(): Pick<DualBrainKB, 'writePage' | 'publishWorkPage'> {
    if (!this.dualBrain) throw new Error('DualBrainKB is required on context for research ingest/digest/poll')
    return this.dualBrain
  }

  async ingestDocument(input: {
    slug: string; title?: string; sourceRef: string; content?: string; trustTag?: TrustTag
    tags?: readonly string[]; wikilinks?: readonly string[]; nowMs?: number
  }): Promise<{ page: WrittenPageResult; contentSha256: string }> {
    const dualBrain = this.requireDualBrain()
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
    const storedSourceRef = (input.sourceRef.startsWith('/') || input.sourceRef.startsWith('file://')) ? `local:${basename(input.sourceRef)}` : input.sourceRef
    const trustTag: TrustTag = input.trustTag ?? (isRemote ? 'third_party_untrusted' : 'repo_declared')
    const contentSha256 = sha256Hex(rawContent)
    const page = await dualBrain.writePage({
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

  watchSource(input: { id?: string; sourceRef: string; slug: string; title?: string; tags?: readonly string[]; trustTag?: TrustTag }): WatchedResearchSource {
    const id = input.id?.trim() || `watch_${sha256Hex(`${input.sourceRef}\0${input.slug}`).slice(0, 12)}`
    const cleanSlug = normalizeSlug(input.slug.startsWith('research/') ? input.slug : `research/${input.slug}`)
    const isRemote = /^https?:\/\//iu.test(input.sourceRef)
    const trustTag = input.trustTag ?? (isRemote ? 'third_party_untrusted' : 'repo_declared')
    const tags = [...(input.tags ?? [])]
    const existing = this.packKv?.get<WatchedResearchSource>(this.owner, RESEARCH_PACK_ID, `${WATCH_KEY_PREFIX}${id}`)?.value ?? this.watched.get(id)
    const entry: WatchedResearchSource = {
      id,
      sourceRef: input.sourceRef,
      slug: cleanSlug,
      ...(input.title ? { title: input.title } : {}),
      tags,
      trustTag,
      lastContentSha256: existing?.lastContentSha256 ?? null,
      lastCheckedAt: existing?.lastCheckedAt ?? null,
      lastChangedAt: existing?.lastChangedAt ?? null,
    }
    this.watched.set(id, entry)
    this.packKv?.set(this.owner, RESEARCH_PACK_ID, `${WATCH_KEY_PREFIX}${id}`, entry, this.nowMs())
    return { ...entry, tags: [...entry.tags] }
  }

  unwatchSource(id: string): boolean {
    const memDeleted = this.watched.delete(id)
    const kvDeleted = this.packKv ? this.packKv.delete(this.owner, RESEARCH_PACK_ID, `${WATCH_KEY_PREFIX}${id}`) : false
    return kvDeleted || memDeleted
  }

  listWatchedSources(): WatchedResearchSource[] {
    if (this.packKv) {
      return this.packKv
        .list<WatchedResearchSource>(this.owner, RESEARCH_PACK_ID, WATCH_KEY_PREFIX)
        .map((e) => ({ ...e.value, tags: [...(e.value.tags ?? [])] }))
    }
    return [...this.watched.values()].map(w => ({ ...w, tags: [...w.tags] }))
  }

  async pollWatchedSources(nowMsInput?: number): Promise<{ checked: number; updated: Array<{ id: string; slug: string; contentSha256: string }>; unchanged: string[] }> {
    const now = nowMsInput ?? this.nowMs()
    const updated: Array<{ id: string; slug: string; contentSha256: string }> = []
    const unchanged: string[] = []
    const sources = this.listWatchedSources()
    for (const source of sources) {
      const fetched = await this.fetcher(source.sourceRef)
      const sha = sha256Hex(fetched.content)
      const next: WatchedResearchSource = { ...source, lastCheckedAt: now }
      if (source.lastContentSha256 === sha) {
        this.watched.set(source.id, next)
        this.packKv?.set(this.owner, RESEARCH_PACK_ID, `${WATCH_KEY_PREFIX}${source.id}`, next, now)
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
      next.lastContentSha256 = sha
      next.lastChangedAt = now
      this.watched.set(source.id, next)
      this.packKv?.set(this.owner, RESEARCH_PACK_ID, `${WATCH_KEY_PREFIX}${source.id}`, next, now)
      updated.push({ id: source.id, slug: source.slug, contentSha256: sha })
    }
    return { checked: sources.length, updated, unchanged }
  }

  async generateDigest(input: { topic: string; query?: string; limit?: number; writePage?: boolean; slug?: string; nowMs?: number }): Promise<ResearchDigestResult> {
    if (!this.memoryRouter) throw new Error('Research retrieval is not configured on this host')
    const query = (input.query ?? input.topic).trim()
    const limit = Math.max(1, Math.min(20, Math.floor(input.limit ?? 6)))
    const now = input.nowMs ?? this.nowMs()
    const generatedAt = new Date(now).toISOString()
    const sources = await this.memoryRouter.searchResearchSources(query, limit)
    const citations: ResearchDigestCitation[] = sources.map((source, index) => ({ ...source, index: index + 1, brain: 'work' }))
    const summary = citations.length === 0
      ? `No matching work-brain research documents found for "${input.topic}".`
      : citations.map(c => `[${c.index}] ${c.title} (${c.slug}): ${c.excerpt.replace(/\s+/g, ' ').trim()}`).join('\n')
    const citationLines = citations.map(c => {
      const loc = c.startLine !== undefined && c.endLine !== undefined ? ` (L${c.startLine}-L${c.endLine})` : ''
      return `- [${c.index}] [[${c.slug}]] — **${c.title}**${loc} | source: \`${c.sourceRef}\` | trust: \`${c.trustTag}\``
    })
    const markdown = [
      `# Research Digest: ${input.topic}`, '', `Generated at: ${generatedAt}`, `Query: \`${query}\``, '', '## Key Findings',
      ...(citations.length > 0 ? citations.map(c => `- **[${c.index}] ${c.title}**: ${c.excerpt.replace(/\s+/g, ' ').trim()} [[${c.slug}]]`) : ['_No matching findings in work-brain._']),
      '', '## Citations', ...(citationLines.length > 0 ? citationLines : ['_None_']), '',
    ].join('\n')
    let persistedPage: WrittenPageResult | undefined
    if (input.writePage) {
      const digestSlug = normalizeSlug(input.slug ? (input.slug.startsWith('digests/') ? input.slug : `digests/${input.slug}`) : `digests/${input.topic}`)
      persistedPage = await this.requireDualBrain().writePage({
        brain: 'work', slug: digestSlug, title: `Research Digest: ${input.topic}`, compiledTruth: markdown,
        timelineEntry: `Generated digest with ${citations.length} citation(s)`, appendTimeline: true,
        wikilinks: citations.map(c => c.slug), trustTag: 'agent_dreamed', sensitivity: 'normal',
        sourceRef: `research_digest:${digestSlug}`, caller: 'owner', nowMs: now,
      })
    }
    return { topic: input.topic, query, generatedAt, citationCount: citations.length, citations, summary, markdown, ...(persistedPage ? { persistedPage } : {}) }
  }
}

export async function runWatchDiffRoutine(
  service: ResearchPackService,
  opts: { nowMs?: number } = {},
): Promise<{ changed: boolean; baselineHash: string; checked: number; updatedCount: number; updated: Array<{ id: string; slug: string; contentSha256: string }> }> {
  const report = await service.pollWatchedSources(opts.nowMs)
  const sources = service.listWatchedSources()
  const baselineHash = sha256Hex(sources.map(s => `${s.id}:${s.lastContentSha256 ?? 'null'}`).sort().join('\n'))
  return { changed: report.updated.length > 0, baselineHash, checked: report.checked, updatedCount: report.updated.length, updated: report.updated }
}

export function createResearchDigestChannelWriter(dualBrain?: Pick<DualBrainKB, 'writePage' | 'publishWorkPage'>): ChannelWriter {
  return digestWriter(dualBrain ? input => dualBrain.publishWorkPage(input) : undefined)
}

function digestWriter(publish?: WorkPagePublisher): ChannelWriter {
  return {
    channelId: 'research_digest',
    displayName: 'Research Digest',
    previewDiff(intent) {
      const payload = intent.payload ?? {}
      const slug = normalizeSlug(String(payload.slug ?? `digests/${intent.target}`))
      const content = String(payload.markdown ?? payload.text ?? '')
      return { summary: `[research_digest] publish ${slug}`, ...(content ? { diff: content.slice(0, 500) } : {}), target: slug }
    },
    redlineCheck(intent) {
      const payload = intent.payload ?? {}
      const content = String(payload.markdown ?? payload.text ?? '')
      if (!content.trim()) return { blocked: true, redLines: ['business_write'], reason: 'Research digest content is empty' }
      return { blocked: false, redLines: [] }
    },
    async write(intent, grant): Promise<WriteResult> {
      if (!grant) return { state: 'denied' }
      const payload = intent.payload ?? {}
      const slug = normalizeSlug(String(payload.slug ?? `digests/${intent.target}`))
      const title = String(payload.title ?? `Research Digest: ${intent.target}`)
      const content = String(payload.markdown ?? payload.text ?? '')
      if (!content.trim()) return { state: 'denied' }
      if (!publish) return { state: 'unsupported', evidence: { kind: 'not_configured' } }
      const proof = await publish({ slug, title, content, source: `research_digest:${slug}` })
      return {
        state: 'confirmed',
        receipt: formatRef({ platform: 'research', tenant: 'digest', kind: 'entity', nativeId: `${proof.slug}@${proof.version}` }),
        evidence: { kind: 'read_back', reference: proof.slug, version: proof.version },
      }
    },
    async reconcile() { return { state: 'unknown' } },
  }
}

type ResearchPackTool<I, O> = McpShapeTool<I, O> &
  Pick<CanonicalToolDescriptor<I, O>, 'source' | 'category' | 'defaultPolicy' | 'sandboxRequirement' | 'replay' | 'groundingExtractor'>

export function createResearchTools(service?: ResearchPackService): readonly McpShapeTool[] {
  const lazyByHost = new WeakMap<object, ResearchPackService>()
  let fallbackLazy: ResearchPackService | undefined

  const getOrCreateService = (ctx: unknown): ResearchPackService => {
    if (service) return service
    const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as {
      memoryRouter?: ResearchRetrievalPort; store?: PackHostStorePort; dualBrain?: Pick<DualBrainKB, 'writePage' | 'publishWorkPage'>; owner?: string; clock?: { now(): Date }
      egressBroker?: ResearchEgressProxyConfig | EgressBrokerLike; egressSessionToken?: string
      fetchImpl?: typeof fetch; allowedRoots?: readonly string[]; allowLoopbackForTest?: boolean
    }
    const normalizedBroker = normalizeResearchEgressBroker(rec.egressBroker, rec.egressSessionToken)
    const keyObj = (rec.store as object | undefined) ?? (rec.dualBrain as object | undefined)
    if (keyObj) {
      const cached = lazyByHost.get(keyObj)
      if (cached) return cached
      const created = new ResearchPackService({
        dualBrain: rec.dualBrain, memoryRouter: rec.memoryRouter, store: rec.store, packKv: rec.store?.packKv, owner: rec.owner,
        allowedRoots: rec.allowedRoots, egressBroker: normalizedBroker, fetchImpl: rec.fetchImpl,
        allowLoopbackForTest: rec.allowLoopbackForTest, nowMs: () => rec.clock?.now().getTime() ?? Date.now(),
      })
      lazyByHost.set(keyObj, created)
      return created
    }
    if (!fallbackLazy) {
      fallbackLazy = new ResearchPackService({
        egressBroker: normalizedBroker, fetchImpl: rec.fetchImpl, allowLoopbackForTest: rec.allowLoopbackForTest,
        nowMs: () => rec.clock?.now().getTime() ?? Date.now(),
      })
    }
    return fallbackLazy
  }

  const webFetch: ResearchPackTool<{ url: string; timeoutMs?: number; maxBytes?: number; saveSlug?: string; tags?: string[] }, Record<string, unknown>> = {
    name: 'web_fetch',
    description: 'SSRF-guarded, EgressBroker-aware web/RSS/HTML/PDF fetch with HTML->Markdown & PDF text extraction.',
    readOnly: true, source: 'pack:research', category: 'read', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe', replay: 'safe',
    groundingExtractor: (args, res): readonly GroundingReceipt[] => [{ kind: 'knowledge', ref: typeof res.url === 'string' ? res.url : args.url, summary: typeof res.title === 'string' ? res.title : 'web_fetch' }],
    inputSchema: z.object({ url: z.string().url().max(2048), timeoutMs: z.number().int().min(500).max(60_000).optional(), maxBytes: z.number().int().min(1024).max(HARD_FETCH_MAX_BYTES).optional(), saveSlug: z.string().trim().min(1).max(160).optional(), tags: z.array(z.string().trim().min(1)).max(20).optional() }).strict(),
    async execute(input, ctx) {
      const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as { egressBroker?: ResearchEgressProxyConfig | EgressBrokerLike; egressSessionToken?: string; fetchImpl?: typeof fetch; allowLoopbackForTest?: boolean; clock?: { now(): Date }; onCitation?: (ref: string) => void }
      const doc = await fetchWebDocument({ url: input.url, timeoutMs: input.timeoutMs, maxBytes: input.maxBytes, egressBroker: normalizeResearchEgressBroker(rec.egressBroker, rec.egressSessionToken), fetchImpl: rec.fetchImpl, allowLoopbackForTest: rec.allowLoopbackForTest })
      if (input.saveSlug) {
        const ingested = await getOrCreateService(ctx).ingestDocument({ slug: input.saveSlug, title: doc.title, sourceRef: input.url, content: doc.content, tags: input.tags, nowMs: rec.clock?.now().getTime() ?? Date.now() })
        rec.onCitation?.(`${ingested.page.brain}:${ingested.page.slug}`)
        return { ok: true, ...doc, page: ingested.page }
      }
      return { ok: true, ...doc }
    },
  }

  const researchIngest: ResearchPackTool<{ slug: string; title?: string; sourceRef: string; content?: string; tags?: string[]; wikilinks?: string[] }, { ok: true; page: WrittenPageResult; contentSha256: string }> = {
    name: 'research_ingest',
    description: 'Ingest a local or fetched document into work-brain DualBrainKB + PageIndex (offline-safe, never writes private-brain).',
    readOnly: false, source: 'pack:research', category: 'local_write', defaultPolicy: 'require_approval', sandboxRequirement: 'in_process_safe', replay: 'unsafe',
    groundingExtractor: (args, res): readonly GroundingReceipt[] => [{ kind: 'knowledge', ref: `${res.page.brain}:${res.page.slug}`, summary: args.title ?? res.page.slug }],
    inputSchema: z.object({ slug: z.string().trim().min(1).max(160), title: z.string().trim().min(1).max(200).optional(), sourceRef: z.string().trim().min(1).max(500), content: z.string().max(100_000).optional(), tags: z.array(z.string().trim().min(1)).max(20).optional(), wikilinks: z.array(z.string().trim().min(1)).max(24).optional() }).strict(),
    async execute(input, ctx) {
      const res = await getOrCreateService(ctx).ingestDocument({ ...input, nowMs: ctx?.clock?.now().getTime() ?? Date.now() })
      ctx?.onCitation?.(`${res.page.brain}:${res.page.slug}`)
      return { ok: true, ...res }
    },
  }

  const researchWatch: ResearchPackTool<{ action: 'add' | 'list' | 'poll' | 'remove'; id?: string; sourceRef?: string; slug?: string; title?: string; tags?: string[] }, Record<string, unknown>> = {
    name: 'research_watch',
    description: 'Track watchable research sources in PackKVStore and poll for updates into DualBrainKB.',
    readOnly: false, source: 'pack:research', category: 'local_write', defaultPolicy: 'require_approval', sandboxRequirement: 'in_process_safe', replay: 'unsafe',
    inputSchema: z.object({ action: z.enum(['add', 'list', 'poll', 'remove']), id: z.string().trim().min(1).optional(), sourceRef: z.string().trim().min(1).optional(), slug: z.string().trim().min(1).optional(), title: z.string().trim().min(1).optional(), tags: z.array(z.string().trim().min(1)).optional() }).strict(),
    async execute(input, ctx) {
      const active = getOrCreateService(ctx)
      if (input.action === 'list') { const sources = active.listWatchedSources(); return { ok: true, count: sources.length, sources } }
      if (input.action === 'remove') return input.id ? { ok: active.unwatchSource(input.id), id: input.id } : { ok: false, error: 'id is required for remove' }
      if (input.action === 'poll') return { ok: true, ...(await active.pollWatchedSources(ctx?.clock?.now().getTime() ?? Date.now())) }
      if (!input.sourceRef || !input.slug) return { ok: false, error: 'sourceRef and slug are required for add' }
      return { ok: true, source: active.watchSource({ id: input.id, sourceRef: input.sourceRef, slug: input.slug, title: input.title, tags: input.tags }) }
    },
  }

  const researchDigest: ResearchPackTool<{ topic: string; query?: string; limit?: number; writePage?: boolean; slug?: string }, { ok: true } & ResearchDigestResult> = {
    name: 'research_digest',
    description: 'Generate a citations-backed research digest from DualBrainKB work-brain & PageIndex.',
    readOnly: false, source: 'pack:research', category: 'local_write', defaultPolicy: 'require_approval', sandboxRequirement: 'in_process_safe', replay: 'unsafe',
    groundingExtractor: (_args, res): readonly GroundingReceipt[] => res.citations.map(c => ({ kind: 'knowledge' as const, ref: `${c.brain}:${c.slug}`, summary: c.title })),
    inputSchema: z.object({ topic: z.string().trim().min(1).max(200), query: z.string().trim().min(1).max(300).optional(), limit: z.number().int().min(1).max(20).optional(), writePage: z.boolean().optional(), slug: z.string().trim().min(1).max(160).optional() }).strict(),
    async execute(input, ctx) {
      const digest = await getOrCreateService(ctx).generateDigest({ ...input, nowMs: ctx?.clock?.now().getTime() ?? Date.now() })
      for (const c of digest.citations) ctx?.onCitation?.(`work:${c.slug}`)
      return { ok: true, ...digest }
    },
  }

  return [webFetch as McpShapeTool, researchIngest as McpShapeTool, researchWatch as McpShapeTool, researchDigest as McpShapeTool]
}

export function createResearchPack(service?: ResearchPackService | Record<string, unknown>): BuiltinScenarioPack {
  const resolvedService = service instanceof ResearchPackService ? service : undefined
  return {
    id: 'research',
    displayName: 'Research & Living Wiki Pack',
    version: '4.0.0',
    description: 'EgressBroker-proxied web/RSS/PDF ingestion into work-brain DualBrainKB/PageIndex, PackKVStore-backed watchable source polling, and citations-backed research digests.',
    channels: [{ channelId: 'research_digest', kind: 'digest', displayName: 'Research Digest', requiresRedlineCheck: false }],
    channelWriters: [createResearchDigestChannelWriter()],
    bindWorkPagePublisher: publish => [digestWriter(publish)],
    categories: [{ id: 'research', label: 'Research & Wiki', description: 'Ingested sources, watch monitors, and citations-backed digests' }],
    recognizers: [], capabilities: [], connectors: [],
    tools: createResearchTools(resolvedService),
    agentPresets: [{
      specId: 'research-analyst', name: 'Research & Wiki Analyst', role: 'researcher', runtimeId: 'internal', model: '',
      sandboxTier: 'seatbelt_ro', maxSensitivity: 'normal', workspaceMode: 'inherit', workspacePermission: 'read_only',
      memoryScope: 'work', autonomy: 'observe', effort: 'medium',
      systemPrompt: 'Fetch and ingest third-party research sources into work-brain only with citations and third_party_untrusted tagging.',
      tools: ['web_fetch', 'research_ingest', 'research_watch', 'research_digest'],
    }],
    routines: [{
      routineId: 'research.watch_diff', kind: 'watch_diff', title: 'Poll watched research sources for content updates',
      scheduleExpr: '*/30 * * * *', match: { source: 'research_watch' }, agentSpecId: 'research-analyst', enabled: true,
    }],
    uiLabels: { 'pack.research.name': 'Research & Wiki', 'channel.research_digest': 'Research Digest', 'category.research': '研究与知识库' },
  }
}

export const researchPack: BuiltinScenarioPack = createResearchPack()
