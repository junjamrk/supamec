import { MemoryDirectory } from './directory.ts'
import type { Claim } from '../select.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { ChatModelPort } from '../../model/aiu-gateway.ts'
import { estimateTokens } from '../../model/tokens.ts'
import type { Store } from '../../storage/store.ts'
import type { MemoryOrigin, MemorySection, OwnerMemoryRecord, ReviewLearningRecord } from '../../storage/owner-memory.ts'
import { AnchorIndex } from '../anchors.ts'
import { segmentForCjkFts } from '../cjk-fts.ts'
import { ClaimsStore } from '../claims-store.ts'
import { learnStyleFromCorrection } from '../curator/style-learner.ts'
import { DualBrainKB, type BrainCallerKind } from '../dual-brain.ts'
import type { MemFS } from '../memfs.ts'
import { PageIndex } from './page-index.ts'
import { PeopleIndex, type IndexedPersonEntry } from '../people-index.ts'
import { allowedBrainsForCaller, type BrainKind, type SensitivityLevel } from '../trust.ts'
import type { WeKnoraSidecarPlugin } from '../weknora-plugin.ts'
import { MemoryAttributionLedger } from './attribution.ts'
import { collectAnchorHits, listCompatMemoryImpl, migrateOwnerMemoryOnStartupImpl, retrieveClaimsAndConflicts, undoCompatMemoryImpl, writeCompatMemoryImpl, type CompatDeps } from './conflicts.ts'
import { BrainCsrGraphSlot } from './csr-brain-slot.ts'
import { runBrainFastRetrievalLanes, runBrainSlowExpansionAndSidecar, scoreAndFinalizeRetrievedSections, tryRunBrainFastRetrievalLanesSync } from './router-lanes.ts'
import { applyNlEmbeddingRerank, buildAssembledPromptFromRetrieval, expandQueryLocally, expandQueryWithPersistentCache, sourcesInspect } from './signals.ts'
import { buildBilingualSparseSketch, createMacOsNlEmbeddingReranker, projectSketchTo256, type ParsedPageCache } from './sketch-and-cache.ts'
import type {
  AssembledPromptContext, AssemblePromptContextInput, CsrPprBrainStats, MemoryConflictGroup, MemoryRouterOptions,
  NLEmbeddingReranker, PageCandidateAcc, RetrieveMemoryInput, RetrieveMemoryResult, RetrievedAnchorHit,
  RetrievedClaimHit, RetrievedSectionHit, SlotBudgetBreakdown, SourcesInspectResult,
} from './types.ts'

export {
  estimateTokens, type AssembledPromptContext, type AssemblePromptContextInput, type CsrPprBrainStats,
  type MemoryConflictGroup, type MemoryRouterOptions, type NLEmbeddingReranker, type RetrievedAnchorHit,
  type RetrievedClaimHit, type RetrievedSectionHit, type RetrieveMemoryInput, type RetrieveMemoryResult,
  type SlotBudgetBreakdown,
}

export type MemoryAbstentionReason = 'none' | 'no_verified_evidence' | 'revoked_or_superseded' | 'unresolved_conflict'
export interface MemoryAbstentionTelemetry { readonly abstain: boolean; readonly reason: MemoryAbstentionReason; readonly hint?: string }
export type CachedRetrieveOutcome = RetrieveMemoryResult & { gear4Triggered?: boolean; abstention: MemoryAbstentionTelemetry }

const DEFAULT_CONFIDENCE_THRESHOLD = 0.015
const ROUTER_CACHE_MAX_ENTRIES = 128
const ROUTER_CACHE_TTL_MS = 5_000

export class MemoryRouter {
  readonly directory: MemoryDirectory
  readonly store: Store
  readonly db: DatabaseSync
  readonly dualBrain: DualBrainKB
  readonly memfs: MemFS
  readonly claims: ClaimsStore
  readonly anchors: AnchorIndex
  readonly people: PeopleIndex
  readonly attribution: MemoryAttributionLedger
  readonly pageCache: ParsedPageCache
  readonly weknora?: WeKnoraSidecarPlugin
  private readonly triageModel?: ChatModelPort
  private readonly nlEmbeddingReranker: NLEmbeddingReranker
  private readonly confidenceThreshold: number
  private readonly queryExpansionCache = new Map<string, { terms: string[]; expiresAt: number }>()
  private readonly queryCache = new Map<string, { value: CachedRetrieveOutcome; expiresAt: number }>()
  private readonly queryInFlight = new Map<string, Promise<CachedRetrieveOutcome>>()
  private readonly verifiedFtsDbs = new WeakSet<DatabaseSync>()
  private cacheRevision = 0
  private cacheHits = 0
  private cacheMisses = 0
  private readonly csrGraphs: Record<BrainKind, BrainCsrGraphSlot>
  private readonly nowMs: () => number
  private initialized = false

