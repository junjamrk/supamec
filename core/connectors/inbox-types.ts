import type { RuntimeSensitivity } from '../runtime/types.ts'
import type { Ref } from '../domain.ts'
import type { SourceItemLifecycleStatus } from './declarative-source-schema.ts'

export type InboxEntryKind = 'chat_change' | 'observation_v1' | 'poll_item' | 'webhook' | 'timer_due' | 'app_event'
export type InboxTimerKind = 'follow_up' | 'periodic' | 'reminder' | 'proactive_opening' | 'subscription_renewal'
export type InboxEntryStatus = 'queued' | 'leased' | 'merged_next_window' | 'processed' | 'skipped_silent' | 'failed'

/** Untrusted sources/apps never share an inference batch across domains; SQLite commits stay single-writer. */
export interface TrustDomain {
  readonly domainId: string
  readonly trusted: boolean
  readonly localOnly: boolean
  readonly sensitivity: RuntimeSensitivity
  readonly sourceId?: string
  readonly appId?: string
}

/** Where an archived message or item came from, so the reader can re-authorize and load it instead of trusting a copy. */
export interface SourceReceipt {
  readonly connector: string; readonly member: Ref; readonly version: string
  readonly stream: Ref; readonly event: Ref; readonly live: boolean
  /** The source's own declaration says this item asks something of the owner. */
  readonly asksOwner?: boolean
}

export type InboxPayload =
  | {
      readonly kind: 'chat_change'; readonly streamRef: Ref | string; readonly messageRef?: Ref | string
      readonly authorRef: Ref | string; readonly conversationKind: 'dm' | 'group' | 'topic' | 'agent'
      readonly changeKind: 'message.created' | 'message.edited' | 'message.recalled' | 'reaction.added' | 'read.updated'
      readonly isSelf: boolean; readonly mentionsOrRepliesToOwner: boolean; readonly plainExcerpt?: string; readonly rawRef?: string
      readonly receipt?: SourceReceipt
    }
  | {
      readonly kind: 'observation_v1'; readonly itemId: string; readonly status: SourceItemLifecycleStatus
      readonly entityRef: Ref | string; readonly title: string; readonly summary?: string; readonly fields: Readonly<Record<string, unknown>>
    }
  | {
      readonly kind: 'poll_item'; readonly itemId: string; readonly status: SourceItemLifecycleStatus
      readonly ref: Ref | string; readonly title: string; readonly body?: string; readonly cursor?: string
      readonly attributes?: Readonly<Record<string, unknown>>; readonly receipt?: SourceReceipt
    }
  | {
      readonly kind: 'webhook'; readonly deliveryId: string; readonly eventType: string; readonly signatureVerified: boolean
      readonly itemId?: string; readonly status?: SourceItemLifecycleStatus; readonly ref?: Ref | string; readonly body: unknown
    }
  | {
      readonly kind: 'timer_due'; readonly timerId: string; readonly timerKind: InboxTimerKind; readonly matterId?: string
      readonly scheduledForMs: number; readonly firedAtMs: number; readonly delayedByMs: number
      readonly coalescedMissCount: number; readonly instructions?: string
    }
  | {
      readonly kind: 'app_event'; readonly appId: string; readonly eventName: string; readonly summary: string
      readonly status?: SourceItemLifecycleStatus; readonly ref?: string; readonly stateDelta?: Readonly<Record<string, unknown>>
      /** The app declared this event as an alert, so the chief reads it now. Other events are only stored. */
      readonly alert?: true
    }

export interface InboxEntry {
  readonly inboxId: string
  readonly owner: string
  readonly sourceId: string
  /** Source-native event ID; deduplicated on `(owner, sourceId, externalId, revision)`. */
  readonly externalId: string
  readonly revision: string
  readonly kind: InboxEntryKind
  readonly sessionId?: string
  readonly streamRef?: Ref | string
  readonly matterId?: string
  readonly trustDomain: TrustDomain
  readonly batchWindowKey: string
  readonly occurredAtMs: number
  readonly receivedAtMs: number
  readonly status: InboxEntryStatus
  /** How often it was taken out, whatever came of it. */
  readonly attemptCount: number
  /** How often handling it went wrong. Waiting for something that is not ready does not count. */
  readonly failureCount: number
  readonly payload: InboxPayload
  readonly lastError?: string
}

export interface InboxEnqueueInput {
  readonly owner: string; readonly sourceId: string; readonly externalId: string; readonly revision?: string
  readonly sessionId?: string; readonly streamRef?: Ref | string; readonly matterId?: string
  readonly trustDomain: TrustDomain; readonly batchWindowKey?: string; readonly occurredAtMs: number
  readonly receivedAtMs?: number; readonly payload: InboxPayload
}

export interface InboxEnqueueResult { readonly entry: InboxEntry; readonly deduplicated: boolean }

export interface InboxBatchLease {
  readonly leaseId: string; readonly owner: string; readonly trustDomain: TrustDomain
  readonly batchWindowKey: string; readonly entries: readonly InboxEntry[]; readonly leasedAtMs: number; readonly expiresAtMs: number
}

export interface InboxWorkerPoolPolicy {
  readonly singleSqliteWriter: true
  readonly maxConcurrentTrustDomains: number
  readonly coalesceWindowMs: number
  readonly leaseTtlMs: number
}

export interface DeferredInboxEntry {
  readonly inboxId: string
  readonly eligibleAtMs: number
  readonly failed: boolean
}

export interface InboxBatchCommitInput {
  readonly leaseId: string
  readonly processedEntryIds: readonly string[]
  readonly silentEntryIds?: readonly string[]
  readonly deferredEntries?: readonly DeferredInboxEntry[]
  readonly failedEntries?: readonly { readonly inboxId: string; readonly error: string }[]
  readonly completedAtMs: number
}

export interface InboxPort {
  readonly policy: InboxWorkerPoolPolicy
  enqueue(input: InboxEnqueueInput): InboxEnqueueResult
  enqueueBatch(inputs: readonly InboxEnqueueInput[]): readonly InboxEnqueueResult[]
  leaseNextDomainBatch(options: { readonly owner: string; readonly nowMs: number; readonly excludeDomainIds?: readonly string[]; readonly maxEntries?: number }): InboxBatchLease | null
}

export interface OutboxSchedulePolicy {
  readonly throttleWindowMs: number
  readonly maxInterruptsPerDay: number
  readonly quietHours?: { readonly startMinuteOfDay: number; readonly endMinuteOfDay: number; readonly timeZone: string }
  readonly replayDeferredAlertsOnUnlock: boolean
}
