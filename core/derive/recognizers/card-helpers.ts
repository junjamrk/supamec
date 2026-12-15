import { immutableSet } from '../../sdk/collections.ts'
import { createHash } from 'node:crypto'
import { repoPattern } from '../../adapters/command-grammar.ts'
import { type Block, type Change, type Ref } from '../../domain.ts'
import { cardBlocks, type CardBlock, type CardDetails, type SeverityHint, type SignalDraft } from './types.ts'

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
export const dueFieldLabel = /^(?:(?:整改|处理|处置)?(?:截止|到期)(?:时间|日期)?|sla|deadline|due(?:[_\s-]*(?:at|date|time))?)$/iu
export const severityFieldLabel = /^(?:(?:严重|风险)?(?:等级|级别|程度)|severity|risk[_\s-]*level|level|priority)$/iu
const inlineDatePattern = /(\d{4})[-/](\d{2})[-/](\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?/u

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

export function hasPathTraversal(raw: string): boolean {
  return /(?:^|\/)\.\.(?:\/|$)/u.test(raw) || /%2e%2e/iu.test(raw)
}

export function isValidHttpsOrigin(origin: string): boolean {
  const url = parseSafeUrl(origin)
  return url !== null && url.protocol === 'https:' && url.origin === origin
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

export function parseIsoInstant(raw: string): string | undefined {
  const match = inlineDatePattern.exec(raw.trim())
  if (!match) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] ? Number(match[6]) : 0
  const millisecond = match[7] ? Number(match[7].padEnd(3, '0')) : 0
  const tz = match[8]
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return undefined
  }
  const localAsUtc = Date.UTC(year, month - 1, day, hour, minute, second, millisecond)
  const check = new Date(localAsUtc)
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
    || check.getUTCHours() !== hour
    || check.getUTCMinutes() !== minute
    || check.getUTCSeconds() !== second
  ) {
    return undefined
  }
  let offsetMinutes = 8 * 60
  if (tz === 'Z') {
    offsetMinutes = 0
  } else if (tz) {
    const sign = tz.startsWith('-') ? -1 : 1
    const digits = tz.slice(1).replace(':', '')
    const offHours = Number(digits.slice(0, 2))
    const offMinutes = Number(digits.slice(2, 4))
    if (offHours > 23 || offMinutes > 59) return undefined
    offsetMinutes = sign * (offHours * 60 + offMinutes)
  }
  const instant = new Date(localAsUtc - offsetMinutes * 60_000)
  return Number.isNaN(instant.getTime()) ? undefined : instant.toISOString()
}

export function parseDueAt(views: readonly CardView[]): string | undefined {
  for (const view of views) {
    for (const field of view.card.fields) {
      if (!dueFieldLabel.test(field.label.trim())) continue
      const parsed = parseIsoInstant(field.value)
      if (parsed) return parsed
    }
    const inline = /(?:整改|处理|处置)?(?:截止|到期)(?:时间|日期)?[\s:=：]+([^\n,，。;；]+)/u.exec(view.bodyText)
    if (inline?.[1]) {
      const parsed = parseIsoInstant(inline[1])
      if (parsed) return parsed
    }
  }
  return undefined
}

export function mapSeverityToken(raw: string, strictField: boolean): SeverityHint | undefined {
  const value = raw.trim()
  if (!value) return undefined
  if (strictField) {
    if (/(?:极高危?|超危|严重|紧急|致命|\bcritical\b|\bp0\b|\bs0\b)/iu.test(value)) return 'critical'
    if (/^(?:高)$/u.test(value) || /(?:高危|高风险|\bhigh\b|\bp1\b|\bs1\b)/iu.test(value)) return 'high'
    if (/^(?:中等?)$/u.test(value) || /(?:中危|中风险|\bmedium\b|\bmoderate\b|\bp2\b|\bs2\b)/iu.test(value)) return 'medium'
    if (/^(?:低)$/u.test(value) || /(?:低危|低风险|\blow\b|\binfo\b|\bp3\b|\bs3\b)/iu.test(value)) return 'low'
    return undefined
  }
  if (/(?:极高危|超危|严重风险|【严重】|\[CRITICAL\]|【P0】|\[P0\])/iu.test(value)) return 'critical'
  if (/(?:高危|高风险|【高】|\[HIGH\]|【P1】|\[P1\])/iu.test(value)) return 'high'
  if (/(?:中危|中风险|【中】|\[MEDIUM\])/iu.test(value)) return 'medium'
  if (/(?:低危|低风险|【低】|\[LOW\])/iu.test(value)) return 'low'
  return undefined
}

export function parseSeverity(views: readonly CardView[]): SeverityHint | undefined {
  for (const view of views) {
    for (const field of view.card.fields) {
      if (!severityFieldLabel.test(field.label.trim())) continue
      const mapped = mapSeverityToken(field.value, true)
      if (mapped) return mapped
    }
    const labeled = /(?:(?:严重|风险)(?:等级|级别|程度)|\bseverity\b)[\s:=：]+([^\s,，。;；\n]+)/iu.exec(view.bodyText)
    if (labeled?.[1]) {
      const mapped = mapSeverityToken(labeled[1], true)
      if (mapped) return mapped
    }
    const fromTitle = mapSeverityToken(view.title, false)
    if (fromTitle) return fromTitle
  }
  return undefined
}

export function cleanRepo(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.includes('..')) return trimmed
  return trimmed.replace(/\.git$/iu, '').replace(/\.$/u, '')
}

export function isValidRepo(value: string): boolean {
  return repoPattern.test(value) && !value.includes('..')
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
const ENTRY_SENDER_PREFIX_RE = /^(?:\d+[.、)]\s*|[-*•]\s*)?([^\s|｜,，:：]{1,24}?)\s*(?:提交的|发起的|申请的)/u

export function extractEntrySender(text: string): string | null {
  const labeled = ENTRY_SENDER_LABELED_RE.exec(text)
  if (labeled?.[1]) return labeled[1].trim()
  const prefixed = ENTRY_SENDER_PREFIX_RE.exec(text.trim())
  if (prefixed?.[1] && !/^(?:我|你|您|系统|机器人|每日|待办)$/u.test(prefixed[1])) {
    return prefixed[1].trim()
  }
  return null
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
