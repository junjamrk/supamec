import type { DeferredInboxEntry, InboxEntry } from '../contracts/plan-to-nine.ts'
import type { Clock } from '../clock.ts'
import type { DecisionLogStore } from '../proactivity/scheduler/decision-log.ts'
import type { UnifiedInbox } from './unified-inbox.ts'

/** What became of one arrival. Only `woke` was handed to an agent. */
export type ArrivalOutcome =
  | { state: 'woke'; reason: string }
  | { state: 'silent'; reason: string }
  /** `failed`: it was tried and went wrong. Without it the entry only waits. */
  | { state: 'later'; reason: string; afterMs?: number; failed?: boolean }

export interface InboxWorkerOptions {
  readonly inbox: UnifiedInbox
  readonly owner: string
  readonly nowMs: () => number
  readonly schedule: (ms: number, run: () => void) => () => void
  readonly decisionLog: DecisionLogStore
  readonly handle: (entry: InboxEntry) => ArrivalOutcome | Promise<ArrivalOutcome>
  readonly settled?: () => void
  readonly onError: (error: unknown) => void
}

const RETRY_MS = 5_000
export const ARRIVAL_RETRY_THRESHOLD = 5
const slowRetryMs = [60_000, 5 * 60_000, 30 * 60_000]

export function clockSchedule(clock: Clock | undefined): InboxWorkerOptions['schedule'] {
  return clock ? (ms, run) => clock.schedule(ms, run) : (ms, run) => {
    const timer = setTimeout(run, ms)
    timer.unref?.()
    return () => clearTimeout(timer)
  }
}

/**
 * The owner's one resident worker. Everything that happens lands in the inbox; this takes it out in batches, applies
 * the wake rules and hands on what deserves an agent. It calls no model itself, so one worker is enough: whatever
 * arrives while it runs is simply in the next batch, and the reader does its own batching of model calls.
 */
export class InboxWorker {
  private readonly options: InboxWorkerOptions
  private running?: Promise<void>
  private again = false
  private cancelRetry?: () => void
  private stopped = false

  constructor(options: InboxWorkerOptions) {
    this.options = options
    // A lease belongs to the process that took it, and that process is gone.
    options.inbox.releaseLeases(options.owner, options.nowMs())
  }

  /** Work until nothing is due. Calling it again while it runs is free. */
  pump(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    this.again = true
    return this.running ??= this.run().catch(this.options.onError).then(() => {
      this.running = undefined
      // Asked again after the last look at the inbox but before this point.
      if (this.again) return this.pump()
      this.arm()
    })
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.cancelRetry?.()
    await this.running
  }

  private async run() {
    const { inbox, owner, nowMs, handle, decisionLog, onError, settled } = this.options
    while (!this.stopped) {
      this.again = false
      const lease = inbox.leaseNextDomainBatch({ owner, nowMs: nowMs(), maxEntries: 200, bypassCoalesce: true })
      if (!lease) return
      const processed: string[] = [], silent: string[] = []
      const deferred: DeferredInboxEntry[] = []
      const failed: Array<{ inboxId: string; error: string }> = []
      const verdicts: Array<{ entry: InboxEntry; outcome: Exclude<ArrivalOutcome, { state: 'later' }> }> = []
      for (const entry of lease.entries) {
        if (!inbox.holds(lease.leaseId, entry.inboxId)) continue
        try {
          const outcome = await handle(entry)
          if (outcome.state === 'later') {
            deferred.push({ inboxId: entry.inboxId, eligibleAtMs: nowMs() + (outcome.afterMs ?? RETRY_MS), failed: !!outcome.failed })
            continue
          }
          ;(outcome.state === 'woke' ? processed : silent).push(entry.inboxId)
          verdicts.push({ entry, outcome })
        } catch (error) {
          onError(error)
          const slow = entry.failureCount + 1 - ARRIVAL_RETRY_THRESHOLD
          if (slow >= 0 && !('receipt' in entry.payload && entry.payload.receipt?.live)) {
            failed.push({ inboxId: entry.inboxId, error: error instanceof Error ? error.message : String(error) })
            continue
          }
          const delay = slow < 0 ? RETRY_MS : slowRetryMs[Math.min(slow, slowRetryMs.length - 1)]!
          deferred.push({ inboxId: entry.inboxId, eligibleAtMs: nowMs() + delay, failed: true })
        }
      }
      const { leaseStillOwned } = inbox.commitBatchFenced({
        leaseId: lease.leaseId, processedEntryIds: processed, silentEntryIds: silent,
        deferredEntries: deferred, failedEntries: failed, completedAtMs: nowMs(),
      })
      if (!leaseStillOwned) continue
      for (const { entry, outcome } of verdicts) {
        decisionLog.append({
          owner, kind: outcome.state === 'woke' ? 'wake' : 'silence', occurredAtMs: nowMs(),
          sessionId: entry.sessionId, sourceId: entry.sourceId, matterId: entry.matterId, inboxId: entry.inboxId,
          note: `reason=${outcome.reason}`,
        })
      }
      settled?.()
    }
  }

  /** Entries put off for later have nobody else to wake them. */
  private arm() {
    this.cancelRetry?.()
    this.cancelRetry = undefined
    if (this.stopped) return
    const { inbox, owner, nowMs, schedule } = this.options
    const at = inbox.nextWakeAtMs(owner, nowMs())
    if (at !== null) this.cancelRetry = schedule(Math.max(1, at - nowMs()), () => { void this.pump() })
  }
}
