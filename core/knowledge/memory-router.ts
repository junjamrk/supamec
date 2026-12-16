import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Obligation } from '../domain.ts'
import type { ChatModelPort } from '../model/local-gateway.ts'
import { estimateTokens, truncateToTokenBudget } from '../model/tokens.ts'
import type { Store } from '../storage/store.ts'
import type { MemoryOrigin, MemorySection, OwnerMemoryRecord, ReviewLearningRecord } from '../storage/super-agent.ts'
import { AnchorIndex, type KbAnchorV2Record, type VerifyAnchorResult } from './anchors.ts'
import { segmentForCjkFts, splitCodeIdentifier } from './cjk-fts.ts'
import {
  ClaimsStore,
  computeClaimDecayFactor,
  type ClaimStatus,
  type KbClaimRecord,
} from './claims-store.ts'
import {
  DualBrainKB,
  normalizePageSlug,
  parseDualZonePage,
  type BrainCallerKind,
  type DualBrainOptions,
} from './dual-brain.ts'
import {
  assertContainedPath,
  detectL4OrSecretLeak,
  MEMFS_LIMITS,
  MemFS,
} from './memfs.ts'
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

export { estimateTokens }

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
  triageModel?: ChatModelPort
  confidenceThreshold?: number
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
  claimStatus?: ClaimStatus | 'open' | 'all'
  mode?: 'fast' | 'deep'
  confidenceThreshold?: number
  triageModel?: ChatModelPort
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
  stages: Array<'entity_anchor' | 'page_index' | 'cjk_fts' | 'wikilink_1hop' | 'wikilink_ppr' | 'query_expansion' | 'weknora'>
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

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * P0-5: XML-escapes any opening or closing `<memory...>` / `</memory...>` / `<memory_ctx_...>`
 * boundary tags inside untrusted memory body content so injected text cannot break out.
 */
export function escapeMemoryTagBody(body: string): string {
  return body.replace(/<(\/?memory(?:_ctx_[a-f0-9]+)?(?:\s[^>]*)?)>/giu, '&lt;$1&gt;')
}

export function formatMemoryTag(attrs: {
  trust: TrustTag
  brain: BrainKind
  date: string
  ref: string
  body: string
  nonce?: string
}): string {
  const nonce = (attrs.nonce && /^[a-f0-9]{4,32}$/iu.test(attrs.nonce))
    ? attrs.nonce.toLowerCase()
    : randomBytes(6).toString('hex')
  const tagName = `memory_ctx_${nonce}`
  const safeBody = escapeMemoryTagBody(attrs.body.trim())
  return `<${tagName} trust="${escapeXmlAttr(attrs.trust)}" brain="${escapeXmlAttr(attrs.brain)}" date="${escapeXmlAttr(attrs.date)}" ref="${escapeXmlAttr(attrs.ref)}">\n${safeBody}\n</${tagName}>`
}

export function formatRelativeDateFrame(targetIsoOrMs: string | number, nowMs: number): string {
  const ts = typeof targetIsoOrMs === 'number' ? targetIsoOrMs : Date.parse(targetIsoOrMs)
  if (!Number.isFinite(ts)) return `${new Date(nowMs).toISOString().slice(0, 10)}, 0d ago`
  const dateStr = new Date(ts).toISOString().slice(0, 10)
  const diffDays = Math.max(0, Math.floor((nowMs - ts) / 86_400_000))
  return `${dateStr}, ${diffDays}d ago`
}

export function inferMemorySensitivity(
  row: {
    section?: unknown
    project?: unknown
    key?: unknown
    value?: unknown
    sourceRef?: unknown
    source_ref?: unknown
    sensitivity?: unknown
  },
): SensitivityLevel {
  if (row.sensitivity === 'normal' || row.sensitivity === 'l4' || row.sensitivity === 'unknown') {
    return row.sensitivity
  }
  const sec = String(row.section ?? '').trim().toLowerCase()
  if (sec === 'soul' || sec === 'user') return 'l4'
  const combined = `${String(row.project ?? '')}\0${String(row.key ?? '')}\0${String(row.sourceRef ?? row.source_ref ?? '')}\0${String(row.value ?? '')}`
  if (/\b(?:l4|private[-_]brain|secret|credential|password|passwd|salary|compensation)\b/iu.test(combined)) {
    return 'l4'
  }
  if (detectL4OrSecretLeak(combined).leaked) {
    return 'l4'
  }
  return 'normal'
}

