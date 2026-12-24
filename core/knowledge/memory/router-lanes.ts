import { isScopedPage, scopeKey } from '../scope.ts'
import { countBacklinks, pageBoost } from './fusion.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { AnchorIndex } from '../anchors.ts'
import type { Store } from '../../storage/store.ts'
import { DualBrainKB, normalizePageSlug } from '../dual-brain.ts'
import type { PageIndex } from './page-index.ts'
import type { IndexedPersonEntry } from '../../pack-ports.ts'
import { canAccessBrainSensitivity, trustWeight, type BrainKind, type SensitivityLevel, type TrustTag } from '../trust.ts'
import type { WeKnoraSidecarPlugin } from '../weknora-plugin.ts'
import type { MemoryAttributionLedger } from './attribution.ts'
import type { BrainCsrGraphSlot } from './csr-brain-slot.ts'
import { applyWeKnoraSidecarLane, formatRelativeDateFrame, gentlePageDecayFactor, runFtsSignal, tryRunFtsSignalSync, WRRF_K, WRRF_WEIGHTS } from './signals.ts'
import type { ParsedPageCache } from './sketch-and-cache.ts'
import type { NLEmbeddingReranker, PageCandidateAcc, RetrievedAnchorHit, RetrievedClaimHit, RetrievedSectionHit } from './types.ts'

export interface BrainRetrievalLaneState {
  brain: BrainKind
  adapterDb: DatabaseSync | undefined
  pageAccMap: Map<string, PageCandidateAcc>
  pprExpandedSeeds: Set<string>
  ensurePageAcc: (rawSlug: string, opts?: { bypassAppliesTo?: boolean; viaPpr?: boolean }) => PageCandidateAcc | null
  pprMs: number
}

export interface BrainFastRetrievalLaneParams {
  brain: BrainKind
  owner: string
  query: string
  queryTokens: readonly string[]
  querySketch: ReadonlyMap<string, number>
  queryProjection256: Float32Array
  isFastPath: boolean
  isExternal: boolean
  maxSensitivity: SensitivityLevel
  allowedTags: ReadonlySet<TrustTag> | null
  includeTrustTags?: readonly TrustTag[]
  appliesTo?: readonly string[]
  appliesToScopeSet: ReadonlySet<string> | null
  limit: number
  store: Store
  coreDb: DatabaseSync
  dualBrain: DualBrainKB
  pageCache: ParsedPageCache
  pageIndexFor: (brain: BrainKind) => PageIndex
  csrSlot: BrainCsrGraphSlot
  matchedPeople: readonly IndexedPersonEntry[]
  claimHits: readonly RetrievedClaimHit[]
  anchorHits: readonly RetrievedAnchorHit[]
  focus?: import('../scope.ts').BrainFocus
  verifiedFtsDbs?: WeakSet<DatabaseSync>
}

