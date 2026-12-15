import { degradeChatTitle } from '../contract/validate.ts'
import { ModelFailure } from '../model/structured.ts'
import type { ModelPort, ModelRequest } from '../ports.ts'
import type { ChatLine, ChatVerdict } from './chat-intake-types.ts'

const OFFLINE_REQUEST_RE = /(?:帮我|帮忙|麻烦|需要你|请.{0,20}(?:帮|确认|核对|审批|看|处理|评审|填)|回复一下|发我|给我|尽快|please|could you|can you|review|approve|check)/iu
const OFFLINE_COMMIT_RE = /(?:我来|我今天|我明天|我下午|下班前|搞定|发你|给你|同步给你|处理完|will do|i'll|i will)/iu
const OFFLINE_WAIT_RE = /(?:等.{0,8}回复|确认一下|麻烦看下|please check|let me know|waiting on)/iu

/**
 * Deterministic offline triage fallback used when `triageModel` is unconfigured, offline, or missing an auth token.
 * Produces verbatim-grounded quotes and `degradeChatTitle`-safe summaries routed conservatively at `low` confidence.
 */
export function createDeterministicTriageModel(): ModelPort {
  return {
    model: 'deterministic-offline-triage-v1',
    async generate<T>(req: ModelRequest<T>): Promise<T> {
      let parsed: { new?: ChatLine[] } = {}
      try {
        parsed = JSON.parse(req.context) as { new?: ChatLine[] }
      } catch {
        parsed = {}
      }
      const items: ChatVerdict[] = []
      for (const l of parsed.new ?? []) {
        const text = l.text.trim()
        if (!text) continue
        let kind: ChatVerdict['kind'] = 'none'
        if (!l.own && OFFLINE_REQUEST_RE.test(text)) {
          kind = 'request'
        } else if (l.own && OFFLINE_COMMIT_RE.test(text)) {
          kind = 'commitment'
        } else if (l.own && OFFLINE_WAIT_RE.test(text)) {
          kind = 'waiting'
        }
        if (kind === 'none') continue
        const safeTitle = degradeChatTitle(text, l.id).verdict.conclusion
        items.push({
          kind,
          anchor: l.id,
          refersTo: null,
          summary: safeTitle.slice(0, 80),
          quote: text.slice(0, 240),
          counterparty: l.own ? (l.mentions[0] ?? null) : l.author,
          dueAt: null,
          confidence: 'low',
          urgency: 'soon',
          reason: '离线确定性规则兜底分类',
        })
      }
      return req.output.parse({ items })
    },
  }
}

export function isOfflineOrTokenFailure(error: unknown): boolean {
  if (error instanceof ModelFailure && error.kind === 'transport') return true
  if (!(error instanceof Error)) return false
  if (error.name === 'GatewayBudgetError') return true
  return /offline|no.?token|missing.?token|api.?key|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed/iu.test(error.message)
}
