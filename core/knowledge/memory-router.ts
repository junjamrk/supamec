import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Obligation } from '../domain.ts'
import type { Store } from '../storage/store.ts'
import type { MemoryOrigin, MemorySection, OwnerMemoryRecord, ReviewLearningRecord } from '../storage/super-agent.ts'
import { AnchorIndex, type KbAnchorV2Record, type VerifyAnchorResult } from './anchors.ts'
import { segmentForCjkFts, splitCodeIdentifier } from './cjk-fts.ts'
import {
  ClaimsStore,
  computeClaimDecayFactor,
  type KbClaimRecord,
} from './claims-store.ts'
import {
  DualBrainKB,
  parseDualZonePage,
  type BrainCallerKind,
  type DualBrainOptions,
} from './dual-brain.ts'
import { MEMFS_LIMITS, MemFS } from './memfs.ts'
import { PageIndex } from './page-index.ts'
import { PeopleIndex, type IndexedPersonEntry } from './people-index.ts'
import {
  allowedBrainsForCaller,
  canAccessBrainSensitivity,
  normalizeSensitivity,
  normalizeTrustTag,
  trustWeight,
  type BrainKind,
  type SensitivityLevel,
  type TrustTag,
} from './trust.ts'
import type { WeKnoraSidecarPlugin } from './weknora-plugin.ts'

export const DEFAULT_PROMPT_BUDGET_TOKENS = 2_400
export const PROMPT_SLOT_RATIOS = {
  core: 0.25,
  claims: 0.25,
  sections: 0.35,
  anchors: 0.15,
} as const

const STALE_SOURCE_THRESHOLD_MS = 24 * 3_600_000

export interface MemoryRouterOptions {
  store: Store
  dualBrain?: DualBrainKB
  dualBrainOptions?: DualBrainOptions
  weknora?: WeKnoraSidecarPlugin
  nowMs?: () => number
}

export interface RetrieveMemoryInput {
  owner: string
  query: string
  caller?: BrainCallerKind
  maxSensitivity?: SensitivityLevel
  brains?: readonly BrainKind[]
  appliesTo?: readonly string[]
  includeTrustTags?: readonly TrustTag[]
  limit?: number
  workspaceRoot?: string
  asOfIso?: string
  validAtIso?: string
}

export interface RetrievedSectionHit {
  brain: BrainKind
  slug: string
  title: string
  sectionTitle: string
  /** Full Markdown section content (never compressed snippet). */
  sectionContent: string
  sourceRef: string
  trustTag: TrustTag
  sensitivity: SensitivityLevel
  updatedAt: number
  updatedAtIso: string
  score: number
  stages: Array<'entity_anchor' | 'page_index' | 'cjk_fts' | 'wikilink_1hop' | 'weknora'>
  wikilinks: string[]
}

export interface RetrievedClaimHit {
  claim: KbClaimRecord
  score: number
}

export interface RetrievedAnchorHit {
  anchor: KbAnchorV2Record
  verification?: VerifyAnchorResult
  score: number
}

export interface RetrieveMemoryResult {
  query: string
  caller: BrainCallerKind
  maxSensitivity: SensitivityLevel
  brainsQueried: BrainKind[]
  matchedPeople: IndexedPersonEntry[]
  sections: RetrievedSectionHit[]
  claims: RetrievedClaimHit[]
  anchors: RetrievedAnchorHit[]
}

export interface AssemblePromptContextInput {
  owner: string
  query: string
  caller?: BrainCallerKind
  maxSensitivity?: SensitivityLevel
  brains?: readonly BrainKind[]
  appliesTo?: readonly string[]
  includeTrustTags?: readonly TrustTag[]
  maxTokens?: number
  workspaceRoot?: string
  nowIso?: string
  sourceLastSyncedAt?: Record<string, string | number>
}

export interface SlotBudgetBreakdown {
  totalBudgetTokens: number
  allocated: { core: number, claims: number, sections: number, anchors: number }
  used: { core: number, claims: number, sections: number, anchors: number }
  totalUsedTokens: number
}

export interface AssembledPromptContext {
  promptText: string
  dateFrame: string
  brainsQueried: BrainKind[]
  obligations: {
    pendingMe: Obligation[]
    waitingOther: Obligation[]
  }
  warnings: string[]
  budget: SlotBudgetBreakdown
  retrieval: RetrieveMemoryResult
}

