import { createHash } from 'node:crypto'
import type {
  AutonomyLevel,
  InitialHistoryScanBudget,
  MatterRecord,
  NormalizedSourceItem,
} from '../contracts/plan-to-nine.ts'
import type { UnifiedMatterLedger } from '../personal/matters.ts'
import { isTerminalMatterStatus } from '../personal/matters-types.ts'
import type { TimerService } from '../proactivity/scheduler/timers.ts'
import type { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import type { DeclarativeSourceRegistry, HistoryConsentStatus, PersistedSourceItem } from './declarative-source.ts'
import { ownerActionFor } from './declarative-source-schema.ts'
import type { UnifiedInbox } from './unified-inbox.ts'

export interface MatterTransitionOutcome {
  readonly sourceId: string
  readonly itemId: string
  readonly status: NormalizedSourceItem['status']
  readonly effect: 'opened' | 'updated' | 'resolved' | 'noop'
  readonly matterId: string | null
  readonly cancelledTimerIds: readonly string[]
  readonly effectiveAutonomyCap: AutonomyLevel
  readonly inboxId?: string
  readonly deduplicated?: boolean
  readonly staleSkipped?: boolean
}

export interface SourceItemMatterBridgeOptions {
  readonly registry: DeclarativeSourceRegistry
  readonly inbox?: UnifiedInbox
  readonly timers?: TimerService
  readonly matterLedger: UnifiedMatterLedger
  /** Existing obligation cards. An item that already has one does not get a second to-do. */
  readonly loopLedger?: UnifiedLoopLedger
  readonly nowMs?: () => number
}

export interface IngestItemsOptions {
  readonly nowMs?: number
  /** The arrival is already in the inbox. Only the item and its matter are updated here. */
  readonly inboxId?: string
  readonly cursorUpdate?: {
    readonly streamKey?: string
    readonly cursor: string | null
    readonly watermarkMs: number
    readonly expectedCursor?: string | null
    readonly expectedGeneration?: number
  }
  /** B1/B6 (#1/#2/#4): Persisted atomically inside the same CAS-guarded transaction! */
  readonly historyProgressUpdate?: {
    readonly consumedBudget?: number
    readonly fallbackMaxItems?: number
    readonly baselineAtMs?: number | null
    readonly baselineUndatedSeen?: readonly { readonly itemId: string; readonly contentHash: string }[]
  }
  /** B6 (#3): Abort in-flight poll inside tx if consent status or budget changed concurrently! */
  readonly expectedHistoryConsent?: {
    readonly status: HistoryConsentStatus
    readonly budget?: InitialHistoryScanBudget | null
  }
}

/**
 * F6 Trust Downgrade Rule:
 * Any third-party / MCP source with `trusted === false` caps downstream automatic actions
 * (`auto_undo`, `silent_auto`) down to `'ask'` until the owner explicitly marks the source trusted.
 */
export function effectiveAutonomyForSource(requested: AutonomyLevel, trusted: boolean): AutonomyLevel {
  if (trusted) return requested
  if (requested === 'auto_undo' || requested === 'silent_auto') return 'ask'
  return requested
}

/** `new` makes a matter the owner's to-do, so an item earns it only by asking for the owner or by reopening. */
function itemStatusForMatter(item: NormalizedSourceItem, action: 'opens' | 'closes' | null, reopened: boolean): NormalizedSourceItem['status'] {
  if (item.status === 'resolved' || action === 'closes') return 'resolved'
  return action === 'opens' || reopened ? 'new' : 'progressed'
}

/** The same object under another name, for example the entity key GitHub's own obligation cards use. */
function itemEntityKey(item: NormalizedSourceItem): string | undefined {
  return typeof item.attributes.entityKey === 'string' ? item.attributes.entityKey : undefined
}

/**
 * F5 Item Status -> Matter Lifecycle Bridge + F6 Untrusted Source Downgrade Enforcement.
 * Wraps inbox enqueue + stale/dedupe guards + matter lifecycle transitions + timer cancellation +
 * source item persistence + optional cursor advance inside ONE atomic SQLite savepoint.
 */
export class SourceItemMatterBridge {
  private readonly registry: DeclarativeSourceRegistry
  private readonly inbox?: UnifiedInbox
  private readonly timers?: TimerService
  private readonly matterLedger: UnifiedMatterLedger
  private readonly loopLedger?: UnifiedLoopLedger
  private readonly nowMs: () => number

  constructor(options: SourceItemMatterBridgeOptions) {
    this.registry = options.registry
    this.inbox = options.inbox
    this.timers = options.timers
    this.matterLedger = options.matterLedger
    this.loopLedger = options.loopLedger
    this.nowMs = options.nowMs ?? (() => Date.now())
  }

  /** The matter this item already belongs to. Only the item's own identity counts, never the things it mentions. */
  private matterForItem(owner: string, builtin: boolean, item: NormalizedSourceItem, stored: PersistedSourceItem | null): MatterRecord | null {
    if (stored?.matterId) return this.matterLedger.getMatter(owner, stored.matterId)
    const entityKey = builtin ? itemEntityKey(item) : undefined
    for (const key of [String(item.ref), `${item.sourceId}:${item.id}`, ...(entityKey ? [entityKey] : [])]) {
      const found = this.matterLedger.findUniqueActiveByEntityRef(owner, key)
      if (found) return found
    }
    return null
  }

  private hasObligationCard(owner: string, item: NormalizedSourceItem): boolean {
    const entityKey = itemEntityKey(item)
    return Boolean(entityKey && this.loopLedger?.obligationRecords()
      .some(loop => loop.owner === owner && loop.entityKey === entityKey && !['done', 'ignored'].includes(loop.state)))
  }

  ingestItems(
    owner: string,
    sourceId: string,
    items: readonly NormalizedSourceItem[],
    opts: IngestItemsOptions = {},
  ): readonly MatterTransitionOutcome[] {
    const source = this.registry.get(owner, sourceId)
    if (!source) throw new Error(`Unknown declared source: ${sourceId}`)
    const now = opts.nowMs ?? this.nowMs()

    return this.registry.transaction(() => {
      // B6 (#3): Re-check live consent status/budget inside tx so an in-flight poll never commits after decline or clobbers post-approval cursor rewind!
      const liveSource = this.registry.get(owner, sourceId)
      if (!liveSource) return []
      if (opts.expectedHistoryConsent) {
        if (liveSource.historyConsentStatus !== opts.expectedHistoryConsent.status) return []
        if (opts.expectedHistoryConsent.budget !== undefined
          && JSON.stringify(liveSource.historyBudget ?? null) !== JSON.stringify(opts.expectedHistoryConsent.budget ?? null)) {
          return []
        }
      }
      // B1/F5 (#4): Verify cursor CAS precondition BEFORE mutating inbox, source_items, matters, or timers!
      if (opts.cursorUpdate && this.inbox) {
        const casOk = this.inbox.checkCursorCas({
          owner,
          sourceId,
          ...(opts.cursorUpdate.streamKey ? { streamKey: opts.cursorUpdate.streamKey } : {}),
          watermarkMs: opts.cursorUpdate.watermarkMs,
          ...(opts.cursorUpdate.expectedCursor !== undefined ? { expectedCursor: opts.cursorUpdate.expectedCursor } : {}),
          ...(opts.cursorUpdate.expectedGeneration !== undefined ? { expectedGeneration: opts.cursorUpdate.expectedGeneration } : {}),
        })
        if (!casOk) {
          return []
        }
      }

      const outcomes: MatterTransitionOutcome[] = []

      for (const item of items) {
        const existingItem = this.registry.getItem(owner, sourceId, item.id)
        const isUndated = item.attributes.__undated === true
        const isStale = Boolean(existingItem && !isUndated && item.occurredAtMs < existingItem.occurredAtMs)

        // B1/F5 (#12): Check staleness BEFORE enqueueing into UnifiedInbox so stale items NEVER emit false wakes!
        if (isStale) {
          outcomes.push({
            sourceId,
            itemId: item.id,
            status: existingItem!.status,
            effect: 'noop',
            matterId: existingItem!.matterId,
            cancelledTimerIds: [],
            effectiveAutonomyCap: effectiveAutonomyForSource('silent_auto', source.trusted),
            staleSkipped: true,
          })
          continue
        }

        // B1/F5 (#11): Canonical content hash + transition_seq on durable source_items suppresses
        // consecutive duplicates (even after inbox retention pruning!) while permitting new -> resolved -> new reversals!
        const action = ownerActionFor(source.declaration, item)
        const contentHash = createHash('sha256')
          .update(JSON.stringify([
            item.status,
            item.title,
            item.body ?? '',
            item.ref,
            item.counterpartRef ?? '',
            isUndated ? null : item.occurredAtMs,
            ...(action ? [action] : []),
          ]))
          .digest('hex')
          .slice(0, 24)
        if (existingItem && existingItem.contentHash === contentHash && existingItem.status === item.status) {
          outcomes.push({
            sourceId,
            itemId: item.id,
            status: existingItem.status,
            effect: 'noop',
            matterId: existingItem.matterId,
            cancelledTimerIds: [],
            effectiveAutonomyCap: effectiveAutonomyForSource('silent_auto', source.trusted),
            deduplicated: true,
          })
          continue
        }

        const nextSeq = (existingItem?.transitionSeq ?? 0) + 1
        const transitionRevision = `t${nextSeq}:${item.status}:${contentHash.slice(0, 12)}`

        const inboxResult = opts.inboxId ? undefined : this.inbox?.enqueueNormalizedItem({
          owner,
          item,
          trusted: source.trusted,
          localOnly: source.localOnly,
          revision: transitionRevision,
          sessionId: item.sessionKey ?? sourceId,
          receivedAtMs: now,
        })

        // Skip duplicate revisions before mutating matters or overwriting source_items.
        if (inboxResult?.deduplicated && existingItem) {
          outcomes.push({
            sourceId,
            itemId: item.id,
            status: existingItem.status,
            effect: 'noop',
            matterId: existingItem.matterId,
            cancelledTimerIds: [],
            effectiveAutonomyCap: effectiveAutonomyForSource('silent_auto', source.trusted),
            inboxId: inboxResult.entry.inboxId,
            deduplicated: true,
          })
          continue
        }

        let matterId: string | null = existingItem?.matterId ?? null
        let effect: MatterTransitionOutcome['effect'] = 'noop'
        let cancelledTimerIds: readonly string[] = []

        const matter = this.matterForItem(owner, source.declaration.origin === 'builtin', item, existingItem)
        const reopened = matter?.resolutionReason === 'source_resolved' && item.status === 'new'
        const active = matter && !isTerminalMatterStatus(matter.status)
        if (active || reopened || (action === 'opens' && item.status !== 'resolved' && !this.hasObligationCard(owner, item))) {
          const applied = this.matterLedger.applySourceItem({
            owner,
            sourceId,
            trustedSource: source.trusted,
            sessionId: item.sessionKey ?? sourceId,
            item: { ...item, status: itemStatusForMatter(item, action, Boolean(reopened)) },
            ...(matter ? { matchedMatterId: matter.matterId } : {}),
            inboxId: opts.inboxId ?? inboxResult?.entry.inboxId,
            nowMs: now,
          })
          matterId = applied.matter.matterId
          effect = applied.effect
          cancelledTimerIds = applied.cancelledTimerIds
          if (isTerminalMatterStatus(applied.matter.status) && this.timers) {
            const extra = this.timers.cancelByMatter(owner, matterId, now)
            cancelledTimerIds = [...new Set([...cancelledTimerIds, ...extra])]
          }
        }

        this.registry.upsertItem(owner, item, matterId, now, { contentHash, transitionSeq: nextSeq })

        outcomes.push({
          sourceId,
          itemId: item.id,
          status: item.status,
          effect,
          matterId,
          cancelledTimerIds,
          effectiveAutonomyCap: effectiveAutonomyForSource('silent_auto', source.trusted),
          ...(inboxResult ? { inboxId: inboxResult.entry.inboxId, deduplicated: inboxResult.deduplicated } : {}),
        })
      }

      if (opts.cursorUpdate && this.inbox) {
        this.inbox.advanceCursor({
          owner,
          sourceId,
          ...(opts.cursorUpdate.streamKey ? { streamKey: opts.cursorUpdate.streamKey } : {}),
          cursor: opts.cursorUpdate.cursor,
          watermarkMs: opts.cursorUpdate.watermarkMs,
          ...(opts.cursorUpdate.expectedCursor !== undefined ? { expectedCursor: opts.cursorUpdate.expectedCursor } : {}),
          ...(opts.cursorUpdate.expectedGeneration !== undefined ? { expectedGeneration: opts.cursorUpdate.expectedGeneration } : {}),
          throwOnConflict: true,
          nowMs: now,
        })
      }

      if (opts.historyProgressUpdate) {
        this.registry.applyTransactionalHistoryProgress(owner, sourceId, opts.historyProgressUpdate, now)
      }

      return outcomes
    })
  }
}
