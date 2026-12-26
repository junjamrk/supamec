import { isScopedPage } from '../scope.ts'
import { existsSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { KbSessionCommitRecord } from '../../storage/knowledge-journal.ts'
import type { AnchorIndex } from '../anchors.ts'
import type {
  BrainCallerKind,
  DualBrainSearchInput,
  ParsedDualZonePage,
  TaskBriefCitation,
  TaskBriefResult,
} from '../dual-brain-pages.ts'
import type { PageSearch, KBSearchHit } from '../page-search.ts'
import type { PageIndex, PageIndexGrepHit } from './page-index.ts'
import type { PeopleDirectory } from '../../pack-ports.ts'
import {
  allowedBrainsForCaller,
  canAccessBrainSensitivity,
  extractMemoryTrustTags,
  type BrainKind,
  type SensitivityLevel,
} from '../trust.ts'

export interface DualBrainSearchHost {
  init(): Promise<void>
  flushBrainWrites(brain?: BrainKind): Promise<void>
  adapterFor(brain: BrainKind): PageSearch
  pageIndexFor(brain: BrainKind): PageIndex
  readPage(brain: BrainKind, rawSlug: string, caller?: BrainCallerKind): ParsedDualZonePage | null
  getSessionCommits(
    owner: string,
    opts?: { sessionId?: string, brain?: BrainKind, limit?: number },
  ): KbSessionCommitRecord[]
  anchors?: AnchorIndex
  people?: PeopleDirectory
  /** While the owner keeps memory paused, no page can be found or read through this directory. */
  paused?(): boolean
}

const LEGACY_PID_PERSON_SLUG_RE = /^people\/pid_[a-f0-9]{32}(?:-evidence-\d+)?$/u

function isAllowedPersonPage(params: {
  host: DualBrainSearchHost
  slug: string
  trustTag: string
  isExternal: boolean
  owner?: string
  appliesTo?: readonly string[]
  frontmatterAppliesTo?: unknown
  checkAppliesTo?: boolean
}): boolean {
  if (!params.slug.startsWith('people/')) return true
  if (params.isExternal) return false
  if (LEGACY_PID_PERSON_SLUG_RE.test(params.slug)) {
    if (!params.host.people?.ownsPage(params.slug, params.owner)) return false
    if (params.checkAppliesTo) {
      return Boolean(params.appliesTo?.some(scope => params.host.people?.pageScope(scope) === params.frontmatterAppliesTo))
    }
    return true
  }
  return params.trustTag !== 'third_party_untrusted'
}

async function searchDualBrainFlow(
  host: DualBrainSearchHost,
  input: DualBrainSearchInput,
): Promise<{
  brainsQueried: BrainKind[]
  hits: KBSearchHit[]
}> {
  if (host.paused?.()) return { brainsQueried: [], hits: [] }
  await host.init()
  await host.flushBrainWrites()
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
      const ftsHits = await host.adapterFor(brain).query({
        query: input.query,
        limit: Math.max(limit, 12),
        maxSensitivity,
        isExternalCaller: isExternal,
        includeTrustTags: input.includeTrustTags,
        includeGraphExpansion: input.includeGraphExpansion,
      })

      const navHits = host.pageIndexFor(brain).navigate(input.query, {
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
        const page = host.readPage(brain, nav.slug, caller)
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

  const merged = perBrainHits.flat().filter(hit => isAllowedPersonPage({
    host,
    slug: hit.slug,
    trustTag: hit.trustTag,
    isExternal,
    appliesTo: input.appliesTo,
    frontmatterAppliesTo: hit.frontmatter?.applies_to,
    checkAppliesTo: true,
  }))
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

async function briefDualBrainFlow(
  host: DualBrainSearchHost,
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

  const { brainsQueried, hits } = await searchDualBrainFlow(host, {
    query: task,
    appliesTo: opts.sessionId ? [opts.sessionId] : undefined,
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
    if (!isAllowedPersonPage({ host, slug: hit.slug, trustTag: hit.trustTag, isExternal: caller === 'external', owner: opts.owner })) continue
    const fullPage = host.readPage(hit.brain, hit.slug, caller)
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

    if (host.anchors && opts.owner && opts.workspaceRoot) {
      for (const anc of host.anchors.listByPage(opts.owner, hit.brain, hit.slug)) {
        const verified = host.anchors.verifyAndHeal(opts.owner, anc.anchorId, {
          workspaceRoot: opts.workspaceRoot,
        })
        if (verified.status === 'stale' || verified.status === 'drifted') {
          anchorWarnings.push(`⚠️ ${verified.status} anchor ${anc.codeAnchor ?? anc.anchorId} (${verified.reason})`)
        }
      }
    }
  }

  if (host.people && opts.owner && caller !== 'external') {
    for (const person of host.people.scanQuery(opts.owner, task, undefined, opts.sessionId ? [opts.sessionId] : [])) {
      matchedPeople.push({ openId: person.openId, canonicalName: person.canonicalName, vipWeight: person.vipWeight })
    }
  }

  const rawCommits = opts.owner
    ? host.getSessionCommits(opts.owner, {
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

function collectMarkdownSlugs(dir: string): string[] {
  if (!existsSync(dir)) return []
  const slugs: string[] = []
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'index') continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        if (!isScopedPage(relative(dir, full))) walk(full)
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const rel = relative(dir, full).replace(/\\/g, '/')
        if (rel === 'MEMORY.md' || rel === 'SOUL.md' || rel === 'ARCHIVE.md') continue
        slugs.push(rel.replace(/\.md$/iu, ''))
      }
    }
  }
  walk(dir)
  return slugs.sort()
}

export interface PageReadScope {
  caller: BrainCallerKind
  maxSensitivity: SensitivityLevel
}

export class MemoryDirectory {
  private readonly host: DualBrainSearchHost

  constructor(host: DualBrainSearchHost) { this.host = host }

  private canRead(brain: BrainKind, scope: PageReadScope) {
    return !this.host.paused?.() && allowedBrainsForCaller(scope.maxSensitivity, scope.caller === 'external').includes(brain)
  }

  search(input: DualBrainSearchInput) { return searchDualBrainFlow(this.host, input) }
  brief(task: string, options?: Parameters<typeof briefDualBrainFlow>[2]) { return briefDualBrainFlow(this.host, task, options) }

  async ready() {
    await this.host.init()
    await this.host.flushBrainWrites()
  }

  readPage(brain: BrainKind, slug: string, scope: PageReadScope) {
    const external = scope.caller === 'external'
    if (!this.canRead(brain, scope)) return null
    const page = this.host.readPage(brain, slug, scope.caller)
    if (page && !isAllowedPersonPage({ host: this.host, slug: page.slug, trustTag: page.trustTag, isExternal: external })) return null
    return page && canAccessBrainSensitivity(page.sensitivity, scope.maxSensitivity, external) ? page : null
  }

  listPages(brain: BrainKind, scope: PageReadScope) {
    if (!this.canRead(brain, scope)) return []
    return collectMarkdownSlugs(this.host.pageIndexFor(brain).repoDir).filter(slug => this.readPage(brain, slug, scope))
  }

  outline(brain: BrainKind, slug: string, scope: PageReadScope) {
    const page = this.readPage(brain, slug, scope)
    return page ? { page, tree: this.host.pageIndexFor(brain).readTree(slug) } : null
  }

  signposts(brain: BrainKind, scope: PageReadScope) {
    if (!this.canRead(brain, scope)) return []
    return this.host.pageIndexFor(brain).readSignposts().filter(entry => this.readPage(brain, entry.slug, scope))
  }

  navigate(brain: BrainKind, query: string, scope: PageReadScope, opts: { limit?: number; appliesTo?: readonly string[] } = {}) {
    if (!this.canRead(brain, scope)) return []
    return this.host.pageIndexFor(brain).navigate(query, opts).flatMap(hit => {
      const page = this.readPage(brain, hit.slug, scope)
      return page ? [{ hit, page }] : []
    })
  }

  grep(brain: BrainKind, pattern: string, scope: PageReadScope, opts: { limit?: number; caseSensitive?: boolean } = {}) {
    if (!this.canRead(brain, scope)) return []
    return this.host.pageIndexFor(brain).grep(pattern, opts).flatMap<{ hit: PageIndexGrepHit; page: ParsedDualZonePage | null }>(hit => {
      // Index summaries can contain titles of pages outside a constrained caller's scope.
      if (hit.slug === 'MEMORY' || hit.slug.endsWith('/INDEX')) {
        return scope.caller !== 'external' && scope.maxSensitivity === 'l4' ? [{ hit, page: null }] : []
      }
      const page = this.readPage(brain, hit.slug, scope)
      return page ? [{ hit, page }] : []
    })
  }
}