  constructor(options: MemoryRouterOptions) {
    this.store = options.store
    this.db = options.store.rawDb
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.dualBrain = options.dualBrain ?? new DualBrainKB({
      ...options.dualBrainOptions,
      store: options.store,
      nowMs: this.nowMs,
    })
    this.memfs = this.dualBrain.memfs
    this.pageCache = this.dualBrain.pageCache
    this.attribution = new MemoryAttributionLedger(this.db, this.nowMs)
    this.csrGraphs = {
      work: new BrainCsrGraphSlot('work'),
      private: new BrainCsrGraphSlot('private'),
    }
    const rawClaims = new ClaimsStore(this.db, this.nowMs, {
      onLearningSignal: (sig) => {
        if (sig.kind !== 'draft_edited' && sig.kind !== 'verbal_correction') return
        const payload = (sig.payload && typeof sig.payload === 'object' ? sig.payload : {}) as Record<string, unknown>
        learnStyleFromCorrection({
          owner: sig.owner,
          kind: sig.kind,
          scopeKey: sig.scopeKey,
          originalText: typeof payload.originalText === 'string' ? payload.originalText : (typeof payload.originalBody === 'string' ? payload.originalBody : null),
          editedText: typeof payload.editedText === 'string' ? payload.editedText : (typeof payload.editedBody === 'string' ? payload.editedBody : null),
          correctionText: typeof payload.message === 'string' ? payload.message : null,
          memfs: this.memfs,
          attributionLedger: this.attribution,
          nowMs: Date.parse(sig.createdAt) || this.nowMs(),
        })
      },
    })
    const origReconcile = rawClaims.reconcileClaim.bind(rawClaims)
    const origRetract = rawClaims.retractClaim.bind(rawClaims)
    const origResolveContested = rawClaims.resolveContested.bind(rawClaims)
    rawClaims.reconcileClaim = (inp) => { const res = origReconcile(inp); this.markGraphDirty(inp.brain); return res }
    rawClaims.retractClaim = (o, cid, opts) => { const res = origRetract(o, cid, opts); this.markGraphDirty(); return res }
    rawClaims.resolveContested = (o, wid, opts) => { const res = origResolveContested(o, wid, opts); this.markGraphDirty(); return res }
    this.claims = rawClaims
    this.anchors = new AnchorIndex({ store: options.store, db: this.db, nowMs: this.nowMs })
    this.people = new PeopleIndex({ store: options.store, db: this.db, dualBrain: this.dualBrain, nowMs: this.nowMs })
    const dual = this.dualBrain
    this.directory = new MemoryDirectory({
      init: () => dual.init(), flushBrainWrites: b => dual.flushBrainWrites(b), adapterFor: b => dual.adapterFor(b),
      pageIndexFor: b => dual.pageIndexFor(b), readPage: (b, slug, caller) => dual.readPage(b, slug, caller),
      getSessionCommits: (owner, opts) => dual.getSessionCommits(owner, opts), anchors: this.anchors, people: this.people,
    })
    this.weknora = options.weknora
    this.triageModel = options.triageModel
    this.nlEmbeddingReranker = options.nlEmbeddingReranker
      ?? createMacOsNlEmbeddingReranker({ enabled: options.enableMacOsNlEmbedding === true })
    this.confidenceThreshold = options.minConfidence ?? options.confidenceThreshold ?? DEFAULT_CONFIDENCE_THRESHOLD
    const origWritePage = dual.writePage.bind(dual)
    dual.writePage = async (inp) => { const res = await origWritePage(inp); this.invalidateCache(); return res }
    const origDeletePage = dual.deletePage.bind(dual)
    dual.deletePage = async (b, s, m) => { const res = await origDeletePage(b, s, m); this.invalidateCache(); return res }
    const origReindexBrain = dual.reindexBrain.bind(dual)
    dual.reindexBrain = async (b) => { const res = await origReindexBrain(b); this.invalidateCache(); return res }
    const origWriteAndCommit = this.memfs.writeAndCommit.bind(this.memfs)
    this.memfs.writeAndCommit = (inp) => { const res = origWriteAndCommit(inp); this.invalidateCache(); return res }
  }

  invalidateCache(): void {
    this.cacheRevision += 1
    this.queryCache.clear()
    this.queryInFlight.clear()
  }

  getCacheStats(): { hits: number; misses: number; size: number; maxEntries: number; ttlMs: number; revision: number } {
    return { hits: this.cacheHits, misses: this.cacheMisses, size: this.queryCache.size, maxEntries: ROUTER_CACHE_MAX_ENTRIES, ttlMs: ROUTER_CACHE_TTL_MS, revision: this.cacheRevision }
  }

