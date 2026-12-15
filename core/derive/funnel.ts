import type { Obligation } from '../domain.ts'
import type { ConfidenceLevel, FunnelCandidate, FunnelTier, UrgencyLevel } from '../storage/funnel.ts'

export type { ConfidenceLevel, FunnelTier, UrgencyLevel }

/** 8 internal perception stages (`S0–S7`), mapped deterministically onto the 4 semantic dispositions. */
export type FunnelStage = 'S0' | 'S1' | 'S2' | 'S3' | 'S4' | 'S5' | 'S6' | 'S7'
export type FunnelDisposition = 'suppress' | 'brief' | 'ledger' | 'interrupt'

export const STAGE_TO_DISPOSITION: Record<FunnelStage, FunnelDisposition> = {
  S0: 'suppress',
  S1: 'suppress',
  S2: 'brief',
  S3: 'brief',
  S4: 'ledger',
  S5: 'ledger',
  S6: 'interrupt',
  S7: 'interrupt',
}

export function stageToDisposition(stage: FunnelStage): FunnelDisposition {
  return STAGE_TO_DISPOSITION[stage]
}

export function tierToDisposition(tier: FunnelTier): FunnelDisposition {
  switch (tier) {
    case 'L0': return 'suppress'
    case 'L3': return 'brief'
    case 'L2': return 'ledger'
    case 'L1': return 'interrupt'
  }
}

export function dispositionToTier(disposition: FunnelDisposition): FunnelTier {
  switch (disposition) {
    case 'suppress': return 'L0'
    case 'brief': return 'L3'
    case 'ledger': return 'L2'
    case 'interrupt': return 'L1'
  }
}

export interface FunnelClassificationInput {
  urgentCategories?: readonly string[]
  state: Obligation['state'] | 'open' | 'promoted' | 'dismissed' | 'muted'
  priority?: Obligation['priority']
  category?: Obligation['category']
  confidence?: ConfidenceLevel
  urgency?: UrgencyLevel
  isBroadcast?: boolean
  isAmbientMention?: boolean
  isUnknownCard?: boolean
  hasConflict?: boolean
  isSuppressed?: boolean
  isDuplicate?: boolean
  isEcho?: boolean
  sensitivityBlocked?: boolean
  dueAt?: string | null
  nowMs?: number
  sorActive?: boolean
}

const IMMEDIATE_DUE_WINDOW_MS = 2 * 3_600_000
/**
 * Deterministic internal `S0–S7` perception funnel:
 * - `S0` -> `suppress`: terminal/closed/ignored/muted/inactive SoR
 * - `S1` -> `suppress`: duplicate, anti-ping-pong echo, explicit suppression, or sensitivity-blocked
 * - `S2` -> `brief`: low-confidence, unknown card, or conflict (digest/brief drawer, never pops up)
 * - `S3` -> `brief`: broadcast (`@all`) or ambient mention (digest/brief summary)
 * - `S4` -> `ledger`: waiting on other or snoozed (desk ledger, no popup)
 * - `S5` -> `ledger`: clear actionable obligation (`pending_me`, desk ledger, no popup)
 * - `S6` -> `interrupt`: imminent deadline or high-priority incident/security `P1`
 * - `S7` -> `interrupt`: critical `P0` or `immediate` urgency high-confidence item
 */