/**
 * Estimates tokens cleanly for mixed CJK + English/code text without external tokenizer dependencies.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0
  let cjkChars = 0
  for (const ch of text) {
    if (/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u.test(ch)) cjkChars += 1
  }
  const nonCjk = text.length - cjkChars
  return Math.max(1, Math.ceil(cjkChars / 1.5 + nonCjk / 4))
}

function truncateToTokenBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || !text) return ''
  if (estimateTokens(text) <= maxTokens) return text
  // Binary search character prefix that fits within maxTokens
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (estimateTokens(text.slice(0, mid)) <= maxTokens) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  return text.slice(0, lo).trimEnd()
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function formatMemoryTag(attrs: {
  trust: TrustTag
  brain: BrainKind
  date: string
  ref: string
  body: string
}): string {
  return `<memory trust="${escapeXmlAttr(attrs.trust)}" brain="${escapeXmlAttr(attrs.brain)}" date="${escapeXmlAttr(attrs.date)}" ref="${escapeXmlAttr(attrs.ref)}">\n${attrs.body.trim()}\n</memory>`
}

function gentlePageDecayFactor(updatedAtMs: number, nowMs: number): number {
  if (!updatedAtMs || !Number.isFinite(updatedAtMs)) return 1.0
  const ageDays = Math.max(0, (nowMs - updatedAtMs) / 86_400_000)
  // Gentle decay down to >= 0.5 over ~365 days; ranking-only, never hides pages
  const factor = 1.0 - Math.min(0.5, (ageDays / 365) * 0.5)
  return Math.max(0.5, Number(factor.toFixed(4)))
}

function extractDb(store: Store): DatabaseSync {
  const db = (store as unknown as { db?: DatabaseSync }).db
  if (!db) {
    throw new Error('Store instance does not expose DatabaseSync handle')
  }
  return db
}

/**
 * SuperAgent v3 Unified Embedding-Free Memory Router (Plane B #1 / #2).
 *
 * Unifies:
 * - Dual Physical Git `MemFS` (`private-brain/` L4 & `work-brain/` <=L2)
 * - SQLite Bi-Temporal `ClaimsStore` (`kb_claims`, `learning_signals`, `disclosure_rules`)
 * - `PageIndex` (`MEMORY.md` + `index/*.tree.json`)
 * - `CjkFtsIndex` (`kb_fts` incremental CJK bigram + identifier FTS5)
 * - `AnchorIndex` (`kb_anchors_v2` JIT `body_hash` verification & healing)
 * - `PeopleIndex` (`kb_people_v2` & `kb_person_identities` strict exact resolution)
 * - Optional `WeKnoraSidecarPlugin`
 */
export class MemoryRouter {
  readonly store: Store
  readonly db: DatabaseSync
  readonly dualBrain: DualBrainKB
  readonly memfs: MemFS
  readonly claims: ClaimsStore
  readonly anchors: AnchorIndex
  readonly people: PeopleIndex
  readonly weknora?: WeKnoraSidecarPlugin
  private readonly nowMs: () => number
  private initialized = false

  constructor(options: MemoryRouterOptions) {
    this.store = options.store
    this.db = extractDb(options.store)
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.dualBrain = options.dualBrain ?? new DualBrainKB({
      ...options.dualBrainOptions,
      store: options.store,
      nowMs: this.nowMs,
    })
    this.memfs = this.dualBrain.memfs
    this.claims = new ClaimsStore(this.db, this.nowMs)
    this.anchors = new AnchorIndex({ store: options.store, db: this.db, nowMs: this.nowMs })
    this.people = new PeopleIndex({ store: options.store, db: this.db, dualBrain: this.dualBrain, nowMs: this.nowMs })
    this.weknora = options.weknora
  }

  pageIndexFor(brain: BrainKind): PageIndex {
    return this.dualBrain.pageIndexFor(brain)
  }

  async init(owner = 'owner'): Promise<void> {
    if (this.initialized) return
    await this.dualBrain.init()
    this.migrateOwnerMemoryOnStartup(owner)
    this.initialized = true
  }

