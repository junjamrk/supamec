import { createHash } from 'node:crypto'
import type { Store } from '../storage/store.ts'
import type { DeferredAgencyCardStatus, StoredDeferredAgencyCard } from './loop-ledger/deferred-cards.ts'

export type DeferredAgencyLevel = 0 | 1 | 2 | 3 | 4

export interface DeferredAgencyCard {
  cardId: string
  owner: string
  conversationKey: string
  conversationId?: string | null
  stream?: string
  anchorId?: string | null
  title: string
  initiativeLevel: DeferredAgencyLevel
  evidence: string[]
  researchSummary?: string | null
  draftText: string | null
  preResearchDispatched: boolean
  autoSent: false
  status: DeferredAgencyCardStatus
  expiresAt?: number | null
  updatedAt: number
}

export const READ_ONLY_PRE_RESEARCH_TOOLS = [
  'search_events',
  'get_thread',
  'query_kb',
  'list_obligations',
  'get_entity_status',
  'read_skill',
  'repo_search',
  'file_read',
] as const

export const DEFAULT_PRE_RESEARCH_MAX_CONCURRENCY = 2
export const DEFAULT_PRE_RESEARCH_BUDGET_TOKENS = 12_000
export const DEFAULT_PRE_RESEARCH_TIMEOUT_MS = 15_000
export const DEFAULT_PRE_RESEARCH_MIN_BATTERY_PERCENT = 20

export type ReadOnlyPreResearchTool = (typeof READ_ONLY_PRE_RESEARCH_TOOLS)[number]

export interface BoundedResearchWorkerContext {
  owner: string
  conversationKey: string
  allowedTools: readonly string[]
  readOnly: true
  maxSensitivity: 'normal' | 'l4' | 'unknown'
  maxSteps: number
  budgetTokens: number
  timeoutMs: number
  signal: AbortSignal
}

export interface BoundedResearchResult {
  evidence: string[]
  summary?: string
  draftSuggestion?: string
}

export interface DeferredAgencyCoordinatorOptions {
  delegation?: {
    allows(owner: string, stream: string): boolean
    subscribe(listener: (owner: string) => void): () => void
  }
  maxConcurrentPreResearch?: number
  defaultBudgetTokens?: number
  defaultTimeoutMs?: number
  minBatteryPercentUnplugged?: number
  shouldSkipPreResearch?: (input: RunDeferredAgencyInput) => { skip: boolean; reason?: string }
}

export interface RunDeferredAgencyInput {
  owner: string
  conversationKey: string
  conversationId?: string | null
  stream: string
  anchorId?: string | null
  project?: string
  title: string
  initiativeLevel: DeferredAgencyLevel
  maxSensitivity?: 'normal' | 'l4' | 'unknown'
  sourceRef: string
  preDraftText?: string
  budgetTokens?: number
  timeoutMs?: number
  maxSteps?: number
  expiresAt?: number | null
  nowMs?: number
  runReadOnlyHelper?: (ctx: BoundedResearchWorkerContext) => Promise<BoundedResearchResult> | BoundedResearchResult
}

export function stableCardId(owner: string, conversationKey: string): string {
  return `da_${createHash('sha256').update(`${owner}|${conversationKey}`).digest('hex').slice(0, 20)}`
}

export function isReadOnlyPreResearchTool(toolName: string): boolean {
  return (READ_ONLY_PRE_RESEARCH_TOOLS as readonly string[]).includes(toolName)
}

function toDeferredCard(s: StoredDeferredAgencyCard): DeferredAgencyCard {
  return {
    cardId: s.cardId, owner: s.owner, conversationKey: s.conversationKey, conversationId: s.conversationId, stream: s.stream, anchorId: s.anchorId,
    title: s.title, initiativeLevel: s.initiativeLevel, evidence: [...s.evidence], researchSummary: s.researchSummary, draftText: s.draftText,
    preResearchDispatched: s.preResearchDispatched, autoSent: false, status: s.status, expiresAt: s.expiresAt, updatedAt: s.updatedAt,
  }
}

