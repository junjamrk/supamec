import { isScopedPage } from '../../knowledge/scope.ts'
import { z } from 'zod'
import { createLcmTools, lcmDescribeSchema, lcmExpandSchema, lcmGrepSchema } from '../../harness/lcm.ts'
import { isDreamConsolidationAllowed } from '../../knowledge/dream-worktree.ts'
import { normalizeTrustTag, type TrustTag } from '../../knowledge/trust.ts'
import type {
  ChiefToolContext,
  McpShapeTool,
  MemoryRouterClaimEntry,
  MemoryRouterClaimLike,
  MemoryRouterHitLike,
  SensitivityLevel,
} from '../tools.ts'
import { isSensitivityAllowed, toolMemory } from './desk-helpers.ts'

export async function executeKbQuery(
  input: { query: string; brain?: 'work' | 'private' | 'both'; limit?: number },
  ctx: ChiefToolContext,
  documentFilter?: (content: string) => boolean,
) {
  const access = toolMemory(ctx)
  if (!access) return { ok: false, blocked: true, hits: [] }
  if (!ctx.memoryRouter) {
    return { ok: false, error: 'MemoryRouter and DualBrainKB are not configured on this host', hits: [] }
  }
  const { caller, maxSens } = access
  const brains: Array<'work' | 'private'> | undefined =
    input.brain === 'work' ? ['work']
    : input.brain === 'private' ? (caller === 'owner' && maxSens === 'l4' ? ['private'] : [])
    : undefined
  if (brains?.length === 0) return { ok: false, blocked: true, hits: [] }
  const limit = input.limit ?? 6

  if (ctx.memoryRouter) {
    const request = {
      query: input.query, owner: ctx.owner, caller, maxSensitivity: maxSens, brains, limit,
      ownerQuerySession: ctx.origin === 'owner_local' && ctx.summarizingWakeup === undefined ? ctx.sessionId : undefined,
      focus: access.focus, appliesTo: access.projectSlug ? [access.projectSlug] : ctx.appliesTo,
    }
    const routerRes = ctx.memoryRouter.retrieve
      ? await ctx.memoryRouter.retrieve(request)
      : await ctx.memoryRouter.search?.(request)

    if (routerRes) {
      const rawHits: readonly MemoryRouterHitLike[] =
        ('hits' in routerRes && Array.isArray(routerRes.hits) ? routerRes.hits : undefined)
        ?? ('sections' in routerRes && Array.isArray(routerRes.sections) ? routerRes.sections : undefined)
        ?? []
      const rawClaimEntries: readonly MemoryRouterClaimEntry[] =
        'claims' in routerRes && Array.isArray(routerRes.claims) ? routerRes.claims : []
      const allowed = (hit: MemoryRouterHitLike | MemoryRouterClaimLike) =>
        (hit.brain !== 'private' || maxSens === 'l4') && isSensitivityAllowed(hit.sensitivity ?? 'normal', maxSens)
      const rawClaims = documentFilter ? [] : rawClaimEntries.map(entry => 'claim' in entry ? entry.claim : entry).filter(allowed)
      const safeHits = rawHits.filter(h => allowed(h) && (!documentFilter ||
        (isScopedPage(h.slug ?? '') && documentFilter(h.sectionContent ?? h.content ?? ''))))
      for (const h of safeHits) {
        const brain = h.brain ?? 'work'
        const slug = h.slug ?? h.title ?? 'unknown'
        const trustTag = normalizeTrustTag(h.trustTag, 'owner_verified')
        const sens: SensitivityLevel = h.sensitivity ?? (brain === 'private' ? 'l4' : 'normal')
        ctx.onMemoryCitation?.({ brain, slug, sourceRef: h.sourceRef ?? `${brain}:${slug}`, sensitivity: sens, trustTag })
        ctx.onCitation?.(isScopedPage(slug) && h.sourceRef ? h.sourceRef : `${brain}:${slug}`)
        const sha = h.commitSha ?? h.pageSha ?? h.bodyHash
        const rev = h.revision !== undefined ? `${brain}:${slug}@${h.revision}` : sha ? `${brain}:${slug}@${sha}` : `${brain}:${slug}`
        ctx.onKnowledgeRef?.({
          knowledgeRevision: rev,
          ...(sha ? { kbPageSha: `${brain}:${slug}:${sha}` } : {}),
          ...(h.claimId ? { claimRevision: `${h.claimId}` } : {}),
        })
        if (brain === 'private' || sens === 'l4') ctx.onTaintObserved?.('l4', ['kb:private', `kb:${brain}:${slug}`])
        else if (sens === 'unknown') ctx.onTaintObserved?.('unknown')
      }
      for (const c of rawClaims) {
        const trustTag = normalizeTrustTag(c.trustTag, 'owner_verified')
        const sens: SensitivityLevel = c.sensitivity ?? (c.brain === 'private' ? 'l4' : 'normal')
        ctx.onMemoryCitation?.({
          ...(c.brain ? { brain: c.brain } : {}),
          slug: c.claimId,
          sourceRef: c.sourceRef ?? `claim:${c.claimId}`,
          sensitivity: sens,
          trustTag,
        })
        ctx.onCitation?.(`claim:${c.claimId}`)
        ctx.onKnowledgeRef?.({
          knowledgeRevision: `claim:${c.claimId}${c.tRecordedAt ? `@${c.tRecordedAt}` : ''}`,
          claimRevision: c.claimId,
        })
        if (sens === 'l4' || c.brain === 'private') ctx.onTaintObserved?.('l4', ['claim:l4'])
        else if (sens === 'unknown') ctx.onTaintObserved?.('unknown')
      }
      return {
        ok: true,
        caller,
        maxSensitivity: maxSens,
        brainsQueried: routerRes.brainsQueried ?? brains ?? (caller === 'owner' && maxSens === 'l4' ? ['work', 'private'] : ['work']),
        hits: safeHits.map(h => {
          const rawContent = h.content ?? h.sectionContent
          return {
            brain: h.brain ?? 'work',
            slug: h.slug ?? '',
            sourceRef: h.sourceRef,
            title: h.title ?? h.slug ?? '',
            ...(h.sectionTitle ? { sectionTitle: h.sectionTitle } : {}),
            excerpt: h.excerpt ?? rawContent?.slice(0, 240) ?? '',
            ...(rawContent !== undefined ? { content: rawContent } : {}),
            score: h.score ?? 1,
            ...(h.lexicalScore !== undefined ? { lexicalScore: h.lexicalScore } : {}),
            trustTag: normalizeTrustTag(h.trustTag, 'owner_verified'),
            sensitivity: h.sensitivity ?? (h.brain === 'private' ? 'l4' : 'normal'),
            wikilinks: h.wikilinks ?? [],
            ...(h.bodyHash ? { bodyHash: h.bodyHash } : {}),
            ...(h.commitSha ?? h.pageSha ? { pageSha: h.commitSha ?? h.pageSha } : {}),
          }
        }),
        ...(rawClaims.length > 0 ? { claims: rawClaims } : {}),
      }
    }
  }

  return { ok: false, error: 'MemoryRouter retrieval is unavailable', hits: [] }
}

