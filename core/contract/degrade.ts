import type { Ref } from '../domain.ts'
import {
  stripMarkupResidue,
} from './banned.ts'
import {
  type Verdict,
} from './verdict.ts'

export const UNVERIFIED_BADGE = '未查证' as const
export const CHAT_FALLBACK_MAX_CHARS = 30
export const CHAT_FALLBACK_TITLE = '未查证消息'

export interface DegradedChatTitle {
  verdict: Verdict
  badge: typeof UNVERIFIED_BADGE
}

export function degradeChatTitle(anchorText: string, anchorEvent: Ref): DegradedChatTitle {
  const cleaned = stripMarkupResidue(anchorText)
  const chars = [...cleaned]
  const conclusion = chars.length === 0
    ? CHAT_FALLBACK_TITLE
    : chars.slice(0, CHAT_FALLBACK_MAX_CHARS).join('').trim() || CHAT_FALLBACK_TITLE
  return {
    verdict: {
      conclusion,
      evidence: { events: [anchorEvent], entities: [] },
    },
    badge: UNVERIFIED_BADGE,
  }
}

export interface ChiefObligationSummary {
  conclusion: string
  entityKey?: string
  eventRef?: Ref
}

export interface DegradedChiefAnswer {
  verdict: Verdict
  items: ChiefObligationSummary[]
  badge: typeof UNVERIFIED_BADGE
}

export function degradeChiefAnswer(obligations: readonly ChiefObligationSummary[]): DegradedChiefAnswer {
  const items = obligations.map(item => {
    const cleaned: ChiefObligationSummary = {
      conclusion: stripMarkupResidue(item.conclusion),
    }
    if (item.entityKey !== undefined) cleaned.entityKey = item.entityKey
    if (item.eventRef !== undefined) cleaned.eventRef = item.eventRef
    return cleaned
  })

  const entities: string[] = []
  const seenEntities = new Set<string>()
  const events: Ref[] = []
  const seenEvents = new Set<Ref>()

  for (const item of items) {
    if (item.entityKey && item.entityKey.trim().length > 0 && !seenEntities.has(item.entityKey)) {
      seenEntities.add(item.entityKey)
      entities.push(item.entityKey)
    }
    if (item.eventRef && !seenEvents.has(item.eventRef)) {
      seenEvents.add(item.eventRef)
      events.push(item.eventRef)
    }
  }

  const conclusion = items.length === 0
    ? '暂无相关义务'
    : `列出 ${items.length} 项相关义务`

  return {
    verdict: {
      conclusion,
      evidence: { events, entities },
    },
    items,
    badge: UNVERIFIED_BADGE,
  }
}