  private dbTotalChanges(targetDb: DatabaseSync | undefined): number {
    if (!targetDb) return 0
    try { return Number((targetDb.prepare('SELECT total_changes() AS c').get() as { c?: number } | undefined)?.c ?? 0) } catch { return 0 }
  }

  private adapterDbFor(brain: BrainKind): DatabaseSync | undefined {
    const adapter = this.dualBrain.adapterFor(brain) as object
    if ('getDatabase' in adapter && typeof (adapter as { getDatabase?: unknown }).getDatabase === 'function') {
      try { return (adapter as { getDatabase: () => DatabaseSync }).getDatabase() } catch { return undefined }
    }
    return undefined
  }

  private kbRevisionMarker(): string {
    const version = this.db?.prepare('PRAGMA data_version').get()?.data_version
    return `${this.cacheRevision}:${version}:${this.dbTotalChanges(this.db)}:${this.dbTotalChanges(this.adapterDbFor('work'))}:${this.dbTotalChanges(this.adapterDbFor('private'))}`
  }

  private cloneRetrieveOutcome(res: CachedRetrieveOutcome): CachedRetrieveOutcome {
    return {
      ...res, brainsQueried: [...res.brainsQueried], matchedPeople: [...res.matchedPeople],
      sections: [...res.sections], claims: [...res.claims], anchors: [...res.anchors], conflicts: [...res.conflicts],
      ...(res.expandedQueries ? { expandedQueries: [...res.expandedQueries] } : {}), abstention: { ...res.abstention },
    }
  }

  private isCachedClaimsTemporalValid(res: CachedRetrieveOutcome, validAtIso?: string): boolean {
    if (!validAtIso) return true
    for (const hit of res.claims) {
      const c = hit.claim
      if (c.tValidFrom > validAtIso) return false
      if (c.tValidTo !== null && c.tValidTo <= validAtIso) return false
    }
    return true
  }

  private computeAbstentionTelemetry(params: {
    owner: string
    query: string
    queryTokens: readonly string[]
    candidateSubjects: ReadonlySet<string>
    brainsQueried: readonly BrainKind[]
    maxSensitivity: SensitivityLevel
    isExternal: boolean
    validAtIso?: string
    sections: readonly RetrievedSectionHit[]
    claims: readonly RetrievedClaimHit[]
    anchors: readonly RetrievedAnchorHit[]
    conflicts: readonly MemoryConflictGroup[]
  }): MemoryAbstentionTelemetry {
    const conflictedIds = new Set<string>()
    for (const group of params.conflicts) {
      for (const hit of group.claims) conflictedIds.add(hit.claim.claimId)
    }
    const verifiedClaims = params.claims.filter(
      h => h.claim.status === 'active' && !conflictedIds.has(h.claim.claimId),
    )
    const verifiedAnchors = params.anchors.filter((a) => {
      const st = a.verification?.status ?? a.anchor.verifyStatus
      return st === 'verified' || st === 'healed'
    })
    const hasVerifiedEvidence =
      params.sections.length > 0 || verifiedClaims.length > 0 || verifiedAnchors.length > 0

    if (params.conflicts.length > 0 && verifiedClaims.length === 0) {
      return {
        abstain: true,
        reason: 'unresolved_conflict',
        hint: 'Unresolved conflicting claims exist for this query; surface competing claims rather than asserting a single value.',
      }
    }
    if (hasVerifiedEvidence) {
      return { abstain: false, reason: 'none' }
    }

    const inactiveInHits = params.claims.some(
      h => h.claim.status === 'retracted' || h.claim.status === 'superseded' || h.claim.status === 'expired',
    )
    if (inactiveInHits) {
      return {
        abstain: true,
        reason: 'revoked_or_superseded',
        hint: 'Matching claims were retracted, superseded, or expired; abstain from asserting outdated facts.',
      }
    }

    const qClean = params.query.trim().toLowerCase()
    if (qClean.length > 0) {
      const historical = this.claims.queryClaims({
        owner: params.owner,
        brains: [...params.brainsQueried],
        subjectIds: [...params.candidateSubjects],
        keywords: [...params.queryTokens],
        status: 'all',
        maxSensitivity: params.maxSensitivity,
        isExternalCaller: params.isExternal,
        limit: 24,
      })
      const matchedRevokedOrExpired = historical.some((c) => {
        const isRevoked =
          c.status === 'retracted'
          || c.status === 'superseded'
          || c.status === 'expired'
          || Boolean(params.validAtIso && c.tValidTo !== null && c.tValidTo <= params.validAtIso)
        if (!isRevoked) return false
        if (params.candidateSubjects.has(c.subjectId)) return true
        const hay = `${c.subjectId} ${c.predicate} ${c.qualifier} ${typeof c.value === 'string' ? c.value : c.valueJson}`.toLowerCase()
        return hay.includes(qClean) || params.queryTokens.some(t => hay.includes(t.toLowerCase()))
      })
      if (matchedRevokedOrExpired) {
        return {
          abstain: true,
          reason: 'revoked_or_superseded',
          hint: 'Matching claims were retracted, superseded, or expired; abstain from asserting outdated facts.',
        }
      }
    }

    return {
      abstain: true,
      reason: 'no_verified_evidence',
      hint: 'No verified knowledge pages, active claims, or code anchors matched this query.',
    }
  }