/**
 * Deferred Agency coordinator for Initiative 0..4 backed by `open_loops` via `FunnelStore`.
 */
export class DeferredAgencyCoordinator {
  private readonly store: Store
  private readonly maxConcurrentPreResearch: number
  private readonly defaultBudgetTokens: number
  private readonly defaultTimeoutMs: number
  private readonly shouldSkipPreResearch?: (input: RunDeferredAgencyInput) => { skip: boolean; reason?: string }
  private readonly delegation: DeferredAgencyCoordinatorOptions['delegation']
  private readonly unsubscribe?: () => void
  private readonly cardsByConversation = new Map<string, DeferredAgencyCard>()
  private readonly inflightAborts = new Map<string, { controller: AbortController; conversationId?: string | null; stream?: string }>()
  private readonly expiryTimers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(store: Store, options: DeferredAgencyCoordinatorOptions = {}) {
    this.store = store

    this.delegation = options.delegation
    this.unsubscribe = this.delegation?.subscribe(owner => {
      for (const [key, entry] of this.inflightAborts) {
        if (key.startsWith(owner + '\0') && entry.stream && !this.delegation!.allows(owner, entry.stream)) {
          entry.controller.abort('delegation_revoked')
        }
      }
    })
    this.maxConcurrentPreResearch = Math.max(1, options.maxConcurrentPreResearch ?? DEFAULT_PRE_RESEARCH_MAX_CONCURRENCY)
    this.defaultBudgetTokens = Math.max(1_000, options.defaultBudgetTokens ?? DEFAULT_PRE_RESEARCH_BUDGET_TOKENS)
    this.defaultTimeoutMs = Math.max(100, options.defaultTimeoutMs ?? DEFAULT_PRE_RESEARCH_TIMEOUT_MS)
    this.shouldSkipPreResearch = options.shouldSkipPreResearch
  }

  get activePreResearchCount(): number {
    return this.inflightAborts.size
  }

  private convKey(owner: string, conversationKey: string): string {
    return `${owner}\0${conversationKey}`
  }

  private clearExpiryTimer(cardId: string): void {
    const t = this.expiryTimers.get(cardId)
    if (t) { clearTimeout(t); this.expiryTimers.delete(cardId) }
  }

  private scheduleExpiryTimer(card: { owner: string; cardId: string; expiresAt?: number | null }, nowMs = Date.now()): void {
    this.clearExpiryTimer(card.cardId)
    if (card.expiresAt == null) return
    const delayMs = card.expiresAt - nowMs
    if (delayMs <= 0) {
      this.updateCardStatus(card.owner, card.cardId, 'expired', nowMs)
      return
    }
    const timer = setTimeout(() => {
      this.expiryTimers.delete(card.cardId)
      this.updateCardStatus(card.owner, card.cardId, 'expired', card.expiresAt!)
    }, Math.min(delayMs, 2_147_483_647))
    timer.unref?.()
    this.expiryTimers.set(card.cardId, timer)
  }

  hydratePendingCards(owner?: string, nowMs = Date.now()): DeferredAgencyCard[] {
    this.store.deferredCards.expireStale(nowMs)
    const raw = this.store.deferredCards.list(owner, { status: 'open' }).map(toDeferredCard)
    const active: DeferredAgencyCard[] = []
    for (const card of raw) {
      if (card.expiresAt != null && card.expiresAt <= nowMs) {
        this.updateCardStatus(card.owner, card.cardId, 'expired', nowMs)
        continue
      }
      this.cardsByConversation.set(this.convKey(card.owner, card.conversationKey), card)
      this.scheduleExpiryTimer(card, nowMs)
      active.push(card)
    }
    return active
  }

  dispose(): void {
    this.unsubscribe?.()
    for (const entry of this.inflightAborts.values()) entry.controller.abort('coordinator_disposed')
    this.inflightAborts.clear()
    for (const timer of this.expiryTimers.values()) clearTimeout(timer)
    this.expiryTimers.clear()
    this.cardsByConversation.clear()
  }

