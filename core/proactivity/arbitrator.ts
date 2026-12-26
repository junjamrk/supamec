import type { DelegationStore, ProactiveActionTier, QuotaCheckResult } from '../storage/delegation-store.ts'
import type { EventMailboxRecord, EventMailboxStatus, EventMailboxStore, EventTrustOrigin } from '../storage/event-mailbox.ts'
import type { OpenLoopRecord, UnifiedLoopLedger, UnifiedLoopRecord } from './unified-loops.ts'
export const DEFAULT_PER_ROUTINE_HOURLY_CAP = 3
export const DEFAULT_GLOBAL_HOURLY_CAP = 10

export type ProactiveUrgency = 'low' | 'normal' | 'high' | 'critical'
export type BusySessionCollisionPolicy = 'steer' | 'merge' | 'skip_if_busy'
export type BusyWakeAction = 'spawn_isolated' | 'steer' | 'merge' | 'skipped_busy'
export type ArbitrationDecision = 'duplicate_skipped' | 'silent' | 'note' | 'notify' | 'wake' | 'deferred'

export interface ProactiveArbitratorDeps {
  delegations: DelegationStore
  mailbox: EventMailboxStore
  openLoops?: UnifiedLoopLedger
  nowMs?: () => number
}

export interface ProactiveCandidate {
  owner: string
  routineId: string
  sourceId: string
  accountId?: string
  streamRef?: string
  logicalEventKey: string
  sourceRevision?: string
  trustOrigin?: EventTrustOrigin
  title: string
  summary?: string
  urgency?: ProactiveUrgency
  desiredTier?: ProactiveActionTier
  entityKeys?: string[]
  artifactRef?: string
  dedupeKey?: string
  excludeLoopIds?: readonly string[]
}

export interface BusySessionContext {
  isBusy: boolean
  activeSessionId?: string
  collisionPolicy?: BusySessionCollisionPolicy
}

export interface AttentionContext {
  deferOnQuota?: boolean
  mutedTopics?: string[]
  perRoutineHourlyCap?: number
  globalHourlyCap?: number
  busySession?: BusySessionContext
}

export interface ProactiveWakeDirective {
  hiddenSession: true
  sessionOrigin: 'proactive_wake'
  busyAction: BusyWakeAction
  targetSessionId?: string
}

export interface ArbitrationResult {
  decision: ArbitrationDecision
  reason?: string
  routeDecision: string | null
  interruptUser: boolean
  mailboxRecord: EventMailboxRecord
  quota?: QuotaCheckResult
  quotaDowngraded?: boolean
  quotaReason?: QuotaCheckResult['reason']
  wakeDirective?: ProactiveWakeDirective
}

function isTerminalMailboxStatus(status: EventMailboxStatus): boolean {
  switch (status) {
    case 'baseline_skipped':
    case 'suppressed_silent':
    case 'noted':
    case 'notified':
    case 'delegated':
    case 'completed':
      return true
    case 'ingested':
    case 'failed':
      return false
  }
}

function isClosedLoop(loop: OpenLoopRecord | UnifiedLoopRecord): boolean {
  if (loop.state === 'done' || loop.state === 'ignored' || loop.closedAt !== null) return true
  return 'unifiedState' in loop && (loop.unifiedState === 'done' || loop.unifiedState === 'ignored')
}

function isActiveLoop(loop: OpenLoopRecord | UnifiedLoopRecord): boolean {
  return !isClosedLoop(loop) && loop.supersededById === null
}

function matchesMutedTopic(candidate: ProactiveCandidate, mutedTopics?: readonly string[]): boolean {
  if (!mutedTopics?.length) return false
  const haystack = `${candidate.title}\n${candidate.summary ?? ''}`.toLowerCase()
  for (const rawTopic of mutedTopics) {
    const topic = rawTopic.trim().toLowerCase()
    if (topic.length > 0 && haystack.includes(topic)) return true
  }
  return false
}