export interface SourcesInspectResult {
  dirPath: string
  included: string[]
  excluded: Array<{ path: string, reason: string }>
  unsupported: Array<{ path: string, reason: string }>
  estimatedPages: number
  detectedSecrets: Array<{ path: string, reason: string }>
}

const INCLUDED_SOURCE_EXTS = new Set([
  '.md', '.mdx', '.txt', '.rst', '.adoc', '.json', '.yaml', '.yml', '.toml',
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.swift', '.java', '.sql', '.sh',
])

const EXCLUDED_DIR_NAMES = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.cache', '.venv', 'venv'])

/**
 * Read-only pre-flight inspection for a local directory before KB ingestion.
 */
export function sourcesInspect(dirPath: string): SourcesInspectResult {
  const root = resolve(dirPath)
  if (!existsSync(root)) {
    throw new Error(`sourcesInspect path does not exist: '${dirPath}'`)
  }
  const included: string[] = []
  const excluded: Array<{ path: string, reason: string }> = []
  const unsupported: Array<{ path: string, reason: string }> = []
  const detectedSecrets: Array<{ path: string, reason: string }> = []
  let totalIncludedBytes = 0

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      const rel = relative(root, full).replace(/\\/g, '/')
      if (entry.isDirectory()) {
        if (EXCLUDED_DIR_NAMES.has(entry.name) || entry.name.startsWith('.')) {
          excluded.push({ path: rel, reason: 'excluded_directory' })
          continue
        }
        walk(full)
        continue
      }
      if (!entry.isFile()) continue
      if (entry.name.startsWith('.') || /\.(?:env|key|pem|p12|pfx|crt|sqlite|db)$/iu.test(entry.name)) {
        excluded.push({ path: rel, reason: 'sensitive_or_hidden_file' })
        continue
      }
      const extMatch = /(\.[a-z0-9]+)$/iu.exec(entry.name)
      const ext = extMatch?.[1]?.toLowerCase() ?? ''
      if (!INCLUDED_SOURCE_EXTS.has(ext)) {
        unsupported.push({ path: rel, reason: ext ? `unsupported_extension:${ext}` : 'no_extension' })
        continue
      }
      const st = statSync(full)
      if (st.size > 512 * 1024) {
        unsupported.push({ path: rel, reason: `file_too_large:${st.size}` })
        continue
      }
      const content = readFileSync(full, 'utf8')
      const leak = detectL4OrSecretLeak(content)
      if (leak.leaked) {
        detectedSecrets.push({ path: rel, reason: leak.reason ?? 'secret_detected' })
        excluded.push({ path: rel, reason: `secret_detected:${leak.reason ?? 'secret'}` })
        continue
      }
      included.push(rel)
      totalIncludedBytes += st.size
    }
  }
  walk(root)
  included.sort()
  const estimatedPages = totalIncludedBytes === 0 ? 0 : Math.max(1, Math.ceil(totalIncludedBytes / 3_500))
  return {
    dirPath: root,
    included,
    excluded,
    unsupported,
    estimatedPages,
    detectedSecrets,
  }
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
const QUERY_EXPANSION_CACHE_TTL_MS = 10 * 60_000
const QUERY_EXPANSION_CACHE_MAX = 256
const DEFAULT_CONFIDENCE_THRESHOLD = 0.015

