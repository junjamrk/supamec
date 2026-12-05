import type { Obligation } from '../domain.ts'
import type {
  ConfidenceLevel,
  FunnelCandidate,
  FunnelTier,
  UrgencyLevel,
} from '../storage/super-agent.ts'

export type { ConfidenceLevel, FunnelTier, UrgencyLevel }

export interface FunnelClassificationInput {
  state: Obligation['state'] | 'open' | 'promoted' | 'dismissed' | 'muted'
  priority?: Obligation['priority']
  category?: Obligation['category']
  confidence?: ConfidenceLevel
  urgency?: UrgencyLevel
  isBroadcast?: boolean
  isAmbientMention?: boolean
  isUnknownCard?: boolean
  hasConflict?: boolean
  dueAt?: string | null
  nowMs?: number
  sorActive?: boolean
}

const IMMEDIATE_DUE_WINDOW_MS = 2 * 3_600_000

/**
 * Deterministic L0–L3 report funnel:
 * - L0: done, ignored, dismissed, muted (0 interruption)
 * - L1: immediate urgent & high-confidence active item (desktop notification + badge)
 * - L2: clear today obligation (`pending_me` / `waiting_other`, digest-only, no popup)
 * - L3: low-confidence / `@all` / ambient mention / unknown card / conflict (folded drawer, never pops up)
 */
export function classifyFunnelTier(input: FunnelClassificationInput): FunnelTier {
  if (
    input.state === 'done'
    || input.state === 'ignored'
    || input.state === 'dismissed'
    || input.state === 'muted'
  ) {
    return 'L0'
  }
  if (input.sorActive === false) return 'L0'
  if (
    input.hasConflict
    || input.isUnknownCard
    || input.isAmbientMention
    || input.confidence === 'low'
  ) {
    return 'L3'
  }
  if (input.isBroadcast && input.urgency !== 'immediate' && input.priority !== 'P0') {
    return 'L3'
  }
  const conf: ConfidenceLevel = input.confidence ?? 'high'
  const dueMs = input.dueAt ? Date.parse(input.dueAt) : Number.NaN
  const overdueOrImminent =
    input.nowMs !== undefined
    && Number.isFinite(dueMs)
    && dueMs - input.nowMs <= IMMEDIATE_DUE_WINDOW_MS
  if (
    conf === 'high'
    && (
      input.priority === 'P0'
      || input.urgency === 'immediate'
      || ((input.category === 'oncall' || input.category === 'security') && input.priority === 'P1')
      || (overdueOrImminent && input.state === 'pending_me')
    )
  ) {
    return 'L1'
  }
  return 'L2'
}

export interface FunnelItem<T = Obligation> {
  tier: Exclude<FunnelTier, 'L0'>
  kind: 'obligation' | 'candidate'
  id: string
  title: string
  project: string
  category: string
  confidence: ConfidenceLevel
  urgency: UrgencyLevel
  freshness?: 'FRESH' | 'SWR' | 'EXPIRED' | 'UNVERIFIED'
  checkedAt?: string | null
  dueAt?: string | null
  reason?: string
  item?: T
  candidate?: FunnelCandidate
}

export interface GradedFunnelView<T = Obligation> {
  L1: FunnelItem<T>[]
  L2: FunnelItem<T>[]
  L3: FunnelItem<T>[]
  done_today: T[]
  snoozed: T[]
  counts: {
    L1: number
    L2: number
    L3: number
    done_today: number
    snoozed: number
    total_open: number
    sensitivity_blocked: number
  }
}

export function buildFunnelView<T extends Obligation & { project?: string, confidence?: ConfidenceLevel, urgency?: UrgencyLevel, tier?: FunnelTier, freshness?: 'FRESH' | 'SWR' | 'EXPIRED' | 'UNVERIFIED', checkedAt?: string | null }>(
  obligations: readonly T[],
  candidates: readonly FunnelCandidate[],
  nowMs: number,
  sensitivityBlocked = 0,
): GradedFunnelView<T> {
  const L1: FunnelItem<T>[] = []
  const L2: FunnelItem<T>[] = []
  const L3: FunnelItem<T>[] = []
  const done_today: T[] = []
  const snoozed: T[] = []

  const seenEntityKeys = new Set<string>()
  for (const ob of obligations) {
    if (ob.state === 'done') {
      done_today.push(ob)
      if (ob.entityKey) seenEntityKeys.add(ob.entityKey)
      continue
    }
    if (ob.state === 'snoozed') {
      snoozed.push(ob)
      if (ob.entityKey) seenEntityKeys.add(ob.entityKey)
      continue
    }
    if (ob.state === 'ignored') {
      if (ob.entityKey) seenEntityKeys.add(ob.entityKey)
      continue
    }
    if (ob.entityKey) seenEntityKeys.add(ob.entityKey)
    const computedTier = classifyFunnelTier({
      state: ob.state,
      priority: ob.priority,
      category: ob.category,
      confidence: ob.confidence ?? 'high',
      urgency: ob.urgency,
      dueAt: ob.dueAt ?? null,
      nowMs,
    })
    const tier: FunnelTier = computedTier === 'L0' ? 'L0' : ob.tier === 'L3' ? 'L3' : computedTier
    if (tier === 'L0') continue
    const entry: FunnelItem<T> = {
      tier,
      kind: 'obligation',
      id: ob.id,
      title: ob.conclusion,
      project: ob.project ?? 'default',
      category: ob.category,
      confidence: ob.confidence ?? 'high',
      urgency: ob.urgency ?? (ob.priority === 'P0' ? 'immediate' : ob.priority === 'P1' ? 'today' : 'soon'),
      freshness: ob.freshness ?? (ob.systemOfRecord === 'chat' ? 'UNVERIFIED' : 'FRESH'),
      checkedAt: ob.checkedAt ?? null,
      dueAt: ob.dueAt ?? null,
      reason: ob.priorityReason,
      item: ob,
    }
    if (tier === 'L1') L1.push(entry)
    else if (tier === 'L2') L2.push(entry)
    else L3.push(entry)
  }

  for (const c of candidates) {
    if (c.state !== 'open' && c.state !== 'promoted') continue
    if (c.entityKey && seenEntityKeys.has(c.entityKey)) continue
    const entry: FunnelItem<T> = {
      tier: c.state === 'promoted' && c.tier === 'L3' ? 'L2' : c.tier,
      kind: 'candidate',
      id: c.id,
      title: c.title,
      project: c.project,
      category: c.sourceKind,
      confidence: c.confidence,
      urgency: c.urgency,
      freshness: 'UNVERIFIED',
      dueAt: c.dueAt,
      reason: c.reason,
      candidate: c,
    }
    if (entry.tier === 'L1') L1.push(entry)
    else if (entry.tier === 'L2') L2.push(entry)
    else L3.push(entry)
  }

  return {
    L1,
    L2,
    L3,
    done_today,
    snoozed,
    counts: {
      L1: L1.length,
      L2: L2.length,
      L3: L3.length,
      done_today: done_today.length,
      snoozed: snoozed.length,
      total_open: L1.length + L2.length + L3.length,
      sensitivity_blocked: sensitivityBlocked,
    },
  }
}
