import { immutableSet } from '../../sdk/collections.ts'
import type { Change } from '../../domain.ts'
import {
  cardDetailsFromChange,
  extractEntrySender,
  makeSubAnchor,
  parseTableFromLines,
  stableFallbackId,
  stripListPrefix,
} from './card-helpers.ts'
import type { BatchDigestEntry, CardFallbackHandler } from './types.ts'

/** Objective structured SoR terminal status enum only (zero prose phrase tables). */
export const TERMINAL_STATUS_ENUM = immutableSet([
  'closed', 'resolved', 'solved', 'succeeded', 'success', 'canceled', 'cancelled',
  'approved', 'rejected', 'withdrawn', 'completed', 'done', 'merged', 'fixed', 'ignored',
])

/** Pure structural list/table syntax delimiters (Plan-to-Nine D2: zero semantic phrase tables). */
const NUMBERED_OR_CODED_LINE_RE = /^(?:(?:\d+[.、)])|(?:\[[A-Za-z0-9_-]{2,16}\])|(?:[A-Za-z]\d{2,5}\b))\s*(.+)$/u
const BULLETED_LINE_RE = /^[-*•]\s+(.+)$/u

/**
 * Pure structural extraction for multi-row table and multi-item list cards (`D2`).
 * Semantic classification (actionable vs terminal vs noise, urgency) is delegated to
 * `CardSemanticClassifierPort` / typed rubric (`buildCardTriageDecisionSpec`), never regex tables.
 */
export function extractBatchDigestEntries(
  row: Change,
  tenant: string,
  cardHandlers: readonly CardFallbackHandler[] = [],
): BatchDigestEntry[] {
  const info = cardDetailsFromChange(row)
  if (!info) return []
  for (const handler of cardHandlers) {
    if (handler.isNoiseCard?.(row, info)) return []
    const termPrefixes = handler.isTerminalStream?.(row, info)
    if (termPrefixes && termPrefixes.length > 0) return []
  }

  for (const handler of cardHandlers) {
    const entries = handler.extractBatchEntries?.(row, info, tenant) ?? []
    if (entries.length > 0) return entries
  }

  const out: BatchDigestEntry[] = []
  const seen = new Set<string>()
  const parsedTable = parseTableFromLines(info.bodyLines)

  if (parsedTable && parsedTable.rows.length >= 2) {
    const statusColIdx = parsedTable.headers.findIndex(h => /^(?:status|state)$/iu.test(h.trim()))
    const idColIdx = parsedTable.headers.findIndex(h => /^(?:id|ticket|code)$/iu.test(h.trim()))

    const activeRows = parsedTable.rows.filter(r => {
      const statusCell = statusColIdx >= 0 ? r.cells[statusColIdx] : undefined
      return !(statusCell && TERMINAL_STATUS_ENUM.has(statusCell.trim().toLowerCase()))
    })

    if (activeRows.length >= 2) {
      for (let i = 0; i < activeRows.length; i++) {
        const entry = activeRows[i]!
        const rowIdToken = (idColIdx >= 0 ? entry.cells[idColIdx] : undefined)
          ?? entry.cells.find(c => /^[A-Za-z]?\d{2,15}$/u.test(c))
        const rowText = entry.raw
        const entryQuote = rowText.slice(0, 240)
        const sender = extractEntrySender(rowText) ?? row.author
        const summaryParts = entry.cells.filter((_, idx) => idx !== statusColIdx).slice(0, 2)
        const title = (summaryParts.join(' · ') || rowText).slice(0, 80)
        const subId = rowIdToken ? `row-${rowIdToken}` : `row-${i + 1}`
        const id = stableFallbackId('cand_table', [row.stream, row.id, subId, entryQuote])
        if (seen.has(id)) continue
        seen.add(id)
        out.push({
          id,
          entityKey: null,
          title,
          quote: entryQuote,
          anchor: makeSubAnchor(row.id, subId),
          sender,
          cardKind: 'table',
          tier: 'L2',
          urgency: 'today',
          reason: '结构化多行表格卡片拆解',
          template: 'card.table-digest@1',
        })
      }
      if (out.length >= 2) return out
      out.length = 0
      seen.clear()
    }
  }

  const listEntries: Array<{ raw: string; body: string; code: string | null }> = []
  for (const bodyLine of info.bodyLines) {
    const trimmed = bodyLine.trim()
    const coded = NUMBERED_OR_CODED_LINE_RE.exec(trimmed)
    if (coded?.[1]) {
      const codeMatch = /^(?:\[([A-Za-z0-9_-]{2,16})\]|([A-Za-z]\d{2,5})\b)/u.exec(trimmed)
      const code = codeMatch?.[1] ?? codeMatch?.[2] ?? null
      const content = coded[1].trim()
      if (content.length >= 4) {
        listEntries.push({ raw: trimmed, body: content, code })
      }
      continue
    }
    const bulleted = BULLETED_LINE_RE.exec(trimmed)
    if (bulleted?.[1]) {
      const content = bulleted[1].trim()
      const isPlainKvMetadata = /^[^:：]{1,16}[:：]\s*\S+$/u.test(content)
      if (!isPlainKvMetadata && content.length >= 4) {
        const innerCode = /^(?:\[([A-Za-z0-9_-]{2,16})\]|([A-Za-z]\d{2,5})\b)/u.exec(content)
        listEntries.push({ raw: trimmed, body: content, code: innerCode?.[1] ?? innerCode?.[2] ?? null })
      }
    }
  }

  if (listEntries.length >= 2) {
    for (let i = 0; i < listEntries.length; i++) {
      const item = listEntries[i]!
      const entryQuote = item.raw.slice(0, 240)
      const subId = item.code ? `item-${item.code}` : `item-${i + 1}`
      const id = stableFallbackId('cand_digest', [row.stream, row.id, subId, entryQuote])
      if (seen.has(id)) continue
      seen.add(id)
      const sender = extractEntrySender(item.raw) ?? row.author
      const title = stripListPrefix(item.body).slice(0, 80)
      // Major #11 fix: plain uncoded bulleted cards (e.g. a lunch menu) must NEVER spawn L2 tasks
      // without explicit ticket/task codes or semanticClassifier confirmation; keep them in L3 drawer.
      const hasStructuredCode = item.code !== null
      out.push({
        id,
        entityKey: null,
        title,
        quote: entryQuote,
        anchor: makeSubAnchor(row.id, subId),
        sender,
        cardKind: 'digest',
        tier: hasStructuredCode ? 'L2' : 'L3',
        urgency: hasStructuredCode ? 'today' : 'fyi',
        reason: hasStructuredCode ? '结构化多条目列表卡片拆解' : '未分类多条目卡片（L3 待核）',
        template: 'card.digest@1',
      })
    }
    if (out.length >= 2) return out
  }

  return []
}
