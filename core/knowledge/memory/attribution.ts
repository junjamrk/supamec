import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { BrainKind } from '../trust.ts'

export type MemoryAttributionSourceKind = 'claim' | 'page' | 'style_rule' | 'evolution_rule'
export type MemoryAttributionOutcome = 'used_approved' | 'used_implicit' | 'edited' | 'rejected' | 'unused'

export const IMPLICIT_GROUNDED_ATTRIBUTION_WEIGHT = 0.35

export interface RecordAttributionOutcomeInput {
  attributionId?: string
  owner: string
  brain: BrainKind
  sourceKind: MemoryAttributionSourceKind
  sourceId: string
  conversationId?: string | null
  outcome: MemoryAttributionOutcome
  weight?: number
  nowMs?: number
}

export interface MemoryAttributionRecord {
  attributionId: string
  owner: string
  brain: BrainKind
  sourceKind: MemoryAttributionSourceKind
  sourceId: string
  conversationId: string | null
  outcome: MemoryAttributionOutcome
  weight: number
  createdAt: number
}

export interface MemoryReliabilitySummary {
  alpha: number
  beta: number
  mean: number
  sampleCount: number
  totalLogged: number
  multiplier: number
  quarantined: boolean
}

export interface AttributionTargetRef {
  brain: BrainKind
  sourceKind: MemoryAttributionSourceKind
  sourceId: string
  evidenceSnippet?: string
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function containsTokenRef(haystack: string, token: string): boolean {
  if (!token) return false
  const re = new RegExp(`(?:^|[^A-Za-z0-9_:/-])${escapeRegExp(token)}(?:$|[^A-Za-z0-9_:/-])`, 'iu')
  return re.test(haystack)
}

function pageSlug(target: AttributionTargetRef): string {
  return target.sourceId.replace(/^(?:work|private):/u, '')
}

export function filterExplicitlyCitedTargets<T extends AttributionTargetRef>(
  targets: readonly T[],
  opts: { answerText?: string; explicitCitations?: readonly string[] },
): T[] {
  const answer = opts.answerText ?? ''
  const citeSet = new Set((opts.explicitCitations ?? []).map(c => c.trim()).filter(Boolean))
  const seen = new Set<string>()
  const out: T[] = []
  const pagesBySlug = new Map<string, Set<string>>()
  for (const target of targets) {
    if (target.sourceKind !== 'page') continue
    const slug = pageSlug(target)
    const key = slug.toLowerCase()
    const pages = pagesBySlug.get(key) ?? new Set<string>()
    pages.add(`${target.brain}:${slug}`)
    pagesBySlug.set(key, pages)
  }

  for (const t of targets) {
    const key = `${t.brain}\0${t.sourceKind}\0${t.sourceId}`
    if (seen.has(key)) continue
    let cited = t.sourceKind !== 'page' && citeSet.has(t.sourceId)
    if (!cited && t.sourceKind === 'claim') {
      cited = citeSet.has(`claim:${t.sourceId}`)
        || containsTokenRef(answer, t.sourceId)
        || containsTokenRef(answer, `claim:${t.sourceId}`)
    } else if (!cited && t.sourceKind === 'page') {
      const slug = pageSlug(t)
      const uniqueSlug = pagesBySlug.get(slug.toLowerCase())?.size === 1
      const candidates = [
        `${t.brain}:${slug}`,
        `${t.brain}/${slug}`,
        `kb:${t.brain}:${slug}`,
        `kb:${t.brain}/${slug}`,
      ]
      cited = candidates.some(c => citeSet.has(c) || citeSet.has(`[[${c}]]`) || containsTokenRef(answer, c))
        || (uniqueSlug && (citeSet.has(slug) || citeSet.has(`[[${slug}]]`)
          || answer.includes(`[[${slug}]]`) || (slug.includes('/') && containsTokenRef(answer, slug))))
    } else if (!cited && (t.sourceKind === 'style_rule' || t.sourceKind === 'evolution_rule')) {
      cited = containsTokenRef(answer, t.sourceId)
    }
    if (cited) {
      seen.add(key)
      out.push(t)
    }
  }
  return out
}

const PRIOR_ALPHA = 2
const PRIOR_BETA = 2
const MIN_SAMPLES_FOR_ADJUSTMENT = 2
const MIN_MULTIPLIER = 0.7
const MAX_MULTIPLIER = 1.3
export const CAUSAL_QUARANTINE_MEAN_THRESHOLD = 0.30
export const CAUSAL_QUARANTINE_MULTIPLIER = 0.15

export function computeReliabilityMultiplier(mean: number, sampleCount: number): number {
  if (sampleCount < MIN_SAMPLES_FOR_ADJUSTMENT) {
    return 1.0
  }
  if (mean < CAUSAL_QUARANTINE_MEAN_THRESHOLD) {
    return CAUSAL_QUARANTINE_MULTIPLIER
  }
  const raw = 0.7 + 0.6 * mean
  return Number(Math.max(MIN_MULTIPLIER, Math.min(MAX_MULTIPLIER, raw)).toFixed(6))
}

interface OutcomeCount {
  outcome: MemoryAttributionOutcome
  cnt: number
  weightSum: number
}

function summarizeReliability(sourceKind: MemoryAttributionSourceKind, outcomes: readonly OutcomeCount[]): MemoryReliabilitySummary {
  let alpha = PRIOR_ALPHA
  let beta = PRIOR_BETA
  let sampleCount = 0
  let totalLogged = 0

  for (const { outcome, cnt, weightSum } of outcomes) {
    totalLogged += cnt
    if (outcome === 'used_approved') {
      alpha += weightSum
      sampleCount += cnt
    } else if (outcome === 'used_implicit' && sourceKind !== 'page') {
      alpha += weightSum
      sampleCount += weightSum
    } else if (outcome === 'rejected') {
      beta += weightSum
      sampleCount += cnt
    } else if (outcome === 'edited') {
      alpha += 0.3 * weightSum
      beta += 0.7 * weightSum
      sampleCount += cnt
    }
  }

  const alphaRounded = Number(alpha.toFixed(6))
  const betaRounded = Number(beta.toFixed(6))
  const mean = Number((alphaRounded / (alphaRounded + betaRounded)).toFixed(6))
  const effectiveSamples = Math.floor(sampleCount)
  const quarantined = effectiveSamples >= MIN_SAMPLES_FOR_ADJUSTMENT && mean < CAUSAL_QUARANTINE_MEAN_THRESHOLD
  const multiplier = computeReliabilityMultiplier(mean, effectiveSamples)
  return {
    alpha: alphaRounded,
    beta: betaRounded,
    mean,
    sampleCount: Number(sampleCount.toFixed(4)),
    totalLogged,
    multiplier,
    quarantined,
  }
}

/**
 * Bayesian Beta(alpha, beta) attribution ledger backed by `memory_attributions` (`039-schema-unification.ts`).
 * Prior: Beta(2, 2) (mean 0.5).
 */
export class MemoryAttributionLedger {
  private readonly db: DatabaseSync | null
  private readonly nowMs: () => number
  private readonly fallbackRecords: MemoryAttributionRecord[] = []
  private weightedSchemaReady = false
  private hasAnyForKindStmt?: ReturnType<DatabaseSync['prepare']>