function createFastLaneContext(params: BrainFastRetrievalLaneParams) {
  const { brain, owner, isExternal, maxSensitivity, allowedTags, appliesToScopeSet, store, dualBrain, pageCache, matchedPeople, claimHits, anchorHits } = params
  const pageAccMap = new Map<string, PageCandidateAcc>()
  const repoDir = dualBrain.repoDirFor(brain)
  const adapterDb = (dualBrain.adapterFor(brain) as unknown as { getDatabase?: () => DatabaseSync }).getDatabase?.()
  const ownerDocPrefix = `documents/${scopeKey(owner)}-b-`
  const excludeBrainDocs = params.focus?.includeBrain === false

  const ensurePageAcc = (rawSlug: string, opts?: { bypassAppliesTo?: boolean; viaPpr?: boolean }): PageCandidateAcc | null => {
    let slug: string
    try {
      slug = normalizePageSlug(rawSlug)
    } catch {
      return null
    }
    if (isScopedPage(slug)) return null
    if (slug.startsWith('documents/') && (excludeBrainDocs || !slug.startsWith(ownerDocPrefix))) return null
    if (slug.startsWith('people/') && (isExternal || (!opts?.viaPpr && !matchedPeople.some(person => person.pageSlug === slug)))) return null
    const existing = pageAccMap.get(slug)
    if (existing) return existing
    const cachedEntry = pageCache.getOrLoad({ brain, rawSlug: slug, repoDir, adapterDb })
    if (!cachedEntry) return null
    const parsed = cachedEntry.parsed
    if (!canAccessBrainSensitivity(parsed.sensitivity, maxSensitivity, isExternal)) return null
    if (allowedTags && !allowedTags.has(parsed.trustTag)) return null
    if (appliesToScopeSet && !opts?.bypassAppliesTo) {
      const fmAppliesRaw = parsed.frontmatter.applies_to ?? parsed.frontmatter.appliesTo
      if (fmAppliesRaw) {
        const fmScopes = fmAppliesRaw.replace(/^\[|\]$/gu, '').split(/[,;\s]+/u).map(s => s.trim().toLowerCase()).filter(Boolean)
        if (fmScopes.length > 0 && !fmScopes.includes('*') && !fmScopes.includes('global') && !fmScopes.some(s => appliesToScopeSet.has(s))) {
          return null
        }
      }
    }
    const acc: PageCandidateAcc = {
      brain, slug, title: parsed.title, sectionTitle: parsed.title,
      compiled: Boolean(parsed.compiledTruth && parsed.compiledTruth !== '_No compiled truth yet._'),
      sectionContent: parsed.compiledTruth || parsed.timeline || parsed.title,
      sourceRef: parsed.sourceRef, trustTag: parsed.trustTag, sensitivity: parsed.sensitivity,
      updatedAt: parsed.updatedAt, wikilinks: parsed.wikilinks, rrfScore: 0, bestSectionScore: 0, stages: new Set(),
    }
    pageAccMap.set(slug, acc)
    return acc
  }

  const anchorEntitySlugs: string[] = []
  if (brain === 'work') {
    for (const p of matchedPeople) anchorEntitySlugs.push(p.pageSlug)
  }
  for (const ch of claimHits) {
    if (ch.claim.brain !== brain) continue
    const refMatch = /^(?:work|private):(.+)$/u.exec(ch.claim.sourceRef)
    if (refMatch?.[1]) anchorEntitySlugs.push(refMatch[1])
    if (ch.claim.subjectId.includes('/')) anchorEntitySlugs.push(ch.claim.subjectId)
  }
  for (const ah of anchorHits) {
    if (ah.anchor.brain === brain) {
      const legacyAnchor = store.knowledgeJournal.getKbAnchor(owner, ah.anchor.anchorId)
      if (legacyAnchor?.pageSlug) anchorEntitySlugs.push(legacyAnchor.pageSlug)
    }
  }
  let entityRank = 0
  const seenEntitySlugs = new Set<string>()
  for (const rawSlug of anchorEntitySlugs) {
    const acc = ensurePageAcc(rawSlug)
    if (!acc || seenEntitySlugs.has(acc.slug)) continue
    seenEntitySlugs.add(acc.slug)
    acc.rrfScore += WRRF_WEIGHTS.entity_anchor / (WRRF_K + entityRank + 1)
    acc.stages.add('entity_anchor')
    entityRank += 1
  }
  return { pageAccMap, repoDir, adapterDb, ensurePageAcc }
}

