import { immutableSet } from '../../sdk/collections.ts'
import { createHash } from 'node:crypto'
import { type Block, type Change, type Ref } from '../../domain.ts'
import { cardBlocks, type CardBlock, type CardDetails, type SignalDraft } from './types.ts'

export type CardView = {
  card: CardBlock
  title: string
  bodyText: string
  allText: string
  urls: string[]
}

export type IdCollector = {
  add(raw: string): void
  fail(): void
  result(): string | null
}

type QueryLookup = { kind: 'absent' } | { kind: 'invalid' } | { kind: 'found'; value: string }

const unsafeUrlChars = /[\u0000-\u0020\u007f\\]/u
const baseRouteWords = immutableSet([
  'admin', 'create', 'detail', 'details', 'flow', 'index', 'info', 'instance',
  'instances', 'list', 'new', 'record', 'risk', 'risks', 'search', 'ticket', 'view',
])

export const statusFieldLabel = /^(?:(?:审批|工单|构建|告警|当前|流程)?(?:状态|结果)|status|state|result)$/iu
export const counterpartyFieldLabel = /^(?:发起人|申请人|提交人|提单人|作者|负责人|创建人|催办人|author|requester|applicant|creator|submitter)$/iu

export function collectBlockContent(blocks: readonly Block[], textOut: string[], urlsOut: string[]): void {
  for (const block of blocks) {
    switch (block.type) {
      case 'text': {
        let line = ''
        for (const span of block.spans) {
          if (span.type === 'text') {
            line += span.text
          } else if (span.type === 'link') {
            line += span.label
            urlsOut.push(span.url)
          } else {
            line += span.label
          }
        }
        if (line) textOut.push(line)
        break
      }
      case 'card':
        textOut.push(block.title)
        collectBlockContent(block.body, textOut, urlsOut)
        for (const field of block.fields) textOut.push(`${field.label}: ${field.value}`)
        for (const link of block.links) {
          textOut.push(link.label)
          urlsOut.push(link.url)
        }
        break
      case 'image':
        if (block.alt) textOut.push(block.alt)
        break
      case 'file':
        textOut.push(block.name)
        break
      case 'quote':
      case 'system':
        textOut.push(block.text)
        break
    }
  }
}

export function viewCards(change: Change): CardView[] {
  return cardBlocks(change).map(card => {
    const bodyLines: string[] = []
    const rawUrls: string[] = []
    for (const link of card.links) rawUrls.push(link.url)
    collectBlockContent(card.body, bodyLines, rawUrls)
    const bodyText = bodyLines.join('\n')
    const parts = [
      card.title,
      bodyText,
      ...card.fields.map(field => `${field.label}: ${field.value}`),
      ...card.links.map(link => link.label),
    ].filter(Boolean)
    return {
      card,
      title: card.title,
      bodyText,
      allText: parts.join('\n'),
      urls: [...new Set(rawUrls)],
    }
  })
}

export function cardDetailsFromChange(row: Change): CardDetails | null {
  const blocks = row.content?.blocks ?? []
  const card = blocks.find((b): b is CardBlock => b.type === 'card')
  if (!card) return null
  const bodyLines: string[] = []
  const urls: string[] = card.links.map(l => l.url).filter(Boolean)
  collectBlockContent(card.body, bodyLines, urls)
  const fieldLines = card.fields.map(f => `${f.label}: ${f.value}`)
  const allText = [card.title, ...bodyLines, ...fieldLines, ...card.links.map(l => l.label)].filter(Boolean).join('\n')
  return { card, title: card.title.trim(), bodyLines, fieldLines, urls, allText }
}

export function createIdCollector(validate: (value: string) => boolean, normalize?: (value: string) => string): IdCollector {
  let failed = false
  let found: string | null = null
  return {
    add(raw: string) {
      const trimmed = raw.trim()
      if (!trimmed || !validate(trimmed)) {
        failed = true
        return
      }
      const value = normalize ? normalize(trimmed) : trimmed
      if (found === null) found = value
      else if (found !== value) failed = true
    },
    fail() {
      failed = true
    },
    result() {
      return failed ? null : found
    },
  }
}

export function safeKey(build: () => Ref): Ref | null {
  try {
    return build()
  } catch {
    return null
  }
}

export function parseSafeUrl(raw: string): URL | null {
  if (unsafeUrlChars.test(raw)) return null
  try {
    const url = new URL(raw)
    if (!url.hostname || url.username || url.password) return null
    return url
  } catch {
    return null
  }
}

export function readQueryId(
  url: URL,
  names: readonly string[],
  validate: (value: string) => boolean,
  normalize?: (value: string) => string,
): QueryLookup {
  const collector = createIdCollector(validate, normalize)
  let sawAny = false
  for (const name of names) {
    for (const value of url.searchParams.getAll(name)) {
      sawAny = true
      collector.add(value)
    }
  }
  if (!sawAny) return { kind: 'absent' }
  const value = collector.result()
  return value === null ? { kind: 'invalid' } : { kind: 'found', value }
}