  markGraphDirty(brain?: BrainKind): void {
    this.invalidateCache()
    if (brain) {
      this.csrGraphs[brain].markDirty()
      return
    }
    this.csrGraphs.work.markDirty()
    this.csrGraphs.private.markDirty()
  }

  getCsrPprStats(brain?: BrainKind): CsrPprBrainStats[] {
    const targets: BrainKind[] = brain ? [brain] : ['work', 'private']
    return targets.map((b) => {
      const s = this.csrGraphs[b]
      return { brain: b, rebuilds: s.rebuilds, queries: s.queries, lastPprMs: s.lastPprMs, lastRebuildMs: s.lastRebuildMs }
    })
  }

  pageIndexFor(brain: BrainKind): PageIndex {
    return this.dualBrain.pageIndexFor(brain)
  }

  sourcesInspect(dirPath: string): SourcesInspectResult {
    return sourcesInspect(dirPath)
  }

  async init(owner = 'owner'): Promise<void> {
    if (this.initialized) return
    await this.dualBrain.init()
    this.migrateOwnerMemoryOnStartup(owner)
    this.initialized = true
  }

  private compatDeps(): CompatDeps {
    return {
      store: this.store,
      db: this.db,
      dualBrain: this.dualBrain,
      memfs: this.memfs,
      claims: this.claims,
      nowMs: this.nowMs,
    }
  }

  migrateOwnerMemoryOnStartup(owner?: string): { migratedCore: number; migratedClaims: number; alreadyMigrated: boolean } {
    return migrateOwnerMemoryOnStartupImpl(this.compatDeps(), owner)
  }

  async searchResearchSources(query: string, limit: number) {
    const scope = { caller: 'external', maxSensitivity: 'normal' } as const
    const { hits } = await this.directory.search({ query, limit, ...scope, brains: ['work'], includeGraphExpansion: true })
    const sections = new Map(this.directory.navigate('work', query, scope, { limit }).map(({ hit }) => [hit.slug, hit]))
    return hits.flatMap(hit => {
      if (hit.brain !== 'work' || !this.directory.readPage('work', hit.slug, scope)) return []
      const section = sections.get(hit.slug)
      return [{ slug: hit.slug, title: hit.title, sourceRef: hit.sourceRef, trustTag: hit.trustTag,
        excerpt: hit.excerpt || hit.compiledTruth.slice(0, 240), score: hit.score, wikilinks: hit.wikilinks,
        ...(section ? { sectionTitle: section.sectionTitle, startLine: section.startLine, endLine: section.endLine } : {}) }]
    })
  }

  readProjectRevision(owner: string, id: string, at: number, revision: number | undefined, canRead: (claim: Claim) => boolean) {
    const project = this.claims.projectClaims
    const visible = (claim: Claim | null): claim is Claim => Boolean(claim && claim.owner === owner && claim.readers.includes(owner) && canRead(claim))
    const head = project.revision(owner, id, at)
    if (!visible(head)) return null
    const record = revision === undefined ? head : project.revision(owner, id, at, revision)
    if (!visible(record)) return null
    const previous = record.supersedes === null ? null : project.revision(owner, id, at, record.supersedes)
    return { head, record, previousRevision: visible(previous) ? previous.revision : null,
      edition: project.documentEdition(record.id, record.revision) }
  }

  listCompatMemory(
    owner: string,
    opts: { section?: MemorySection; project?: string; includeReverted?: boolean; maxSensitivity?: SensitivityLevel; caller?: BrainCallerKind } = {},
  ): Array<OwnerMemoryRecord & { brain?: BrainKind; sensitivity?: SensitivityLevel }> {
    return listCompatMemoryImpl(this.compatDeps(), owner, opts)
  }

