import type { InboxEntry } from '../contracts/plan-to-nine.ts'
import type { Ref } from '../domain.ts'
import type { UnifiedMatterLedger } from '../personal/matters.ts'
import { conversationDecision, readJudgment } from '../reading/rubric.ts'
import { wakeReason } from '../reading/wake.ts'
import type { Store } from '../storage/store.ts'
import type { DeclarativeSourceRegistry } from './declarative-source.ts'
import type { ArrivalOutcome } from './inbox-worker.ts'

/** Asked again every few seconds, so this is how long an answer or a paused quota is waited for. */
const MAX_WAITS = 60

/**
 * Items of declared sources (MCP servers, HTTP feeds, files, webhooks). Most say nothing about the owner and are only
 * stored. One that mentions something the owner asked to keep an eye on is read, and only a yes makes it a to-do.
 */
export class ItemReader {
  private readonly store: Store
  private readonly registry: DeclarativeSourceRegistry
  private readonly matters: UnifiedMatterLedger
  private readonly nowMs: () => number
  private readonly reading = new Map<string, ArrivalOutcome | undefined>()

  constructor(deps: { store: Store; registry: DeclarativeSourceRegistry; matters: UnifiedMatterLedger; nowMs: () => number }) {
    this.store = deps.store
    this.registry = deps.registry
    this.matters = deps.matters
    this.nowMs = deps.nowMs
  }

  /** Never waits for a model: the entry stays in the inbox until the answer is in, which also survives a restart. */
  arrive(entry: InboxEntry): ArrivalOutcome {
    if (entry.payload.kind !== 'poll_item') return { state: 'silent', reason: 'stored' }
    const { inboxId } = entry
    if (this.reading.has(inboxId)) {
      const outcome = this.reading.get(inboxId)
      if (outcome) this.reading.delete(inboxId)
      return outcome ?? { state: 'later', reason: 'reading' }
    }
    const { title, body, ref, status, itemId } = entry.payload
    if (this.registry.getItem(entry.owner, entry.sourceId, itemId)?.matterId) return { state: 'silent', reason: 'matter_updated' }
    if (status === 'resolved') return { state: 'silent', reason: 'stored' }
    const text = [title, body].filter(Boolean).join('\n')
    const reason = wakeReason(this.store, {
      owner: entry.owner, stream: String(ref), text, at: new Date(entry.occurredAtMs).toISOString(), now: this.nowMs(),
      own: false, direct: false, mentions: [], account: '' as Ref, replyToOwner: false,
    })
    if (reason !== 'watch') return { state: 'silent', reason: 'stored' }
    if (entry.attemptCount > MAX_WAITS) return { state: 'silent', reason: 'unread' }
    this.reading.set(inboxId, undefined)
    void this.read(entry, text)
      .then(outcome => { if (outcome) this.reading.set(inboxId, outcome); else this.reading.delete(inboxId) })
      .catch(() => { this.reading.delete(inboxId) })
    return { state: 'later', reason: 'reading' }
  }

  private async read(entry: InboxEntry, text: string): Promise<ArrivalOutcome | undefined> {
    if (entry.payload.kind !== 'poll_item') return
    const { owner, sourceId, inboxId } = entry
    const source = this.registry.get(owner, sourceId)
    const models = this.store.context.services.readingModels
    if (!source || !models) return
    const result = await models.decide(conversationDecision([{ id: inboxId, evidence: JSON.stringify({ text }) }]), {
      sensitivity: source.localOnly ? 'l4' : 'unknown', source: sourceId, session: entry.sessionId, lane: 'live',
      stillAllowed: () => {
        const now = this.registry.get(owner, sourceId)
        return !!now?.enabled && now.localOnly === source.localOnly
      },
    })
    if (result.status === 'unavailable') return result.reason === 'privacy' ? { state: 'silent', reason: 'this_mac_only' } : undefined
    const item = this.registry.getItem(owner, sourceId, entry.payload.itemId)
    if (item && !item.matterId && readJudgment(result.answers[inboxId]).needs_owner) {
      this.registry.transaction(() => {
        const { matter } = this.matters.applySourceItem({
          owner, sourceId, trustedSource: source.trusted, sessionId: item.sessionKey ?? sourceId,
          item: { ...item, status: 'new' }, inboxId, nowMs: this.nowMs(),
        })
        this.registry.linkItem(owner, sourceId, item.id, matter.matterId)
      })
    }
    return { state: 'woke', reason: 'watch' }
  }
}
