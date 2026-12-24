import type { DatabaseSync } from 'node:sqlite'
import type { InboxBatchLease, InboxWorkerPoolPolicy, OutboxSchedulePolicy } from '../contracts/plan-to-nine.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { DecisionLogStore } from '../proactivity/scheduler/decision-log.ts'
import { OutboxScheduler } from '../proactivity/scheduler/outbox-scheduler.ts'
import { TimerService } from '../proactivity/scheduler/timers.ts'
import type { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import type { SecretVault } from '../security/vault.ts'
import { DeclarativeSourceRegistry } from './declarative-source.ts'
import { GenericSourceDrivers } from './generic-sources.ts'
import { TrustIsolatedInboxWorkerPool, type BatchProcessOutcome, type WarmLaneContext } from './inbox-worker-pool.ts'
import { SourceItemMatterBridge } from './matter-bridge.ts'
import { McpSourceService } from './mcp-source.ts'
import { UnifiedInbox } from './unified-inbox.ts'

export type InboxProcessedHandlerResult = void | {
  readonly processedEntryIds?: readonly string[]
  readonly mergeToNextWindowIds?: readonly string[]
}

export interface InboxSourceRuntimeOptions {
  readonly db: DatabaseSync
  readonly owner: string
  readonly vault?: SecretVault
  readonly loopLedger?: UnifiedLoopLedger
  readonly inboxPolicy?: Partial<InboxWorkerPoolPolicy>
  readonly outboxPolicy?: Partial<OutboxSchedulePolicy>
  readonly nowMs?: () => number
  readonly onInboxProcessed?: (lease: InboxBatchLease, lane: WarmLaneContext) => Promise<InboxProcessedHandlerResult> | InboxProcessedHandlerResult
  readonly onTimerDue?: (entry: InboxBatchLease['entries'][number]) => Promise<void> | void
  readonly onError?: (error: unknown) => void
}

export interface InboxSourceRuntimeConfigurePatch {
  readonly vault?: SecretVault
  readonly outboxPolicy?: Partial<OutboxSchedulePolicy>
  readonly onInboxProcessed?: InboxSourceRuntimeOptions['onInboxProcessed']
  readonly onTimerDue?: InboxSourceRuntimeOptions['onTimerDue']
  readonly onError?: InboxSourceRuntimeOptions['onError']
}

/**
 * Engine-owned runtime tying together Track B & Track F production producers and consumers:
 * - Single shared `UnifiedInbox` + `TrustIsolatedInboxWorkerPool` (reactively pumped on enqueue)
 * - `TimerService` + `OutboxScheduler` + `DecisionLogStore`
 * - `DeclarativeSourceRegistry` + `SourceItemMatterBridge` (with `UnifiedMatterLedger` & `TimerService`)
 * - Automatic periodic poller & local file watcher scheduler for all enabled MCP / HTTP / file / cron sources
 */
export class InboxSourceRuntime {
  readonly owner: string
  readonly inbox: UnifiedInbox
  readonly timers: TimerService
  readonly outbox: OutboxScheduler
  readonly decisionLog: DecisionLogStore
  readonly registry: DeclarativeSourceRegistry
  readonly matterLedger: UnifiedMatterLedger
  readonly bridge: SourceItemMatterBridge
  readonly workerPool: TrustIsolatedInboxWorkerPool

  private readonly nowMs: () => number
  private vault?: SecretVault
  private _mcpService: McpSourceService
  private _genericDrivers: GenericSourceDrivers
  private onInboxProcessed?: InboxSourceRuntimeOptions['onInboxProcessed']
  private onTimerDue?: InboxSourceRuntimeOptions['onTimerDue']
  private onError?: (error: unknown) => void
  private readonly lastSourcePollAt = new Map<string, number>()
  private readonly fileWatchers = new Map<string, () => void>()
  private readonly dbRef: DatabaseSync
  private pumpScheduled = false
  private stopped = false

  constructor(options: InboxSourceRuntimeOptions) {
    this.dbRef = options.db
    this.owner = options.owner
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.vault = options.vault
    this.onInboxProcessed = options.onInboxProcessed
    this.onTimerDue = options.onTimerDue
    this.onError = options.onError

    this.inbox = new UnifiedInbox(options.db, { nowMs: this.nowMs, policy: options.inboxPolicy })
    this.timers = new TimerService(options.db, { nowMs: this.nowMs })
    this.outbox = new OutboxScheduler(options.db, { nowMs: this.nowMs, policy: options.outboxPolicy })
    this.decisionLog = new DecisionLogStore(options.db, { nowMs: this.nowMs })
    this.registry = new DeclarativeSourceRegistry(options.db, { nowMs: this.nowMs })
    this.matterLedger = new UnifiedMatterLedger(options.db, { nowMs: this.nowMs })
    this.bridge = new SourceItemMatterBridge({
      registry: this.registry,
      inbox: this.inbox,
      timers: this.timers,
      matterLedger: this.matterLedger,
      loopLedger: options.loopLedger,
      nowMs: this.nowMs,
    })
    this._mcpService = new McpSourceService({
      registry: this.registry,
      inbox: this.inbox,
      bridge: this.bridge,
      vault: this.vault,
      nowMs: this.nowMs,
      onEnqueued: () => this.notifyEnqueued(),
    })
    this._genericDrivers = new GenericSourceDrivers({
      registry: this.registry,
      inbox: this.inbox,
      bridge: this.bridge,
      vault: this.vault,
      nowMs: this.nowMs,
      onEnqueued: () => this.notifyEnqueued(),
    })
    this.workerPool = new TrustIsolatedInboxWorkerPool({
      inbox: this.inbox,
      owner: options.owner,
      nowMs: this.nowMs,
      decisionLog: this.decisionLog,
      processBatch: (lease, lane) => this.handleBatch(lease, lane),
      onError: err => this.onError?.(err),
    })
  }

  get mcpService(): McpSourceService { return this._mcpService }
  get genericDrivers(): GenericSourceDrivers { return this._genericDrivers }

  /**
   * Merge late-bound host dependencies (vault, callbacks) onto the shared singleton instance
   * regardless of whether connectors or timers bootstrapped first (#5).
   */
  configure(patch: InboxSourceRuntimeConfigurePatch): this {
    if (patch.vault && patch.vault !== this.vault) {
      this.vault = patch.vault
      this._mcpService = new McpSourceService({
        registry: this.registry,
        inbox: this.inbox,
        bridge: this.bridge,
        vault: this.vault,
        nowMs: this.nowMs,
        onEnqueued: () => this.notifyEnqueued(),
      })
      this._genericDrivers = new GenericSourceDrivers({
        registry: this.registry,
        inbox: this.inbox,
        bridge: this.bridge,
        vault: this.vault,
        nowMs: this.nowMs,
        onEnqueued: () => this.notifyEnqueued(),
      })
    }
    if (patch.outboxPolicy) this.outbox.updatePolicy(patch.outboxPolicy)
    if (patch.onInboxProcessed) this.onInboxProcessed = patch.onInboxProcessed
    if (patch.onTimerDue) this.onTimerDue = patch.onTimerDue
    if (patch.onError) this.onError = patch.onError
    return this
  }

  /** Reactively wake the trust-isolated worker pool and arm coalesce deadline timer (#5/#9). */
  notifyEnqueued(): void {
    if (this.pumpScheduled) return
    this.pumpScheduled = true
    queueMicrotask(() => {
      this.pumpScheduled = false
      this.workerPool.pump({ bypassCoalesce: false })
      this.workerPool.scheduleNextWake()
    })
  }

  /** Target a specific source for immediate subscription renewal/refresh without swallowing errors (#7). */
  async renewSourceSubscription(sourceId: string, nowMs = this.nowMs()): Promise<void> {
    const src = this.registry.get(this.owner, sourceId)
    if (!src || !src.enabled) {
      throw new Error(`Subscription renewal target source '${sourceId}' is missing or disabled`)
    }
    this.lastSourcePollAt.set(src.sourceId, nowMs)
    const transport = src.declaration.transport
    if (transport === 'mcp_readonly_tool') {
      await this._mcpService.pollSource(this.owner, src.sourceId)
    } else if (transport === 'http_poll') {
      await this._genericDrivers.pollHttpSource(this.owner, src.sourceId)
    } else if (transport === 'webhook' && (src.config.relayUrl || src.config.url)) {
      await this._genericDrivers.pollWebhookRelay(this.owner, src.sourceId)
    } else if (transport === 'local_file') {
      this._genericDrivers.readLocalFileSource(this.owner, src.sourceId)
    } else if (transport === 'cron_synthetic') {
      this._genericDrivers.tickCronSource(this.owner, src.sourceId, nowMs)
    } else {
      throw new Error(`Source '${sourceId}' transport '${transport}' does not support direct subscription renewal`)
    }
    this.notifyEnqueued()
  }

  private async handleBatch(lease: InboxBatchLease, lane: WarmLaneContext): Promise<BatchProcessOutcome> {
    const processedEntryIds: string[] = []
    const silentEntryIds: string[] = []
    const mergeToNextWindowIds: string[] = []
    const failedEntries: Array<{ inboxId: string; error: string }> = []
    const timerProcessedIds: string[] = []
    const dispatchedEntries: InboxBatchLease['entries'][number][] = []

    for (const entry of lease.entries) {
      try {
        if (entry.payload.kind === 'timer_due') {
          if (entry.payload.timerKind === 'reminder' || entry.payload.timerKind === 'follow_up') {
            // B4 (#15): Decouple urgency from lateness — delayed reminders MUST still honor daily interrupt budget!
            const explicitUrgent = Boolean(entry.payload.instructions?.includes('[urgent]'))
            this.outbox.enqueue({
              owner: entry.owner,
              recipientKey: entry.sessionId ?? entry.owner,
              kind: 'reminder',
              urgent: explicitUrgent,
              coalesceKey: `timer:${entry.payload.timerId}`,
              payload: {
                timerId: entry.payload.timerId,
                timerKind: entry.payload.timerKind,
                matterId: entry.payload.matterId,
                delayedByMs: entry.payload.delayedByMs,
                instructions: entry.payload.instructions,
              },
              nowMs: this.nowMs(),
            })
            if (this.onTimerDue) await this.onTimerDue(entry)
            timerProcessedIds.push(entry.inboxId)
            dispatchedEntries.push(entry)
          } else if (this.onTimerDue) {
            await this.onTimerDue(entry)
            timerProcessedIds.push(entry.inboxId)
            dispatchedEntries.push(entry)
          } else {
            // Do NOT silently ack unhandled periodic/renewal timers without a registered handler (#5/#7)!
            mergeToNextWindowIds.push(entry.inboxId)
          }
        } else if (
          entry.payload.kind === 'chat_change'
          && entry.payload.conversationKind === 'group'
          && !entry.payload.mentionsOrRepliesToOwner
          && !entry.payload.isSelf
        ) {
          silentEntryIds.push(entry.inboxId)
        } else if (this.onInboxProcessed) {
          dispatchedEntries.push(entry)
        } else {
          // Do NOT silently mark unhandled payloads processed when no consumer is wired (#5/#7)!
          mergeToNextWindowIds.push(entry.inboxId)
        }
      } catch (err) {
        failedEntries.push({
          inboxId: entry.inboxId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    const timerProcessedSet = new Set(timerProcessedIds)
    processedEntryIds.push(...timerProcessedIds)

    if (dispatchedEntries.length > 0 && this.onInboxProcessed) {
      const handlerRes = await this.onInboxProcessed({ ...lease, entries: dispatchedEntries }, lane)
      if (handlerRes && (handlerRes.processedEntryIds || handlerRes.mergeToNextWindowIds)) {
        for (const id of handlerRes.processedEntryIds ?? []) {
          if (!timerProcessedSet.has(id)) processedEntryIds.push(id)
        }
        for (const id of handlerRes.mergeToNextWindowIds ?? []) {
          if (!timerProcessedSet.has(id)) mergeToNextWindowIds.push(id)
        }
      } else {
        for (const entry of dispatchedEntries) {
          if (!timerProcessedSet.has(entry.inboxId)) processedEntryIds.push(entry.inboxId)
        }
      }
    }

    return {
      processedEntryIds,
      ...(silentEntryIds.length ? { silentEntryIds } : {}),
      ...(mergeToNextWindowIds.length ? { mergeToNextWindowIds, nextWindowDelayMs: 5_000 } : {}),
      ...(failedEntries.length ? { failedEntries } : {}),
    }
  }

  /**
   * Poll all enabled MCP, HTTP, webhook relay, local file, and cron declared sources due as of `nowMs`,
   * keeping active `fs.watch` handles synced for enabled `local_file` sources (F2/F3).
   */
  async tickDeclaredSources(nowMs = this.nowMs()): Promise<{ readonly polledSources: readonly string[] }> {
    const enabled = this.registry.list(this.owner, { enabledOnly: true })
    const activeFileSourceIds = new Set<string>()
    const polledSources: string[] = []

    for (const src of enabled) {
      const interval = Math.max(5_000, src.declaration.pollIntervalMs ?? 300_000)
      const lastPoll = this.lastSourcePollAt.get(src.sourceId) ?? 0
      const transport = src.declaration.transport

      if (transport === 'local_file') {
        activeFileSourceIds.add(src.sourceId)
        if (!this.fileWatchers.has(src.sourceId)) {
          try {
            const stopWatcher = this._genericDrivers.watchLocalFileSource(this.owner, src.sourceId, err => this.onError?.(err))
            this.fileWatchers.set(src.sourceId, stopWatcher)
          } catch (err) {
            this.onError?.(err)
          }
        }
        if (nowMs - lastPoll >= interval) {
          this.lastSourcePollAt.set(src.sourceId, nowMs)
          try {
            this._genericDrivers.readLocalFileSource(this.owner, src.sourceId)
            polledSources.push(src.sourceId)
          } catch (err) {
            this.onError?.(err)
          }
        }
        continue
      }

      if (transport === 'cron_synthetic') {
        try {
          const res = this._genericDrivers.tickCronSource(this.owner, src.sourceId, nowMs)
          if (res.fired) polledSources.push(src.sourceId)
        } catch (err) {
          this.onError?.(err)
        }
        continue
      }

      if (nowMs - lastPoll < interval) continue
      this.lastSourcePollAt.set(src.sourceId, nowMs)

      try {
        if (transport === 'mcp_readonly_tool') {
          await this._mcpService.pollSource(this.owner, src.sourceId)
          polledSources.push(src.sourceId)
        } else if (transport === 'http_poll') {
          await this._genericDrivers.pollHttpSource(this.owner, src.sourceId)
          polledSources.push(src.sourceId)
        } else if (transport === 'webhook' && (src.config.relayUrl || src.config.url)) {
          await this._genericDrivers.pollWebhookRelay(this.owner, src.sourceId)
          polledSources.push(src.sourceId)
        }
      } catch (err) {
        this.onError?.(err)
      }
    }

    for (const [id, close] of this.fileWatchers) {
      if (!activeFileSourceIds.has(id)) {
        close()
        this.fileWatchers.delete(id)
      }
    }
    return { polledSources }
  }

  /** Execute one complete production inbox + timers + declared-sources pump cycle. */
  async tick(nowMs = this.nowMs()): Promise<{
    readonly timersFired: number
    readonly polledSources: readonly string[]
    readonly spawnedLanes: number
  }> {
    const fired = this.timers.fireDueTimers(this.owner, this.inbox, nowMs)
    const { polledSources } = await this.tickDeclaredSources(nowMs)
    const spawnedLanes = this.workerPool.pump({ bypassCoalesce: false })
    return { timersFired: fired.length, polledSources, spawnedLanes }
  }

  isActive(): boolean {
    return !this.stopped && (this.dbRef as DatabaseSync & { isOpen?: boolean }).isOpen !== false
  }

  async stop(): Promise<void> {
    this.stopped = true
    for (const close of this.fileWatchers.values()) close()
    this.fileWatchers.clear()
    await this.workerPool.stop()
  }
}

/**
 * Resolve or create the shared per-Store `InboxSourceRuntime` instance, merging any late-bound
 * `vault` or callback configuration onto the existing instance (#5).
 */
export function resolveInboxSourceRuntime(
  servicesBag: Record<string, unknown>,
  factory: () => InboxSourceRuntime,
  configurePatch?: InboxSourceRuntimeConfigurePatch,
): InboxSourceRuntime {
  if (servicesBag.inboxSourceRuntime instanceof InboxSourceRuntime && servicesBag.inboxSourceRuntime.isActive()) {
    if (configurePatch) servicesBag.inboxSourceRuntime.configure(configurePatch)
    return servicesBag.inboxSourceRuntime
  }
  const created = factory()
  if (configurePatch) created.configure(configurePatch)
  servicesBag.inboxSourceRuntime = created
  return created
}