  writeCompatMemory(input: {
    owner: string
    section: MemorySection
    project?: string
    key: string
    value: string
    reason?: string
    sourceRef?: string
    origin: MemoryOrigin
    at: number
  }): { applied: true; record: OwnerMemoryRecord & { brain?: BrainKind; sensitivity?: SensitivityLevel } } | { applied: false; proposal: ReviewLearningRecord } {
    const res = writeCompatMemoryImpl(this.compatDeps(), input)
    if (res.applied) this.markGraphDirty()
    return res
  }

  undoCompatMemory(owner: string, id: string, at: number): OwnerMemoryRecord | null {
    const res = undoCompatMemoryImpl(this.compatDeps(), owner, id, at)
    if (res) this.markGraphDirty()
    return res
  }

  private async expandQueryWithTriageModel(query: string, modelPort: ChatModelPort & { firstParty?: boolean }, maxSensitivity: SensitivityLevel): Promise<string[]> {
    return expandQueryWithPersistentCache({
      db: this.db,
      cache: this.queryExpansionCache,
      query,
      modelPort,
      maxSensitivity,
      nowMs: this.nowMs,
    })
  }

  private putQueryCache(cacheKey: string, computed: CachedRetrieveOutcome): void {
    const storeNow = this.nowMs()
    if (this.queryCache.size >= ROUTER_CACHE_MAX_ENTRIES) {
      for (const [k, v] of this.queryCache.entries()) {
        if (v.expiresAt <= storeNow) this.queryCache.delete(k)
      }
    }
    while (this.queryCache.size >= ROUTER_CACHE_MAX_ENTRIES) {
      const oldestKey = this.queryCache.keys().next().value
      if (oldestKey === undefined) break
      this.queryCache.delete(oldestKey)
    }
    this.queryCache.set(cacheKey, {
      value: this.cloneRetrieveOutcome(computed),
      expiresAt: storeNow + ROUTER_CACHE_TTL_MS,
    })
  }

  async retrieve(input: RetrieveMemoryInput): Promise<CachedRetrieveOutcome> {
    if (!this.initialized) await this.init(input.owner)
    if (this.dualBrain.hasPendingBrainWrites()) await this.dualBrain.flushBrainWrites()
    const isFastPath = input.disableQueryExpansion === true || input.fastPath === true || input.mode === 'fast'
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
    const allowedTags = input.includeTrustTags ? new Set(input.includeTrustTags) : null
    const nowMs = this.nowMs()
    const query = input.query.trim()

    if (!query) {
      return {
        query: '', caller, maxSensitivity, brainsQueried, matchedPeople: [], sections: [], claims: [], anchors: [], conflicts: [], pprTimingMs: 0,
        abstention: { abstain: true, reason: 'no_verified_evidence', hint: 'Empty query returned zero verified results.' },
      }
    }

    const confThreshold = input.minConfidence ?? input.confidenceThreshold ?? this.confidenceThreshold
    const validAtMs = input.validAtIso ? Date.parse(input.validAtIso) : NaN
    const isPointInTime = Boolean(input.asOfIso) || (Number.isFinite(validAtMs) && Math.abs(validAtMs - nowMs) > ROUTER_CACHE_TTL_MS)
    const scopePart = [
      caller, maxSensitivity, brainsQueried.join(','), JSON.stringify(input.accountId ?? null),
      (input.appliesTo ?? []).map(s => s.trim().toLowerCase()).sort().join(','),
      allowedTags ? [...allowedTags].sort().join(',') : '*', input.claimStatus ?? 'open', String(limit),
      input.asOfIso ?? '', isPointInTime ? (input.validAtIso ?? '') : '@live',
      input.triageModel ? 'custom_triage' : 'default_triage',
    ].join('|')
    const modePart = `${input.mode ?? 'default'}:${isFastPath ? '1' : '0'}:${confThreshold}`
    const useCache = !input.workspaceRoot
    const cacheKey = useCache ? `${input.owner}\0${query}\0${modePart}\0${scopePart}\0${this.kbRevisionMarker()}` : ''

    if (useCache) {
      const cached = this.queryCache.get(cacheKey)
      if (cached && cached.expiresAt > nowMs && this.isCachedClaimsTemporalValid(cached.value, input.validAtIso)) {
        this.queryCache.delete(cacheKey)
        this.queryCache.set(cacheKey, cached)
        this.cacheHits += 1
        return this.cloneRetrieveOutcome(cached.value)
      }
      if (cached) this.queryCache.delete(cacheKey)
      const inflight = this.queryInFlight.get(cacheKey)
      if (inflight) { this.cacheHits += 1; return this.cloneRetrieveOutcome(await inflight) }
      this.cacheMisses += 1
    }

    const execParams = {
      input, query, caller, isExternal, maxSensitivity, brainsQueried, limit, allowedTags, isFastPath, confThreshold, nowMs,
    }
    if (isFastPath && !this.weknora) {
      const syncComputed = this.tryExecuteFastRetrieveSync(execParams)
      if (syncComputed !== null) {
        if (useCache) this.putQueryCache(cacheKey, syncComputed)
        return syncComputed
      }
    }

    const computePromise = this.executeUncachedRetrieve(execParams)

    if (!useCache) return computePromise

    this.queryInFlight.set(cacheKey, computePromise)
    try {
      const computed = await computePromise
      this.putQueryCache(cacheKey, computed)
      return computed
    } finally {
      this.queryInFlight.delete(cacheKey)
    }
  }

