import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Store } from '../storage/store.ts'

export type DeferredAgencyLevel = 0 | 1 | 2 | 3 | 4

export interface DeferredAgencyCard {
  cardId: string
  owner: string
  conversationKey: string
  title: string
  initiativeLevel: DeferredAgencyLevel
  evidence: string[]
  researchSummary?: string | null
  draftText: string | null
  preResearchDispatched: boolean
  autoSent: false
  status: 'open' | 'approved' | 'dismissed' | 'cancelled'
  updatedAt: number
}

export const READ_ONLY_PRE_RESEARCH_TOOLS = [
  'search_events',
  'get_thread',
  'query_kb',
  'list_obligations',
  'get_entity_status',
  'read_skill',
] as const

export type ReadOnlyPreResearchTool = (typeof READ_ONLY_PRE_RESEARCH_TOOLS)[number]

export interface BoundedResearchWorkerContext {
  owner: string
  conversationKey: string
  allowedTools: readonly string[]
  readOnly: true
  maxSteps: number
  timeoutMs: number
  signal: AbortSignal
}

export interface BoundedResearchResult {
  evidence: string[]
  summary?: string
  draftSuggestion?: string
}

export interface RunDeferredAgencyInput {
  owner: string
  conversationKey: string
  stream: string
  project?: string
  title: string
  initiativeLevel: DeferredAgencyLevel
  sourceRef: string
  preDraftText?: string
  timeoutMs?: number
  maxSteps?: number
  nowMs?: number
  runReadOnlyHelper?: (ctx: BoundedResearchWorkerContext) => Promise<BoundedResearchResult> | BoundedResearchResult
}

export function stableCardId(owner: string, conversationKey: string): string {
  return `da_${createHash('sha256').update(`${owner}|${conversationKey}`).digest('hex').slice(0, 20)}`
}

export function isReadOnlyPreResearchTool(toolName: string): boolean {
  return (READ_ONLY_PRE_RESEARCH_TOOLS as readonly string[]).includes(toolName)
}

/**
 * Deferred Agency coordinator for Initiative 0..4:
 * - Level 0..1: no deferred agency dispatch (`null` for Level 0, passive for Level 1).
 * - Level 2: pre-drafts onto <=1 active card per conversation (no research worker dispatch).
 * - Level 3..4: dispatches a bounded read-only pre-research worker (strictly `READ_ONLY_PRE_RESEARCH_TOOLS`,
 *   bounded timeout & steps) and folds evidence + summary + pre-draft onto `stableCardId`,
 *   NEVER auto-sending without OutboundGate approval (`autoSent: false`).
 */
export class DeferredAgencyCoordinator {
  private readonly store: Store
  private readonly cardsByConversation = new Map<string, DeferredAgencyCard>()
  private readonly inflightAborts = new Map<string, AbortController>()

  constructor(store: Store) {
    this.store = store
  }

  private convKey(owner: string, conversationKey: string): string {
    return `${owner}\0${conversationKey}`
  }

  getActiveCard(owner: string, conversationKey: string): DeferredAgencyCard | null {
    const card = this.cardsByConversation.get(this.convKey(owner, conversationKey))
    if (card && card.status === 'open') return card
    const dbCard = this.store.superAgent
      .listCandidates(owner, { state: 'open' })
      .find((c) => c.stream === conversationKey && c.template === 'deferred_agency')
    if (!dbCard) return null
    const hydrated: DeferredAgencyCard = {
      cardId: dbCard.id,
      owner: dbCard.owner,
      conversationKey,
      title: dbCard.title,
      initiativeLevel: 4,
      evidence: dbCard.evidence.map((e) => e.ref),
      draftText: dbCard.quote || null,
      preResearchDispatched: true,
      autoSent: false,
      status: 'open',
      updatedAt: dbCard.updatedAt,
    }
    this.cardsByConversation.set(this.convKey(owner, conversationKey), hydrated)
    return hydrated
  }

  listActiveCardsForConversation(owner: string, conversationKey: string): DeferredAgencyCard[] {
    const active = this.getActiveCard(owner, conversationKey)
    return active ? [active] : []
  }

