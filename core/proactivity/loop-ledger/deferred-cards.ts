import type { UnifiedLoopLedger, UnifiedLoopRecord } from '../unified-loops.ts'

export type DeferredAgencyCardStatus = 'open' | 'approved' | 'dismissed' | 'cancelled' | 'expired'

export interface StoredDeferredAgencyCard {
  cardId: string
  owner: string
  conversationKey: string
  conversationId: string | null
  stream: string
  anchorId: string | null
  title: string
  initiativeLevel: 0 | 1 | 2 | 3 | 4
  evidence: string[]
  researchSummary: string | null
  draftText: string | null
  preResearchDispatched: boolean
  status: DeferredAgencyCardStatus
  expiresAt: number | null
  metadata: Record<string, unknown>
  createdAt: number
  updatedAt: number
}

export interface DeferredAgencyCardUpsertInput {
  cardId: string
  owner: string
  conversationKey: string
  conversationId?: string | null
  stream?: string
  anchorId?: string | null
  title: string
  initiativeLevel: 0 | 1 | 2 | 3 | 4
  evidence?: string[]
  researchSummary?: string | null
  draftText?: string | null
  preResearchDispatched?: boolean
  status?: DeferredAgencyCardStatus
  expiresAt?: number | null
  metadata?: Record<string, unknown>
  createdAt?: number
  updatedAt?: number
}

function mapDeferredCardLoop(r: UnifiedLoopRecord): StoredDeferredAgencyCard {
  const meta = r.metadata ?? {}, pre = r.preDraft ?? {}
  const extra = meta.extra && typeof meta.extra === 'object' && !Array.isArray(meta.extra) ? (meta.extra as Record<string, unknown>) : {}
  const inactive: DeferredAgencyCardStatus = meta.deferredStatus === 'cancelled' || meta.deferredStatus === 'expired' ? meta.deferredStatus : 'dismissed'
  const status: DeferredAgencyCardStatus = r.state === 'done' ? 'approved' : r.state === 'ignored' ? inactive : 'open'
  return {
    cardId: r.originSource === 'deferred_agency_cards' && r.originId ? r.originId : r.loopId,
    owner: r.owner, conversationKey: r.conversationKey ?? r.stream ?? r.loopId,
    conversationId: meta.conversationId == null ? null : String(meta.conversationId), stream: r.stream ?? '', anchorId: r.sourceRef, title: r.title,
    initiativeLevel: Math.max(0, Math.min(4, Number(meta.initiativeLevel ?? pre.initiativeLevel ?? 2))) as 0 | 1 | 2 | 3 | 4,
    evidence: Array.isArray(meta.evidence) ? meta.evidence.map(String) : [],
    researchSummary: typeof pre.researchSummary === 'string' ? pre.researchSummary : r.summary,
    draftText: typeof pre.draftText === 'string' ? pre.draftText : null,
    preResearchDispatched: Boolean(meta.preResearchDispatched ?? pre.preResearchDispatched),
    status, expiresAt: r.slaDueAt ?? r.dueAt, metadata: extra, createdAt: r.openedAt, updatedAt: r.updatedAt,
  }
}

export function createDeferredCardsHandle(loops: UnifiedLoopLedger) {
  const toSqlStatus = (status: DeferredAgencyCardStatus): 'pending_me' | 'done' | 'ignored' =>
    status === 'open' ? 'pending_me' : status === 'approved' ? 'done' : 'ignored'
  return {
    upsert: (input: DeferredAgencyCardUpsertInput): StoredDeferredAgencyCard | null => {
      const now = input.updatedAt ?? Date.now()
      const prior = loops.deferredCardRecord(input.cardId)
      if (prior && prior.owner !== input.owner) throw new Error('Deferred card belongs to another owner')
      if (prior && prior.updatedAt > now) return mapDeferredCardLoop(prior)
      const status: DeferredAgencyCardStatus = input.status ?? (prior ? mapDeferredCardLoop(prior).status : 'open')
      const initLevel = Math.max(0, Math.min(4, Math.floor(input.initiativeLevel))) as 0 | 1 | 2 | 3 | 4
      const sqlState = toSqlStatus(status)
      return mapDeferredCardLoop(loops.upsertRecord({
        loopId: prior?.loopId ?? input.cardId, owner: input.owner, stream: input.stream ?? '', dedupeKey: prior?.dedupeKey ?? `deferred:${input.cardId}`,
        state: sqlState, unifiedState: sqlState, kind: 'deferred_card', direction: 'i_owe', title: input.title,
        summary: input.researchSummary ?? null, slaDueAt: input.expiresAt ?? null, sourceRef: input.anchorId ?? null,
        conversationKey: input.conversationKey, entityKey: `conv:${input.conversationKey}`,
        tier: initLevel >= 2 ? 'L2' : 'L3', confidence: 'high', urgency: 'today',
        originSource: 'deferred_agency_cards', originId: input.cardId, openedAt: input.createdAt ?? now, nowMs: now,
        preDraft: { draftText: input.draftText ?? null, researchSummary: input.researchSummary ?? null, initiativeLevel: initLevel, preResearchDispatched: Boolean(input.preResearchDispatched) },
        metadata: { deferredStatus: status, conversationId: input.conversationId ?? null, initiativeLevel: initLevel, evidence: input.evidence ?? [], preResearchDispatched: Boolean(input.preResearchDispatched), extra: input.metadata ?? {} },
      }))
    },
    getById: (cardId: string): StoredDeferredAgencyCard | null => {
      const row = loops.deferredCardRecord(cardId)
      return row ? mapDeferredCardLoop(row) : null
    },
    getActive: (owner: string, keyOrStream: string): StoredDeferredAgencyCard | null => {
      const row = loops.activeDeferredCard(owner, keyOrStream)
      return row ? mapDeferredCardLoop(row) : null
    },
    list: (owner?: string, opts: { status?: DeferredAgencyCardStatus | DeferredAgencyCardStatus[]; limit?: number } = {}): StoredDeferredAgencyCard[] => {
      const statuses = Array.isArray(opts.status) ? opts.status : opts.status ? [opts.status] : []
      const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)))
      const rows = loops.deferredCardRecords(owner).map(mapDeferredCardLoop)
      return (statuses.length > 0 ? rows.filter(c => statuses.includes(c.status)) : rows).slice(0, limit)
    },
    updateStatus: (owner: string, keyOrStream: string, status: DeferredAgencyCardStatus, nowMs = Date.now()): number => loops.updateDeferredCardStatus(owner, keyOrStream, status, nowMs),
    expireStale: (nowMs = Date.now()): number => loops.expireStaleDeferredCards(nowMs),
  }
}