export function classifyFunnelStage(input: FunnelClassificationInput): { stage: FunnelStage, disposition: FunnelDisposition } {
  if (input.isSuppressed || input.isDuplicate || input.isEcho || input.sensitivityBlocked) {
    return { stage: 'S1', disposition: 'suppress' }
  }
  if (
    input.state === 'done'
    || input.state === 'ignored'
    || input.state === 'dismissed'
    || input.state === 'muted'
    || input.sorActive === false
  ) {
    return { stage: 'S0', disposition: 'suppress' }
  }
  if (input.hasConflict || input.isUnknownCard || input.confidence === 'low') {
    return { stage: 'S2', disposition: 'brief' }
  }
  if (input.isAmbientMention || (input.isBroadcast && input.urgency !== 'immediate' && input.priority !== 'P0')) {
    return { stage: 'S3', disposition: 'brief' }
  }
  const conf: ConfidenceLevel = input.confidence ?? 'high'
  const dueMs = input.dueAt ? Date.parse(input.dueAt) : Number.NaN
  const overdueOrImminent =
    input.nowMs !== undefined
    && Number.isFinite(dueMs)
    && dueMs - input.nowMs <= IMMEDIATE_DUE_WINDOW_MS
  if (conf === 'high' && (input.priority === 'P0' || input.urgency === 'immediate')) {
    return { stage: 'S7', disposition: 'interrupt' }
  }
  const cat = input.category?.trim().toLowerCase() ?? ''
  if (
    conf === 'high'
    && (
      ((cat === 'incident' || cat === 'security' || input.urgentCategories?.includes(cat)) && input.priority === 'P1')
      || (overdueOrImminent && input.state === 'pending_me')
    )
  ) {
    return { stage: 'S6', disposition: 'interrupt' }
  }
  if (input.state === 'snoozed' || input.state === 'waiting_other') {
    return { stage: 'S4', disposition: 'ledger' }
  }
  return { stage: 'S5', disposition: 'ledger' }
}

export function classifyFunnelDisposition(input: FunnelClassificationInput): FunnelDisposition {
  return classifyFunnelStage(input).disposition
}

/** Internal tier adapter preserved for existing internal callers (`L0`=`suppress`, `L1`=`interrupt`, `L2`=`ledger`, `L3`=`brief`). */
export function classifyFunnelTier(input: FunnelClassificationInput): FunnelTier {
  return dispositionToTier(classifyFunnelStage(input).disposition)
}

export interface FunnelItem<T = Obligation> {
  stage: FunnelStage
  disposition: Exclude<FunnelDisposition, 'suppress'>
  tier: Exclude<FunnelTier, 'L0'>
  kind: 'obligation' | 'candidate'
  id: string
  title: string
  project: string
  category: string
  confidence: ConfidenceLevel
  urgency: UrgencyLevel
  stream?: string | null
  state?: string
  priority?: Obligation['priority']
  pendingSince?: string
  freshness?: 'FRESH' | 'SWR' | 'EXPIRED' | 'UNVERIFIED'
  checkedAt?: string | null
  dueAt?: string | null
  reason?: string
  item?: T
  candidate?: FunnelCandidate
}

export interface GradedFunnelView<T = Obligation> {
  dispositions: {
    interrupt: FunnelItem<T>[]
    ledger: FunnelItem<T>[]
    brief: FunnelItem<T>[]
  }
  L1: FunnelItem<T>[]
  L2: FunnelItem<T>[]
  L3: FunnelItem<T>[]
  done_today: T[]
  snoozed: T[]
  counts: {
    interrupt: number
    ledger: number
    brief: number
    suppress: number
    L1: number
    L2: number
    L3: number
    done_today: number
    snoozed: number
    total_open: number
    sensitivity_blocked: number
  }
}

function candidateStage(c: FunnelCandidate, disp: Exclude<FunnelDisposition, 'suppress'>): FunnelStage {
  if (disp === 'interrupt') return c.urgency === 'immediate' ? 'S7' : 'S6'
  if (disp === 'ledger') return 'S5'
  if (c.sourceKind === 'broadcast' || c.sourceKind === 'ambient_mention') return 'S3'
  return 'S2'
}