  getActiveCard(owner: string, conversationKey: string, nowMs = Date.now()): DeferredAgencyCard | null {
    this.store.deferredCards.expireStale(nowMs)
    const key = this.convKey(owner, conversationKey)
    const cached = this.cardsByConversation.get(key)
    if (cached && cached.status === 'open') {
      if (cached.expiresAt != null && cached.expiresAt <= nowMs) {
        this.updateCardStatus(owner, cached.cardId, 'expired', nowMs)
        return null
      }
      const dbNow = this.store.deferredCards.getById(cached.cardId)
      if (!dbNow) { this.cardsByConversation.delete(key); return null }
      const current = toDeferredCard(dbNow)
      this.cardsByConversation.set(key, current)
      return current.status === 'open' ? current : null
    }

    const stored = this.store.deferredCards.getActive(owner, conversationKey)
    if (stored) {
      if (stored.expiresAt != null && stored.expiresAt <= nowMs) {
        this.updateCardStatus(owner, stored.cardId, 'expired', nowMs)
        return null
      }
      const hydrated = toDeferredCard(stored)
      this.cardsByConversation.set(this.convKey(owner, hydrated.conversationKey), hydrated)
      this.scheduleExpiryTimer(hydrated, nowMs)
      return hydrated
    }
    return null
  }

  listActiveCardsForConversation(owner: string, conversationKey: string): DeferredAgencyCard[] {
    const active = this.getActiveCard(owner, conversationKey)
    return active ? [active] : []
  }

  updateCardStatus(owner: string, conversationKeyOrCardId: string, status: DeferredAgencyCardStatus, nowMs = Date.now()): boolean {
    const updatedRows = this.store.deferredCards.updateStatus(owner, conversationKeyOrCardId, status, nowMs)
    const key = this.convKey(owner, conversationKeyOrCardId)
    const cached = this.cardsByConversation.get(key)
    if (cached && cached.status === 'open') { this.clearExpiryTimer(cached.cardId); this.cardsByConversation.set(key, { ...cached, status, updatedAt: nowMs }) }
    for (const [k, c] of this.cardsByConversation.entries()) {
      if (c.owner === owner && c.status === 'open' && (c.cardId === conversationKeyOrCardId || c.stream === conversationKeyOrCardId || c.conversationId === conversationKeyOrCardId)) {
        this.clearExpiryTimer(c.cardId)
        this.cardsByConversation.set(k, { ...c, status, updatedAt: nowMs })
      }
    }
    const isTerminal = status === 'cancelled' || status === 'approved' || status === 'dismissed' || status === 'expired'
    let doneCount = isTerminal ? this.store.openLoops.markDeferredCandidatesDone(owner, conversationKeyOrCardId, nowMs) : 0
    if (isTerminal) {
      const storedRow = this.store.deferredCards.getById(conversationKeyOrCardId)
      for (const card of this.cardsByConversation.values()) {
        if (card.owner !== owner || ![card.cardId,card.stream,card.conversationKey,card.conversationId].includes(conversationKeyOrCardId)) continue
        this.store.rawDb.prepare("UPDATE deferred_research_attempts SET state=? WHERE owner=? AND conversation=? AND state='pending'").run(status, owner, card.conversationKey)
        this.inflightAborts.get(this.convKey(owner, card.conversationKey))?.controller.abort(status)
      }
      if (storedRow?.conversationKey && storedRow.conversationKey !== conversationKeyOrCardId) {
        doneCount += this.store.openLoops.markDeferredCandidatesDone(owner, storedRow.conversationKey, nowMs)
      }
    }
    return updatedRows > 0 || doneCount > 0 || Boolean(cached?.status === 'open')
  }

  cancelForConversation(owner: string, conversationKey: string, nowMs = Date.now()): boolean {
    return this.cancelOnOwnerReply({ owner, conversationId: conversationKey, stream: conversationKey, nowMs })
  }