  /**
   * Idempotent startup migration of legacy `owner_memory` rows into:
   * - `MemFS` (`private-brain/system/*.md`) for `soul` / `user` persona & rules
   * - `kb_claims` (`ClaimsStore`) for structured `fact` / `memory` entries
   */
  migrateOwnerMemoryOnStartup(owner?: string): { migratedCore: number, migratedClaims: number, alreadyMigrated: boolean } {
    const workDb = (this.dualBrain.workAdapter as unknown as { getDatabase?: () => DatabaseSync }).getDatabase?.()
    const markerRow = workDb?.prepare("SELECT value FROM kb_meta WHERE key = 'owner_memory_migrated_v3'").get() as { value?: string } | undefined
    if (markerRow?.value === '1') {
      return { migratedCore: 0, migratedClaims: 0, alreadyMigrated: true }
    }

    const hasTable = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='owner_memory'").get()
    if (!hasTable) {
      workDb?.prepare("INSERT OR REPLACE INTO kb_meta(key, value) VALUES ('owner_memory_migrated_v3', '1')").run()
      return { migratedCore: 0, migratedClaims: 0, alreadyMigrated: false }
    }

    const rows = (owner
      ? this.db.prepare("SELECT * FROM owner_memory WHERE owner = ? AND status = 'active' ORDER BY updated_at ASC").all(owner)
      : this.db.prepare("SELECT * FROM owner_memory WHERE status = 'active' ORDER BY updated_at ASC").all()) as Array<Record<string, unknown>>

    let migratedCore = 0
    let migratedClaims = 0

    const humanAdditions: string[] = []
    const soulAdditions: string[] = []

    for (const r of rows) {
      const rowOwner = String(r.owner)
      const section = String(r.section) as MemorySection
      const project = String(r.project ?? 'global')
      const key = String(r.key)
      const value = String(r.value)
      const sourceRef = String(r.source_ref ?? 'owner_memory:migrated')
      const updatedAtIso = new Date(Number(r.updated_at || this.nowMs())).toISOString()

      if (section === 'user') {
        humanAdditions.push(`- [${project}] **${key}**: ${value} _(migrated ${updatedAtIso})_`)
        migratedCore += 1
      } else if (section === 'soul') {
        soulAdditions.push(`- [${project}] **${key}**: ${value} _(migrated ${updatedAtIso})_`)
        migratedCore += 1
      } else {
        this.claims.reconcileClaim({
          owner: rowOwner,
          brain: 'work',
          subjectId: project || 'global',
          predicate: section === 'fact' ? 'invariant' : 'decision',
          qualifier: key,
          value,
          effect: 'changes',
          trustTag: 'owner_verified',
          sensitivity: 'normal',
          occurredAt: updatedAtIso,
          recordedAt: updatedAtIso,
          sourceRef,
        })
        migratedClaims += 1
      }
    }

    if (humanAdditions.length > 0) {
      const existing = this.memfs.readFile('private', 'system/human.md') ?? '# Human Profile (Owner)\n'
      if (!existing.includes('## Migrated Owner Memory')) {
        const next = `${existing.trimEnd()}\n\n## Migrated Owner Memory\n${humanAdditions.join('\n')}\n`
        this.memfs.writeAndCommit({
          brain: 'private',
          relPath: 'system/human.md',
          content: next,
          writer: 'owner',
          commitMessage: 'chore(memfs): migrate owner_memory user entries',
        })
      }
    }

    if (soulAdditions.length > 0) {
      const existing = this.memfs.readFile('private', 'system/soul.md') ?? '# Soul (Private Brain)\n'
      if (!existing.includes('## Migrated Owner Memory')) {
        const next = `${existing.trimEnd()}\n\n## Migrated Owner Memory\n${soulAdditions.join('\n')}\n`
        this.memfs.writeAndCommit({
          brain: 'private',
          relPath: 'system/soul.md',
          content: next,
          writer: 'owner',
          commitMessage: 'chore(memfs): migrate owner_memory soul entries',
        })
      }
    }

    workDb?.prepare("INSERT OR REPLACE INTO kb_meta(key, value) VALUES ('owner_memory_migrated_v3', '1')").run()
    return { migratedCore, migratedClaims, alreadyMigrated: false }
  }

