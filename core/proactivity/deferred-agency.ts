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
  autoSent: false
  status: DeferredAgencyCardStatus
  expiresAt?: number | null
  updatedAt: number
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
  sourceRef: string
  preDraftText?: string
  expiresAt?: number | null
  nowMs?: number
}

export function stableCardId(owner: string, conversationKey: string): string {
  return `da_${createHash('sha256').update(`${owner}|${conversationKey}`).digest('hex').slice(0, 20)}`
}

function toDeferredCard(s: StoredDeferredAgencyCard): DeferredAgencyCard {
  return {
    cardId: s.cardId, owner: s.owner, conversationKey: s.conversationKey, conversationId: s.conversationId, stream: s.stream, anchorId: s.anchorId,
    title: s.title, initiativeLevel: s.initiativeLevel, evidence: [...s.evidence], researchSummary: s.researchSummary, draftText: s.draftText,
    autoSent: false, status: s.status, expiresAt: s.expiresAt, updatedAt: s.updatedAt,
  }
}

/**
 * Deferred Agency coordinator for Initiative 0..4 backed by `open_loops` via `FunnelStore`.
 */
export class DeferredAgencyCoordinator {
  private readonly store: Store
  private readonly cardsByConversation = new Map<string, DeferredAgencyCard>()
  private readonly expiryTimers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(store: Store) {
    this.store = store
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
  }): { cancelled: boolean; cancelledCardIds: string[] } {
    const now = input.nowMs ?? Date.now()
    const needles = new Set<string>()
    if (input.conversationId) needles.add(input.conversationId)
    if (input.stream) needles.add(input.stream)
    if (needles.size === 0) return { cancelled: false, cancelledCardIds: [] }
    const cancelledCardIds: string[] = []
    let updated = false
    for (const needle of needles) {
      const existing = this.cardsByConversation.get(this.convKey(input.owner, needle))
      if (existing && existing.status === 'open') cancelledCardIds.push(existing.cardId)
      if (this.updateCardStatus(input.owner, needle, 'cancelled', now)) updated = true
    }
    return {
      cancelled: updated,
      cancelledCardIds: [...new Set(cancelledCardIds)],
    }
  }

  cancelOnOwnerReply(input: { owner: string; conversationId?: string | null; stream?: string | null; nowMs?: number }): boolean {
    return this.cancelOnOwnerReplyWithDetails(input).cancelled
  }

  process(input: RunDeferredAgencyInput): DeferredAgencyCard | null {
    const now = input.nowMs ?? Date.now()
    if (input.initiativeLevel <= 0) return null
    const active = this.getActiveCard(input.owner, input.conversationKey, now)
    const existing = active?.status === 'open' ? active : null
    const cardId = existing?.cardId ?? stableCardId(input.owner, input.conversationKey)
    const prior = this.store.deferredCards.getById(cardId)
    if (prior && prior.status !== 'open' && prior.evidence.includes(input.sourceRef)) return null
    const card: DeferredAgencyCard = {
      cardId, owner: input.owner, conversationKey: input.conversationKey, conversationId: input.conversationId ?? null,
      stream: input.stream, anchorId: input.anchorId ?? null, title: input.title, initiativeLevel: input.initiativeLevel,
      evidence: [...new Set([...(existing?.evidence ?? []), input.sourceRef])], researchSummary: existing?.researchSummary ?? null,
      draftText: input.preDraftText ?? existing?.draftText ?? null, autoSent: false, status: 'open',
      expiresAt: input.expiresAt ?? null, updatedAt: now,
    }
    this.store.deferredCards.upsert({ ...card, stream: input.stream,
      metadata: { sourceRef: input.sourceRef, project: input.project ?? 'default' } })
    this.cardsByConversation.set(this.convKey(input.owner, input.conversationKey), card)
    this.scheduleExpiryTimer(card, now)
    return card
  }
}

