import type { Change, Ref } from '../domain.ts'
import type { Clock } from '../ports.ts'
import type { HookBus } from '../hooks/bus.ts'

export const DEFAULT_INBOUND_DEBOUNCE_MS = 2_500
export const DEFAULT_INBOUND_MAX_WAIT_MS = 15_000

export interface SensorBusOptions {
  onError?: (error: unknown) => void
  inboundDebounceMs?: number; maxWaitMs?: number; hookBus?: HookBus
  clock?: Pick<Clock, 'now' | 'schedule'>; resolveAlias?: (stream: Ref) => Ref
  onFlush?: (stream: Ref, batch: readonly Change[], source: string) => void | Promise<void>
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
  private readonly hookBus?: HookBus
  private readonly nowMs: () => number
  private readonly scheduleTimer: (delayMs: number, run: () => void | Promise<void>) => () => void
  private readonly resolveAlias?: (stream: Ref) => Ref
  private readonly onFlush?: (stream: Ref, batch: readonly Change[], source: string) => void | Promise<void>
  private readonly reportError: (error: unknown) => void
  private readonly activeFlushes = new Map<Ref, Promise<void>>()
  private readonly pendingByStream = new Map<string, PendingInboundStream | PendingWatchDiff>()

  constructor(opts: SensorBusOptions = {}) {
    this.reportError = opts.onError ?? ((error) => console.error('SensorBus flush failed', error))
    this.inboundDebounceMs = Math.max(0, Math.floor(opts.inboundDebounceMs ?? DEFAULT_INBOUND_DEBOUNCE_MS))
    this.maxWaitMs = this.inboundDebounceMs <= 0
      ? 0
      : Math.max(0, Math.floor(opts.maxWaitMs ?? DEFAULT_INBOUND_MAX_WAIT_MS))
    this.hookBus = opts.hookBus; this.resolveAlias = opts.resolveAlias; this.onFlush = opts.onFlush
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

  close(): void {
    for (const entry of this.pendingByStream.values()) entry.cancelTimer?.()
    this.pendingByStream.clear()
  }
}