export class ProactiveArbitrator {
  private readonly delegations: DelegationStore
  private readonly mailbox: EventMailboxStore
  private readonly openLoops?: UnifiedLoopLedger
  private readonly nowMs: () => number

  constructor(deps: ProactiveArbitratorDeps) {
    this.delegations = deps.delegations
    this.mailbox = deps.mailbox
    this.openLoops = deps.openLoops
    this.nowMs = deps.nowMs ?? (() => Date.now())
  }

  private isResolvedInOpenLoops(owner: string, candidate: ProactiveCandidate): boolean {
    if (!this.openLoops) return false
    const excluded = new Set(candidate.excludeLoopIds ?? [])
    const keep = <T extends { loopId: string }>(items: readonly T[]): T[] =>
      excluded.size > 0 ? items.filter((item) => !excluded.has(item.loopId)) : [...items]

    const dedupeKey = candidate.dedupeKey?.trim()
    if (dedupeKey) {
      const byDedupe = this.openLoops.getUnifiedByDedupeKey(dedupeKey)
      if (byDedupe && byDedupe.owner === owner && !excluded.has(byDedupe.loopId) && isClosedLoop(byDedupe)) return true
    }

    const keysToCheck = new Set<string>()
    if (dedupeKey) keysToCheck.add(dedupeKey)
    for (const rawKey of candidate.entityKeys ?? []) {
      const key = rawKey.trim()
      if (key) keysToCheck.add(key)
    }
    const artifactRef = candidate.artifactRef?.trim()
    if (artifactRef) keysToCheck.add(artifactRef)

    for (const key of keysToCheck) {
      const byDedupeKey = this.openLoops.getUnifiedByDedupeKey(key)
      if (byDedupeKey && byDedupeKey.owner === owner && !excluded.has(byDedupeKey.loopId) && isClosedLoop(byDedupeKey)) {
        return true
      }
      const matches = keep(this.openLoops.findLoopsByEntityKey(owner, key))
      if (matches.length > 0 && matches.some(isClosedLoop) && !matches.some(isActiveLoop)) return true
    }

    if (keysToCheck.size > 0) {
      const allLoops = keep(this.openLoops.listUnifiedLoops(owner))
      for (const key of keysToCheck) {
        const refMatches = allLoops.filter(
          (l) =>
            l.sourceRef === key
            || l.entityKey === key
            || l.dedupeKey === key
            || l.originId === key
            || (artifactRef !== undefined && key === artifactRef && l.stream === artifactRef),
        )
        if (refMatches.length > 0 && refMatches.some(isClosedLoop) && !refMatches.some(isActiveLoop)) {
          return true
        }
      }
    }
    return false
  }

  private isResolvedInDelegations(owner: string, candidate: ProactiveCandidate): boolean {
    const artifactRef = candidate.artifactRef?.trim()
    const logicalKey = candidate.logicalEventKey.trim()

    if (artifactRef) {
      const byArtifact = this.delegations.listByOwner(owner, { state: 'receipt_verified', artifactRef, limit: 10 })
      if (byArtifact.some(rec => rec.triggerId === candidate.routineId && rec.sourceId === candidate.sourceId && rec.logicalEventKey !== logicalKey)) return true
    }

    const verified = this.delegations.listByOwner(owner, { state: 'receipt_verified', limit: 200 })
    const entityKeys = (candidate.entityKeys ?? []).map((k) => k.trim()).filter(Boolean)

    return verified.some((rec) => {
      if (rec.triggerId !== candidate.routineId || rec.sourceId !== candidate.sourceId) return false
      if (rec.logicalEventKey === logicalKey) return rec.sourceRevision === (candidate.sourceRevision ?? 'v1')
      if (artifactRef && (rec.artifactRef === artifactRef || rec.receipt?.artifactRef === artifactRef || rec.receipt?.externalId === artifactRef)) {
        return true
      }
      return entityKeys.length > 0 && entityKeys.some((ek) => rec.artifactRef === ek || rec.receipt?.artifactRef === ek)
    })
  }