  /**
   * Cancels any in-flight pre-research worker & closes the active deferred card for a conversation
   * (e.g. when the owner replies themselves).
   */
  cancelForConversation(owner: string, conversationKey: string, nowMs = Date.now()): boolean {
    const key = this.convKey(owner, conversationKey)
    const abort = this.inflightAborts.get(key)
    if (abort) {
      abort.abort()
      this.inflightAborts.delete(key)
    }
    const existing = this.cardsByConversation.get(key)
    if (existing && existing.status === 'open') {
      this.cardsByConversation.set(key, {
        ...existing,
        status: 'cancelled',
        updatedAt: nowMs,
      })
    }
    const db = (this.store as unknown as { db?: DatabaseSync }).db
    let updated = 0
    if (db) {
      const res = db
        .prepare(
          `UPDATE funnel_candidates
           SET state = 'done', updated_at = ?
           WHERE owner = ? AND stream = ? AND template = 'deferred_agency' AND state IN ('open', 'promoted')`,
        )
        .run(nowMs, owner, conversationKey)
      updated = Number(res.changes ?? 0)
    }
    return Boolean(abort) || Boolean(existing?.status === 'open') || updated > 0
  }

  async process(input: RunDeferredAgencyInput): Promise<DeferredAgencyCard | null> {
    const now = input.nowMs ?? Date.now()
    if (input.initiativeLevel <= 0) {
      return null
    }

    const key = this.convKey(input.owner, input.conversationKey)
    const existing = this.cardsByConversation.get(key)
    const cardId = existing?.status === 'open' ? existing.cardId : stableCardId(input.owner, input.conversationKey)

    let evidence = [...new Set([...(existing?.status === 'open' ? existing.evidence : []), input.sourceRef])]
    let draftText = input.preDraftText ?? (existing?.status === 'open' ? existing.draftText : null)
    let researchSummary = existing?.status === 'open' ? (existing.researchSummary ?? null) : null
    let preResearchDispatched = existing?.status === 'open' ? existing.preResearchDispatched : false

    if (input.initiativeLevel >= 3 && input.runReadOnlyHelper) {
      const timeoutMs = Math.max(50, Math.min(30_000, input.timeoutMs ?? 10_000))
      const maxSteps = Math.max(1, Math.min(8, input.maxSteps ?? 4))
      const controller = new AbortController()
      this.inflightAborts.get(key)?.abort()
      this.inflightAborts.set(key, controller)

      let timer: NodeJS.Timeout | undefined
      try {
        preResearchDispatched = true
        const research = await Promise.race([
          Promise.resolve(
            input.runReadOnlyHelper({
              owner: input.owner,
              conversationKey: input.conversationKey,
              allowedTools: READ_ONLY_PRE_RESEARCH_TOOLS,
              readOnly: true,
              maxSteps,
              timeoutMs,
              signal: controller.signal,
            }),
          ),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              controller.abort()
              reject(new Error(`DeferredAgency pre-research timed out after ${timeoutMs}ms`))
            }, timeoutMs)
            timer.unref?.()
          }),
        ])
        if (controller.signal.aborted) {
          return null
        }
        evidence = [...new Set([...evidence, ...research.evidence])]
        if (research.summary) {
          researchSummary = research.summary
        }
        if (research.draftSuggestion && !input.preDraftText) {
          draftText = research.draftSuggestion
        }
      } catch (err) {
        if (controller.signal.aborted) {
          return null
        }
        researchSummary = researchSummary ?? `预研降级：${err instanceof Error ? err.message : String(err)}`
      } finally {
        if (timer) clearTimeout(timer)
        if (this.inflightAborts.get(key) === controller) {
          this.inflightAborts.delete(key)
        }
      }
    }

    const card: DeferredAgencyCard = {
      cardId,
      owner: input.owner,
      conversationKey: input.conversationKey,
      title: input.title,
      initiativeLevel: input.initiativeLevel,
      evidence,
      researchSummary,
      draftText: draftText ?? null,
      preResearchDispatched,
      autoSent: false,
      status: 'open',
      updatedAt: now,
    }

    // Persist on funnel_candidates using deterministic stable `cardId` so DB ALSO keeps <= 1 active card per conversation!
    this.store.superAgent.upsertCandidate({
      id: cardId,
      owner: input.owner,
      project: input.project ?? 'default',
      tier: input.initiativeLevel >= 2 ? 'L2' : 'L3',
      sourceKind: 'recognized_card',
      stream: input.stream ?? input.conversationKey,
      anchor: input.sourceRef ?? null,
      entityKey: `conv:${input.conversationKey}`,
      sender: null,
      template: 'deferred_agency',
      title: input.title,
      quote: draftText ?? researchSummary ?? '',
      reason: `Deferred Agency (Initiative=${input.initiativeLevel}, autoSent=false)`,
      confidence: 'high',
      urgency: 'today',
      dueAt: null,
      evidence: evidence.map((ref) => ({ kind: 'event', ref })),
      occurredAt: new Date(now).toISOString(),
      updatedAt: now,
    })

    this.cardsByConversation.set(key, card)
    return card
  }
}

export const DeferredAgency = DeferredAgencyCoordinator
