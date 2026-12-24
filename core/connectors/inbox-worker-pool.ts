import type {
  InboxBatchCommitInput,
  InboxBatchLease,
  InboxEntry,
  TrustDomain,
  WarmAgentSessionDescriptor,
} from '../contracts/plan-to-nine.ts'
import type { DecisionLogStore } from '../proactivity/scheduler/decision-log.ts'
import type { ExtendedInboxBatchLease, UnifiedInbox } from './unified-inbox.ts'

export interface BatchProcessOutcome {
  readonly processedEntryIds: readonly string[]
  readonly silentEntryIds?: readonly string[]
  readonly mergeToNextWindowIds?: readonly string[]
  readonly nextWindowDelayMs?: number
  readonly failedEntries?: readonly { readonly inboxId: string; readonly error: string }[]
}

export interface WarmLaneContext {
  readonly laneId: string
  readonly trustDomain: TrustDomain
  readonly warmSessionKey: string
  readonly turnIndex: number
  readonly warmSession?: WarmAgentSessionDescriptor
}

export interface TrustIsolatedWorkerPoolOptions {
  readonly inbox: UnifiedInbox
  readonly owner: string
  /** Clamped to `[1..inbox.policy.maxConcurrentTrustDomains]` (2–4 default for multi-lane pools). */
  readonly maxLanes?: number
  /** Reserve 1 dedicated priority lane so history catch-up never head-of-line blocks live urgent DMs (B2). */
  readonly reserveUrgentLane?: boolean
  readonly urgentMaxPriority?: number
  readonly maxBatchEntries?: number
  readonly nowMs?: () => number
  readonly decisionLog?: DecisionLogStore
  readonly processBatch: (lease: InboxBatchLease, lane: WarmLaneContext) => Promise<BatchProcessOutcome>
  readonly ensureWarmSession?: (trustDomain: TrustDomain) => Promise<WarmAgentSessionDescriptor>
  readonly onError?: (error: unknown, lease?: InboxBatchLease) => void
}

interface ActiveLane {
  readonly laneId: string
  readonly urgentOnly: boolean
  readonly trustDomainId: string
  readonly leaseId: string
  readonly batchWindowKey: string
  readonly startedAtMs: number
  done: Promise<void>
}

interface WarmLaneState {
  readonly trustDomainId: string
  readonly trusted: boolean
  readonly localOnly: boolean
  readonly warmSessionKey: string
  turnCount: number
  descriptor?: WarmAgentSessionDescriptor
}

export interface WorkerPoolSnapshot {
  readonly maxLanes: number
  readonly activeLanes: number
  readonly activeDomainIds: readonly string[]
  readonly warmSessionsByDomain: Readonly<Record<string, {
    readonly trusted: boolean
    readonly localOnly: boolean
    readonly warmSessionKey: string
    readonly turnCount: number
  }>>
  readonly batchesCommitted: number
  readonly entriesProcessed: number
  readonly entriesSilent: number
  readonly entriesCoalesced: number
}

/**
 * Single-writer SQLite consumer paired with a 2–4 lane trust-domain-isolated warm inference pool (B2).
 *
 * Invariants:
 * 1. All inbox leases, renewals & fenced commits execute serially against the single SQLite writer (`UnifiedInbox`).
 * 2. Untrusted third-party / group events NEVER share a worker lane or warm LLM session with trusted DMs.
 * 3. History catch-up lanes (priority >= 25) can never consume the reserved urgent lane or starve live urgent DMs.
 * 4. Active lanes renew their leases periodically and verify affected rows on commit; synchronous throws never leak a lane.
 * 5. Burst arrivals landing mid-run coalesce cleanly; `mergeToNextWindowIds` wait for `eligible_at_ms` instead of spinning.
 */
export class TrustIsolatedInboxWorkerPool {
  private readonly inbox: UnifiedInbox
  private readonly owner: string
  private readonly maxLanes: number
  private readonly reserveUrgentLane: boolean
  private readonly urgentMaxPriority: number
  private readonly maxBatchEntries: number
  private readonly nowMs: () => number
  private readonly decisionLog?: DecisionLogStore
  private readonly processBatch: TrustIsolatedWorkerPoolOptions['processBatch']
  private readonly ensureWarmSession?: TrustIsolatedWorkerPoolOptions['ensureWarmSession']
  private readonly onError?: TrustIsolatedWorkerPoolOptions['onError']

  private readonly active = new Map<string, ActiveLane>()
  private readonly warmByDomain = new Map<string, WarmLaneState>()
  private wakeTimer?: ReturnType<typeof setTimeout>
  private wakeScheduledAtMs?: number
  private stopped = false
  private batchesCommitted = 0
  private entriesProcessed = 0
  private entriesSilent = 0
  private entriesCoalesced = 0
  private laneSeq = 0

