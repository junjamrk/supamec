import type { Change, Ref } from '../domain.ts'
import { parseRef } from '../domain.ts'
import type { Clock } from '../ports.ts'
import type { HookBus } from '../hooks/bus.ts'
import type { SourceHooks } from './source-hooks.ts'
import type { PlatformDedupeHook, PreIngestReconciliationResult, StreamAliasMap } from './source-runner.ts'

export const DEFAULT_INBOUND_DEBOUNCE_MS = 2_500
export const DEFAULT_INBOUND_MAX_WAIT_MS = 15_000
export const DEFAULT_BIDIRECTIONAL_DEDUPE_TOLERANCE_MS = 2_000

export interface VerificationRetryItem { id: string; connectorId: string; stream: Ref; change: Change; attempts: number; lastError?: string; enqueuedAt: number }

export interface SensorBusOptions {
  sourceHooks?: SourceHooks
  onError?: (error: unknown) => void
  inboundDebounceMs?: number; maxWaitMs?: number; bidirectionalDedupeToleranceMs?: number; hookBus?: HookBus
  clock?: Pick<Clock, 'now' | 'schedule'>; resolveAlias?: (stream: Ref) => Ref
  dedupeFn?: PlatformDedupeHook['reconcile']; onFlush?: (stream: Ref, batch: readonly Change[], source: string) => void | Promise<void>
}

export interface WatchDiffEvent {
  kind: 'watch_diff'
  source: 'workspace_watcher'
  stream: Ref
  eventId: Ref
  text: string
  payload: { path: string }
}

interface PendingBatch {
  stream: Ref
  firstEnqueuedAtMs: number
  cancelTimer?: () => void
}

interface PendingInboundStream extends PendingBatch {
  kind: 'inbound'
  source: string
  changes: Map<Ref, Change>
  onFlush?: (stream: Ref, batch: readonly Change[], source: string) => void | Promise<void>
}

interface PendingWatchDiff extends PendingBatch {
  kind: 'watch_diff'
  event: WatchDiffEvent
  dispatch: (event: WatchDiffEvent) => Promise<void>
}

export class SensorBus {
  readonly inboundDebounceMs: number
  readonly maxWaitMs: number
  readonly bidirectionalDedupeToleranceMs: number
  private readonly hookBus?: HookBus
  private readonly nowMs: () => number
  private readonly scheduleTimer: (delayMs: number, run: () => void | Promise<void>) => () => void
  private readonly resolveAlias?: (stream: Ref) => Ref
  private readonly sourceHooks?: SourceHooks
  private readonly dedupeFn?: PlatformDedupeHook['reconcile']
  private readonly onFlush?: (stream: Ref, batch: readonly Change[], source: string) => void | Promise<void>
  private readonly reportError: (error: unknown) => void
  private readonly activeFlushes = new Map<Ref, Promise<void>>()
  private readonly pendingByStream = new Map<string, PendingInboundStream | PendingWatchDiff>()
  private readonly retryQueue = new Map<string, VerificationRetryItem>()

  constructor(opts: SensorBusOptions = {}) {
    this.sourceHooks = opts.sourceHooks
    this.reportError = opts.onError ?? ((error) => console.error('SensorBus flush failed', error))
    this.inboundDebounceMs = Math.max(0, Math.floor(opts.inboundDebounceMs ?? DEFAULT_INBOUND_DEBOUNCE_MS))
    this.maxWaitMs = this.inboundDebounceMs <= 0
      ? 0
      : Math.max(0, Math.floor(opts.maxWaitMs ?? DEFAULT_INBOUND_MAX_WAIT_MS))
    this.bidirectionalDedupeToleranceMs = Math.max(0, Math.floor(opts.bidirectionalDedupeToleranceMs ?? DEFAULT_BIDIRECTIONAL_DEDUPE_TOLERANCE_MS))
    this.hookBus = opts.hookBus; this.resolveAlias = opts.resolveAlias; this.dedupeFn = opts.dedupeFn; this.onFlush = opts.onFlush
    this.nowMs = opts.clock ? () => opts.clock!.now().getTime() : () => Date.now()
    this.scheduleTimer = opts.clock
      ? (d, r) => opts.clock!.schedule(d, r)
      : (d, r) => { const h = setTimeout(() => { void r() }, d); h.unref?.(); return () => clearTimeout(h) }
  }