  private prepareUncachedRetrieve(params: {
    input: RetrieveMemoryInput; query: string; isExternal: boolean; maxSensitivity: SensitivityLevel
    brainsQueried: BrainKind[]; allowedTags: Set<import('../trust.ts').TrustTag> | null; isFastPath: boolean
  }) {
    const { input, query, isExternal, maxSensitivity, brainsQueried, allowedTags, isFastPath } = params
    const queryTokens = [...new Set(
      segmentForCjkFts(query, { forQuery: true }).split(/\s+/u).filter(t => t.length >= 2 || /[\u3400-\u9fff]/u.test(t)),
    )]
    const matchedPeople = !isExternal && brainsQueried.includes('work')
      ? this.people.scanQuery(input.owner, query, input.accountId) : []
    const candidateSubjects = new Set<string>()
    for (const p of matchedPeople) {
      candidateSubjects.add(p.openId); candidateSubjects.add(p.personId); candidateSubjects.add(p.canonicalName)
    }
    const { claimHits, conflicts } = retrieveClaimsAndConflicts({
      claimsStore: this.claims, db: this.db,
      getClaimReliabilities: (owner, ids) => this.attribution.getReliabilities(owner, 'claim', ids),
      owner: input.owner, query, queryTokens, brainsQueried, candidateSubjects,
      claimStatus: input.claimStatus ?? 'open', maxSensitivity, isExternal, allowedTags,
      asOfIso: input.asOfIso, validAtIso: input.validAtIso,
    })
    const anchorHits: RetrievedAnchorHit[] = collectAnchorHits({
      anchors: this.anchors, owner: input.owner, query, queryTokens, brainsQueried, isExternal, workspaceRoot: input.workspaceRoot,
    })
    const appliesToScopeSet = input.appliesTo && input.appliesTo.length > 0
      ? new Set(input.appliesTo.map(s => s.trim().toLowerCase()).filter(Boolean))
      : null
    const querySketch = buildBilingualSparseSketch(query)
    const queryProjection256 = projectSketchTo256(querySketch)
    return { queryTokens, matchedPeople, candidateSubjects, claimHits, conflicts, anchorHits, appliesToScopeSet, querySketch, queryProjection256 }
  }

  private finalizeRetrieveOutcome(
    params: {
      input: RetrieveMemoryInput; query: string; caller: BrainCallerKind; isExternal: boolean
      maxSensitivity: SensitivityLevel; brainsQueried: BrainKind[]; limit: number; nowMs: number
    },
    prep: ReturnType<MemoryRouter['prepareUncachedRetrieve']>,
    allPageAccumulators: readonly PageCandidateAcc[],
    totalPprMs: number,
    gear4Triggered: boolean,
    expandedTerms: readonly string[],
  ): CachedRetrieveOutcome {
    const { input, query, caller, isExternal, maxSensitivity, brainsQueried, limit, nowMs } = params
    const sections = scoreAndFinalizeRetrievedSections({
      allPageAccumulators, owner: input.owner, nowMs, limit, isExternal, workspaceRoot: input.workspaceRoot,
      attribution: this.attribution, anchors: this.anchors, anchorHits: prep.anchorHits,
    })
    const slicedClaims = prep.claimHits.slice(0, limit)
    const slicedAnchors = prep.anchorHits.slice(0, limit)
    const abstention = this.computeAbstentionTelemetry({
      owner: input.owner, query, queryTokens: prep.queryTokens, candidateSubjects: prep.candidateSubjects,
      brainsQueried, maxSensitivity, isExternal, validAtIso: input.validAtIso,
      sections, claims: slicedClaims, anchors: slicedAnchors, conflicts: prep.conflicts,
    })
    return {
      query, caller, maxSensitivity, brainsQueried, matchedPeople: prep.matchedPeople, sections,
      claims: slicedClaims, anchors: slicedAnchors, conflicts: prep.conflicts, gear4Triggered,
      pprTimingMs: Number(totalPprMs.toFixed(3)),
      ...(expandedTerms.length > 0 ? { expandedQueries: [...expandedTerms] } : {}), abstention,
    }
  }