  constructor(db: DatabaseSync | null, nowMs: () => number = () => Date.now()) {
    this.db = db
    this.nowMs = nowMs
  }

  private resolveTableMode(): 'missing' | 'no_weight' | 'with_weight' {
    if (!this.db) return 'missing'
    // Legacy tables can be upgraded while this ledger is alive. Cache only the final schema.
    if (this.weightedSchemaReady) return 'with_weight'
    try {
      const cols = this.db.prepare('PRAGMA table_info(memory_attributions)').all() as Array<{ name?: string }>
      if (!cols.length) return 'missing'
      this.weightedSchemaReady = cols.some(c => c.name === 'weight')
      return this.weightedSchemaReady ? 'with_weight' : 'no_weight'
    } catch {
      return 'missing'
    }
  }

  private hasTable(): boolean {
    return this.resolveTableMode() !== 'missing'
  }

  private hasWeightColumn(): boolean {
    return this.resolveTableMode() === 'with_weight'
  }

  recordOutcome(input: RecordAttributionOutcomeInput): MemoryAttributionRecord {
    const now = input.nowMs ?? this.nowMs()
    const defaultWeight = input.outcome === 'used_implicit' ? IMPLICIT_GROUNDED_ATTRIBUTION_WEIGHT : 1.0
    const weight = typeof input.weight === 'number' && Number.isFinite(input.weight) && input.weight > 0
      ? Number(Math.min(2.0, input.weight).toFixed(4))
      : defaultWeight
    const rec: MemoryAttributionRecord = {
      attributionId: input.attributionId?.trim() || `attr_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      owner: input.owner,
      brain: input.brain,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      conversationId: input.conversationId ?? null,
      outcome: input.outcome,
      weight,
      createdAt: Math.trunc(now),
    }

    if (this.hasTable() && this.db) {
      if (this.hasWeightColumn()) {
        this.db.prepare(`
          INSERT INTO memory_attributions (
            attribution_id, owner, brain, source_kind, source_id, conversation_id, outcome, weight, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          rec.attributionId,
          rec.owner,
          rec.brain,
          rec.sourceKind,
          rec.sourceId,
          rec.conversationId,
          rec.outcome,
          rec.weight,
          rec.createdAt,
        )
      } else if (rec.outcome !== 'used_implicit' && rec.sourceKind !== 'evolution_rule') {
        this.db.prepare(`
          INSERT INTO memory_attributions (
            attribution_id, owner, brain, source_kind, source_id, conversation_id, outcome, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          rec.attributionId,
          rec.owner,
          rec.brain,
          rec.sourceKind,
          rec.sourceId,
          rec.conversationId,
          rec.outcome,
          rec.createdAt,
        )
      } else {
        this.fallbackRecords.push(rec)
      }
    } else {
      if (this.fallbackRecords.length >= 2000) {
        this.fallbackRecords.shift()
      }
      this.fallbackRecords.push(rec)
    }
    return rec
  }

  getReliabilities(
    owner: string,
    sourceKind: MemoryAttributionSourceKind,
    sourceIds: readonly string[],
  ): ReadonlyMap<string, MemoryReliabilitySummary> {
    const ids = new Set(sourceIds)
    const summaries = new Map<string, MemoryReliabilitySummary>()
    if (ids.size === 0) return summaries
    const bySource = new Map<string, OutcomeCount[]>()
    const add = (id: string, row: OutcomeCount) => {
      const rows = bySource.get(id)
      if (rows) rows.push(row)
      else bySource.set(id, [row])
    }
    const tableMode = this.resolveTableMode()
    if (this.db && tableMode !== 'missing') {
      this.hasAnyForKindStmt ??= this.db.prepare('SELECT 1 FROM memory_attributions WHERE owner = ? AND source_kind = ? LIMIT 1')
      const hasAnyForKind = Boolean(this.hasAnyForKindStmt.get(owner, sourceKind))
      if (hasAnyForKind) {
        const weightSum = tableMode === 'with_weight' ? 'SUM(COALESCE(weight, 1.0))' : 'COUNT(*)'
        const rows = this.db.prepare(`
          SELECT source_id, outcome, COUNT(*) AS cnt, ${weightSum} AS weightSum
          FROM memory_attributions
          WHERE owner = ? AND source_kind = ? AND source_id IN (SELECT value FROM json_each(?))
          GROUP BY source_id, outcome
        `).all(owner, sourceKind, JSON.stringify([...ids]))
        for (const row of rows) {
          add(String(row.source_id), {
            outcome: row.outcome as MemoryAttributionOutcome,
            cnt: Number(row.cnt),
            weightSum: Number(row.weightSum),
          })
        }
      }
    }
    for (const rec of this.fallbackRecords) {
      if (rec.owner === owner && rec.sourceKind === sourceKind && ids.has(rec.sourceId)) {
        add(rec.sourceId, { outcome: rec.outcome, cnt: 1, weightSum: rec.weight })
      }
    }
    for (const [id, rows] of bySource) summaries.set(id, summarizeReliability(sourceKind, rows))
    return summaries
  }
}