  cancelOnOwnerReplyWithDetails(input: {
    owner: string
    conversationId?: string | null
    stream?: string | null
    nowMs?: number
  }): { cancelled: boolean; abortedCount: number; cancelledCardIds: string[] } {
    const now = input.nowMs ?? Date.now()
    const needles = new Set<string>()
    if (input.conversationId) needles.add(input.conversationId)
    if (input.stream) needles.add(input.stream)
    if (needles.size === 0) return { cancelled: false, abortedCount: 0, cancelledCardIds: [] }
    let abortedCount = 0
    const cancelledCardIds: string[] = []
    for (const [k, entry] of this.inflightAborts.entries()) {
      if (!k.startsWith(`${input.owner}\0`)) continue
      const convKey = k.slice(input.owner.length + 1)
      if (needles.has(convKey) || (entry.conversationId && needles.has(entry.conversationId)) || (entry.stream && needles.has(entry.stream))) {
        entry.controller.abort('owner_replied')
        this.inflightAborts.delete(k)
        abortedCount += 1
      }
    }
    let updated = false
    for (const needle of needles) {
      const existing = this.cardsByConversation.get(this.convKey(input.owner, needle))
      if (existing && existing.status === 'open') cancelledCardIds.push(existing.cardId)
      if (this.updateCardStatus(input.owner, needle, 'cancelled', now)) updated = true
    }
    return {
      cancelled: abortedCount > 0 || updated,
      abortedCount,
      cancelledCardIds: [...new Set(cancelledCardIds)],
    }
  }

  cancelOnOwnerReply(input: { owner: string; conversationId?: string | null; stream?: string | null; nowMs?: number }): boolean {
    return this.cancelOnOwnerReplyWithDetails(input).cancelled
  }