export function applyQueryOrPathId(
  collector: IdCollector,
  url: URL,
  paramNames: readonly string[],
  pathPattern: RegExp,
  validate: (value: string) => boolean,
  normalize?: (value: string) => string,
  extraRouteWords?: ReadonlySet<string>,
): void {
  const query = readQueryId(url, paramNames, validate, normalize)
  if (query.kind === 'invalid') {
    collector.fail()
    return
  }
  if (query.kind === 'found') {
    collector.add(query.value)
    return
  }
  const match = pathPattern.exec(url.pathname)
  const rawSegment = match?.[1]
  if (!rawSegment) return
  let segment: string
  try {
    segment = decodeURIComponent(rawSegment)
  } catch {
    collector.fail()
    return
  }
  const lower = segment.toLowerCase()
  if (baseRouteWords.has(lower) || extraRouteWords?.has(lower)) return
  collector.add(segment)
}

export function statusFieldValues(view: CardView): string[] {
  return view.card.fields
    .filter(field => statusFieldLabel.test(field.label.trim()))
    .map(field => field.value.trim())
    .filter(Boolean)
}

export function unscannedText(view: CardView, consumedFieldLabel: RegExp): string {
  const extras = view.card.fields
    .filter(field => !consumedFieldLabel.test(field.label.trim()))
    .map(field => field.value)
  return [view.title, view.bodyText, ...extras].filter(Boolean).join('\n')
}

export function parseCounterparty(views: readonly CardView[]): string | undefined {
  for (const view of views) {
    for (const field of view.card.fields) {
      if (!counterpartyFieldLabel.test(field.label.trim())) continue
      const value = field.value.trim()
      if (value) return value
    }
  }
  return undefined
}

export function withOptional<T extends SignalDraft>(
  draft: T,
  extras: Partial<Pick<SignalDraft, 'dueAt' | 'severity' | 'counterparty'>>,
): SignalDraft {
  return {
    ...draft,
    ...(extras.dueAt ? { dueAt: extras.dueAt } : {}),
    ...(extras.severity ? { severity: extras.severity } : {}),
    ...(extras.counterparty ? { counterparty: extras.counterparty } : {}),
  }
}

export function stableFallbackId(prefix: string, parts: unknown[]): string {
  return `${prefix}_${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 20)}`
}

const ENTRY_SENDER_LABELED_RE = /(?:发起人|申请人|提交人|提单人|负责人|处理人|作者|sender|requester|owner)\s*[:：]\s*([^\s|｜,，;；)）】\]]{1,40})/iu

/** D2 (Major #16): Extracts sender strictly from structured `label: value` fields (no prose prefix regexes). */
export function extractEntrySender(text: string): string | null {
  const labeled = ENTRY_SENDER_LABELED_RE.exec(text)
  return labeled?.[1] ? labeled[1].trim() : null
}

export function makeSubAnchor(baseId: Ref, subId: string): string {
  const clean = subId.replace(/[\s/]+/gu, '_').replace(/^#+/u, '').slice(0, 64)
  return `${baseId}#${clean || 'item'}`
}

export function stripListPrefix(text: string): string {
  return text.replace(/^(?:\d+[.、)]\s*|[-*•]\s*)/u, '').trim()
}

export interface ParsedTable {
  headers: string[]
  rows: Array<{ raw: string; cells: string[] }>
}

const TABLE_SEPARATOR_RE = /^[\s|:-]+$/u
const TABLE_HEADER_CELL_RE = /^(?:序号|编号|单号|工单|事项|任务|标题|内容|审批|发起人|申请人|提交人|负责人|处理人|状态|进度|截止|时间|操作|链接|id|ticket|item|title|task|sender|requester|owner|status|due|action)$/iu

export function parseTableFromLines(bodyLines: readonly string[]): ParsedTable | null {
  const pipeLines = bodyLines.filter(l => l.includes('|') && l.split('|').map(c => c.trim()).filter(Boolean).length >= 2)
  if (pipeLines.length < 2) return null

  let headers: string[] = []
  const rows: Array<{ raw: string; cells: string[] }> = []

  for (let i = 0; i < pipeLines.length; i++) {
    const raw = pipeLines[i]!.trim()
    if (TABLE_SEPARATOR_RE.test(raw)) continue
    const cells = raw.split('|').map(c => c.trim()).filter(Boolean)
    if (cells.length < 2) continue

    const nextIsSep = i + 1 < pipeLines.length && TABLE_SEPARATOR_RE.test(pipeLines[i + 1]!.trim())
    const headerHits = cells.filter(c => TABLE_HEADER_CELL_RE.test(c)).length
    if (rows.length === 0 && headers.length === 0 && (nextIsSep || headerHits >= 2)) {
      headers = cells
      continue
    }
    rows.push({ raw: cells.join(' | '), cells })
  }

  if (rows.length < 2) return null
  return { headers, rows }
}