  constructor(options: TrustIsolatedWorkerPoolOptions) {
    this.inbox = options.inbox
    this.owner = options.owner
    const policyCap = Math.max(1, Math.min(4, this.inbox.policy.maxConcurrentTrustDomains))
    const requested = options.maxLanes ?? policyCap
    this.maxLanes = Math.max(1, Math.min(policyCap, Math.floor(requested)))
    this.reserveUrgentLane = options.reserveUrgentLane !== false && this.maxLanes >= 2
    this.urgentMaxPriority = options.urgentMaxPriority ?? 3
    this.maxBatchEntries = Math.max(1, Math.min(200, Math.floor(options.maxBatchEntries ?? 32)))
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.decisionLog = options.decisionLog
    this.processBatch = options.processBatch
    this.ensureWarmSession = options.ensureWarmSession
    this.onError = options.onError
  }

  private warmPostureKey(trustDomain: TrustDomain): string {
    return `${trustDomain.domainId}|t=${trustDomain.trusted ? 1 : 0}|l=${trustDomain.localOnly ? 1 : 0}`
  }

  private getOrCreateWarmState(trustDomain: TrustDomain): WarmLaneState {
    // F6/F7/B2 (#10): Partition warm sessions by (domainId, trusted, localOnly) so toggling
    // a source's policy cleanly spins up a fresh posture-isolated session without stranding leases!
    const key = this.warmPostureKey(trustDomain)
    const existing = this.warmByDomain.get(key)
    if (existing) return existing
    const state: WarmLaneState = {
      trustDomainId: trustDomain.domainId,
      trusted: trustDomain.trusted,
      localOnly: trustDomain.localOnly,
      warmSessionKey: `warm:${trustDomain.trusted ? 'trusted' : 'untrusted'}:${trustDomain.localOnly ? 'local:' : ''}${trustDomain.domainId}`,
      turnCount: 0,
    }
    this.warmByDomain.set(key, state)
    return state
  }

  /**
   * Dispatch ready batches into idle trust-isolated lanes without blocking on active lanes.
   * Returns the number of newly spawned lanes in this pump cycle.
   */
  pump(opts: { bypassCoalesce?: boolean } = {}): number {
    if (this.stopped) return 0
    let spawned = 0
    const nonUrgentCap = this.reserveUrgentLane ? Math.max(1, this.maxLanes - 1) : this.maxLanes

    while (this.active.size < this.maxLanes) {
      const excluded = [...this.active.values()].map(a => a.trustDomainId)
      const activeNonUrgent = [...this.active.values()].filter(a => !a.urgentOnly).length
      const urgentOnlySlot = this.reserveUrgentLane && activeNonUrgent >= nonUrgentCap
      const now = this.nowMs()

      const lease = this.inbox.leaseNextDomainBatch({
        owner: this.owner,
        nowMs: now,
        excludeDomainIds: excluded,
        maxEntries: this.maxBatchEntries,
        ...(urgentOnlySlot ? { maxPriority: this.urgentMaxPriority } : {}),
        bypassCoalesce: opts.bypassCoalesce,
      })
      if (!lease) break

      if (this.active.has(lease.trustDomain.domainId)) {
        this.inbox.commitBatchFenced({
          leaseId: lease.leaseId,
          processedEntryIds: [],
          mergeToNextWindowIds: lease.entries.map(e => e.inboxId),
          completedAtMs: now,
        })
        break
      }

      const laneId = `lane-${++this.laneSeq}`
      let warm: WarmLaneState
      try {
        warm = this.getOrCreateWarmState(lease.trustDomain)
      } catch (initError) {
        // Release lease immediately if lane initialization ever fails so entries are NEVER stranded as leased (#10).
        this.inbox.commitBatchFenced({
          leaseId: lease.leaseId,
          processedEntryIds: [],
          completedAtMs: now,
        })
        this.onError?.(initError, lease)
        break
      }
      // Derive urgency strictly from persisted priority (never misclassifying history DMs at priority 25).
      const isUrgentBatch = lease.bestPriority <= this.urgentMaxPriority

      // Register active lane BEFORE launching executeLane so synchronous throws in processBatch NEVER leak a lane!
      const record: ActiveLane = {
        laneId,
        urgentOnly: urgentOnlySlot || isUrgentBatch,
        trustDomainId: lease.trustDomain.domainId,
        leaseId: lease.leaseId,
        batchWindowKey: lease.batchWindowKey,
        startedAtMs: now,
        done: Promise.resolve(),
      }
      this.active.set(lease.trustDomain.domainId, record)
      record.done = this.executeLane(laneId, lease, warm)
      spawned++
    }
    this.scheduleNextWake()
    return spawned
  }