  arbitrate(candidate: ProactiveCandidate, attentionContext: AttentionContext = {}): ArbitrationResult {
    const now = this.nowMs()
    const owner = candidate.owner.trim() || 'default'
    const urgency: ProactiveUrgency = candidate.urgency ?? 'normal'

    // Intake belongs to the source. Each subscribed routine owns its own delivery
    // status and lease, even if another routine muted or completed this event.
    const intake = this.mailbox.getByLogicalKey(owner, candidate.sourceId, candidate.logicalEventKey, candidate.accountId)
      ?? (candidate.accountId ? this.mailbox.getByLogicalKey(owner, candidate.sourceId, candidate.logicalEventKey) : null)
    if (intake?.status === 'baseline_skipped') {
      return { decision: 'duplicate_skipped', reason: 'baseline_skipped', routeDecision: intake.routeDecision,
        interruptUser: false, mailboxRecord: intake }
    }
    const deliveryKey = 'routine:' + JSON.stringify([
      candidate.routineId, candidate.sourceRevision?.trim() || 'v1', encodeURIComponent(candidate.logicalEventKey.trim()),
    ])
    const { record: initialRecord } = this.mailbox.ingestOrGet({
      owner,
      sourceId: candidate.sourceId,
      accountId: candidate.accountId,
      logicalEventKey: deliveryKey,
      streamRef: candidate.streamRef ?? candidate.sourceId,
      trustOrigin: intake?.trustOrigin ?? candidate.trustOrigin ?? 'external_untrusted',
      payload: {
        routineId: candidate.routineId,
        title: candidate.title,
        summary: candidate.summary ?? null,
        artifactRef: candidate.artifactRef ?? null,
        dedupeKey: candidate.dedupeKey ?? null,
      },
      nowMs: now,
    })

    if (isTerminalMailboxStatus(initialRecord.status)) {
      return {
        decision: 'duplicate_skipped',
        reason: 'duplicate_skipped',
        routeDecision: initialRecord.routeDecision,
        interruptUser: false,
        mailboxRecord: initialRecord,
      }
    }

    const transition = (status: EventMailboxStatus, routeDecision: string): EventMailboxRecord => {
      const routed = this.mailbox.transitionStatus(initialRecord.mailboxId, { status, routeDecision, nowMs: now })
      if (intake && !intake.delegationId && intake.status !== 'completed' && intake.status !== 'failed') {
        const multiple = intake.status !== 'ingested'
        this.mailbox.transitionStatus(intake.mailboxId, {
          status: multiple || status === 'delegated' ? 'noted' : status,
          routeDecision: multiple ? 'routine_fanout' : routeDecision, nowMs: now,
        })
      }
      return routed ?? initialRecord
    }

    if (this.isResolvedInOpenLoops(owner, candidate) || this.isResolvedInDelegations(owner, candidate)) {
      return {
        decision: 'silent',
        reason: 'already_resolved',
        routeDecision: 'already_resolved',
        interruptUser: false,
        mailboxRecord: transition('suppressed_silent', 'already_resolved'),
      }
    }

    if (matchesMutedTopic(candidate, attentionContext.mutedTopics)) {
      return {
        decision: 'silent',
        reason: 'muted_topic',
        routeDecision: 'muted_topic',
        interruptUser: false,
        mailboxRecord: transition('suppressed_silent', 'muted_topic'),
      }
    }

    const targetTier: ProactiveActionTier = candidate.desiredTier ?? (urgency === 'low' ? 'note' : 'notify')

    const busy = attentionContext.busySession
    if (targetTier === 'wake' && busy?.isBusy && busy.collisionPolicy === 'skip_if_busy') {
      const quota = this.delegations.consumeHourlyQuota({
        owner,
        routineId: candidate.routineId,
        actionTier: 'note',
        logicalEventKey: deliveryKey,
        perRoutineHourlyCap: attentionContext.perRoutineHourlyCap ?? DEFAULT_PER_ROUTINE_HOURLY_CAP,
        globalHourlyCap: attentionContext.globalHourlyCap ?? DEFAULT_GLOBAL_HOURLY_CAP,
        nowMs: now,
      })
      const wakeDirective: ProactiveWakeDirective = {
        hiddenSession: true,
        sessionOrigin: 'proactive_wake',
        busyAction: 'skipped_busy',
        ...(busy.activeSessionId ? { targetSessionId: busy.activeSessionId } : {}),
      }
      return {
        decision: 'note',
        reason: 'skipped_busy',
        routeDecision: 'skipped_busy',
        interruptUser: false,
        quota,
        quotaDowngraded: false,
        wakeDirective,
        mailboxRecord: transition('noted', 'skipped_busy'),
      }
    }

    const quota = this.delegations.consumeHourlyQuota({
      owner,
      routineId: candidate.routineId,
      actionTier: targetTier,
      logicalEventKey: deliveryKey,
      perRoutineHourlyCap: attentionContext.perRoutineHourlyCap ?? DEFAULT_PER_ROUTINE_HOURLY_CAP,
      globalHourlyCap: attentionContext.globalHourlyCap ?? DEFAULT_GLOBAL_HOURLY_CAP,
      nowMs: now,
    })

    if (!quota.allowed) {
      const routeDecision = quota.reason ?? 'quota_downgraded'
      // A durable source will retry the same delivery. A terminal note here
      // would turn every later attempt into a duplicate.
      if (attentionContext.deferOnQuota) {
        return { decision:'deferred', reason:routeDecision, routeDecision, interruptUser:false,
          quota, mailboxRecord:initialRecord }
      }
      return {
        decision: 'note',
        reason: routeDecision,
        routeDecision,
        interruptUser: false,
        quota,
        quotaDowngraded: true,
        quotaReason: quota.reason,
        mailboxRecord: transition('noted', routeDecision),
      }
    }

    if (targetTier === 'note') {
      return {
        decision: 'note',
        reason: 'note',
        routeDecision: 'note',
        interruptUser: false,
        quota,
        quotaDowngraded: false,
        mailboxRecord: transition('noted', 'note'),
      }
    }

    if (targetTier === 'notify') {
      return {
        decision: 'notify',
        reason: 'notify',
        routeDecision: 'notify',
        interruptUser: true,
        quota,
        quotaDowngraded: false,
        mailboxRecord: transition('notified', 'notify'),
      }
    }

    let wakeDirective: ProactiveWakeDirective
    let routeDecision: string
    if (busy?.isBusy && busy.collisionPolicy === 'steer') {
      wakeDirective = {
        hiddenSession: true,
        sessionOrigin: 'proactive_wake',
        busyAction: 'steer',
        ...(busy.activeSessionId ? { targetSessionId: busy.activeSessionId } : {}),
      }
      routeDecision = 'steer'
    } else if (busy?.isBusy && busy.collisionPolicy === 'merge') {
      wakeDirective = {
        hiddenSession: true,
        sessionOrigin: 'proactive_wake',
        busyAction: 'merge',
        ...(busy.activeSessionId ? { targetSessionId: busy.activeSessionId } : {}),
      }
      routeDecision = 'merge'
    } else {
      wakeDirective = {
        hiddenSession: true,
        sessionOrigin: 'proactive_wake',
        busyAction: 'spawn_isolated',
      }
      routeDecision = 'spawn_isolated'
    }

    return {
      decision: 'wake',
      reason: routeDecision,
      routeDecision,
      interruptUser: false,
      quota,
      quotaDowngraded: false,
      wakeDirective,
      mailboxRecord: transition('delegated', routeDecision),
    }
  }
}