  enqueueInbound(stream: Ref, change: Change, source: string, onFlush?: (stream: Ref, batch: readonly Change[], source: string) => void | Promise<void>, batchKey?: string): void {
    const now = this.nowMs()
    const canonicalStream = this.resolveAlias ? this.resolveAlias(stream) : stream
    const key = 'inbound\0' + (batchKey ?? canonicalStream)
    let entry = this.pendingByStream.get(key)
    if (entry?.kind !== 'inbound') {
      entry = { kind: 'inbound', stream: canonicalStream, source, firstEnqueuedAtMs: now, changes: new Map(), onFlush: onFlush ?? this.onFlush }
      this.pendingByStream.set(key, entry)
    } else {
      entry.source = source
      if (onFlush) entry.onFlush = onFlush
    }
    entry.changes.set(change.id, change.stream === canonicalStream ? change : { ...change, stream: canonicalStream })
    this.scheduleFlush(entry, now, () => this.flush(canonicalStream))
  }

  // A filesystem notification is a dirty path, not a chat Change. Keep only
  // the latest occurrence while sharing debounce, serialization and shutdown.
  enqueueWatchDiff(event: WatchDiffEvent, dispatch: PendingWatchDiff['dispatch']): void {
    const key = JSON.stringify([event.kind, event.stream, event.payload.path])
    const now = this.nowMs()
    const previous = this.pendingByStream.get(key)
    previous?.cancelTimer?.()
    const entry: PendingWatchDiff = {
      kind: 'watch_diff', stream: event.stream, event, dispatch,
      firstEnqueuedAtMs: previous?.firstEnqueuedAtMs ?? now,
    }
    this.pendingByStream.set(key, entry)
    this.scheduleFlush(entry, now, () => this.flushBatch(key))
  }

  private scheduleFlush(entry: PendingBatch, now: number, flush: () => Promise<unknown>): void {
    entry.cancelTimer?.()
    entry.cancelTimer = undefined
    if (this.inboundDebounceMs === 0) {
      void flush().catch(this.reportError)
      return
    }
    const elapsed = Math.max(0, now - entry.firstEnqueuedAtMs)
    const remainingCeiling = Math.max(0, this.maxWaitMs - elapsed)
    const delay = Math.min(this.inboundDebounceMs, remainingCeiling)
    if (delay <= 0) {
      void flush().catch(this.reportError)
      return
    }
    entry.cancelTimer = this.scheduleTimer(delay, () => flush().then(() => {}, this.reportError))
  }

  pendingCount(stream?: Ref): number {
    let total = 0
    for (const entry of this.pendingByStream.values()) if (!stream || entry.stream === stream) total += entry.kind === 'inbound' ? entry.changes.size : 1
    return total
  }

  async flush(stream?: Ref): Promise<Array<{ stream: Ref, count: number }>> {
    const targets = [...this.pendingByStream.entries()].filter(([, entry]) => !stream || entry.stream === stream).map(([key]) => key)
    const flushed: Array<{ stream: Ref, count: number }> = []
    for (const key of targets) {
      const result = await this.flushBatch(key)
      if (result) flushed.push(result)
    }
    return flushed
  }