export class MemoryRouter {
  readonly store: Store
  readonly db: DatabaseSync
  readonly dualBrain: DualBrainKB
  readonly memfs: MemFS
  readonly claims: ClaimsStore
  readonly anchors: AnchorIndex
  readonly people: PeopleIndex
  readonly weknora?: WeKnoraSidecarPlugin
  private readonly triageModel?: ChatModelPort
  private readonly confidenceThreshold: number
  private readonly queryExpansionCache = new Map<string, { terms: string[], expiresAt: number }>()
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
    this.triageModel = options.triageModel
    this.confidenceThreshold = options.confidenceThreshold ?? DEFAULT_CONFIDENCE_THRESHOLD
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
    this.migrateLegacyKnowledgeClaims(owner)
    this.initialized = true
  }

  /**
   * Idempotent sensitivity-preserving startup migration of legacy `owner_memory` rows (P0-6):
   * - `soul` / `user` -> `private-brain/system/*.md`
   * - L4 / private rows (via `inferMemorySensitivity`) -> `brain: 'private', sensitivity: 'l4'` (NEVER `work-brain`!)
   * - Normal rows -> `brain: 'work', sensitivity: 'normal'`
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

      const sensitivity = inferMemorySensitivity({
        section,
        project,
        key,
        value,
        source_ref: sourceRef,
        sensitivity: r.sensitivity,
      })

      if (section === 'user') {
        humanAdditions.push(`- [${project}] **${key}**: ${value} _(migrated ${updatedAtIso})_`)
        migratedCore += 1
      } else if (section === 'soul') {
        soulAdditions.push(`- [${project}] **${key}**: ${value} _(migrated ${updatedAtIso})_`)
        migratedCore += 1
      } else {
        // P0-6: route L4 / private records strictly to private brain, NEVER work brain!
        const targetBrain: BrainKind = sensitivity === 'l4' ? 'private' : 'work'
        this.claims.reconcileClaim({
          owner: rowOwner,
          brain: targetBrain,
          subjectId: project || 'global',
          predicate: section === 'fact' ? 'invariant' : 'decision',
          qualifier: key,
          value,
          effect: 'changes',
          trustTag: 'owner_verified',
          sensitivity,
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

  /**
   * Idempotent startup migration of v1 `knowledge_claims` rows into v4 `kb_claims`.
   */
  migrateLegacyKnowledgeClaims(owner?: string): { migratedClaims: number, alreadyMigrated: boolean } {
    const workDb = (this.dualBrain.workAdapter as unknown as { getDatabase?: () => DatabaseSync }).getDatabase?.()
    const markerRow = workDb?.prepare("SELECT value FROM kb_meta WHERE key = 'legacy_knowledge_claims_migrated_v4'").get() as { value?: string } | undefined
    if (markerRow?.value === '1') {
      return { migratedClaims: 0, alreadyMigrated: true }
    }

    const hasTable = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='knowledge_claims'").get()
    if (!hasTable) {
      workDb?.prepare("INSERT OR REPLACE INTO kb_meta(key, value) VALUES ('legacy_knowledge_claims_migrated_v4', '1')").run()
      return { migratedClaims: 0, alreadyMigrated: false }
    }

    const rows = (owner
      ? this.db.prepare('SELECT id, owner, project, subject, recorded_at, data FROM knowledge_claims WHERE owner = ? ORDER BY id ASC, revision ASC').all(owner)
      : this.db.prepare('SELECT id, owner, project, subject, recorded_at, data FROM knowledge_claims ORDER BY id ASC, revision ASC').all()) as Array<Record<string, unknown>>

    const latestById = new Map<string, Record<string, unknown>>()
    for (const r of rows) {
      latestById.set(String(r.id), r)
    }

    let migratedClaims = 0
    for (const r of latestById.values()) {
      let data: Record<string, unknown> = {}
      try {
        data = JSON.parse(String(r.data ?? '{}')) as Record<string, unknown>
      } catch {
        continue
      }
      if (data.status !== 'accepted') continue
      const rowOwner = String(r.owner)
      const project = String(r.project ?? 'global')
      const subject = String(r.subject ?? 'general')
      const value = String(data.value ?? '')
      if (!value.trim()) continue
      const sourceObj = (data.source && typeof data.source === 'object' ? data.source : {}) as Record<string, unknown>
      const sourceRef = String(sourceObj.ref ?? 'knowledge_claims:migrated')
      const sens = inferMemorySensitivity({ project, key: subject, value, sourceRef })
      const brain: BrainKind = sens === 'l4' ? 'private' : 'work'
      const authority = String(data.authority ?? '')
      const trustTag: TrustTag = authority === 'owner'
        ? 'owner_verified'
        : authority === 'project_decider'
          ? 'repo_declared'
          : 'third_party_untrusted'
      const validFromIso = new Date(Number(data.validFrom || r.recorded_at || this.nowMs())).toISOString()
      const recordedAtIso = new Date(Number(r.recorded_at || this.nowMs())).toISOString()

      this.claims.reconcileClaim({
        owner: rowOwner,
        brain,
        subjectId: project || subject,
        predicate: 'decision',
        qualifier: subject,
        value,
        effect: 'changes',
        trustTag,
        sensitivity: sens,
        occurredAt: validFromIso,
        recordedAt: recordedAtIso,
        sourceRef,
      })
      migratedClaims += 1
    }

    workDb?.prepare("INSERT OR REPLACE INTO kb_meta(key, value) VALUES ('legacy_knowledge_claims_migrated_v4', '1')").run()
    return { migratedClaims, alreadyMigrated: false }
  }

  // ---- `/api/memory` Compatibility Shim ----
  listCompatMemory(owner: string, opts: { section?: MemorySection, project?: string, includeReverted?: boolean } = {}): OwnerMemoryRecord[] {
    const out: OwnerMemoryRecord[] = []

    const claimRows = this.claims.queryClaims({
      owner,
      brains: ['work', 'private'],
      status: opts.includeReverted ? 'all' : 'open',
      maxSensitivity: 'l4',
      limit: 500,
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
    }

    // Only read legacy owner_memory when startup migration has NOT completed yet (prevents clm_* + mem_* double-returns)
    const workDb = (this.dualBrain.workAdapter as unknown as { getDatabase?: () => DatabaseSync }).getDatabase?.()
    const migrated = (workDb?.prepare("SELECT value FROM kb_meta WHERE key = 'owner_memory_migrated_v3'").get() as { value?: string } | undefined)?.value === '1'
    if (!migrated) {
      const hasLegacy = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='owner_memory'").get()
      if (hasLegacy) {
        for (const rec of this.store.superAgent.listMemory(owner, opts)) {
          out.push(rec)
        }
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

  private async expandQueryWithTriageModel(
    query: string,
    modelPort: ChatModelPort,
    maxSensitivity: SensitivityLevel,
  ): Promise<string[]> {
    const cacheKey = `${maxSensitivity}:${query.trim().toLowerCase()}`
    const now = this.nowMs()
    const cached = this.queryExpansionCache.get(cacheKey)
    if (cached && cached.expiresAt > now) {
      // Refresh LRU order
      this.queryExpansionCache.delete(cacheKey)
      this.queryExpansionCache.set(cacheKey, cached)
      return cached.terms
    }

    try {
      const resp = await modelPort.turn({
        instructions: 'Expand the search query into up to 6 concise bilingual/synonym search keywords or phrases. Return strict JSON: {"terms":["..."]}.',
        messages: [{ role: 'user', content: query }],
        tools: [],
        sensitivity: maxSensitivity === 'l4' ? 'l4' : 'normal',
      })
      const trimmed = resp.text.trim()
      const first = trimmed.indexOf('{')
      const last = trimmed.lastIndexOf('}')
      let terms: string[] = []
      if (first >= 0 && last > first) {
        const parsed = JSON.parse(trimmed.slice(first, last + 1)) as { terms?: unknown }
        if (Array.isArray(parsed.terms)) {
          terms = parsed.terms.map(t => String(t ?? '').trim()).filter(Boolean).slice(0, 6)
        }
      }
      if (this.queryExpansionCache.size >= QUERY_EXPANSION_CACHE_MAX) {
        const oldestKey = this.queryExpansionCache.keys().next().value
        if (oldestKey !== undefined) this.queryExpansionCache.delete(oldestKey)
      }
      this.queryExpansionCache.set(cacheKey, {
        terms,
        expiresAt: now + QUERY_EXPANSION_CACHE_TTL_MS,
      })
      return terms
    } catch {
      return []
    }
  }

  /**
   * Vectorless-5 5-Gear Embedding-Free Retrieval Pipeline:
   * - Gear 0: Write-time `aliases[]`, `bilingual_terms[]`, `queries[]` -> FTS5 `aliases_queries`
   * - Gear 1: Aho-Corasick `PeopleIndex` + pre-filtered bi-temporal `ClaimsStore` + cached `<1ms` `AnchorIndex`
   * - Gear 2: Segmented CJK (`Intl.Segmenter` + bigrams) + code-identifier FTS5 BM25F
   * - Gear 3: Typed wikilink 3-round sparse Personalized PageRank (`alpha = 0.35`)
   * - Gear 4: Confidence-gated slow path (`4a` `triageModel` query expansion + `4b` `PageIndex` tree reasoning)
   *
   * Strictly enforces `private-kb.sqlite` vs `work-kb.sqlite` isolation + `realpathSync` containment.
   */
  async retrieve(input: RetrieveMemoryInput): Promise<RetrieveMemoryResult & { gear4Triggered?: boolean }> {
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

    // ---- Gear 1a: Exact Entity Resolution via Aho-Corasick Trie on raw unsegmented query ----
    const matchedPeopleMap = new Map<string, IndexedPersonEntry>()
    for (const p of this.people.scanQuery(input.owner, query)) {
      matchedPeopleMap.set(p.openId, p)
    }
    for (const tok of queryTokens) {
      if (tok.length >= 2) {
        for (const p of this.people.findByNameOrAlias(input.owner, tok)) {
          matchedPeopleMap.set(p.openId, p)
        }
      }
    }
    const matchedPeople = [...matchedPeopleMap.values()]

    // ---- Gear 1b: Bi-Temporal ClaimsStore (SQL pre-filtered, NO 200-claim cap) ----
    const candidateSubjects = new Set<string>()
    for (const p of matchedPeople) {
      candidateSubjects.add(p.openId)
      candidateSubjects.add(p.personId)
      candidateSubjects.add(p.canonicalName)
    }

    const aliasClaims = this.claims.queryClaims({
      owner: input.owner,
      brains: brainsQueried,
      predicate: 'alias_of',
      status: input.claimStatus ?? 'open',
      maxSensitivity,
      isExternalCaller: isExternal,
      asOfIso: input.asOfIso,
      validAtIso: input.validAtIso,
      limit: 500,
    })
    for (const c of aliasClaims) {
      const aliasVal = typeof c.value === 'string' ? c.value.toLowerCase() : c.valueJson.toLowerCase()
      if (query.toLowerCase().includes(aliasVal) || queryTokens.some(t => aliasVal.includes(t))) {
        candidateSubjects.add(c.subjectId)
      }
    }

    const prefilteredClaims = this.claims.queryClaims({
      owner: input.owner,
      brains: brainsQueried,
      subjectIds: [...candidateSubjects],
      keywords: queryTokens,
      status: input.claimStatus ?? 'open',
      maxSensitivity,
      isExternalCaller: isExternal,
      asOfIso: input.asOfIso,
      validAtIso: input.validAtIso,
      limit: 500,
    })

    const claimHits: RetrievedClaimHit[] = []
    for (const c of prefilteredClaims) {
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

    // ---- Gear 1c: Cached SQLite `kb_anchors_v2` (<1ms, zero git log -M on query hot path) ----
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
            ? (this.anchors.verifyFastCached(input.owner, anc.anchorId, { workspaceRoot: input.workspaceRoot }) ?? undefined)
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

    // ---- Gears 2, 3, 4 per isolated brain (NEVER pooling raw DBs) ----
    type RetrievalStage = RetrievedSectionHit['stages'][number]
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
      stages: Set<RetrievalStage>
    }

    const rrfK = 60
    const allPageAccumulators: PageCandidateAcc[] = []
    let gear4Triggered = false
    const confThreshold = input.confidenceThreshold ?? this.confidenceThreshold
    const triageModel = input.triageModel ?? this.triageModel

    await Promise.all(brainsQueried.map(async (brain) => {
      const pageAccMap = new Map<string, PageCandidateAcc>()
      const repoDir = this.dualBrain.repoDirFor(brain)

      const ensurePageAcc = (rawSlug: string): PageCandidateAcc | null => {
        let slug: string
        try {
          slug = normalizePageSlug(rawSlug)
        } catch {
          return null
        }
        const existing = pageAccMap.get(slug)
        if (existing) return existing
        const filePath = join(repoDir, `${slug}.md`)
        if (!existsSync(filePath)) return null
        let safePath: string
        try {
          safePath = assertContainedPath(repoDir, filePath)
        } catch {
          return null
        }
        const raw = readFileSync(safePath, 'utf8')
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

      // Gear 1 entity -> page seed
      if (brain === 'work') {
        matchedPeople.forEach((p, idx) => {
          const acc = ensurePageAcc(p.pageSlug)
          if (!acc) return
          acc.rrfScore += (1 / (rrfK + idx + 1)) * 1.3 * Math.max(0.8, Math.min(2.0, p.vipWeight))
          acc.stages.add('entity_anchor')
        })
      }

      // Gear 2: CJK (`Intl.Segmenter` + bigrams) + Code Identifier FTS5 BM25F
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

      // Gear 3: Typed Wikilink 3-round sparse Personalized PageRank (`alpha = 0.35`) from Top-5 seeds
      const adapterDb = (this.dualBrain.adapterFor(brain) as unknown as { getDatabase?: () => DatabaseSync }).getDatabase?.()
      const pprExpandedSeeds = new Set<string>()
      const runPprFromSeeds = (seeds: PageCandidateAcc[]) => {
        if (!adapterDb || seeds.length === 0) return
        const linkStmt = adapterDb.prepare(`
          SELECT to_slug AS linked, weight FROM kb_links WHERE from_slug = ?
          UNION ALL
          SELECT from_slug AS linked, weight * 0.75 AS weight FROM kb_links WHERE to_slug = ?
        `)

        const seedSum = seeds.reduce((s, a) => s + Math.max(0.001, a.rrfScore), 0)
        const teleport = new Map<string, number>()
        for (const seed of seeds) {
          pprExpandedSeeds.add(seed.slug)
          teleport.set(seed.slug, Math.max(0.001, seed.rrfScore) / seedSum)
        }
        let rankVec = new Map<string, number>(teleport)
        const alpha = 0.35
        const adjacencyCache = new Map<string, Array<{ slug: string, weight: number }>>()

        const getNeighbors = (slug: string): Array<{ slug: string, weight: number }> => {
          const cached = adjacencyCache.get(slug)
          if (cached) return cached
          const rows = linkStmt.all(slug, slug) as Array<{ linked: string, weight?: number }>
          const out: Array<{ slug: string, weight: number }> = []
          for (const r of rows) {
            try {
              const target = normalizePageSlug(String(r.linked))
              out.push({ slug: target, weight: Math.max(0.1, Number(r.weight ?? 0.4)) })
            } catch {
              // ignore invalid slug
            }
          }
          adjacencyCache.set(slug, out)
          return out
        }

        // 3 rounds sparse Personalized PageRank
        const oneHopTargets = new Set<string>()
        const reachedByWalk = new Set<string>()
        for (const seed of seeds) {
          for (const n of getNeighbors(seed.slug)) {
            if (n.slug !== seed.slug) oneHopTargets.add(n.slug)
          }
        }
        for (let round = 0; round < 3; round += 1) {
          const nextVec = new Map<string, number>()
          for (const [s, tProb] of teleport.entries()) {
            nextVec.set(s, alpha * tProb)
          }
          for (const [u, mass] of rankVec.entries()) {
            if (mass < 1e-6) continue
            const neighbors = getNeighbors(u)
            if (neighbors.length === 0) {
              // Dangling mass returns to teleport vector
              for (const [s, tProb] of teleport.entries()) {
                nextVec.set(s, (nextVec.get(s) ?? 0) + (1 - alpha) * mass * tProb)
              }
              continue
            }
            const totalW = neighbors.reduce((sum, n) => sum + n.weight, 0)
            for (const n of neighbors) {
              if (n.slug !== u) reachedByWalk.add(n.slug)
              const share = ((1 - alpha) * mass * n.weight) / totalW
              nextVec.set(n.slug, (nextVec.get(n.slug) ?? 0) + share)
            }
          }
          rankVec = nextVec
        }

        const pprRanked = [...rankVec.entries()]
          .filter(([slug]) => !teleport.has(slug) || reachedByWalk.has(slug))
          .sort((a, b) => b[1] - a[1])
          .slice(0, 12)

        pprRanked.forEach(([linkedSlug, pprScore], hopIdx) => {
          const targetAcc = ensurePageAcc(linkedSlug)
          if (!targetAcc) return
          targetAcc.rrfScore += Math.min(0.04, pprScore * 0.08 + 0.65 / (rrfK + hopIdx + 1))
          targetAcc.stages.add('wikilink_ppr')
          if (oneHopTargets.has(linkedSlug) || !teleport.has(linkedSlug)) {
            targetAcc.stages.add('wikilink_1hop')
          }
        })
      }

      const topSeeds = [...pageAccMap.values()]
        .sort((a, b) => b.rrfScore - a.rrfScore)
        .slice(0, 5)
      runPprFromSeeds(topSeeds)

      // Compute Gear 1-2 confidence & query token coverage to decide Gear 4 slow path
      const top1Rrf = [...pageAccMap.values()].reduce((mx, a) => Math.max(mx, a.rrfScore), 0)
      let matchedQueryCoverage = 0
      if (queryTokens.length > 0 && pageAccMap.size > 0) {
        const bestText = [...pageAccMap.values()]
          .slice(0, 3)
          .map(a => `${a.title} ${a.sectionContent}`.toLowerCase())
          .join(' ')
        const hitToks = queryTokens.filter(t => bestText.includes(t.toLowerCase())).length
        matchedQueryCoverage = hitToks / queryTokens.length
      }

      const needsSlowPath = input.mode === 'deep'
        || top1Rrf < confThreshold
        || matchedQueryCoverage < 0.4
        || (input.appliesTo !== undefined && input.appliesTo.length > 0)

      if (needsSlowPath) {
        gear4Triggered = true

        // Gear 4a: Lightweight `triageModel` query expansion (10-min LRU cached) -> rerun Gear 2 FTS5 + Gear 3 PPR on new seeds
        if (triageModel && (input.mode === 'deep' || top1Rrf < confThreshold || matchedQueryCoverage < 0.4)) {
          const expandedTerms = await this.expandQueryWithTriageModel(query, triageModel, maxSensitivity)
          if (expandedTerms.length > 0) {
            const expandedQuery = `${query} ${expandedTerms.join(' ')}`
            const expHits = await this.dualBrain.adapterFor(brain).query({
              query: expandedQuery,
              limit: Math.max(limit * 2, 12),
              maxSensitivity,
              isExternalCaller: isExternal,
              includeTrustTags: input.includeTrustTags,
              includeGraphExpansion: false,
            })
            const newlyDiscovered: PageCandidateAcc[] = []
            expHits.forEach((hit, idx) => {
              const acc = ensurePageAcc(hit.slug)
              if (!acc) return
              acc.rrfScore += 0.85 / (rrfK + idx + 1)
              acc.stages.add('query_expansion')
              if (!pprExpandedSeeds.has(acc.slug)) {
                newlyDiscovered.push(acc)
              }
            })
            if (newlyDiscovered.length > 0) {
              runPprFromSeeds(newlyDiscovered.slice(0, 5))
            }
          }
        }

        // Gear 4b: PageIndex Tree Reasoning (`MEMORY.md` -> `topics/*/INDEX.md` -> `tree.json` -> `readSection`)
        const navHits = this.pageIndexFor(brain).navigate(query, {
          limit: Math.max(limit * 2, 16),
          appliesTo: input.appliesTo,
        })
        const seenNavSlug = new Set<string>()
        let navRank = 0
        for (const nav of navHits) {
          const acc = ensurePageAcc(nav.slug)
          if (!acc) continue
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
      } else {
        // Fast-path section refinement for top Gear 2 hits using mtime-cached PageIndex
        const candidateSlugs = new Set([...pageAccMap.keys()])
        if (candidateSlugs.size > 0) {
          const navHits = this.pageIndexFor(brain).navigate(query, {
            limit: Math.max(limit, 8),
            appliesTo: input.appliesTo,
            allowedSlugs: candidateSlugs,
          })
          for (const nav of navHits) {
            const acc = pageAccMap.get(nav.slug)
            if (!acc) continue
            if (nav.score > acc.bestSectionScore) {
              acc.bestSectionScore = nav.score
              acc.sectionTitle = nav.sectionTitle
              acc.sectionContent = nav.sectionContent
              acc.stages.add('page_index')
            }
          }
        }
      }

      // Optional WeKnora sidecar (strictly `work` + `<= normal`, never `private` or `l4`)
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
          updatedAtIso: formatRelativeDateFrame(acc.updatedAt || nowMs, nowMs),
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
      gear4Triggered,
    }
  }

  async search(input: {
    query: string
    owner?: string
    caller?: BrainCallerKind
    maxSensitivity?: SensitivityLevel
    brains?: readonly BrainKind[]
    limit?: number
  }): Promise<{
    brainsQueried: BrainKind[]
    hits: RetrievedSectionHit[]
  }> {
    const res = await this.retrieve({
      owner: input.owner ?? 'owner',
      query: input.query,
      caller: input.caller,
      maxSensitivity: input.maxSensitivity,
      brains: input.brains,
      limit: input.limit,
    })
    return {
      brainsQueried: res.brainsQueried,
      hits: res.sections,
    }
  }

  /**
   * 5 Prompt Assembly Laws (`Vectorless-5`):
   * 1. Date Frame injection (`YYYY-MM-DD, Nd ago`)
   * 2. Deterministic SQL obligation injection (`pending_me` / `waiting_other`)
   * 3. Slotted 2,400-token per-item budget assembly (`estimateTokens()`) with dynamic borrowing
   * 4. Per-assembly random-nonce `<memory_ctx_<nonce> trust="..." brain="..." date="..." ref="...">` wrapper with XML body escaping
   * 5. JIT anchor staleness & `> 24h` partial-source warnings
   */
  async assemblePromptContext(
    inputOrQuery: AssemblePromptContextInput | string,
    budgetTokensArg?: number,
    extraOpts?: Partial<AssemblePromptContextInput>,
  ): Promise<AssembledPromptContext> {
    const input: AssemblePromptContextInput = typeof inputOrQuery === 'string'
      ? {
          owner: extraOpts?.owner ?? 'owner',
          query: inputOrQuery,
          maxTokens: budgetTokensArg ?? extraOpts?.maxTokens,
          ...extraOpts,
        }
      : inputOrQuery

    const nowMs = input.nowIso ? Date.parse(input.nowIso) : this.nowMs()
    const nowIso = input.nowIso ?? new Date(nowMs).toISOString()
    const assemblyNonce = randomBytes(6).toString('hex')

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

    // Law 1: Date Frame (`YYYY-MM-DD, Nd ago`)
    const dateFrame = `Current Date: ${formatRelativeDateFrame(nowMs, nowMs)} (${nowIso})`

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

    // Law 3: Slotted 2,400-token per-item budget assembly with dynamic borrowing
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
          date: formatRelativeDateFrame(nowMs, nowMs),
          ref: `${brain}:system`,
          body: core.content,
          nonce: assemblyNonce,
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
      const holderSuffix = c.holderId ? ` (Take by ${c.holderId})` : ''
      claimBlocks.push(formatMemoryTag({
        trust: c.trustTag,
        brain: c.brain,
        date: formatRelativeDateFrame(c.tValidFrom, nowMs),
        ref: c.sourceRef,
        body: `[${c.status}] (${c.subjectId}) ${c.predicate}${c.qualifier ? `:${c.qualifier}` : ''} = ${valText}${holderSuffix}`,
        nonce: assemblyNonce,
      }))
    }

    const sectionBlocks: string[] = retrieval.sections.map(sec =>
      formatMemoryTag({
        trust: sec.trustTag,
        brain: sec.brain,
        date: sec.updatedAtIso,
        ref: `${sec.brain}:${sec.slug}`,
        body: `### ${sec.title} — ${sec.sectionTitle}\n${sec.sectionContent}`,
        nonce: assemblyNonce,
      }),
    )

    const anchorBlocks: string[] = retrieval.anchors.map((ah) => {
      const a = ah.anchor
      const status = ah.verification?.status ?? a.verifyStatus
      const warnPrefix = status === 'stale' || status === 'drifted' ? `⚠️ [${status}] ` : `[${status}] `
      return formatMemoryTag({
        trust: 'repo_declared',
        brain: a.brain,
        date: formatRelativeDateFrame(a.lastVerifiedAt, nowMs),
        ref: `${a.repo}@${a.commitSha}:${a.filePath}#L${a.lineStart}-L${a.lineEnd}`,
        body: `${warnPrefix}${a.filePath}:${a.lineStart}-${a.lineEnd} (${a.symbolId ?? 'block'}) <-> ${a.discourseRef}: ${a.quote}`,
        nonce: assemblyNonce,
      })
    })

    // First pass: per-item budget assembly up to base allocation (skipping oversized individual items if others fit)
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
          overflow.push(blk)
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