function finalizeFastLaneWithFts(
  params: BrainFastRetrievalLaneParams,
  ctx: ReturnType<typeof createFastLaneContext>,
  ftsHits: ReadonlyArray<{ slug: string; rankScore: number }>,
): BrainRetrievalLaneState {
  const { brain, owner, query, queryTokens, querySketch, queryProjection256, isFastPath, isExternal, maxSensitivity, allowedTags, appliesTo, limit, coreDb, pageCache, pageIndexFor, csrSlot, matchedPeople, claimHits } = params
  const { pageAccMap, repoDir, adapterDb, ensurePageAcc } = ctx

  ftsHits.forEach((hit, idx) => {
    const acc = ensurePageAcc(hit.slug)
    if (!acc) return
    acc.rrfScore += WRRF_WEIGHTS.cjk_fts / (WRRF_K + idx + 1)
    acc.stages.add('cjk_fts')
  })

  const navHits = isFastPath
    ? pageCache.searchCachedSectionsLane({
        brain, repoDir, adapterDb, query, queryTokens: [...queryTokens],
        appliesTo, isExternal, maxSensitivity, allowedTags, limit: Math.max(limit * 2, 16),
      })
    : pageIndexFor(brain).navigate(query, { limit: Math.max(limit * 2, 16), appliesTo })
  const seenNavSlug = new Set<string>()
  let navRank = 0
  for (const nav of navHits) {
    const acc = ensurePageAcc(nav.slug, { bypassAppliesTo: true })
    if (!acc) continue
    if (!seenNavSlug.has(nav.slug)) {
      seenNavSlug.add(nav.slug)
      acc.rrfScore += WRRF_WEIGHTS.page_index / (WRRF_K + navRank + 1)
      navRank += 1
    }
    if (nav.score > acc.bestSectionScore) {
      acc.bestSectionScore = nav.score
      if (/timeline/iu.test(nav.sectionTitle)) acc.compiled = false
      acc.sectionTitle = nav.sectionTitle
      acc.sectionContent = nav.sectionContent
    }
    acc.stages.add('page_index')
  }

  const sketchHits = pageCache.searchSparseSketchLane({
    brain, repoDir, adapterDb, querySketch, queryProjection256,
    isExternal, maxSensitivity, allowedTags, limit: Math.max(limit, 12),
  })
  sketchHits.forEach((hit, idx) => {
    const acc = ensurePageAcc(hit.slug)
    if (!acc) return
    acc.rrfScore += (WRRF_WEIGHTS.sparse_sketch * (0.7 + 0.3 * hit.cosine)) / (WRRF_K + idx + 1)
    acc.stages.add('sparse_sketch')
  })

  const pprExpandedSeeds = new Set<string>()
  const topSeeds = [...pageAccMap.values()].sort((a, b) => b.rrfScore - a.rrfScore).slice(0, 5)
  const pprMs = csrSlot.syncAndRun({
    owner, coreDb, adapterDb, pageEpoch: pageCache.getMutationEpoch(brain),
    seeds: topSeeds, matchedPeople, claimHits, pprExpandedSeeds, ensurePageAcc,
  })

  if (adapterDb) countBacklinks(adapterDb, pageAccMap)
  return { brain, adapterDb, pageAccMap, pprExpandedSeeds, ensurePageAcc, pprMs }
}

export function tryRunBrainFastRetrievalLanesSync(params: BrainFastRetrievalLaneParams): BrainRetrievalLaneState | null {
  const ctx = createFastLaneContext(params)
  if (ctx.adapterDb && !params.pageCache.hasIndexedDocs(params.brain, ctx.adapterDb)) {
    return finalizeFastLaneWithFts(params, ctx, [])
  }
  const ftsHits = tryRunFtsSignalSync(params.brain, ctx.adapterDb, params.query, params.limit, params.verifiedFtsDbs)
  if (ftsHits === null) return null
  return finalizeFastLaneWithFts(params, ctx, ftsHits)
}

export async function runBrainFastRetrievalLanes(params: BrainFastRetrievalLaneParams): Promise<BrainRetrievalLaneState> {
  const syncState = tryRunBrainFastRetrievalLanesSync(params)
  if (syncState !== null) return syncState
  const ctx = createFastLaneContext(params)
  const ftsHits = await runFtsSignal(params.dualBrain, params.brain, ctx.adapterDb, params.query, {
    isExternal: params.isExternal, maxSensitivity: params.maxSensitivity,
    includeTrustTags: params.includeTrustTags, limit: params.limit, verifiedFtsDbs: params.verifiedFtsDbs,
  })
  return finalizeFastLaneWithFts(params, ctx, ftsHits)
}

