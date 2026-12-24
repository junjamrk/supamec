import type { DatabaseSync } from 'node:sqlite'
import type { Clock } from '../clock.ts'
import type { InboxEntry, OutboxSchedulePolicy, SourceReceipt } from '../contracts/plan-to-nine.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { DecisionLogStore } from '../proactivity/scheduler/decision-log.ts'
import { OutboxScheduler } from '../proactivity/scheduler/outbox-scheduler.ts'
import { TimerPlanner } from '../proactivity/scheduler/timer-plan.ts'
import { TimerService } from '../proactivity/scheduler/timers.ts'
import type { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import type { SecretVault } from '../security/vault.ts'
import { DeclarativeSourceRegistry } from './declarative-source.ts'
import { GenericSourceDrivers } from './generic-sources.ts'
import { clockSchedule, InboxWorker, type ArrivalOutcome } from './inbox-worker.ts'
import { SourceItemMatterBridge } from './matter-bridge.ts'
import { McpSourceService } from './mcp-source.ts'
import { SourceApprovals } from './source-proposals.ts'
import { UnifiedInbox } from './unified-inbox.ts'

/** Source id prefix of deliveries addressed to a pack rather than to a declared source. */
export const PACK_WEBHOOK = 'webhook:'

interface InboxHandlers {
  /** Apply the wake rules to one archived message or item and hand it to the reader if they say so. */
  readonly onArrival?: (receipt: SourceReceipt, entry: InboxEntry) => ArrivalOutcome
  /** An app's or pack's observation. */
  readonly onObservation?: (entry: InboxEntry) => ArrivalOutcome
  /** A verified delivery to a pack. */
  readonly onPackWebhook?: (entry: InboxEntry) => Promise<ArrivalOutcome>
  /** An item of a declared source. */
  readonly onItem?: (entry: InboxEntry) => ArrivalOutcome
  /** Something an installed app reported. */
  readonly onAppEvent?: (entry: InboxEntry) => ArrivalOutcome
  readonly onTimerDue?: (entry: InboxEntry) => Promise<ArrivalOutcome> | ArrivalOutcome
  /** A batch is done and what the clients show may have changed. */
  readonly onSettled?: () => void
  readonly onError?: (error: unknown) => void
}

export interface InboxSourceRuntimeOptions extends InboxHandlers {
  readonly db: DatabaseSync
  readonly owner: string
  readonly vault?: SecretVault
  readonly loopLedger?: UnifiedLoopLedger
  readonly outboxPolicy?: Partial<OutboxSchedulePolicy>
  readonly nowMs?: () => number
  readonly clock?: Clock
}

export interface InboxSourceRuntimeConfigurePatch extends InboxHandlers {
  readonly vault?: SecretVault
  readonly outboxPolicy?: Partial<OutboxSchedulePolicy>
}

/**
 * Engine-owned runtime tying together Track B & Track F production producers and consumers:
 * - Single shared `UnifiedInbox` and the owner's one `InboxWorker`, pumped on every arrival
 * - `TimerService` + `OutboxScheduler` + `DecisionLogStore`
 * - `DeclarativeSourceRegistry` + `SourceItemMatterBridge` (with `UnifiedMatterLedger` & `TimerService`)
 * - Automatic periodic poller & local file watcher scheduler for all enabled MCP / HTTP / file / cron sources
 */
export class InboxSourceRuntime {
  readonly owner: string
  readonly inbox: UnifiedInbox
  readonly timers: TimerService
  readonly planner: TimerPlanner
  readonly outbox: OutboxScheduler
  readonly decisionLog: DecisionLogStore
  readonly registry: DeclarativeSourceRegistry
  readonly matterLedger: UnifiedMatterLedger
  readonly bridge: SourceItemMatterBridge
  readonly worker: InboxWorker

  private readonly nowMs: () => number
  private vault?: SecretVault
  private _mcpService: McpSourceService
  private _genericDrivers: GenericSourceDrivers
  private handlers: InboxHandlers
  private readonly lastSourcePollAt = new Map<string, number>()
  private readonly fileWatchers = new Map<string, () => void>()
  private readonly dbRef: DatabaseSync
  private pumpScheduled = false
  private stopped = false

  constructor(options: InboxSourceRuntimeOptions) {
    this.dbRef = options.db
    this.owner = options.owner
    this.nowMs = options.nowMs ?? (() => options.clock?.now().getTime() ?? Date.now())
    this.vault = options.vault
    this.handlers = options

    this.inbox = new UnifiedInbox(options.db, { nowMs: this.nowMs, policy: { coalesceWindowMs: 0 }, onEnqueued: () => this.notifyEnqueued() })
    this.timers = new TimerService(options.db, { nowMs: this.nowMs })
    this.planner = new TimerPlanner(options.db, this.timers, options.owner)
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
    })
    this._genericDrivers = new GenericSourceDrivers({
      registry: this.registry,
      inbox: this.inbox,
      bridge: this.bridge,
      vault: this.vault,
      nowMs: this.nowMs,
    })
    this.worker = new InboxWorker({
      inbox: this.inbox,
      owner: options.owner,
      nowMs: this.nowMs,
      schedule: clockSchedule(options.clock),
      decisionLog: this.decisionLog,
      handle: entry => this.arrive(entry),
      settled: () => this.handlers.onSettled?.(),
      onError: err => this.handlers.onError?.(err),
    })
  }

  get mcpService(): McpSourceService { return this._mcpService }
  get genericDrivers(): GenericSourceDrivers { return this._genericDrivers }
  get approvals(): SourceApprovals {
    return new SourceApprovals({ registry: this.registry, mcp: this._mcpService, generic: this._genericDrivers, ...(this.vault ? { vault: this.vault } : {}) })
  }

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
        })
      this._genericDrivers = new GenericSourceDrivers({
        registry: this.registry,
        inbox: this.inbox,
        bridge: this.bridge,
        vault: this.vault,
        nowMs: this.nowMs,
        })
    }
    if (patch.outboxPolicy) this.outbox.updatePolicy(patch.outboxPolicy)
    this.handlers = { ...this.handlers, ...patch }
    return this
  }

  /** Wake the worker once whatever is being written has been committed. */
  private notifyEnqueued(): void {
    if (this.pumpScheduled) return
    this.pumpScheduled = true
    queueMicrotask(() => {
      this.pumpScheduled = false
      if (this.isActive()) void this.worker.pump()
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
  }

  private arrive(entry: InboxEntry): ArrivalOutcome | Promise<ArrivalOutcome> {
    const { payload } = entry
    if ('receipt' in payload && payload.receipt) {
      return this.handlers.onArrival?.(payload.receipt, entry) ?? { state: 'silent', reason: 'no_reader' }
    }
    if (payload.kind === 'timer_due') return this.handlers.onTimerDue?.(entry) ?? { state: 'later', reason: 'no_handler' }
    if (payload.kind === 'observation_v1') return this.handlers.onObservation?.(entry) ?? { state: 'later', reason: 'no_handler' }
    if (payload.kind === 'app_event') return this.handlers.onAppEvent?.(entry) ?? { state: 'later', reason: 'no_handler' }
    if (payload.kind === 'webhook' && entry.sourceId.startsWith(PACK_WEBHOOK)) {
      return this.handlers.onPackWebhook?.(entry) ?? { state: 'later', reason: 'no_handler' }
    }
    return this.handlers.onItem?.(entry) ?? { state: 'silent', reason: 'stored' }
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
            const stopWatcher = this._genericDrivers.watchLocalFileSource(this.owner, src.sourceId, err => this.handlers.onError?.(err))
            this.fileWatchers.set(src.sourceId, stopWatcher)
          } catch (err) {
            this.handlers.onError?.(err)
          }
        }
        if (nowMs - lastPoll >= interval) {
          this.lastSourcePollAt.set(src.sourceId, nowMs)
          try {
            this._genericDrivers.readLocalFileSource(this.owner, src.sourceId)
            polledSources.push(src.sourceId)
          } catch (err) {
            this.handlers.onError?.(err)
          }
        }
        continue
      }

      if (transport === 'cron_synthetic') {
        try {
          const res = this._genericDrivers.tickCronSource(this.owner, src.sourceId, nowMs)
          if (res.fired) polledSources.push(src.sourceId)
        } catch (err) {
          this.handlers.onError?.(err)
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
        this.handlers.onError?.(err)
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
  }> {
    this.planner.planMatters(nowMs)
    this.planner.planUnanswered(nowMs)
    const fired = this.timers.fireDueTimers(this.owner, this.inbox, nowMs)
    const { polledSources } = await this.tickDeclaredSources(nowMs)
    await this.worker.pump()
    return { timersFired: fired.length, polledSources }
  }

  isActive(): boolean {
    return !this.stopped && (this.dbRef as DatabaseSync & { isOpen?: boolean }).isOpen !== false
  }

  async stop(): Promise<void> {
    this.stopped = true
    for (const close of this.fileWatchers.values()) close()
    this.fileWatchers.clear()
    await this.worker.stop()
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