  private async flushBatch(key: string) {
    const entry = this.pendingByStream.get(key)
    if (!entry) return
    entry.cancelTimer?.()
    this.pendingByStream.delete(key)
    const target = entry.stream
    const previous = this.activeFlushes.get(target)
    const work = (previous ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (entry.kind === 'watch_diff') return entry.dispatch(entry.event)
      const batch = [...entry.changes.values()]
      await (entry.onFlush ?? this.onFlush)?.(target, batch, entry.source)
      if (this.hookBus) {
        for (const change of batch) {
          await this.hookBus.emit('onEventIngested', { source: entry.source, stream: target, change, receivedAt: this.nowMs() }).catch(() => {})
        }
      }
    })
    this.activeFlushes.set(target, work)
    try {
      await work
    } finally {
      if (this.activeFlushes.get(target) === work) this.activeFlushes.delete(target)
    }
    return { stream: target, count: entry.kind === 'inbound' ? entry.changes.size : 1 }
  }

  async drain(): Promise<void> {
    try {
      for (let guard = 0; guard < 16 && this.pendingByStream.size > 0; guard += 1) {
        await this.flush()
      }
    } finally {
      await Promise.allSettled([...this.activeFlushes.values()])
    }
  }

  dedupeBidirectional(nativeChanges: readonly Change[], incomingChanges: readonly Change[], confirmedAliases: StreamAliasMap, toleranceMs = this.bidirectionalDedupeToleranceMs): PreIngestReconciliationResult {
    if (this.dedupeFn) return this.dedupeFn(nativeChanges, incomingChanges, confirmedAliases, { toleranceMs })
    const sample = incomingChanges[0] ?? nativeChanges[0]
    if (sample) {
      try {
        const hook = this.sourceHooks?.dedupe.get(parseRef(sample.id).platform)
        if (hook) return hook.reconcile(nativeChanges, incomingChanges, confirmedAliases, { toleranceMs })
      } catch {
        // Fall through to generic pass-through when ref is unparseable.
      }
    }
    return {
      toIngest: incomingChanges.map(change => ({ change, canonicalStream: confirmedAliases.get(change.stream) ?? change.stream })),
      skippedDuplicates: [],
    }
  }

  enqueueVerificationRetry(input: { connectorId: string; stream: Ref; change: Change; error?: string }): VerificationRetryItem {
    const key = `${input.connectorId}::${input.stream}::${input.change.id}`
    const existing = this.retryQueue.get(key)
    const item: VerificationRetryItem = existing
      ? { ...existing, attempts: existing.attempts + 1, ...(input.error !== undefined ? { lastError: input.error } : {}) }
      : { id: key, connectorId: input.connectorId, stream: input.stream, change: input.change, attempts: 0, ...(input.error !== undefined ? { lastError: input.error } : {}), enqueuedAt: this.nowMs() }
    this.retryQueue.set(key, item)
    return item
  }

  listVerificationRetries(): VerificationRetryItem[] {
    return [...this.retryQueue.values()]
  }

  async runVerificationRetries(verifyItem: (item: VerificationRetryItem) => Promise<boolean>, options: { maxAttempts?: number } = {}): Promise<{ succeeded: string[], requeued: string[], dropped: string[] }> {
    const maxAttempts = Math.max(1, options.maxAttempts ?? 3)
    const succeeded: string[] = [], requeued: string[] = [], dropped: string[] = []
    for (const item of [...this.retryQueue.values()]) {
      let ok = false, errText: string | undefined
      try { ok = await verifyItem(item) } catch (err) { errText = err instanceof Error ? err.message : String(err) }
      if (ok) { this.retryQueue.delete(item.id); succeeded.push(item.id); continue }
      const nextAttempts = item.attempts + 1
      if (nextAttempts >= maxAttempts) { this.retryQueue.delete(item.id); dropped.push(item.id) }
      else { this.retryQueue.set(item.id, { ...item, attempts: nextAttempts, ...(errText !== undefined ? { lastError: errText } : {}) }); requeued.push(item.id) }
    }
    return { succeeded, requeued, dropped }
  }

  close(): void {
    for (const entry of this.pendingByStream.values()) entry.cancelTimer?.()
    this.pendingByStream.clear()
    this.retryQueue.clear()
  }
}