export async function runBrainSlowExpansionAndSidecar(params: {
  state: BrainRetrievalLaneState
  needsSlowPath: boolean
  expandedTerms: readonly string[]
  owner: string
  query: string
  isExternal: boolean
  maxSensitivity: SensitivityLevel
  allowedTags: ReadonlySet<TrustTag> | null
  includeTrustTags?: readonly TrustTag[]
  appliesTo?: readonly string[]
  limit: number
  nowMs: number
  coreDb: DatabaseSync
  dualBrain: DualBrainKB
  pageCache: ParsedPageCache
  pageIndexFor: (brain: BrainKind) => PageIndex
  csrSlot: BrainCsrGraphSlot
  weknora?: WeKnoraSidecarPlugin
  nlEmbeddingReranker?: NLEmbeddingReranker
  matchedPeople: readonly IndexedPersonEntry[]
  claimHits: readonly RetrievedClaimHit[]
}): Promise<number> {
  const {
    state,
    needsSlowPath,
    expandedTerms,
    owner,
    query,
    isExternal,
    maxSensitivity,
    allowedTags,
    includeTrustTags,
    appliesTo,
    limit,
    nowMs,
    coreDb,
    dualBrain,
    pageCache,
    pageIndexFor,
    csrSlot,
    weknora,
    nlEmbeddingReranker,
    matchedPeople,
    claimHits,
  } = params
  const { brain, adapterDb, pageAccMap, pprExpandedSeeds, ensurePageAcc } = state
  let extraPprMs = 0

  if (needsSlowPath && expandedTerms.length > 0) {
    const expandedQuery = `${query} ${expandedTerms.join(' ')}`
    const expFtsHits = await runFtsSignal(dualBrain, brain, adapterDb, expandedQuery, {
      isExternal,
      maxSensitivity,
      includeTrustTags,
      limit,
    })
    const expNavHits = pageIndexFor(brain).navigate(expandedQuery, { limit: Math.max(limit * 2, 12), appliesTo })

    const mergedExpSlugs = new Map<string, number>()
    expFtsHits.forEach((h, idx) => mergedExpSlugs.set(h.slug, (mergedExpSlugs.get(h.slug) ?? 0) + 0.85 / (WRRF_K + idx + 1)))
    const seenExpNav = new Set<string>()
    let expNavRank = 0
    for (const nav of expNavHits) {
      if (!seenExpNav.has(nav.slug)) {
        seenExpNav.add(nav.slug)
        mergedExpSlugs.set(nav.slug, (mergedExpSlugs.get(nav.slug) ?? 0) + 0.7 / (WRRF_K + expNavRank + 1))
        expNavRank += 1
      }
      const acc = ensurePageAcc(nav.slug, { bypassAppliesTo: true })
      if (acc && nav.score > acc.bestSectionScore) {
        acc.bestSectionScore = nav.score
        acc.sectionTitle = nav.sectionTitle
        acc.sectionContent = nav.sectionContent
      }
    }
    const newlyDiscovered: PageCandidateAcc[] = []
    for (const [slug, boost] of [...mergedExpSlugs.entries()].sort((a, b) => b[1] - a[1])) {
      const acc = ensurePageAcc(slug)
      if (!acc) continue
      acc.rrfScore += boost
      acc.stages.add('query_expansion')
      if (!pprExpandedSeeds.has(acc.slug)) newlyDiscovered.push(acc)
    }
    if (newlyDiscovered.length > 0) {
      extraPprMs += csrSlot.syncAndRun({
        owner,
        coreDb,
        adapterDb,
        pageEpoch: pageCache.getMutationEpoch(brain),
        seeds: newlyDiscovered.slice(0, 5),
        matchedPeople,
        claimHits,
        pprExpandedSeeds,
        ensurePageAcc,
      })
    }
  }

  if (needsSlowPath && nlEmbeddingReranker?.isAvailable() && adapterDb) {
    try {
      const sensClause = isExternal || maxSensitivity === 'normal'
        ? "sensitivity = 'normal'"
        : maxSensitivity === 'unknown'
          ? "sensitivity != 'l4'"
          : '1=1'
      const ownerDocGlob = `documents/${scopeKey(owner)}-b-*`
      const candidateRows = adapterDb.prepare(`
        SELECT slug, title, compiled_truth FROM kb_docs
        WHERE slug NOT GLOB 'scoped/*'
          AND (NOT (slug GLOB 'documents/*') OR slug GLOB ?)
          AND ${sensClause}
        ORDER BY (slug GLOB 'documents/*') ASC, updated_at DESC LIMIT 64
      `).all(ownerDocGlob) as Array<{ slug: string; title: string; compiled_truth: string }>
      const unseen = candidateRows
        .filter(r => !pageAccMap.has(String(r.slug)))
        .map(r => ({
          brain,
          slug: String(r.slug),
          title: String(r.title),
          sectionContent: String(r.compiled_truth ?? ''),
          baseScore: 0.5,
        }))
      if (unseen.length > 0 && typeof nlEmbeddingReranker.rerank === 'function') {
        const scores = await nlEmbeddingReranker.rerank(query, unseen, { timeoutMs: 2_500 })
        const entries: Array<[string, number]> = scores instanceof Map ? [...scores.entries()] : Object.entries(scores)
        const rankedNl = entries
          .filter(([, sc]) => sc >= 0.44)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3)
        const nlDiscovered: PageCandidateAcc[] = []
        rankedNl.forEach(([key, sc], idx) => {
          const slug = key.startsWith(`${brain}:`) ? key.slice(brain.length + 1) : key
          const acc = ensurePageAcc(slug)
          if (!acc) return
          acc.rrfScore += (WRRF_WEIGHTS.cjk_fts * Math.min(1, sc * 2.1)) / (WRRF_K + idx + 1)
          acc.stages.add('nl_rerank')
          if (!pprExpandedSeeds.has(acc.slug)) nlDiscovered.push(acc)
        })
        if (nlDiscovered.length > 0) {
          extraPprMs += csrSlot.syncAndRun({
            owner, coreDb, adapterDb, pageEpoch: pageCache.getMutationEpoch(brain),
            seeds: nlDiscovered.slice(0, 4), matchedPeople, claimHits, pprExpandedSeeds, ensurePageAcc,
          })
        }
      }
    } catch {
      // Non-fatal NLEmbedding candidate recall fallback
    }
  }

  await applyWeKnoraSidecarLane({
    weknora,
    brain,
    query,
    maxSensitivity,
    allowedTags,
    nowMs,
    pageAccMap,
  })
  return extraPprMs
}

