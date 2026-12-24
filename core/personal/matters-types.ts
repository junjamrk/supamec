import type { DatabaseSync } from 'node:sqlite'
import { immutableSet } from '../sdk/collections.ts'
import type {
  MatterEvidence,
  MatterRecord,
  MatterRelationEdge,
  MatterRelationKind,
  MatterStatus,
} from '../contracts/plan-to-nine.ts'
import type { Ref } from '../domain.ts'
import { extractSpecificTokens } from '../perception/indexing/cjk-fts.ts'
import { extractAnchors } from '../perception/clues/anchors.ts'

export class MatterCycleError extends Error {
  readonly code = 'matter_cycle'
  readonly fromMatterId: string
  readonly toMatterId: string
  readonly kind: MatterRelationKind

  constructor(fromMatterId: string, toMatterId: string, kind: MatterRelationKind = 'wait') {
    super(`Cannot add ${kind} relation ${fromMatterId} -> ${toMatterId}: would create a cycle`)
    this.name = 'MatterCycleError'
    this.fromMatterId = fromMatterId
    this.toMatterId = toMatterId
    this.kind = kind
  }
}

export interface UpsertMatterInput {
  readonly matterId?: string
  readonly owner: string
  readonly title: string
  readonly summary?: string
  readonly status?: MatterStatus
  readonly urgency?: 'low' | 'normal' | 'high'
  readonly category?: 'work' | 'life'
  readonly primarySessionId?: string
  readonly sessionIds?: readonly string[]
  readonly sourceIds?: readonly string[]
  readonly counterpartRefs?: readonly (Ref | string)[]
  readonly entityRefs?: readonly (Ref | string)[]
  readonly clueFrameId?: string | null
  readonly dueAtMs?: number | null
  readonly snoozedUntilMs?: number | null
  /** What the matter goes back to when its snooze ends. */
  readonly resumeStatus?: MatterStatus
  readonly evidence?: readonly MatterEvidence[]
  readonly touchedByUntrustedSource?: boolean
  readonly legacyOrigin?: string
  readonly legacyId?: string
  readonly nowMs?: number
}

export interface MatterCandidateMatch {
  readonly matter: MatterRecord
  readonly score: number
  readonly matchedFacets: readonly string[]
  readonly via: 'fts5' | 'facets' | 'similarity' | 'hybrid'
}

/** Optional OS-native / embedding similarity port (never required; FTS5 + facets is default). */
export interface MatterSimilarityPort {
  score(queryText: string, candidates: readonly { id: string; text: string }[]): Map<string, number>
}

export interface MatterScheduleShift {
  readonly fromMatterId: string
  readonly toMatterId: string
  readonly previousDueAtMs: number | null
  readonly currentDueAtMs: number
  readonly hadPreviousDate: boolean
}

export const TERMINAL_MATTER_STATUSES: ReadonlySet<MatterStatus> = immutableSet<MatterStatus>([
  'resolved',
  'cancelled',
  'ignored',
])

export function isTerminalMatterStatus(status: string): boolean {
  return TERMINAL_MATTER_STATUSES.has(status as MatterStatus)
}

export function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
}

export function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

export function uniqueStrings(items: readonly (string | undefined | null)[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (!item) continue
    const clean = item.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

/**
 * Normalizes write-time matter facet tags (CJK/EN tokens + hard anchors + counterparts)
 * so cross-app ID-less queries (e.g. "蓝桥合同" across chat & email) nominate reliably.
 */
export function extractMatterFacets(input: {
  readonly title: string
  readonly summary?: string
  readonly entityRefs?: readonly (Ref | string)[]
  readonly counterpartRefs?: readonly (Ref | string)[]
}): string[] {
  const facets = new Set<string>()
  const combined = `${input.title} ${input.summary ?? ''}`
  for (const tok of extractSpecificTokens(combined)) {
    facets.add(tok)
  }
  for (const anchor of extractAnchors(combined)) {
    facets.add(anchor.toLowerCase())
  }
  for (const ref of input.entityRefs ?? []) {
    for (const anchor of extractAnchors(String(ref))) {
      facets.add(anchor.toLowerCase())
    }
    const clean = String(ref).trim().toLowerCase()
    if (clean) facets.add(clean)
  }
  for (const cp of input.counterpartRefs ?? []) {
    const clean = String(cp).trim().toLowerCase()
    if (clean) facets.add(clean)
  }
  return [...facets].slice(0, 64)
}

export function normalizeRelation(edge: MatterRelationEdge): MatterRelationEdge {
  if (edge.kind === 'conflict' && edge.fromMatterId > edge.toMatterId) {
    return {
      ...edge,
      fromMatterId: edge.toMatterId,
      toMatterId: edge.fromMatterId,
    }
  }
  return edge
}

/** Syncs a single matter's CJK-bigram + alphanumeric tokens into the `matter_fts` index. */
export function syncMatterFtsRow(
  db: DatabaseSync,
  input: {
    readonly matterId: string
    readonly owner: string
    readonly title: string
    readonly summary: string
    readonly facets: readonly string[]
  },
): void {
  if (!hasTable(db, 'matter_fts')) return
  const titleTokens = extractSpecificTokens(input.title).join(' ')
  const summaryTokens = extractSpecificTokens(input.summary).join(' ')
  const facetsText = input.facets.join(' ')
  db.prepare('DELETE FROM matter_fts WHERE owner = ? AND matter_id = ?').run(input.owner, input.matterId)
  db.prepare(
    'INSERT INTO matter_fts (matter_id, owner, title, summary, facets) VALUES (?, ?, ?, ?, ?)',
  ).run(
    input.matterId,
    input.owner,
    `${input.title} ${titleTokens}`.trim(),
    `${input.summary} ${summaryTokens}`.trim(),
    facetsText,
  )
}