export function buildFunnelView<T extends Obligation & { project?: string, confidence?: ConfidenceLevel, urgency?: UrgencyLevel, tier?: FunnelTier, freshness?: 'FRESH' | 'SWR' | 'EXPIRED' | 'UNVERIFIED', checkedAt?: string | null }>(
  obligations: readonly T[],
  candidates: readonly FunnelCandidate[],
  nowMs: number,
  sensitivityBlocked = 0,
  urgentCategories?: readonly string[],
): GradedFunnelView<T> {
  const L1: FunnelItem<T>[] = []
  const L2: FunnelItem<T>[] = []
  const L3: FunnelItem<T>[] = []
  const done_today: T[] = []
  const snoozed: T[] = []
  let suppressedCount = Math.max(0, sensitivityBlocked)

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
      suppressedCount += 1
      if (ob.entityKey) seenEntityKeys.add(ob.entityKey)
      continue
    }
    if (ob.entityKey) seenEntityKeys.add(ob.entityKey)
    const classified = classifyFunnelStage({
      urgentCategories,
      state: ob.state,
      priority: ob.priority,
      category: ob.category,
      confidence: ob.confidence ?? 'high',
      urgency: ob.urgency,
      dueAt: ob.dueAt ?? null,
      nowMs,
    })
    const disposition: FunnelDisposition = classified.disposition === 'suppress'
      ? 'suppress'
      : ob.tier === 'L3'
        ? 'brief'
        : classified.disposition
    if (disposition === 'suppress') {
      suppressedCount += 1
      continue
    }
    const stage: FunnelStage = disposition === 'brief' && classified.disposition !== 'brief' ? 'S2' : classified.stage
    const tier = dispositionToTier(disposition) as Exclude<FunnelTier, 'L0'>
    const entry: FunnelItem<T> = {
      stage,
      disposition,
      tier,
      kind: 'obligation',
      id: ob.id,
      title: ob.conclusion,
      project: ob.project ?? 'default',
      category: ob.category,
      confidence: ob.confidence ?? 'high',
      urgency: ob.urgency ?? (ob.priority === 'P0' ? 'immediate' : ob.priority === 'P1' ? 'today' : 'soon'),
      stream: ob.streams[0] ?? null,
      state: ob.state,
      priority: ob.priority,
      pendingSince: ob.pendingSince,
      freshness: ob.freshness ?? (ob.systemOfRecord === 'chat' ? 'UNVERIFIED' : 'FRESH'),
      checkedAt: ob.checkedAt ?? null,
      dueAt: ob.dueAt ?? null,
      reason: ob.priorityReason,
      item: ob,
    }
    if (disposition === 'interrupt') L1.push(entry)
    else if (disposition === 'ledger') L2.push(entry)
    else L3.push(entry)
  }

  for (const c of candidates) {
    if (c.state === 'dismissed' || c.state === 'muted') {
      suppressedCount += 1
      continue
    }
    if (c.state !== 'open' && c.state !== 'promoted') continue
    if (c.entityKey && seenEntityKeys.has(c.entityKey)) continue
    const effectiveTier: Exclude<FunnelTier, 'L0'> = c.state === 'promoted' && c.tier === 'L3' ? 'L2' : c.tier
    const disposition = tierToDisposition(effectiveTier) as Exclude<FunnelDisposition, 'suppress'>
    const stage = candidateStage(c, disposition)
    const entry: FunnelItem<T> = {
      stage,
      disposition,
      tier: effectiveTier,
      kind: 'candidate',
      id: c.id,
      title: c.title,
      project: c.project,
      category: c.sourceKind,
      confidence: c.confidence,
      urgency: c.urgency,
      stream: c.stream,
      state: c.state,
      priority: c.urgency === 'immediate' ? 'P0' : c.urgency === 'today' ? 'P1' : c.urgency === 'fyi' ? 'P3' : 'P2',
      pendingSince: c.occurredAt,
      freshness: 'UNVERIFIED',
      dueAt: c.dueAt,
      reason: c.reason,
      candidate: c,
    }
    if (disposition === 'interrupt') L1.push(entry)
    else if (disposition === 'ledger') L2.push(entry)
    else L3.push(entry)
  }

  return {
    dispositions: {
      interrupt: L1,
      ledger: L2,
      brief: L3,
    },
    L1,
    L2,
    L3,
    done_today,
    snoozed,
    counts: {
      interrupt: L1.length,
      ledger: L2.length,
      brief: L3.length,
      suppress: suppressedCount,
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