  private tryExecuteFastRetrieveSync(params: {
    input: RetrieveMemoryInput; query: string; caller: BrainCallerKind; isExternal: boolean
    maxSensitivity: SensitivityLevel; brainsQueried: BrainKind[]; limit: number
    allowedTags: Set<import('../trust.ts').TrustTag> | null; isFastPath: boolean; confThreshold: number; nowMs: number
  }): CachedRetrieveOutcome | null {
    const { input, query, isExternal, maxSensitivity, brainsQueried, limit, allowedTags } = params
    const prep = this.prepareUncachedRetrieve(params)
    const allPageAccumulators: PageCandidateAcc[] = []
    let totalPprMs = 0
    for (const brain of brainsQueried) {
      const st = tryRunBrainFastRetrievalLanesSync({
        brain, owner: input.owner, query, queryTokens: prep.queryTokens,
        querySketch: prep.querySketch, queryProjection256: prep.queryProjection256,
        isFastPath: true, isExternal, maxSensitivity, allowedTags, includeTrustTags: input.includeTrustTags,
        appliesTo: input.appliesTo, appliesToScopeSet: prep.appliesToScopeSet, limit,
        store: this.store, coreDb: this.db, dualBrain: this.dualBrain, pageCache: this.pageCache,
        pageIndexFor: b => this.pageIndexFor(b), csrSlot: this.csrGraphs[brain],
        matchedPeople: prep.matchedPeople, claimHits: prep.claimHits, anchorHits: prep.anchorHits,
        verifiedFtsDbs: this.verifiedFtsDbs,
      })
      if (st === null) return null
      totalPprMs += st.pprMs
      for (const acc of st.pageAccMap.values()) allPageAccumulators.push(acc)
    }
    return this.finalizeRetrieveOutcome(params, prep, allPageAccumulators, totalPprMs, false, [])
  }

  private async executeUncachedRetrieve(params: {
    input: RetrieveMemoryInput
    query: string
    caller: BrainCallerKind
    isExternal: boolean
    maxSensitivity: SensitivityLevel
    brainsQueried: BrainKind[]
    limit: number
    allowedTags: Set<import('../trust.ts').TrustTag> | null
    isFastPath: boolean
    confThreshold: number
    nowMs: number
  }): Promise<CachedRetrieveOutcome> {
    const { input, query, isExternal, maxSensitivity, brainsQueried, limit, allowedTags, isFastPath, confThreshold, nowMs } = params
    const prep = this.prepareUncachedRetrieve(params)
    const { queryTokens, matchedPeople, claimHits, anchorHits, appliesToScopeSet, querySketch, queryProjection256 } = prep
    const triageModel = isFastPath ? undefined : (input.triageModel ?? this.triageModel)

    const brainStates = await Promise.all(brainsQueried.map(brain => runBrainFastRetrievalLanes({
      brain, owner: input.owner, query, queryTokens, querySketch, queryProjection256,
      isFastPath, isExternal, maxSensitivity, allowedTags, includeTrustTags: input.includeTrustTags,
      appliesTo: input.appliesTo, appliesToScopeSet, limit, store: this.store, coreDb: this.db,
      dualBrain: this.dualBrain, pageCache: this.pageCache, pageIndexFor: b => this.pageIndexFor(b),
      csrSlot: this.csrGraphs[brain], matchedPeople, claimHits, anchorHits, verifiedFtsDbs: this.verifiedFtsDbs,
    })))

    let totalPprMs = brainStates.reduce((acc, st) => acc + st.pprMs, 0)
    const globalSortedAccs = brainStates
      .flatMap(st => [...st.pageAccMap.values()])
      .sort((a, b) => b.rrfScore - a.rrfScore || b.updatedAt - a.updatedAt || a.slug.localeCompare(b.slug))
    const globalTop1Rrf = globalSortedAccs[0]?.rrfScore ?? 0
    let matchedQueryCoverage = 0
    if (queryTokens.length > 0 && globalSortedAccs.length > 0) {
      const bestText = globalSortedAccs.slice(0, 3).map(a => `${a.title} ${a.sectionContent}`.toLowerCase()).join(' ')
      matchedQueryCoverage = queryTokens.filter(t => bestText.includes(t.toLowerCase())).length / queryTokens.length
    }

    const needsSlowPath = !isFastPath && (
      input.mode === 'deep'
      || globalTop1Rrf < confThreshold
      || matchedQueryCoverage < 0.4
      || (input.appliesTo !== undefined && input.appliesTo.length > 0)
    )

    let gear4Triggered = false
    let expandedTerms: string[] = []
    if (needsSlowPath) {
      gear4Triggered = true
      if (input.mode === 'deep' || globalTop1Rrf < confThreshold || matchedQueryCoverage < 0.4) {
        if (triageModel) expandedTerms = await this.expandQueryWithTriageModel(query, triageModel, maxSensitivity)
        if (expandedTerms.length === 0 && this.nlEmbeddingReranker.isAvailable() && this.nlEmbeddingReranker.expandSynonyms) {
          try {
            expandedTerms = await this.nlEmbeddingReranker.expandSynonyms(query, { maxTerms: 4, timeoutMs: 800 })
          } catch { /* fallback to local bilingual expansion */ }
        }
        if (expandedTerms.length === 0) expandedTerms = expandQueryLocally(query)
      }
    }

    const allPageAccumulators: PageCandidateAcc[] = []
    await Promise.all(brainStates.map(async (state) => {
      const extraMs = await runBrainSlowExpansionAndSidecar({
        state, needsSlowPath, expandedTerms, owner: input.owner, query, isExternal, maxSensitivity,
        allowedTags, includeTrustTags: input.includeTrustTags, appliesTo: input.appliesTo, limit, nowMs,
        coreDb: this.db, dualBrain: this.dualBrain, pageCache: this.pageCache, pageIndexFor: b => this.pageIndexFor(b),
        csrSlot: this.csrGraphs[state.brain], weknora: this.weknora, matchedPeople, claimHits,
      })
      totalPprMs += extraMs
      for (const acc of state.pageAccMap.values()) allPageAccumulators.push(acc)
    }))

    if (!isFastPath) {
      await applyNlEmbeddingRerank({ reranker: this.nlEmbeddingReranker, query, accumulators: allPageAccumulators })
    }

    return this.finalizeRetrieveOutcome(params, prep, allPageAccumulators, totalPprMs, gear4Triggered, expandedTerms)
  }