  async process(input: RunDeferredAgencyInput): Promise<DeferredAgencyCard | null> {
    const now = input.nowMs ?? Date.now()
    if (input.initiativeLevel <= 0) return null
    const key = this.convKey(input.owner, input.conversationKey)
    const existing = this.getActiveCard(input.owner, input.conversationKey, now)
    const cardId = existing?.status === 'open' ? existing.cardId : stableCardId(input.owner, input.conversationKey)

    let evidence = [...new Set([...(existing?.status === 'open' ? existing.evidence : []), input.sourceRef])]
    let researchSummary: string | null = existing?.status === 'open' ? (existing.researchSummary ?? null) : null
    let draftText: string | null = input.preDraftText ?? (existing?.status === 'open' ? existing.draftText : null)
    let preResearchDispatched = existing?.status === 'open' ? existing.preResearchDispatched : false

    const identity = [input.owner, input.conversationKey, input.sourceRef] as const
    const attempts = this.store.rawDb
    const previousAttempt = attempts.prepare('SELECT state FROM deferred_research_attempts WHERE owner=? AND conversation=? AND source=?').get(...identity)
    if (previousAttempt && (previousAttempt.state !== 'pending' || this.inflightAborts.has(key))) return existing
    const priorCard = this.store.deferredCards.getById(cardId)
    if (priorCard && priorCard.status !== 'open' && priorCard.evidence.includes(input.sourceRef)) return null
    const persist = (): DeferredAgencyCard => {
      const card: DeferredAgencyCard = {
        cardId, owner: input.owner, conversationKey: input.conversationKey, conversationId: input.conversationId ?? null,
        stream: input.stream, anchorId: input.anchorId ?? null, title: input.title, initiativeLevel: input.initiativeLevel,
        evidence, researchSummary, draftText: draftText ?? null, preResearchDispatched, autoSent: false, status: 'open',
        expiresAt: input.expiresAt ?? null, updatedAt: now,
      }
      this.store.deferredCards.upsert({ ...card, stream: input.stream,
        metadata: { sourceRef: input.sourceRef, project: input.project ?? 'default' } })
      this.cardsByConversation.set(key, card)
      this.scheduleExpiryTimer(card, now)
      return card
    }

    if (input.initiativeLevel >= 3 && input.runReadOnlyHelper && (this.delegation?.allows(input.owner, input.stream) ?? true)) {
      const skipDecision = this.shouldSkipPreResearch?.(input)
      const prev = this.inflightAborts.get(key)
      const activeOtherCount = this.inflightAborts.size - (prev ? 1 : 0)
      if (skipDecision?.skip) {
        preResearchDispatched = false
        researchSummary = researchSummary ?? `预研已跳过（节能保护：${skipDecision.reason ?? 'low_battery'}）`
      } else if (activeOtherCount >= this.maxConcurrentPreResearch) {
        preResearchDispatched = false
        researchSummary = researchSummary ?? `预研排队降级（后台并发上限 ${this.maxConcurrentPreResearch}）`
      } else {
        preResearchDispatched = false
        if (prev) prev.controller.abort('superseded')
        const controller = new AbortController()
        this.inflightAborts.set(key, { controller, conversationId: input.conversationId ?? input.conversationKey, stream: input.stream })
        const budgetTokens = Math.max(
          1_000,
          Math.min(this.defaultBudgetTokens, input.budgetTokens ?? this.defaultBudgetTokens),
        )
        const timeoutMs = Math.max(100, Math.min(this.defaultTimeoutMs, input.timeoutMs ?? this.defaultTimeoutMs))
        this.store.harness.runInTransaction(() => {
          attempts.prepare("INSERT OR IGNORE INTO deferred_research_attempts VALUES(?,?,?,'pending',?,?)").run(...identity, budgetTokens, timeoutMs)
          persist()
        })
        const setState = (state: string) => attempts.prepare('UPDATE deferred_research_attempts SET state=? WHERE owner=? AND conversation=? AND source=?').run(state, ...identity)
        controller.signal.addEventListener('abort', () => {
          if (controller.signal.reason !== 'coordinator_disposed') setState(String(controller.signal.reason))
        }, { once: true })
        const timer = setTimeout(() => controller.abort('timeout'), timeoutMs)
        try {
          const workerPromise = Promise.resolve(input.runReadOnlyHelper({
            owner: input.owner,
            conversationKey: input.conversationKey,
            allowedTools: READ_ONLY_PRE_RESEARCH_TOOLS,
            readOnly: true,
            maxSensitivity: input.maxSensitivity ?? 'normal',
            maxSteps: Math.max(1, Math.min(8, input.maxSteps ?? 4)),
            budgetTokens,
            timeoutMs,
            signal: controller.signal,
          }))
          const abortPromise = new Promise<null>((resolve) => {
            if (controller.signal.aborted) { resolve(null); return }
            controller.signal.addEventListener('abort', () => resolve(null), { once: true })
          })
          const research = await Promise.race([workerPromise, abortPromise])
          if (controller.signal.aborted || !research) return null
          if (this.delegation && !this.delegation.allows(input.owner, input.stream)) { setState('delegation_revoked'); return null }
          if (this.store.deferredCards.getById(cardId)?.status !== 'open') { setState('closed'); return null }
          preResearchDispatched = true
          evidence = [...new Set([...evidence, ...(research.evidence ?? [])])]
          if (research.summary) researchSummary = research.summary
          if (research.draftSuggestion && !input.preDraftText) draftText = research.draftSuggestion
          return this.store.harness.runInTransaction(() => { setState('completed'); return persist() })
        } catch (err) {
          if (controller.signal.aborted) return null
          setState('failed')
          researchSummary = researchSummary ?? `预研降级：${err instanceof Error ? err.message : String(err)}`
        } finally {
          clearTimeout(timer)
          if (this.inflightAborts.get(key)?.controller === controller) {
            this.inflightAborts.delete(key)
          }
        }
      }
    }

    return persist()

  }
}

export const DeferredAgency = DeferredAgencyCoordinator