  // ---- `/api/memory` Compatibility Shim ----
  listCompatMemory(owner: string, opts: { section?: MemorySection, project?: string, includeReverted?: boolean } = {}): OwnerMemoryRecord[] {
    const out: OwnerMemoryRecord[] = []
    const seenIds = new Set<string>()

    // 1. Claims mapped to OwnerMemoryRecord compat shape
    const claimRows = this.claims.queryActiveClaims({
      owner,
      brains: ['work', 'private'],
      maxSensitivity: 'l4',
      limit: 200,
    })
    for (const c of claimRows) {
      const sec: MemorySection = c.predicate === 'invariant' || c.predicate === 'policy_sla' ? 'fact' : 'memory'
      if (opts.section && opts.section !== sec) continue
      if (opts.project && c.subjectId !== opts.project && c.subjectId !== 'global') continue
      out.push({
        id: c.claimId,
        owner: c.owner,
        section: sec,
        project: c.subjectId,
        key: c.qualifier || c.predicate,
        value: typeof c.value === 'string' ? c.value : c.valueJson,
        revision: 1,
        status: c.status === 'active' ? 'active' : 'reverted',
        sourceRef: c.sourceRef,
        updatedAt: Date.parse(c.tRecordedAt) || 0,
      })
      seenIds.add(c.claimId)
    }

    // 2. Include legacy owner_memory rows if table exists and not already represented
    const hasLegacy = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='owner_memory'").get()
    if (hasLegacy) {
      for (const rec of this.store.superAgent.listMemory(owner, opts)) {
        if (seenIds.has(rec.id)) continue
        out.push(rec)
      }
    }
    return out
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
  }): { applied: true, record: OwnerMemoryRecord } | { applied: false, proposal: ReviewLearningRecord } {
    if (input.origin !== 'owner_local') {
      const res = this.store.superAgent.writeMemory(input)
      this.claims.recordLearningSignal({
        owner: input.owner,
        kind: 'claim_corrected',
        scopeKey: input.project ?? 'global',
        brain: 'work',
        sensitivity: 'normal',
        payload: {
          section: input.section,
          key: input.key,
          value: input.value,
          origin: input.origin,
          sourceRef: input.sourceRef ?? 'im:inferred',
        },
        createdAt: new Date(input.at).toISOString(),
      })
      return res
    }

    const project = (input.project ?? 'global').trim() || 'global'
    const key = input.key.trim()
    const value = input.value.trim()
    const atIso = new Date(input.at).toISOString()

    // Mirror into MemFS system/ or ClaimsStore
    if (input.section === 'user' || input.section === 'soul') {
      const relPath = input.section === 'user' ? 'system/human.md' : 'system/soul.md'
      const cur = this.memfs.readFile('private', relPath) ?? `# ${input.section}\n`
      const line = `- [${project}] **${key}**: ${value}`
      if (!cur.includes(line)) {
        this.memfs.writeAndCommit({
          brain: 'private',
          relPath,
          content: `${cur.trimEnd()}\n${line}\n`,
          writer: 'owner',
          commitMessage: `memfs(compat): update ${relPath} (${key})`,
        })
      }
    } else {
      this.claims.reconcileClaim({
        owner: input.owner,
        brain: 'work',
        subjectId: project,
        predicate: input.section === 'fact' ? 'invariant' : 'decision',
        qualifier: key,
        value,
        effect: 'changes',
        trustTag: 'owner_verified',
        sensitivity: 'normal',
        occurredAt: atIso,
        recordedAt: atIso,
        sourceRef: input.sourceRef ?? 'owner:local',
      })
    }

    return this.store.superAgent.writeMemory(input)
  }

  undoCompatMemory(owner: string, id: string, at: number): OwnerMemoryRecord | null {
    if (id.startsWith('clm_')) {
      const retracted = this.claims.retractClaim(owner, id, { atIso: new Date(at).toISOString() })
      if (!retracted) return null
      return {
        id: retracted.claimId,
        owner: retracted.owner,
        section: 'fact',
        project: retracted.subjectId,
        key: retracted.qualifier || retracted.predicate,
        value: typeof retracted.value === 'string' ? retracted.value : retracted.valueJson,
        revision: 1,
        status: 'reverted',
        sourceRef: retracted.sourceRef,
        updatedAt: at,
      }
    }
    return this.store.superAgent.undoMemory(owner, id, at)
  }

  /**
   * 4-Stage Embedding-Free Retrieval Pipeline:
   * 1. Exact Entity, Anchor & Alias Resolution
   * 2. PageIndex Hierarchical Navigation (`MEMORY.md` + `index/<slug>.tree.json`)
   * 3. CJK Bigram + Code Identifier FTS5 BM25
   * 4. Zero-LLM `[[wikilink]]` 1-hop graph expansion + optional WeKnora sidecar
   *
   * Fused via RRF (`k = 60`) + per-page max-pooling × `trustWeight` × gentle decay (`>= 0.5`).
   * Strictly enforces `private-kb.sqlite` vs `work-kb.sqlite` isolation.
   */
  async retrieve(input: RetrieveMemoryInput): Promise<RetrieveMemoryResult> {
    await this.init(input.owner)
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
        query: '',
        caller,
        maxSensitivity,
        brainsQueried,
        matchedPeople: [],
        sections: [],
        claims: [],
        anchors: [],
      }
    }

    const queryTokens = [...new Set(
      segmentForCjkFts(query, { forQuery: true })
        .split(/\s+/u)
        .filter(t => t.length >= 2 || /[\u3400-\u9fff]/u.test(t)),
    )]

    // ---- Stage 1: Exact Entity, Anchor & Alias Resolution ----
    const matchedPeopleMap = new Map<string, IndexedPersonEntry>()
    for (const m of query.matchAll(/\bou_[a-zA-Z0-9_-]{2,}\b/gu)) {
      const p = this.people.resolveByOpenId(input.owner, m[0]!)
      if (p) matchedPeopleMap.set(p.openId, p)
    }
    for (const tok of queryTokens) {
      if (tok.length >= 2) {
        for (const p of this.people.findByNameOrAlias(input.owner, tok)) {
          matchedPeopleMap.set(p.openId, p)
        }
      }
    }
    const matchedPeople = [...matchedPeopleMap.values()]

    // Alias claims + subject claims matching query tokens or resolved people
    const candidateSubjects = new Set<string>()
    for (const p of matchedPeople) {
      candidateSubjects.add(p.openId)
      candidateSubjects.add(p.personId)
      candidateSubjects.add(p.canonicalName)
    }
    const allActiveClaims = this.claims.queryActiveClaims({
      owner: input.owner,
      brains: brainsQueried,
      maxSensitivity,
      isExternalCaller: isExternal,
      asOfIso: input.asOfIso,
      validAtIso: input.validAtIso,
      limit: 200,
    })

    for (const c of allActiveClaims) {
      if (c.predicate === 'alias_of') {
        const aliasVal = typeof c.value === 'string' ? c.value.toLowerCase() : c.valueJson.toLowerCase()
        if (query.toLowerCase().includes(aliasVal) || queryTokens.some(t => aliasVal.includes(t))) {
          candidateSubjects.add(c.subjectId)
        }
      }
    }

    const claimHits: RetrievedClaimHit[] = []
    for (const c of allActiveClaims) {
      if (allowedTags && !allowedTags.has(c.trustTag)) continue
      const textHay = `${c.subjectId} ${c.predicate} ${c.qualifier} ${typeof c.value === 'string' ? c.value : c.valueJson}`.toLowerCase()
      let matchScore = 0
      if (candidateSubjects.has(c.subjectId)) matchScore += 2.0
      if (textHay.includes(query.toLowerCase())) matchScore += 2.0
      for (const tok of queryTokens) {
        if (textHay.includes(tok.toLowerCase())) matchScore += 0.65
      }
      if (matchScore > 0) {
        claimHits.push({
          claim: c,
          score: Number((matchScore * c.effectiveRankWeight).toFixed(6)),
        })
      }
    }
    claimHits.sort((a, b) => b.score - a.score)

    // Stage 1 Anchors lookup (`kb_anchors_v2`)
    const anchorHits: RetrievedAnchorHit[] = []
    for (const brain of brainsQueried) {
      const v2List = this.anchors.listV2Anchors(input.owner, { brain })
      for (const anc of v2List) {
        if (isExternal && anc.brain === 'private') continue
        const hay = `${anc.repo} ${anc.filePath} ${anc.symbolId ?? ''} ${anc.discourseRef} ${anc.quote}`.toLowerCase()
        let score = 0
        if (hay.includes(query.toLowerCase())) score += 2.5
        for (const tok of queryTokens) {
          if (hay.includes(tok.toLowerCase())) score += 0.8
        }
        for (const sub of splitCodeIdentifier(anc.filePath)) {
          if (query.toLowerCase().includes(sub)) score += 0.7
        }
        if (anc.symbolId) {
          for (const sub of splitCodeIdentifier(anc.symbolId)) {
            if (query.toLowerCase().includes(sub)) score += 1.0
          }
        }
        if (score > 0) {
          const verification = input.workspaceRoot
            ? this.anchors.verifyAndHeal(input.owner, anc.anchorId, { workspaceRoot: input.workspaceRoot })
            : undefined
          anchorHits.push({
            anchor: verification?.v2Anchor ?? anc,
            ...(verification ? { verification } : {}),
            score: Number(score.toFixed(6)),
          })
        }
      }
    }
    anchorHits.sort((a, b) => b.score - a.score)

    // ---- Stages 2, 3, 4 per isolated brain (NEVER pooling raw DBs) ----
    interface PageCandidateAcc {
      brain: BrainKind
      slug: string
      title: string
      sectionTitle: string
      sectionContent: string
      sourceRef: string
      trustTag: TrustTag
      sensitivity: SensitivityLevel
      updatedAt: number
      wikilinks: string[]
      rrfScore: number
      bestSectionScore: number
      stages: Set<'entity_anchor' | 'page_index' | 'cjk_fts' | 'wikilink_1hop' | 'weknora'>
    }

    const rrfK = 60
    const allPageAccumulators: PageCandidateAcc[] = []

    await Promise.all(brainsQueried.map(async (brain) => {
      const pageAccMap = new Map<string, PageCandidateAcc>()

      const ensurePageAcc = (slug: string): PageCandidateAcc | null => {
        const existing = pageAccMap.get(slug)
        if (existing) return existing
        const repoDir = this.dualBrain.repoDirFor(brain)
        const filePath = join(repoDir, `${slug}.md`)
        if (!existsSync(filePath)) return null
        const raw = readFileSync(filePath, 'utf8')
        const parsed = parseDualZonePage(raw, { slug, brain })
        if (!canAccessBrainSensitivity(parsed.sensitivity, maxSensitivity, isExternal)) return null
        if (allowedTags && !allowedTags.has(parsed.trustTag)) return null
        const acc: PageCandidateAcc = {
          brain,
          slug,
          title: parsed.title,
          sectionTitle: parsed.title,
          sectionContent: parsed.compiledTruth || raw.trim(),
          sourceRef: parsed.sourceRef,
          trustTag: parsed.trustTag,
          sensitivity: parsed.sensitivity,
          updatedAt: parsed.updatedAt,
          wikilinks: parsed.wikilinks,
          rrfScore: 0,
          bestSectionScore: 0,
          stages: new Set(),
        }
        pageAccMap.set(slug, acc)
        return acc
      }

      // Stage 1 entity -> page seed
      if (brain === 'work') {
        matchedPeople.forEach((p, idx) => {
          const acc = ensurePageAcc(p.pageSlug)
          if (!acc) return
          acc.rrfScore += (1 / (rrfK + idx + 1)) * 1.3 * Math.max(0.8, Math.min(2.0, p.vipWeight))
          acc.stages.add('entity_anchor')
        })
      }

      // Stage 2: PageIndex Hierarchical Navigation (full Markdown section retrieval!)
      const navHits = this.pageIndexFor(brain).navigate(query, {
        limit: Math.max(limit * 2, 16),
        appliesTo: input.appliesTo,
      })
      const seenNavSlug = new Set<string>()
      let navRank = 0
      for (const nav of navHits) {
        const acc = ensurePageAcc(nav.slug)
        if (!acc) continue
        // Per-page max-pooling: keep highest-scoring full section per page
        if (!seenNavSlug.has(nav.slug)) {
          seenNavSlug.add(nav.slug)
          acc.rrfScore += 1 / (rrfK + navRank + 1)
          navRank += 1
        }
        if (nav.score > acc.bestSectionScore) {
          acc.bestSectionScore = nav.score
          acc.sectionTitle = nav.sectionTitle
          acc.sectionContent = nav.sectionContent
        }
        acc.stages.add('page_index')
      }

      // Stage 3: CJK Bigram + Code Identifier FTS5 BM25
      const ftsHits = await this.dualBrain.adapterFor(brain).query({
        query,
        limit: Math.max(limit * 2, 16),
        maxSensitivity,
        isExternalCaller: isExternal,
        includeTrustTags: input.includeTrustTags,
        includeGraphExpansion: false,
      })
      ftsHits.forEach((hit, idx) => {
        const acc = ensurePageAcc(hit.slug)
        if (!acc) return
        acc.rrfScore += 1 / (rrfK + idx + 1)
        acc.stages.add('cjk_fts')
      })

      // Stage 4a: Zero-LLM `[[wikilink]]` 1-hop graph expansion from top-3 seeds
      const topSeeds = [...pageAccMap.values()]
        .sort((a, b) => b.rrfScore - a.rrfScore)
        .slice(0, 3)

      const adapterDb = (this.dualBrain.adapterFor(brain) as unknown as { getDatabase?: () => DatabaseSync }).getDatabase?.()
      if (adapterDb && topSeeds.length > 0) {
        const linkStmt = adapterDb.prepare(`
          SELECT to_slug AS linked FROM kb_links WHERE from_slug = ?
          UNION
          SELECT from_slug AS linked FROM kb_links WHERE to_slug = ?
        `)
        let hopRank = 0
        for (const seed of topSeeds) {
          const linked = linkStmt.all(seed.slug, seed.slug) as Array<{ linked: string }>
          for (const row of linked) {
            const targetAcc = ensurePageAcc(String(row.linked))
            if (!targetAcc) continue
            targetAcc.rrfScore += 0.65 / (rrfK + hopRank + 1)
            targetAcc.stages.add('wikilink_1hop')
            hopRank += 1
          }
        }
      }

      // Stage 4b: Optional WeKnora sidecar (strictly `work` + `<= normal`, never `private` or `l4`)
      if (
        this.weknora
        && brain === 'work'
        && this.weknora.isPermitted({ brain: 'work', sensitivity: 'normal', maxSensitivity })
      ) {
        const wkRes = await this.weknora.search({ query, brain: 'work', maxSensitivity, limit: 6 })
        wkRes.hits.forEach((wkHit, idx) => {
          const existing = pageAccMap.get(wkHit.slug)
          if (existing) {
            existing.rrfScore += 0.5 / (rrfK + idx + 1)
            existing.stages.add('weknora')
          } else if (!allowedTags || allowedTags.has('third_party_untrusted')) {
            pageAccMap.set(wkHit.slug, {
              brain: 'work',
              slug: wkHit.slug,
              title: wkHit.title || wkHit.slug,
              sectionTitle: wkHit.title || wkHit.slug,
              sectionContent: wkHit.excerpt,
              sourceRef: `weknora:${wkHit.slug}`,
              trustTag: 'third_party_untrusted',
              sensitivity: 'normal',
              updatedAt: nowMs,
              wikilinks: [],
              rrfScore: 0.5 / (rrfK + idx + 1),
              bestSectionScore: wkHit.score,
              stages: new Set(['weknora']),
            })
          }
        })
      }

      for (const acc of pageAccMap.values()) {
        allPageAccumulators.push(acc)
      }
    }))

    const sections: RetrievedSectionHit[] = allPageAccumulators
      .map((acc) => {
        const tWeight = trustWeight(acc.trustTag)
        const dFactor = gentlePageDecayFactor(acc.updatedAt, nowMs)
        const finalScore = Number((acc.rrfScore * tWeight * dFactor).toFixed(6))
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
          updatedAtIso: new Date(acc.updatedAt || nowMs).toISOString().slice(0, 10),
          score: finalScore,
          stages: [...acc.stages],
          wikilinks: acc.wikilinks,
        }
      })
      .sort((a, b) =>
        b.score - a.score
        || b.updatedAt - a.updatedAt
        || a.slug.localeCompare(b.slug),
      )
      .slice(0, limit)

    return {
      query,
      caller,
      maxSensitivity,
      brainsQueried,
      matchedPeople,
      sections,
      claims: claimHits.slice(0, limit),
      anchors: anchorHits.slice(0, limit),
    }
  }

  /**
   * 5 Prompt Assembly Laws (`SPEC.md` §3 Plane B #1):
   * 1. Date Frame injection
   * 2. Deterministic SQL obligation injection (`pending_me` / `waiting_other`)
   * 3. Slotted 2,400-token budget (Core 25% / Claims 25% / Full MemFS Sections 35% / Anchors 15%) with dynamic borrowing
   * 4. `<memory trust="..." brain="..." date="..." ref="...">` wrapper
   * 5. JIT anchor staleness & `> 24h` partial-source warnings
   */
  async assemblePromptContext(input: AssemblePromptContextInput): Promise<AssembledPromptContext> {
    const nowMs = input.nowIso ? Date.parse(input.nowIso) : this.nowMs()
    const nowIso = input.nowIso ?? new Date(nowMs).toISOString()
    const dateStr = nowIso.slice(0, 10)

    const retrieval = await this.retrieve({
      owner: input.owner,
      query: input.query,
      caller: input.caller,
      maxSensitivity: input.maxSensitivity,
      brains: input.brains,
      appliesTo: input.appliesTo,
      includeTrustTags: input.includeTrustTags,
      workspaceRoot: input.workspaceRoot,
      validAtIso: nowIso,
    })

    // Law 1: Date Frame
    const dateFrame = `Current Date: ${dateStr} (${nowIso})`

    // Law 2: Deterministic SQL obligations (`pending_me` / `waiting_other`)
    const midnight = new Date(nowMs)
    midnight.setUTCHours(0, 0, 0, 0)
    const ledger = this.store.ledger(midnight.toISOString())
    const pendingMe = ledger.pending_me
    const waitingOther = ledger.waiting_other

    // Law 5: Warnings (JIT anchor staleness + >24h partial-source freshness)
    const warnings: string[] = []
    for (const ah of retrieval.anchors) {
      const status = ah.verification?.status ?? ah.anchor.verifyStatus
      if (status === 'stale' || status === 'drifted') {
        warnings.push(`⚠️ ${status} anchor: ${ah.anchor.repo}:${ah.anchor.filePath}#${ah.anchor.symbolId ?? ''} (${ah.verification?.reason ?? status})`)
      }
    }

    const inspectCursorFreshness = (sourceName: string, syncIsoOrMs: string | number) => {
      const ts = typeof syncIsoOrMs === 'number' ? syncIsoOrMs : Date.parse(syncIsoOrMs)
      if (Number.isFinite(ts) && nowMs - ts > STALE_SOURCE_THRESHOLD_MS) {
        const hours = Math.floor((nowMs - ts) / 3_600_000)
        warnings.push(`⚠️ partial-source: '${sourceName}' last synced ${hours}h ago (>24h); results may be incomplete.`)
      }
    }
    if (input.sourceLastSyncedAt) {
      for (const [src, ts] of Object.entries(input.sourceLastSyncedAt)) {
        inspectCursorFreshness(src, ts)
      }
    } else {
      const cursorRows = this.db.prepare('SELECT connector, max(recorded_at) AS latest FROM cursors GROUP BY connector').all() as Array<{ connector: string, latest: string }>
      for (const cr of cursorRows) {
        if (cr.latest) inspectCursorFreshness(cr.connector, cr.latest)
      }
    }

    // Law 3: Slotted 2,400-token budget with dynamic borrowing
    const totalBudgetTokens = Math.max(400, Math.floor(input.maxTokens ?? DEFAULT_PROMPT_BUDGET_TOKENS))
    const baseAlloc = {
      core: Math.floor(totalBudgetTokens * PROMPT_SLOT_RATIOS.core),
      claims: Math.floor(totalBudgetTokens * PROMPT_SLOT_RATIOS.claims),
      sections: Math.floor(totalBudgetTokens * PROMPT_SLOT_RATIOS.sections),
      anchors: Math.floor(totalBudgetTokens * PROMPT_SLOT_RATIOS.anchors),
    }

    // Prepare candidate blocks for each slot
    const coreBlocks: string[] = []
    for (const brain of retrieval.brainsQueried) {
      const core = this.memfs.readCoreMemory(brain, { maxChars: MEMFS_LIMITS.defaultInjectedCoreChars })
      if (core.content.trim()) {
        coreBlocks.push(formatMemoryTag({
          trust: 'owner_verified',
          brain,
          date: dateStr,
          ref: `${brain}:system`,
          body: core.content,
        }))
      }
    }

    const claimBlocks: string[] = []
    if (pendingMe.length > 0 || waitingOther.length > 0) {
      const obLines: string[] = []
      for (const ob of pendingMe.slice(0, 8)) {
        obLines.push(`- [pending_me|${ob.priority}] ${ob.id}: ${ob.conclusion}${ob.dueAt ? ` (due ${ob.dueAt})` : ''} [${ob.entityKey}]`)
      }
      for (const ob of waitingOther.slice(0, 8)) {
        obLines.push(`- [waiting_other|${ob.priority}] ${ob.id}: ${ob.conclusion}${ob.dueAt ? ` (due ${ob.dueAt})` : ''} [${ob.entityKey}]`)
      }
      claimBlocks.push(`<obligations source="sql_deterministic">\n${obLines.join('\n')}\n</obligations>`)
    }
    for (const ch of retrieval.claims) {
      const c = ch.claim
      const valText = typeof c.value === 'string' ? c.value : c.valueJson
      claimBlocks.push(formatMemoryTag({
        trust: c.trustTag,
        brain: c.brain,
        date: c.tValidFrom.slice(0, 10),
        ref: c.sourceRef,
        body: `[${c.status}] (${c.subjectId}) ${c.predicate}${c.qualifier ? `:${c.qualifier}` : ''} = ${valText}`,
      }))
    }

    const sectionBlocks: string[] = retrieval.sections.map(sec =>
      formatMemoryTag({
        trust: sec.trustTag,
        brain: sec.brain,
        date: sec.updatedAtIso,
        ref: `${sec.brain}:${sec.slug}`,
        body: `### ${sec.title} — ${sec.sectionTitle}\n${sec.sectionContent}`,
      }),
    )

    const anchorBlocks: string[] = retrieval.anchors.map((ah) => {
      const a = ah.anchor
      const status = ah.verification?.status ?? a.verifyStatus
      const warnPrefix = status === 'stale' || status === 'drifted' ? `⚠️ [${status}] ` : `[${status}] `
      return formatMemoryTag({
        trust: 'repo_declared',
        brain: a.brain,
        date: a.lastVerifiedAt.slice(0, 10),
        ref: `${a.repo}@${a.commitSha}:${a.filePath}#L${a.lineStart}-L${a.lineEnd}`,
        body: `${warnPrefix}${a.filePath}:${a.lineStart}-${a.lineEnd} (${a.symbolId ?? 'block'}) <-> ${a.discourseRef}: ${a.quote}`,
      })
    })

    // First pass: fill each slot up to its base allocation
    const packBlocks = (blocks: readonly string[], budget: number): { rendered: string[], used: number, overflow: string[] } => {
      const rendered: string[] = []
      const overflow: string[] = []
      let used = 0
      for (let i = 0; i < blocks.length; i += 1) {
        const blk = blocks[i]!
        const tok = estimateTokens(blk)
        if (used + tok <= budget) {
          rendered.push(blk)
          used += tok
        } else if (rendered.length === 0 && budget >= 60) {
          // Ensure at least the top item fits cleanly within slot budget
          const clipped = truncateToTokenBudget(blk, budget)
          if (clipped) {
            rendered.push(clipped)
            used += estimateTokens(clipped)
          }
          overflow.push(...blocks.slice(i + 1))
          break
        } else {
          overflow.push(...blocks.slice(i))
          break
        }
      }
      return { rendered, used, overflow }
    }

    const corePass1 = packBlocks(coreBlocks, baseAlloc.core)
    const claimsPass1 = packBlocks(claimBlocks, baseAlloc.claims)
    const sectionsPass1 = packBlocks(sectionBlocks, baseAlloc.sections)
    const anchorsPass1 = packBlocks(anchorBlocks, baseAlloc.anchors)

    // Dynamic borrowing of unused budget across remaining overflows (prioritizing sections, then claims, then core, then anchors)
    let remainingPool = Math.max(
      0,
      totalBudgetTokens - (corePass1.used + claimsPass1.used + sectionsPass1.used + anchorsPass1.used),
    )

    const borrowInto = (
      pass: { rendered: string[], used: number, overflow: string[] },
    ) => {
      if (remainingPool <= 0 || pass.overflow.length === 0) return
      const extra = packBlocks(pass.overflow, remainingPool)
      pass.rendered.push(...extra.rendered)
      pass.used += extra.used
      remainingPool = Math.max(0, remainingPool - extra.used)
    }

    borrowInto(sectionsPass1)
    borrowInto(claimsPass1)
    borrowInto(corePass1)
    borrowInto(anchorsPass1)

    const parts: string[] = [dateFrame]
    if (warnings.length > 0) {
      parts.push(`<warnings>\n${warnings.join('\n')}\n</warnings>`)
    }
    if (corePass1.rendered.length > 0) {
      parts.push(`<core_memory>\n${corePass1.rendered.join('\n')}\n</core_memory>`)
    }
    if (claimsPass1.rendered.length > 0) {
      parts.push(`<claims_and_obligations>\n${claimsPass1.rendered.join('\n')}\n</claims_and_obligations>`)
    }
    if (sectionsPass1.rendered.length > 0) {
      parts.push(`<kb_sections>\n${sectionsPass1.rendered.join('\n')}\n</kb_sections>`)
    }
    if (anchorsPass1.rendered.length > 0) {
      parts.push(`<code_anchors>\n${anchorsPass1.rendered.join('\n')}\n</code_anchors>`)
    }

    const used = {
      core: corePass1.used,
      claims: claimsPass1.used,
      sections: sectionsPass1.used,
      anchors: anchorsPass1.used,
    }

    return {
      promptText: parts.join('\n\n'),
      dateFrame,
      brainsQueried: retrieval.brainsQueried,
      obligations: { pendingMe, waitingOther },
      warnings,
      budget: {
        totalBudgetTokens,
        allocated: baseAlloc,
        used,
        totalUsedTokens: used.core + used.claims + used.sections + used.anchors,
      },
      retrieval,
    }
  }
}

export function computeContentSha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}