  async search(input: {
    query: string
    owner?: string
    caller?: BrainCallerKind
    maxSensitivity?: SensitivityLevel
    brains?: readonly BrainKind[]
    limit?: number
  }): Promise<{ brainsQueried: BrainKind[]; hits: RetrievedSectionHit[]; abstention: MemoryAbstentionTelemetry }> {
    const res = await this.retrieve({
      owner: input.owner ?? 'owner',
      query: input.query,
      caller: input.caller,
      maxSensitivity: input.maxSensitivity,
      brains: input.brains,
      limit: input.limit,
    })
    return { brainsQueried: res.brainsQueried, hits: res.sections, abstention: res.abstention }
  }

  async assemblePromptContext(
    inputOrQuery: AssemblePromptContextInput | string,
    budgetTokensArg?: number,
    extraOpts?: Partial<AssemblePromptContextInput>,
  ): Promise<AssembledPromptContext & { appliedRuleIds: string[]; abstention: MemoryAbstentionTelemetry }> {
    const input: AssemblePromptContextInput = typeof inputOrQuery === 'string'
      ? { owner: extraOpts?.owner ?? 'owner', query: inputOrQuery, maxTokens: budgetTokensArg ?? extraOpts?.maxTokens, ...extraOpts }
      : inputOrQuery
    const nowMs = input.nowIso ? Date.parse(input.nowIso) : this.nowMs()
    const nowIso = input.nowIso ?? new Date(nowMs).toISOString()
    const retrieval = await this.retrieve({
      owner: input.owner,
      query: input.query,
      caller: input.caller,
      maxSensitivity: input.maxSensitivity,
      brains: input.brains,
      appliesTo: input.appliesTo,
      includeTrustTags: input.includeTrustTags,
      mode: input.mode,
      fastPath: input.fastPath,
      disableQueryExpansion: input.disableQueryExpansion,
      limit: input.limit,
      workspaceRoot: input.workspaceRoot,
      validAtIso: nowIso,
    })
    const assembled = buildAssembledPromptFromRetrieval({
      deps: { store: this.store, db: this.db, memfs: this.memfs },
      caller: retrieval.caller,
      brainsQueried: retrieval.brainsQueried,
      claims: retrieval.claims,
      sections: retrieval.sections,
      anchors: retrieval.anchors,
      conflicts: retrieval.conflicts,
      nowMs,
      nowIso,
      maxTokens: input.maxTokens,
      sourceLastSyncedAt: input.sourceLastSyncedAt,
      owner: input.owner,
      scopeKey: input.appliesTo?.[0],
    })
    return {
      ...assembled,
      brainsQueried: retrieval.brainsQueried,
      conflicts: retrieval.conflicts,
      retrieval,
      abstention: retrieval.abstention,
    }
  }
}