const kbQuerySchema = z.object({
  query: z.string().trim().min(1).max(500),
  brain: z.enum(['work', 'private', 'both']).optional(),
  limit: z.number().int().min(1).max(20).optional(),
}).strict()

/** Paused memory is not read or written by anyone, and the agent is told why instead of getting an empty result. */
function whileMemoryRuns(tool: McpShapeTool): McpShapeTool {
  return {
    ...tool,
    execute: (input, ctx) => ctx.store.knowledgeJournal.isMemoryPaused(ctx.owner).paused
      ? { ok: false, blocked: true, reason: 'memory_paused', note: 'The owner paused memory. Say so instead of answering from an earlier turn.', hits: [] }
      : tool.execute(input, ctx),
  }
}

export function createKbChiefTools(): readonly McpShapeTool[] {
  const queryKnowledgeBase: McpShapeTool<z.infer<typeof kbQuerySchema>> = {
    name: 'query_knowledge_base',
    description: 'Search the Git-backed dual-brain Markdown knowledge base (PageIndex + FTS5 + 1-hop wikilinks) with sensitivity & trust-tag enforcement.',
    readOnly: true,
    inputSchema: kbQuerySchema,
    execute: (input, ctx) => executeKbQuery(input, ctx),
  }

  const queryKb: McpShapeTool<z.infer<typeof kbQuerySchema>> = {
    name: 'query_kb',
    description: 'Search DualBrainKB / MemoryRouter (embedding-free PageIndex + CJK FTS5 + wikilinks + claims) with sensitivity & trust-tag enforcement.',
    readOnly: true,
    inputSchema: kbQuerySchema,
    execute: (input, ctx) => executeKbQuery(input, ctx),
  }

  const writeKnowledgePage: McpShapeTool<{
    brain: 'work' | 'private'; slug: string; title?: string; compiledTruth?: string; timelineEntry?: string; wikilinks?: string[]
  }> = {
    name: 'write_knowledge_page',
    description: 'Optimistically write or append a dual-zone Markdown page (Git-committed & revertible). Hard-blocked by I6 for SOUL/policy/privilege-escalation writes.',
    readOnly: false,
    inputSchema: z.object({
      brain: z.enum(['work', 'private']).default('work'),
      slug: z.string().trim().min(1).max(160),
      title: z.string().trim().max(160).optional(),
      compiledTruth: z.string().max(16_000).optional(),
      timelineEntry: z.string().max(4_000).optional(),
      wikilinks: z.array(z.string().trim().min(1)).max(24).optional(),
    }).strict(),
    async execute(input, ctx) {
      const access = toolMemory(ctx)
      if (!access || isScopedPage(input.slug)) return { ok: false, blocked: true }
      if (!ctx.dualBrain) return { ok: false, error: 'DualBrainKB is not configured on this host' }
      const gate = isDreamConsolidationAllowed(input.brain, input)
      if (!gate.allowed) return { ok: false, blocked: true, invariant: 'I6', reason: gate.reason }
      const caller = ctx.origin === 'owner_local' ? 'owner' : 'external'
      if (input.brain === 'private' && (caller === 'external' || access.maxSens !== 'l4')) {
        return { ok: false, blocked: true, invariant: 'I3', reason: 'cannot_write_private_brain_from_normal_scope' }
      }
      if (ctx.origin !== 'owner_local') {
        const existingPage = ctx.dualBrain.readPage(input.brain, input.slug, caller)
        if (existingPage?.trustTag === 'owner_verified') {
          return { ok: false, blocked: true, invariant: 'I6', reason: 'untrusted_caller_cannot_overwrite_owner_verified_page' }
        }
      }
      const trustTag: TrustTag = ctx.origin === 'owner_local' ? 'agent_dreamed' : 'third_party_untrusted'
      const written = await ctx.dualBrain.writePage({
        brain: input.brain, slug: input.slug, title: input.title,
        compiledTruth: input.compiledTruth, timelineEntry: input.timelineEntry,
        appendTimeline: true, wikilinks: input.wikilinks, trustTag,
        sensitivity: input.brain === 'private' ? 'l4' : 'normal',
        caller, sourceRef: `chief:${ctx.origin}`, nowMs: ctx.clock.now().getTime(),
      })
      ctx.onCitation?.(`${written.brain}:${written.slug}`)
      ctx.onKnowledgeRef?.({
        knowledgeRevision: `${written.brain}:${written.slug}@${written.commitSha}`,
        kbPageSha: `${written.brain}:${written.slug}:${written.commitSha}`,
      })
      return { ok: true, brain: written.brain, slug: written.slug, commitSha: written.commitSha, trustTag: written.trustTag, sensitivity: written.sensitivity }
    },
  }

  const readSkill: McpShapeTool<{ name?: string; action?: 'read' | 'list' }> = {
    name: 'read_skill',
    description: 'List or read installed SKILL.md playbooks from the SkillLoader registry.',
    readOnly: true,
    replay: 'safe',
    inputSchema: z.object({
      name: z.string().trim().min(1).max(160).optional(),
      action: z.enum(['read', 'list']).optional(),
    }).strict(),
    async execute(input, ctx) {
      if (!ctx.skillLoader) return { ok: false, error: 'SkillLoader is not configured on this host', skills: [] }
      if (input.action === 'list' || !input.name) {
        const skills = await (ctx.skillLoader.listSkills?.() ?? [])
        return { ok: true, count: skills.length, skills }
      }
      const loaded = await (ctx.skillLoader.readSkill?.(input.name) ?? ctx.skillLoader.getSkill?.(input.name) ?? null)
      if (!loaded) return { ok: false, error: `Skill not found: ${input.name}` }
      return typeof loaded === 'string' ? { ok: true, skill: { name: input.name, content: loaded } } : { ok: true, skill: loaded }
    },
  }

  const memorySearch: McpShapeTool<z.infer<typeof kbQuerySchema>> = {
    name: 'memory_search',
    description: 'Search owner long-term memory, Knowledge Pages, and Claims via MemoryRouter / DualBrainKB (read-only).',
    readOnly: true,
    replay: 'safe',
    inputSchema: kbQuerySchema,
    execute: (input, ctx) => executeKbQuery(input, ctx),
  }

  const memoryRead: McpShapeTool<{ brain?: 'work' | 'private'; slug?: string; claimId?: string }> = {
    name: 'memory_read',
    description: 'Read a specific Knowledge Page by brain+slug from DualBrainKB with sensitivity & trust enforcement (read-only).',
    readOnly: true,
    replay: 'safe',
    inputSchema: z.object({
      brain: z.enum(['work', 'private']).default('work'),
      slug: z.string().trim().min(1).max(160).optional(),
      claimId: z.string().trim().min(1).max(160).optional(),
    }).strict(),
    async execute(input, ctx) {
      const access = toolMemory(ctx)
      if (!access || (input.slug && isScopedPage(input.slug))) return { ok: false, blocked: true }
      const { caller, maxSens } = access
      if (input.brain === 'private' && maxSens !== 'l4') {
        return { ok: false, blocked: true, invariant: 'I3', reason: 'cannot_read_private_brain_from_normal_scope' }
      }
      if (input.slug && ctx.memoryRouter?.directory) {
        const page = ctx.memoryRouter.directory.readPage(input.brain ?? 'work', input.slug, { caller, maxSensitivity: maxSens })
        if (!page) return { ok: false, error: `Page not found: ${input.brain}:${input.slug}` }
        if (page.brain === 'private' || page.sensitivity === 'l4') ctx.onTaintObserved?.('l4', ['kb:private', `kb:${page.brain}:${page.slug}`])
        ctx.onCitation?.(`${page.brain}:${page.slug}`)
        return { ok: true, page }
      }
      if (input.slug || input.claimId) {
        return executeKbQuery({ query: input.slug ?? input.claimId ?? '', brain: input.brain, limit: 5 }, ctx)
      }
      return { ok: false, error: 'memory_read requires slug or claimId' }
    },
  }

  const lcmGrepTool: McpShapeTool<z.infer<typeof lcmGrepSchema>> = {
    name: 'lcm_grep',
    description: 'Search across lossless durable_transcript and LCM summary_nodes without losing compacted details.',
    readOnly: true,
    replay: 'safe',
    inputSchema: lcmGrepSchema,
    execute(input, ctx) {
      const harnessStore = ctx.harness?.store ?? ctx.store.harness
      const [grepSpec] = createLcmTools(harnessStore)
      return grepSpec!.execute(input as Record<string, unknown>, ctx.sessionId)
    },
  }

  const lcmDescribeTool: McpShapeTool<z.infer<typeof lcmDescribeSchema>> = {
    name: 'lcm_describe',
    description: 'Inspect metadata, seq bounds, DAG links, and safety metadata of an LCM summary node.',
    readOnly: true,
    replay: 'safe',
    inputSchema: lcmDescribeSchema,
    execute(input, ctx) {
      const harnessStore = ctx.harness?.store ?? ctx.store.harness
      const [, descSpec] = createLcmTools(harnessStore)
      return descSpec!.execute(input as Record<string, unknown>, ctx.sessionId)
    },
  }

  const lcmExpandTool: McpShapeTool<z.infer<typeof lcmExpandSchema>> = {
    name: 'lcm_expand',
    description: 'Expand an LCM summary node or seq range back into child summary nodes and original durable_transcript turns.',
    readOnly: true,
    replay: 'safe',
    inputSchema: lcmExpandSchema,
    execute(input, ctx) {
      const harnessStore = ctx.harness?.store ?? ctx.store.harness
      const [, , expandSpec] = createLcmTools(harnessStore)
      return expandSpec!.execute(input as Record<string, unknown>, ctx.sessionId)
    },
  }

  const memoryTreeNav: McpShapeTool<{
    query?: string; slug?: string; brain?: 'work' | 'private' | 'both'; appliesTo?: string[]; limit?: number
  }> = {
    name: 'memory_tree_nav',
    description: 'Navigate hierarchical PageIndex markdown sections (whole-section recall, outline, or MEMORY.md signposts) with sensitivity enforcement.',
    readOnly: true,
    replay: 'safe',
    inputSchema: z.object({
      query: z.string().trim().min(1).max(400).optional(),
      slug: z.string().trim().min(1).max(160).optional(),
      brain: z.enum(['work', 'private', 'both']).optional(),
      appliesTo: z.array(z.string().trim().min(1).max(80)).max(12).optional(),
      limit: z.number().int().min(1).max(20).optional(),
    }).strict(),
    async execute(input, ctx) {
      const access = toolMemory(ctx)
      const directory = ctx.memoryRouter?.directory
      if (!directory || !access) return { ok: false, error: 'MemoryRouter is not configured on this host', hits: [] }
      await directory.ready()
      const { caller, maxSens } = access
      const canPrivate = maxSens === 'l4'
      const targetBrains: Array<'work' | 'private'> =
        input.brain === 'private' ? (canPrivate ? ['private'] : [])
        : input.brain === 'work' ? ['work']
        : (canPrivate ? ['work', 'private'] : ['work'])
      if (targetBrains.length === 0) {
        return { ok: false, blocked: true, invariant: 'I3', reason: 'cannot_read_private_brain_from_normal_scope', hits: [] }
      }
      const limit = input.limit ?? 8
      const hits: Array<Record<string, unknown>> = []
      if (input.query && access.focus && targetBrains.includes('work')) {
        const docs = await executeKbQuery({ query: input.query, brain: 'work', limit }, ctx, () => true)
        for (const hit of docs.hits) hits.push({ ...hit, sectionContent: hit.content })
      }
      const signposts: Array<Record<string, unknown>> = []
      let outline: unknown = null

      for (const brain of targetBrains) {
        if (input.query) {
          for (const { hit: nav, page } of directory.navigate(brain, input.query, { caller, maxSensitivity: maxSens }, { limit, appliesTo: access.projectSlug ? [access.projectSlug] : input.appliesTo })) {
            ctx.onMemoryCitation?.({ brain, slug: nav.slug, sourceRef: page.sourceRef, sensitivity: page.sensitivity, trustTag: page.trustTag })
            ctx.onCitation?.(`${brain}:${nav.slug}`)
            if (brain === 'private' || page.sensitivity === 'l4') ctx.onTaintObserved?.('l4', ['kb:private', `kb:${brain}:${nav.slug}`])
            hits.push({
              brain, slug: nav.slug, nodeId: nav.nodeId, title: nav.title, sectionTitle: nav.sectionTitle,
              startLine: nav.startLine, endLine: nav.endLine, score: nav.score, wikilinks: nav.wikilinks,
              trustTag: page.trustTag, sensitivity: page.sensitivity, sectionContent: nav.sectionContent,
            })
          }
        } else if (input.slug) {
          const result = directory.outline(brain, input.slug, { caller, maxSensitivity: maxSens })
          if (result) {
            const { page, tree } = result
            ctx.onMemoryCitation?.({ brain, slug: page.slug, sourceRef: page.sourceRef, sensitivity: page.sensitivity, trustTag: page.trustTag })
            ctx.onCitation?.(`${brain}:${page.slug}`)
            if (brain === 'private' || page.sensitivity === 'l4') ctx.onTaintObserved?.('l4', ['kb:private', `kb:${brain}:${page.slug}`])
            outline = { brain, slug: page.slug, title: page.title, tree, compiledTruth: page.compiledTruth }
          }
        } else {
          for (const sp of directory.signposts(brain, { caller, maxSensitivity: maxSens })) {
            signposts.push({ brain, ...sp })
          }
        }
      }
      hits.sort((a, b) => Number(b.score ?? 0) - Number(a.score ?? 0))
      return {
        ok: true,
        caller,
        maxSensitivity: maxSens,
        brainsQueried: targetBrains,
        hits: hits.slice(0, limit),
        ...(outline ? { outline } : {}),
        ...(signposts.length > 0 ? { signposts: signposts.slice(0, limit * 2) } : {}),
      }
    },
  }

  const memoryGrep: McpShapeTool<{
    pattern: string; brain?: 'work' | 'private' | 'both'; caseSensitive?: boolean; limit?: number
  }> = {
    name: 'memory_grep',
    description: 'Grep across DualBrainKB markdown pages and return matched lines with their enclosing PageIndex whole-section context (read-only).',
    readOnly: true,
    replay: 'safe',
    inputSchema: z.object({
      pattern: z.string().trim().min(1).max(200),
      brain: z.enum(['work', 'private', 'both']).optional(),
      caseSensitive: z.boolean().optional(),
      limit: z.number().int().min(1).max(30).optional(),
    }).strict(),
    async execute(input, ctx) {
      const access = toolMemory(ctx)
      const directory = ctx.memoryRouter?.directory
      if (!directory || !access) return { ok: false, error: 'MemoryRouter is not configured on this host', matches: [] }
      await directory.ready()
      const { caller, maxSens } = access
      const canPrivate = maxSens === 'l4'
      const targetBrains: Array<'work' | 'private'> =
        input.brain === 'private' ? (canPrivate ? ['private'] : [])
        : input.brain === 'work' ? ['work']
        : (canPrivate ? ['work', 'private'] : ['work'])
      if (targetBrains.length === 0) {
        return { ok: false, blocked: true, invariant: 'I3', reason: 'cannot_read_private_brain_from_normal_scope', matches: [] }
      }
      const limit = input.limit ?? 15
      const matches: Array<Record<string, unknown>> = []
      if (access.focus && targetBrains.includes('work')) {
        const normalize = (value: string) => input.caseSensitive ? value : value.toLowerCase()
        const docs = await executeKbQuery({ query: input.pattern, brain: 'work', limit }, ctx,
          content => normalize(content).includes(normalize(input.pattern)))
        for (const hit of docs.hits) matches.push({ ...hit, sectionContent: hit.content })
      }
      for (const brain of targetBrains) {
        const rawHits = directory.grep(brain, input.pattern, { caller, maxSensitivity: maxSens }, {
          limit,
          caseSensitive: input.caseSensitive,
        })
        for (const { hit: h, page } of rawHits) {
          if (page) {
            ctx.onMemoryCitation?.({ brain, slug: h.slug, sourceRef: page.sourceRef, sensitivity: page.sensitivity, trustTag: page.trustTag })
            if (brain === 'private' || page.sensitivity === 'l4') ctx.onTaintObserved?.('l4', ['kb:private', `kb:${brain}:${h.slug}`])
          }
          ctx.onCitation?.(`${brain}:${h.slug}`)
          matches.push({ brain, ...h })
          if (matches.length >= limit) break
        }
      }
      return { ok: true, caller, maxSensitivity: maxSens, brainsQueried: targetBrains, matches: matches.slice(0, limit) }
    },
  }

  const memoryTools = [queryKnowledgeBase, queryKb, writeKnowledgePage, memorySearch, memoryRead, memoryTreeNav, memoryGrep] as McpShapeTool[]
  return [
    ...memoryTools.map(whileMemoryRuns),
    readSkill as McpShapeTool,
    lcmGrepTool as McpShapeTool,
    lcmDescribeTool as McpShapeTool,
    lcmExpandTool as McpShapeTool,
  ]
}