export function scoreAndFinalizeRetrievedSections(params: {
  allPageAccumulators: readonly PageCandidateAcc[]
  owner: string
  nowMs: number
  limit: number
  isExternal: boolean
  workspaceRoot?: string
  attribution: MemoryAttributionLedger
  anchors: AnchorIndex
  anchorHits: RetrievedAnchorHit[]
}): RetrievedSectionHit[] {
  const { allPageAccumulators, owner, nowMs, limit, isExternal, workspaceRoot, attribution, anchors, anchorHits } = params
  const reliabilities = attribution.getReliabilities(owner, 'page', allPageAccumulators.map(acc => `${acc.brain}:${acc.slug}`))
  const sections = allPageAccumulators
    .map((acc) => {
      const tWeight = trustWeight(acc.trustTag)
      const dFactor = gentlePageDecayFactor(acc.updatedAt, nowMs)
      const relMult = reliabilities.get(`${acc.brain}:${acc.slug}`)?.multiplier ?? 1
      const finalScore = Number((acc.rrfScore * pageBoost(acc) * relMult * tWeight * dFactor).toFixed(6))
      return {
        brain: acc.brain,
        slug: acc.slug,
        title: acc.title,
        sectionTitle: acc.sectionTitle,
        sectionContent: acc.sectionContent,
        sourceRef: acc.sourceRef,
        trustTag: acc.trustTag,
        sensitivity: acc.sensitivity,
        updatedAt: acc.updatedAt,
        updatedAtIso: formatRelativeDateFrame(acc.updatedAt || nowMs, nowMs),
        score: finalScore,
        stages: [...acc.stages],
        wikilinks: acc.wikilinks,
      }
    })
    .sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt || a.slug.localeCompare(b.slug))
    .slice(0, limit)

  if (workspaceRoot && sections.length > 0) {
    const seenAnchorIds = new Set(anchorHits.map(a => a.anchor.anchorId))
    for (const sec of sections.slice(0, 5)) {
      for (const legacyAnc of anchors.listByPage(owner, sec.brain, sec.slug)) {
        if (seenAnchorIds.has(legacyAnc.anchorId)) continue
        const v2Anc = anchors.getV2Anchor(owner, legacyAnc.anchorId)
        if (!v2Anc || (isExternal && v2Anc.brain === 'private')) continue
        const verification = anchors.verifyFastCached(owner, v2Anc.anchorId, { workspaceRoot }) ?? undefined
        seenAnchorIds.add(v2Anc.anchorId)
        anchorHits.push({ anchor: verification?.v2Anchor ?? v2Anc, ...(verification ? { verification } : {}), score: 0.5 })
      }
    }
    anchorHits.sort((a, b) => b.score - a.score)
  }
  return sections
}