  /**
   * Arm a single cancellable wakeup timer for the earliest delayed/coalescing queued batch (#9)
   * so non-urgent entries (`app_event`, `poll_item`, backoff retries) wake right after their window expires!
   */
  scheduleNextWake(): void {
    if (this.stopped) {
      this.clearWakeTimer()
      return
    }
    if (this.active.size >= this.maxLanes) return
    const now = this.nowMs()
    const excluded = [...this.active.values()].map(a => a.trustDomainId)
    const nonUrgentCap = this.reserveUrgentLane ? Math.max(1, this.maxLanes - 1) : this.maxLanes
    const activeNonUrgent = [...this.active.values()].filter(a => !a.urgentOnly).length
    const urgentOnlySlot = this.reserveUrgentLane && activeNonUrgent >= nonUrgentCap
    const nextAt = this.inbox.nextWakeAtMs(
      this.owner,
      now,
      excluded,
      urgentOnlySlot ? this.urgentMaxPriority : undefined,
    )
    if (nextAt === null) {
      this.clearWakeTimer()
      return
    }
    const targetAt = Math.max(now + 1, nextAt)
    if (this.wakeTimer && this.wakeScheduledAtMs !== undefined && this.wakeScheduledAtMs <= targetAt) {
      return
    }
    this.clearWakeTimer()
    const delayMs = Math.max(1, Math.min(2_147_483_647, targetAt - now))
    this.wakeScheduledAtMs = targetAt
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = undefined
      this.wakeScheduledAtMs = undefined
      if (this.stopped) return
      this.pump({ bypassCoalesce: false })
    }, delayMs)
    this.wakeTimer.unref?.()
  }

  private clearWakeTimer(): void {
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer)
      this.wakeTimer = undefined
    }
    this.wakeScheduledAtMs = undefined
  }

  private async executeLane(laneId: string, lease: ExtendedInboxBatchLease, warm: WarmLaneState): Promise<void> {
    const heartbeatMs = Math.max(500, Math.floor(this.inbox.policy.leaseTtlMs / 3))
    const heartbeat = setInterval(() => {
      try { this.inbox.renewLease(lease.leaseId, this.nowMs()) } catch { /* best-effort renewal */ }
    }, heartbeatMs)
    heartbeat.unref?.()

    let hadMergedOnly = false
    try {
      // Yield a microtask so `record.done` is assigned before any synchronous throw inside callbacks.
      await Promise.resolve()
      if (this.ensureWarmSession && !warm.descriptor) {
        try {
          warm.descriptor = await this.ensureWarmSession(lease.trustDomain)
        } catch (warmError) {
          // Transient warm-session init failure (#10): requeue entries with bounded backoff instead of failing immediately!
          const failedAt = this.nowMs()
          const message = warmError instanceof Error ? warmError.message : String(warmError)
          const retryableIds = lease.entries.filter(e => e.attemptCount < 3).map(e => e.inboxId)
          const exhaustedEntries = lease.entries
            .filter(e => e.attemptCount >= 3)
            .map(e => ({ inboxId: e.inboxId, error: `warm_session_init_failed: ${message}` }))
          const maxAttempt = Math.max(1, ...lease.entries.map(e => e.attemptCount))
          this.inbox.commitBatchFenced({
            leaseId: lease.leaseId,
            processedEntryIds: [],
            ...(retryableIds.length ? {
              mergeToNextWindowIds: retryableIds,
              nextWindowDelayMs: Math.min(60_000, 1_000 * Math.pow(2, maxAttempt - 1)),
            } : {}),
            ...(exhaustedEntries.length ? { failedEntries: exhaustedEntries } : {}),
            completedAtMs: failedAt,
          })
          hadMergedOnly = retryableIds.length > 0 && exhaustedEntries.length === 0
          this.onError?.(warmError, lease)
          return
        }
      }
      warm.turnCount += 1
      const outcome = await this.processBatch(lease, {
        laneId,
        trustDomain: lease.trustDomain,
        warmSessionKey: warm.warmSessionKey,
        turnIndex: warm.turnCount,
        ...(warm.descriptor ? { warmSession: warm.descriptor } : {}),
      })
      const completedAtMs = this.nowMs()
      const commit: InboxBatchCommitInput & { readonly nextWindowDelayMs?: number } = {
        leaseId: lease.leaseId,
        processedEntryIds: outcome.processedEntryIds,
        ...(outcome.silentEntryIds?.length ? { silentEntryIds: outcome.silentEntryIds } : {}),
        ...(outcome.mergeToNextWindowIds?.length ? { mergeToNextWindowIds: outcome.mergeToNextWindowIds } : {}),
        ...(outcome.nextWindowDelayMs !== undefined ? { nextWindowDelayMs: outcome.nextWindowDelayMs } : {}),
        ...(outcome.failedEntries?.length ? { failedEntries: outcome.failedEntries } : {}),
        completedAtMs,
      }
      const { leaseStillOwned } = this.inbox.commitBatchFenced(commit)
      if (leaseStillOwned) {
        this.batchesCommitted += 1
        this.entriesProcessed += outcome.processedEntryIds.length
        this.entriesSilent += outcome.silentEntryIds?.length ?? 0
        this.entriesCoalesced += outcome.mergeToNextWindowIds?.length ?? 0
        this.recordAudit(lease.entries, outcome, completedAtMs)
      }
      hadMergedOnly = Boolean(
        outcome.mergeToNextWindowIds?.length
        && outcome.processedEntryIds.length === 0
        && !(outcome.silentEntryIds?.length),
      )
    } catch (error) {
      const failedAt = this.nowMs()
      const message = error instanceof Error ? error.message : String(error)
      this.inbox.commitBatchFenced({
        leaseId: lease.leaseId,
        processedEntryIds: [],
        failedEntries: lease.entries.map(e => ({ inboxId: e.inboxId, error: message })),
        completedAtMs: failedAt,
      })
      this.onError?.(error, lease)
    } finally {
      clearInterval(heartbeat)
      this.active.delete(lease.trustDomain.domainId)
      // Burst coalescing: pump newly arrived ready entries, without hot-spinning on delayed next-window requeues.
      if (!this.stopped) {
        if (!hadMergedOnly) {
          queueMicrotask(() => { this.pump({ bypassCoalesce: false }) })
        } else {
          this.scheduleNextWake()
        }
      }
    }
  }

  private recordAudit(entries: readonly InboxEntry[], outcome: BatchProcessOutcome, atMs: number): void {
    if (!this.decisionLog) return
    const processedSet = new Set(outcome.processedEntryIds)
    const silentSet = new Set(outcome.silentEntryIds ?? [])
    for (const entry of entries) {
      if (processedSet.has(entry.inboxId)) {
        this.decisionLog.append({
          owner: this.owner,
          kind: 'wake',
          occurredAtMs: atMs,
          sessionId: entry.sessionId,
          sourceId: entry.sourceId,
          matterId: entry.matterId,
          inboxId: entry.inboxId,
          note: `domain=${entry.trustDomain.domainId}`,
        })
      } else if (silentSet.has(entry.inboxId)) {
        this.decisionLog.append({
          owner: this.owner,
          kind: 'silence',
          occurredAtMs: atMs,
          sessionId: entry.sessionId,
          sourceId: entry.sourceId,
          matterId: entry.matterId,
          inboxId: entry.inboxId,
          note: `domain=${entry.trustDomain.domainId}`,
        })
      }
    }
  }

  /** Wait until all currently eligible queued and in-flight batches drain cleanly. */
  async drain(opts: { bypassCoalesce?: boolean; maxCycles?: number } = {}): Promise<WorkerPoolSnapshot> {
    const maxCycles = Math.max(1, opts.maxCycles ?? 64)
    for (let cycle = 0; cycle < maxCycles && !this.stopped; cycle++) {
      const spawned = this.pump({ bypassCoalesce: opts.bypassCoalesce ?? true })
      if (this.active.size === 0 && spawned === 0) break
      await Promise.allSettled([...this.active.values()].map(a => a.done))
    }
    return this.snapshot()
  }

  snapshot(): WorkerPoolSnapshot {
    const warmSessionsByDomain: Record<string, {
      readonly trusted: boolean
      readonly localOnly: boolean
      readonly warmSessionKey: string
      readonly turnCount: number
    }> = {}
    for (const [, state] of this.warmByDomain) {
      warmSessionsByDomain[state.trustDomainId] = {
        trusted: state.trusted,
        localOnly: state.localOnly,
        warmSessionKey: state.warmSessionKey,
        turnCount: state.turnCount,
      }
    }
    return {
      maxLanes: this.maxLanes,
      activeLanes: this.active.size,
      activeDomainIds: [...this.active.keys()].sort(),
      warmSessionsByDomain,
      batchesCommitted: this.batchesCommitted,
      entriesProcessed: this.entriesProcessed,
      entriesSilent: this.entriesSilent,
      entriesCoalesced: this.entriesCoalesced,
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.clearWakeTimer()
    await Promise.allSettled([...this.active.values()].map(a => a.done))
  }
}
