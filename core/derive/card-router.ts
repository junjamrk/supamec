import { createHash } from 'node:crypto'
import { bpmTicketKey, larkApprovalKey } from '../adapters/keys.ts'
import { plainText, type CardSignal, type Change, type Participant, type Ref } from '../domain.ts'
import type { Store } from '../storage/store.ts'
import type { FunnelCandidate, FunnelTier, UrgencyLevel } from '../storage/super-agent.ts'
import { line } from './chat-intake.ts'
import { classifyFunnelTier } from './funnel.ts'
import {
  recognizeBotEvent,
  UnrecognizedTemplateTracker,
  type ArgusBinding,
  type RecognizedSignal,
  type RecognizerRegistry,
} from './recognizers/index.ts'

export interface CardRouterOptions {
  store: Store
  owner: string
  tenant: string
  defaultProject?: string
  argusBindings?: readonly ArgusBinding[]
  registry?: RecognizerRegistry
  tracker?: UnrecognizedTemplateTracker
  observeOnly?: boolean
  /** When true, skips FK-bound `signals` table writes if the event was not archived in `events`. */
  persistSignals?: boolean
  onWatchRepo?: (repo: string, atMs: number) => void
  onWakeDiscovery?: (signal: RecognizedSignal) => void
}

export interface CardRouteOutcome {
  matched: boolean
  signals: RecognizedSignal[]
  candidates: FunnelCandidate[]
  suppressedTerminal: number
  muted: number
  unrecognizedTemplates: string[]
}

const TERMINAL_STATUS_WORDS = new Set([
  'closed', 'resolved', 'solved', 'succeeded', 'success', 'canceled', 'cancelled',
  'approved', 'rejected', 'withdrawn', 'completed', 'done', 'merged', 'fixed', 'ignored',
  '已关闭', '已解决', '已通过', '已拒绝', '已撤回', '已取消', '已完成', '已合并', '已修复', '已忽略',
])

function isEntityTerminal(store: Store, entityKey: string): boolean {
  const existing = store.entity(entityKey)
  if (!existing) return false
  const fields = existing.observation.fields
  if (fields.lifecycle === 'terminal') return true
  if (fields.closed === true || fields.reviewClosed === true || fields.authoredClosed === true) return true
  if (typeof fields.status === 'string' && TERMINAL_STATUS_WORDS.has(fields.status.trim().toLowerCase())) {
    return true
  }
  return false
}

function summarizeCardTitle(row: Change, signal: RecognizedSignal): string {
  const card = row.content?.blocks.find(b => b.type === 'card')
  const cardTitle = card?.type === 'card' ? card.title.trim() : ''
  const fieldTitle = signal.fields?.title?.trim() ?? signal.fields?.name?.trim() ?? ''
  const base = fieldTitle || cardTitle || signal.template || signal.category || '机器人通知卡片'
  return base.slice(0, 80)
}

function summarizeCardQuote(row: Change): string {
  const flattened = line(row, { includeCards: true, includeBots: true })
  const text = flattened?.text ?? (row.content ? plainText(row.content).replace(/\s+/g, ' ').trim() : '')
  return text.slice(0, 240)
}

function cardDetails(row: Change) {
  const card = row.content?.blocks.find(b => b.type === 'card')
  if (!card || card.type !== 'card') return null
  const bodyLines = card.body.map(b => plainText({ blocks: [b] }).trim()).filter(Boolean)
  const fieldLines = card.fields.map(f => `${f.label}: ${f.value}`)
  const urls = card.links.map(l => l.url)
  const allText = [card.title, ...bodyLines, ...fieldLines].join('\n')
  return { card, title: card.title.trim(), bodyLines, fieldLines, urls, allText }
}

const KNOWN_NOISE_CARD_PATTERN = /(?:^正在为你悉心打磨|^产品指令搜索-|\s-\s相关结果$|^请根据需要选择合适的业务线流程|^已转交.+Oncall$|^Compilation Succeed|^VPN\s*连接通知|^期权新归属|车位权限已开通|权限已为您开通|已为您开通|妙记查看权限|智能纪要助手|感谢卡|新年礼盒|年终活动|AI\s*无人值守.+自动同意|已自动同意|自动清理过期白名单|RPC\s*代码生成|升级完毕|升级完成|发布完成通知|发码人.*接码人|应用授权操作通知|个人权限即将过期)/iu
const STREAM_TERMINAL_ONCALL_PATTERN = /(?:本次问题已解决|工单已解决|工单已关闭|已标记(?:为)?已解决)/u
const STREAM_TERMINAL_SECURITY_PATTERN = /(?:风险(?:处理)?完成|风险完成通知|已处置完成)/u
const RECOVERED_ALERT_PATTERN = /(?:已恢复|告警恢复|恢复通知|解除告警|\bRESOLVED\b|\bRECOVERED\b|\[OK\]|【恢复】)/iu

function stableFallbackId(prefix: string, parts: unknown[]): string {
  return `${prefix}_${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 20)}`
}

export interface BatchDigestEntry {
  id: string
  entityKey: Ref | null
  title: string
  quote: string
  anchor: string
  sender: string
  cardKind: 'table' | 'digest'
  tier: 'L1' | 'L2'
  urgency: UrgencyLevel
  reason: string
  template: string
}

const ENTRY_SENDER_LABELED_RE = /(?:发起人|申请人|提交人|提单人|负责人|处理人|作者|sender|requester|owner)\s*[:：]\s*([^\s|｜,，;；)）】\]]{1,40})/iu
const ENTRY_SENDER_PREFIX_RE = /^(?:\d+[.、)]\s*|[-*•]\s*)?([^\s|｜,，:：]{1,24}?)\s*(?:提交的|发起的|申请的)/u
const TABLE_SEPARATOR_RE = /^[\s|:-]+$/u
const TABLE_HEADER_CELL_RE = /^(?:序号|编号|单号|工单|事项|任务|标题|内容|审批|发起人|申请人|提交人|负责人|处理人|状态|进度|截止|时间|操作|链接|id|ticket|item|title|task|sender|requester|owner|status|due|action)$/iu
const TERMINAL_ROW_RE = /^(?:已通过|已同意|已拒绝|已驳回|已撤回|已取消|已完成|已关闭|已解决|已恢复|closed|done|resolved|approved|rejected|withdrawn)$/iu
const NUMBERED_OR_CODED_LINE_RE = /^(?:(?:\d+[.、)])|(?:\[[A-Za-z0-9_-]{2,16}\])|(?:[A-Za-z]\d{2,5}\b))\s*(.+)$/u
const BULLETED_LINE_RE = /^[-*•]\s+(.+)$/u
const ACTIONABLE_ENTRY_RE = /(?:请|审批|确认|处理|提交|评审|修复|跟进|核对|待办|待审批|待处理|催办|逾期|超时|review|approve|check|fix|pending|todo|action|bpm\.bytedance\.net|instance(?:Id|_id|Code|_code))/iu

function extractEntrySender(text: string): string | null {
  const labeled = ENTRY_SENDER_LABELED_RE.exec(text)
  if (labeled?.[1]) return labeled[1].trim()
  const prefixed = ENTRY_SENDER_PREFIX_RE.exec(text.trim())
  if (prefixed?.[1] && !/^(?:我|你|您|系统|机器人|每日|待办)$/u.test(prefixed[1])) {
    return prefixed[1].trim()
  }
  return null
}

function makeSubAnchor(baseId: Ref, subId: string): string {
  const clean = subId.replace(/[\s/]+/gu, '_').replace(/^#+/u, '').slice(0, 64)
  return `${baseId}#${clean || 'item'}`
}

function stripListPrefix(text: string): string {
  return text.replace(/^(?:\d+[.、)]\s*|[-*•]\s*)/u, '').trim()
}

function extractBpmIdFromUrl(rawUrl: string): string | null {
  const m = /^https:\/\/bpm\.bytedance\.net\/(?:record|ticket)\/([1-9]\d{4,15})(?:[/?#]|$)/iu.exec(rawUrl)
  return m?.[1] ?? null
}

function extractApprovalIdFromUrl(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl)
    const pathParam = u.searchParams.get('path') ?? ''
    const decoded = pathParam.includes('%') ? decodeURIComponent(pathParam) : pathParam
    const m = /(?:^|[?&])instance(?:Id|_id|Code|_code)=([A-Za-z0-9_-]{6,64})/u.exec(decoded)
    if (m?.[1]) return m[1]
    for (const key of ['instance_code', 'instanceCode', 'instance_id', 'instanceId']) {
      const direct = u.searchParams.get(key)?.trim()
      if (direct && /^[A-Za-z0-9_-]{6,64}$/u.test(direct)) return direct
    }
    const pathMatch = /\/approval\/(?:admin\/)?(?:detail|instance|instances)\/([A-Za-z0-9_-]{6,64})/iu.exec(u.pathname)
    return pathMatch?.[1] ?? null
  } catch {
    return null
  }
}

interface ParsedTable {
  headers: string[]
  rows: Array<{ raw: string, cells: string[] }>
}

function parseTableFromLines(bodyLines: readonly string[]): ParsedTable | null {
  const pipeLines = bodyLines.filter(l => l.includes('|') && l.split('|').map(c => c.trim()).filter(Boolean).length >= 2)
  if (pipeLines.length < 2) return null

  let headers: string[] = []
  const rows: Array<{ raw: string, cells: string[] }> = []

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

export function extractBatchDigestEntries(row: Change, tenant: string): BatchDigestEntry[] {
  const info = cardDetails(row)
  if (!info) return []
  if (KNOWN_NOISE_CARD_PATTERN.test(info.title) || KNOWN_NOISE_CARD_PATTERN.test(info.allText.slice(0, 300))) return []
  if (STREAM_TERMINAL_ONCALL_PATTERN.test(info.allText)) return []
  if (STREAM_TERMINAL_SECURITY_PATTERN.test(info.title)) return []
  if (/(?:告警|报警|alarm|argos|bytemetrics|监控)/iu.test(info.allText) && RECOVERED_ALERT_PATTERN.test(info.allText)) return []

  const out: BatchDigestEntry[] = []
  const seen = new Set<string>()
  const parsedTable = parseTableFromLines(info.bodyLines)

  // 1) BPM multi-ticket reminder cards (e.g. "BPM-Pending ticket reminder (CN)" with multiple /record/<id> links)
  const bpmIds: string[] = []
  for (const rawUrl of info.urls) {
    const tid = extractBpmIdFromUrl(rawUrl)
    if (tid && !bpmIds.includes(tid)) bpmIds.push(tid)
  }
  if (bpmIds.length >= 2 && /pending|to-do|待办|待审批|待处理|催办/iu.test(info.allText)) {
    const candidateLines = [
      ...(parsedTable ? parsedTable.rows.map(r => r.raw) : []),
      ...info.bodyLines,
      ...info.fieldLines,
    ]
    for (let i = 0; i < bpmIds.length; i++) {
      const tid = bpmIds[i]!
      let ek: Ref | null = null
      try { ek = bpmTicketKey(tid) } catch { ek = null }
      const id = ek ? `cand_ent_${ek}` : stableFallbackId('cand_bpm', [tid])
      if (seen.has(id)) continue
      seen.add(id)
      const label = info.card.links.find(l => l.url.includes(`/record/${tid}`) || l.url.includes(`/ticket/${tid}`))?.label
      const shortLabel = label && !/^(?:查看|详情|web|mini app|bpm-pending)/iu.test(label.trim()) ? label.trim() : ''
      const matchedLine = candidateLines.find(l => l.includes(tid))
        ?? (shortLabel ? candidateLines.find(l => l.includes(shortLabel)) : undefined)
      const rowText = matchedLine?.trim() || [shortLabel || 'BPM 待办工单', `BPM ${tid}`].join(' · ')
      const cleanSummary = stripListPrefix(rowText)
        .replace(new RegExp(`\\s*[（(]?BPM\\s*${tid}[)）]?`, 'iu'), '')
        .trim()
      const titleBase = shortLabel || cleanSummary || 'BPM 待办工单'
      const entryQuote = rowText.slice(0, 240)
      const sender = extractEntrySender(rowText) ?? row.author
      out.push({
        id,
        entityKey: ek,
        title: `${titleBase}（BPM ${tid}）`.slice(0, 80),
        quote: entryQuote,
        anchor: makeSubAnchor(row.id, `bpm-${tid}`),
        sender,
        cardKind: parsedTable ? 'table' : 'digest',
        tier: 'L1',
        urgency: 'immediate',
        reason: 'BPM 每日待办汇总卡片拆解',
        template: 'bpm.digest-card@1',
      })
    }
    return out
  }

  // 2) Feishu approval center daily digest card ("每日待办提醒：N 条未处理")
  const instanceIds: string[] = []
  for (const rawUrl of info.urls) {
    const inst = extractApprovalIdFromUrl(rawUrl)
    if (inst && !instanceIds.includes(inst)) instanceIds.push(inst)
  }
  if (/每日待办提醒|条待办未处理/u.test(info.allText) || (instanceIds.length >= 2 && /待办|待审批|待处理|审批提醒/u.test(info.allText))) {
    const numbered: string[] = []
    for (const line of info.bodyLines) {
      const m = /^\s*\d+[.、)]\s*(.{3,240})$/u.exec(line.trim())
      if (m?.[1] && /发起|提交|审批|申请|待办|待处理/u.test(m[1])) {
        numbered.push(m[1].trim())
      }
    }
    if (numbered.length === 0) {
      for (const m of info.allText.matchAll(/(?:^|\n|\|)\s*\d+[.、)]\s*([^\n|]{3,160})/gu)) {
        const item = m[1]!.trim()
        if (item && /发起|提交|审批|申请/u.test(item)) numbered.push(item)
      }
    }
    const count = Math.max(numbered.length, instanceIds.length)
    for (let i = 0; i < count; i++) {
      const inst = instanceIds[i]
      let ek: Ref | null = null
      if (inst) {
        try { ek = larkApprovalKey(tenant, inst) } catch { ek = null }
      }
      const lineText = numbered[i] ?? (inst ? info.bodyLines.find(l => l.includes(inst))?.trim() : undefined)
      const label = lineText ?? (inst ? `审批待办 ${inst}` : '')
      if (!label) continue
      const id = ek ? `cand_ent_${ek}` : stableFallbackId('cand_apr_digest', [row.stream, row.id, i, label])
      if (seen.has(id)) continue
      seen.add(id)
      const overdue = /超过\s*24\s*小时/u.test(lineText ?? info.allText)
      const linkLabel = inst ? info.card.links.find(l => l.url.includes(inst))?.label?.trim() : undefined
      const entryQuote = (lineText || (linkLabel && inst ? `${linkLabel} (${inst})` : label)).slice(0, 240)
      const sender = extractEntrySender(lineText ?? '') ?? row.author
      out.push({
        id,
        entityKey: ek,
        title: stripListPrefix(label).slice(0, 80),
        quote: entryQuote,
        anchor: makeSubAnchor(row.id, inst ? `apr-${inst}` : `apr-${i + 1}`),
        sender,
        cardKind: parsedTable ? 'table' : 'digest',
        tier: overdue ? 'L1' : 'L2',
        urgency: overdue ? 'immediate' : 'today',
        reason: '审批中心每日待办汇总卡片拆解',
        template: 'lark-approval.digest-card@1',
      })
    }
    if (out.length > 0) return out
  }

  // 3) Actionable markdown / structured table cards (discriminate table vs informational noise)
  if (parsedTable) {
    const actionableCardContext = /(?:待办|待审批|待处理|待确认|待评审|待跟进|催办|提醒|风险|告警|pending|to-?do|action|review|approval)/iu.test(info.title + '\n' + parsedTable.headers.join(' '))
    const senderColIdx = parsedTable.headers.findIndex(h => /^(?:发起人|申请人|提交人|提单人|负责人|处理人|sender|requester|owner)$/iu.test(h))
    const statusColIdx = parsedTable.headers.findIndex(h => /^(?:状态|进度|结果|status|state)$/iu.test(h))
    const idColIdx = parsedTable.headers.findIndex(h => /^(?:序号|编号|单号|id|ticket)$/iu.test(h))
    const titleColIdx = parsedTable.headers.findIndex(h => /^(?:事项|任务|标题|内容|摘要|title|item|task|subject)$/iu.test(h))

    const activeRows = parsedTable.rows.filter(r => {
      const statusCell = statusColIdx >= 0 ? r.cells[statusColIdx] : undefined
      if (statusCell && TERMINAL_ROW_RE.test(statusCell.trim())) return false
      if (r.cells.some(c => TERMINAL_ROW_RE.test(c.trim()))) return false
      return actionableCardContext || r.cells.some(c => ACTIONABLE_ENTRY_RE.test(c))
    })

    if (activeRows.length >= 2) {
      for (let i = 0; i < activeRows.length; i++) {
        const entry = activeRows[i]!
        const rowIdToken = (idColIdx >= 0 ? entry.cells[idColIdx] : undefined)
          ?? entry.cells.find(c => /^[A-Za-z]?\d{2,15}$/u.test(c))
        const rowText = entry.raw
        const entryQuote = rowText.slice(0, 240)
        const sender = (senderColIdx >= 0 && entry.cells[senderColIdx])
          ? entry.cells[senderColIdx]!.trim()
          : (extractEntrySender(rowText) ?? row.author)
        const titleCell = titleColIdx >= 0 ? entry.cells[titleColIdx] : undefined
        const summaryParts = titleCell
          ? [rowIdToken && rowIdToken !== titleCell ? rowIdToken : '', titleCell].filter(Boolean)
          : entry.cells.filter((_, idx) => idx !== senderColIdx && idx !== statusColIdx).slice(0, 2)
        const title = (summaryParts.join(' · ') || rowText).slice(0, 80)
        const subId = rowIdToken ? `row-${rowIdToken}` : `row-${i + 1}`
        const id = stableFallbackId('cand_table', [row.stream, row.id, subId, entryQuote])
        if (seen.has(id)) continue
        seen.add(id)
        const urgent = /(?:高危|紧急|加急|P0|S0|立即|immediate|overdue|超时)/iu.test(rowText)
        out.push({
          id,
          entityKey: null,
          title,
          quote: entryQuote,
          anchor: makeSubAnchor(row.id, subId),
          sender,
          cardKind: 'table',
          tier: urgent ? 'L1' : 'L2',
          urgency: urgent ? 'immediate' : 'today',
          reason: '多行待办表格卡片拆解',
          template: 'card.table-digest@1',
        })
      }
      if (out.length >= 2) return out
      out.length = 0
      seen.clear()
    }
  }

  // 4) Generic multi-item actionable digest cards (e.g. G001-G005 style lists; never split single-item metadata)
  const hasDigestHeader = /(?:待办|汇总|清单|每日.*提醒|批量|多条|digest|pending|to-?do|action\s*items)/iu.test(info.title)
  const listEntries: Array<{ raw: string, body: string, code: string | null }> = []
  for (const line of info.bodyLines) {
    const trimmed = line.trim()
    const coded = NUMBERED_OR_CODED_LINE_RE.exec(trimmed)
    if (coded?.[1]) {
      const codeMatch = /^(?:\[([A-Za-z0-9_-]{2,16})\]|([A-Za-z]\d{2,5})\b)/u.exec(trimmed)
      const code = codeMatch?.[1] ?? codeMatch?.[2] ?? null
      const content = coded[1].trim()
      if (content.length >= 4 && (hasDigestHeader || ACTIONABLE_ENTRY_RE.test(content) || code !== null)) {
        listEntries.push({ raw: trimmed, body: content, code })
      }
      continue
    }
    const bulleted = BULLETED_LINE_RE.exec(trimmed)
    if (bulleted?.[1] && (hasDigestHeader || ACTIONABLE_ENTRY_RE.test(bulleted[1]))) {
      const content = bulleted[1].trim()
      const isPlainKvMetadata = /^[^:：]{1,16}[:：]\s*\S+$/u.test(content) && !ACTIONABLE_ENTRY_RE.test(content)
      if (!isPlainKvMetadata && content.length >= 4) {
        const innerCode = /^(?:\[([A-Za-z0-9_-]{2,16})\]|([A-Za-z]\d{2,5})\b)/u.exec(content)
        listEntries.push({ raw: trimmed, body: content, code: innerCode?.[1] ?? innerCode?.[2] ?? null })
      }
    }
  }

  if (listEntries.length >= 2) {
    for (let i = 0; i < listEntries.length; i++) {
      const item = listEntries[i]!
      if (TERMINAL_ROW_RE.test(item.body)) continue
      const entryQuote = item.raw.slice(0, 240)
      const subId = item.code ? `item-${item.code}` : `item-${i + 1}`
      const id = stableFallbackId('cand_digest', [row.stream, row.id, subId, entryQuote])
      if (seen.has(id)) continue
      seen.add(id)
      const sender = extractEntrySender(item.raw) ?? row.author
      const title = stripListPrefix(item.body).slice(0, 80)
      const urgent = /(?:高危|紧急|加急|P0|S0|立即|immediate|overdue|超时)/iu.test(item.raw)
      out.push({
        id,
        entityKey: null,
        title,
        quote: entryQuote,
        anchor: makeSubAnchor(row.id, subId),
        sender,
        cardKind: 'digest',
        tier: urgent ? 'L1' : 'L2',
        urgency: urgent ? 'immediate' : 'today',
        reason: '多事项汇总卡片逐条拆解',
        template: 'card.digest@1',
      })
    }
    if (out.length >= 2) return out
  }

  return []
}

interface HeuristicCardMatch {
  id: string
  tier: 'L1' | 'L2' | 'L3'
  sourceKind: 'recognized_card' | 'unknown_card'
  template: string
  title: string
  urgency: UrgencyLevel
  confidence: 'high' | 'medium' | 'low'
  reason: string
}

function classifyHighSignalFallback(row: Change, quote: string): HeuristicCardMatch | 'noise' | 'terminal_oncall' | 'terminal_security' | null {
  const info = cardDetails(row)
  if (!info) return null
  const { title, allText } = info
  if (STREAM_TERMINAL_ONCALL_PATTERN.test(allText)) return 'terminal_oncall'
  if (STREAM_TERMINAL_SECURITY_PATTERN.test(title) || STREAM_TERMINAL_SECURITY_PATTERN.test(allText.slice(0, 200))) return 'terminal_security'
  if (KNOWN_NOISE_CARD_PATTERN.test(title) || KNOWN_NOISE_CARD_PATTERN.test(allText.slice(0, 300))) return 'noise'
  if (/(?:告警|报警|alarm|argos|bytemetrics|监控)/iu.test(allText) && RECOVERED_ALERT_PATTERN.test(allText)) return 'noise'

  // High-risk security exposure or risk-ticket digest (even when 20k-truncated without entity URL)
  if (/(?:【高危风险】|敏感凭[证据].{0,8}(?:暴露|泄露)|风险工单提醒)/u.test(title)) {
    return {
      id: stableFallbackId('cand_sec', [row.stream, title.replace(/\d{4}\.\d{2}\.\d{2}/g, '')]),
      tier: 'L1',
      sourceKind: 'recognized_card',
      template: 'security.high-risk-card@1',
      title: title.slice(0, 80),
      urgency: 'immediate',
      confidence: 'high',
      reason: '高危安全/风险工单提醒卡片',
    }
  }
  // Pending approval card missing instanceId due to transport truncation
  if (/(?:待你审批|待您审批)/u.test(title) && !/(?:已通过|已同意|已拒绝|已驳回|已撤回|已完成|自动同意)/u.test(allText)) {
    return {
      id: stableFallbackId('cand_apr', [row.stream, title]),
      tier: 'L2',
      sourceKind: 'recognized_card',
      template: 'lark-approval.pending-card@1',
      title: title.slice(0, 80),
      urgency: 'today',
      confidence: 'high',
      reason: '待本人审批卡片（未包含实例编号）',
    }
  }
  // ByteOncall hanging ticket reminder ("Oncall Notice" with stayed hours)
  if (/^Oncall Notice$/iu.test(title) && /(?:stayed\s+for|停留|please confirm if the oncall has ended|确认.+是否已结束)/iu.test(allText)) {
    const hrsMatch = /(?:stayed\s+for\s*|停留\s*)(\d+)\s*(?:hours?|小时)/iu.exec(allText)
    const hrs = hrsMatch?.[1] ? Number(hrsMatch[1]) : 0
    return {
      id: stableFallbackId('cand_oncall_stream', [row.stream]),
      tier: 'L2',
      sourceKind: 'recognized_card',
      template: 'oncall.notice-card@1',
      title: hrs > 0 ? `Oncall 工单长期挂起（已停留 ${hrs}h）` : 'Oncall 工单待确认',
      urgency: 'today',
      confidence: 'medium',
      reason: 'Oncall Notice 催办卡片（按会话去重，已解决自动关闭）',
    }
  }
  // Platform governance / DevFlow / pending deploy action cards
  if (/(?:服务推荐下线通知|任务创建提醒|发布单变更-待发布)/u.test(title)) {
    const sub = quote.slice(0, 48).trim()
    return {
      id: stableFallbackId('cand_ops', [row.stream, title]),
      tier: 'L2',
      sourceKind: 'recognized_card',
      template: `ops.action:${title.slice(0, 32)}`,
      title: title === '发布单变更-待发布' && sub ? sub : title.slice(0, 80),
      urgency: 'soon',
      confidence: 'medium',
      reason: '研发平台待处置动作卡片',
    }
  }
  // Active firing availability alert (not recovered)
  if (/^ByteMetrics\|/iu.test(title) && !RECOVERED_ALERT_PATTERN.test(allText)) {
    return {
      id: stableFallbackId('cand_alert', [row.stream, title]),
      tier: 'L2',
      sourceKind: 'recognized_card',
      template: `alert.firing:${title.slice(0, 32)}`,
      title: title.slice(0, 80),
      urgency: 'today',
      confidence: 'medium',
      reason: '监控可用性告警（未见恢复通知，按会话去重）',
    }
  }
  // Mailroom / express pickup card fallback when code field was truncated
  if (/小邮局取件提醒|包裹已到达/u.test(title)) {
    return {
      id: stableFallbackId('cand_life', [row.stream, row.id]),
      tier: 'L2',
      sourceKind: 'recognized_card',
      template: 'express.mailroom@1',
      title: title.slice(0, 80),
      urgency: 'today',
      confidence: 'high',
      reason: '生活事项：快递/包裹待取件',
    }
  }
  // Calendar invitation requiring RSVP
  if (/邀请你加入日程/u.test(title)) {
    return {
      id: stableFallbackId('cand_cal', [row.stream, title, info.bodyLines[0] ?? row.id]),
      tier: 'L2',
      sourceKind: 'recognized_card',
      template: 'calendar.invite@1',
      title: info.bodyLines[0] ? `${title}：${info.bodyLines[0]}`.slice(0, 80) : title.slice(0, 80),
      urgency: 'soon',
      confidence: 'medium',
      reason: '日程邀请待回应（RSVP）',
    }
  }
  return null
}

/**
 * Tier-0 deterministic bot card router wiring all 12 built-in `D1` recognizers:
 * - Muted streams / senders / templates -> L0 silent
 * - Terminal SoR entity or terminal card hint -> L0 silent (never re-opens closed items)
 * - Known actionable bot card -> deduplicated by `entityKey` across chats -> L1/L2 candidate
 * - Unrecognized bot card -> flattened via `line(..., { includeCards: true, includeBots: true })` -> L3 drawer (never dropped)
 */
export class CardRouter {
  private readonly store: Store
  private readonly owner: string
  private readonly tenant: string
  private readonly defaultProject: string
  private readonly argusBindings?: readonly ArgusBinding[]
  private readonly registry?: RecognizerRegistry
  readonly tracker: UnrecognizedTemplateTracker
  private readonly observeOnly: boolean
  private readonly persistSignals: boolean
  private readonly onWatchRepo?: (repo: string, atMs: number) => void
  private readonly onWakeDiscovery?: (signal: RecognizedSignal) => void

  constructor(options: CardRouterOptions) {
    this.store = options.store
    this.owner = options.owner
    this.tenant = options.tenant
    this.defaultProject = options.defaultProject ?? 'default'
    this.argusBindings = options.argusBindings
    this.registry = options.registry
    this.tracker = options.tracker ?? new UnrecognizedTemplateTracker()
    this.observeOnly = options.observeOnly === true
    this.persistSignals = options.persistSignals !== false
    this.onWatchRepo = options.onWatchRepo
    this.onWakeDiscovery = options.onWakeDiscovery
  }

  route(row: Change, author?: Participant, atMs = Date.now(), project = this.defaultProject): CardRouteOutcome {
    const empty: CardRouteOutcome = {
      matched: false,
      signals: [],
      candidates: [],
      suppressedTerminal: 0,
      muted: 0,
      unrecognizedTemplates: [],
    }
    if (row.kind !== 'message.created' || row.isSelf || row.authorKind !== 'bot') {
      return empty
    }

    if (this.store.superAgent.isMuted(this.owner, { stream: row.stream, sender: row.author })) {
      this.store.superAgent.recordObserve({
        owner: this.owner,
        project,
        stream: row.stream,
        anchor: row.id,
        kind: 'card_muted',
        tier: 'L0',
        confidence: 'high',
        urgency: 'fyi',
        wouldNotify: false,
        sensitivity: 'normal',
        sensitivityBlocked: false,
        passthrough: false,
        summary: '',
        quote: summarizeCardQuote(row).slice(0, 120),
        reason: '机器人卡片命中会话或发送者快速静音',
        dueAt: null,
        entityKey: null,
        model: 'tier0:d1',
        promptVersion: 'd1-v1',
        occurredAt: row.occurredAt,
        recordedAt: atMs,
      })
      return { ...empty, muted: 1 }
    }

    const participant: Participant = author ?? {
      ref: row.author,
      displayName: row.author,
      kind: 'bot',
    }
    const result = recognizeBotEvent(
      row,
      participant,
      { tenant: this.tenant, ...(this.argusBindings ? { argusBindings: this.argusBindings } : {}) },
      { ...(this.registry ? { registry: this.registry } : {}), tracker: this.tracker },
    )
    const candidates: FunnelCandidate[] = []
    let suppressedTerminal = 0
    let muted = 0
    const quote = summarizeCardQuote(row)
    const fallbackUnrecognized: string[] = [...result.unrecognizedTemplates]

    const routeCardFallback = (templateHint?: string) => {
      const batchItems = extractBatchDigestEntries(row, this.tenant)
      if (batchItems.length > 0) {
        for (const item of batchItems) {
          if (this.store.superAgent.isMuted(this.owner, { template: item.template, sender: item.sender })) {
            muted += 1
            continue
          }
          if (item.entityKey && isEntityTerminal(this.store, item.entityKey)) {
            suppressedTerminal += 1
            this.store.superAgent.markCandidateDoneByEntity(this.owner, item.entityKey, atMs)
            continue
          }
          const existing = this.store.superAgent.getCandidate(this.owner, item.id)
          const prevEv = existing?.evidence ?? []
          const evidence = prevEv.some(e => e.ref === row.id) ? prevEv : [...prevEv.slice(-19), { kind: 'event', ref: row.id }]
          const cand = this.store.superAgent.upsertCandidate({
            id: item.id,
            owner: this.owner,
            project,
            tier: item.tier,
            sourceKind: 'recognized_card',
            stream: row.stream,
            anchor: item.anchor,
            entityKey: item.entityKey,
            sender: item.sender,
            template: item.template,
            title: item.title,
            quote: item.quote,
            reason: item.reason,
            confidence: 'high',
            urgency: item.urgency,
            dueAt: null,
            evidence,
            occurredAt: row.occurredAt,
            updatedAt: atMs,
          })
          candidates.push(cand)
        }
        return
      }
      const cls = classifyHighSignalFallback(row, quote)
      if (cls === 'terminal_oncall') {
        suppressedTerminal += 1
        this.store.superAgent.markCandidateDoneByStream(this.owner, row.stream, { templatePrefix: 'oncall.' }, atMs)
        return
      }
      if (cls === 'terminal_security') {
        suppressedTerminal += 1
        this.store.superAgent.markCandidateDoneByStream(this.owner, row.stream, { templatePrefix: 'security.' }, atMs)
        this.store.superAgent.markCandidateDoneByStream(this.owner, row.stream, { templatePrefix: 'bytesoc.' }, atMs)
        return
      }
      if (cls === 'noise') {
        this.store.superAgent.recordObserve({
          owner: this.owner,
          project,
          stream: row.stream,
          anchor: row.id,
          kind: 'card_noise',
          tier: 'L0',
          confidence: 'high',
          urgency: 'fyi',
          wouldNotify: false,
          sensitivity: 'normal',
          sensitivityBlocked: false,
          passthrough: false,
          summary: templateHint ?? 'noise-card',
          quote: quote.slice(0, 120),
          reason: '确定性模板判定为低信号/状态播报卡片',
          dueAt: null,
          entityKey: null,
          model: 'tier0:noise-filter',
          promptVersion: 'd1-v2',
          occurredAt: row.occurredAt,
          recordedAt: atMs,
        })
        return
      }
      if (cls) {
        if (this.store.superAgent.isMuted(this.owner, { template: cls.template })) {
          muted += 1
          return
        }
        const existing = this.store.superAgent.getCandidate(this.owner, cls.id)
        const prevEv = existing?.evidence ?? []
        const evidence = prevEv.some(e => e.ref === row.id) ? prevEv : [...prevEv.slice(-19), { kind: 'event', ref: row.id }]
        const cand = this.store.superAgent.upsertCandidate({
          id: cls.id,
          owner: this.owner,
          project,
          tier: cls.tier,
          sourceKind: cls.sourceKind,
          stream: row.stream,
          anchor: row.id,
          entityKey: null,
          sender: row.author,
          template: cls.template,
          title: cls.title,
          quote,
          reason: cls.reason,
          confidence: cls.confidence,
          urgency: cls.urgency,
          dueAt: null,
          evidence,
          occurredAt: row.occurredAt,
          updatedAt: atMs,
        })
        candidates.push(cand)
        return
      }
      // Generic unrecognized bot card: deduplicate by (owner, stream, template) into L3 drawer so L3 never explodes.
      const info = cardDetails(row)
      if (!info) return
      const template = templateHint ?? (info.title || 'unknown-card')
      if (this.store.superAgent.isMuted(this.owner, { template })) {
        muted += 1
        return
      }
      const dedupId = stableFallbackId('cand_unk', [this.owner, row.stream, template])
      const existing = this.store.superAgent.getCandidate(this.owner, dedupId)
      const prevEv = existing?.evidence ?? []
      const evidence = prevEv.some(e => e.ref === row.id) ? prevEv : [...prevEv.slice(-19), { kind: 'event', ref: row.id }]
      const title = (info.title || template).slice(0, 80)
      const cand = this.store.superAgent.upsertCandidate({
        id: dedupId,
        owner: this.owner,
        project,
        tier: 'L3',
        sourceKind: 'unknown_card',
        stream: row.stream,
        anchor: row.id,
        entityKey: null,
        sender: row.author,
        template,
        title,
        quote,
        reason: `未识别机器人卡片模板「${template}」，已降级展平至 L3 待核抽屉`,
        confidence: 'low',
        urgency: 'soon',
        dueAt: null,
        evidence,
        occurredAt: row.occurredAt,
        updatedAt: atMs,
      })
      candidates.push(cand)
      this.store.superAgent.recordObserve({
        owner: this.owner,
        project,
        stream: row.stream,
        anchor: row.id,
        kind: 'unknown_card',
        tier: 'L3',
        confidence: 'low',
        urgency: 'soon',
        wouldNotify: false,
        sensitivity: 'normal',
        sensitivityBlocked: false,
        passthrough: false,
        summary: title,
        quote,
        reason: `未识别模板 ${template}`,
        dueAt: null,
        entityKey: null,
        model: 'tier0:unrecognized',
        promptVersion: 'd1-v2',
        occurredAt: row.occurredAt,
        recordedAt: atMs,
      })
    }

    // Never silently drop a bot card when a recognizer's match() fired but extract() returned [] (e.g. multi-ticket digest or truncated card).
    if (!result.signals.length) {
      const info = cardDetails(row)
      if (info) {
        routeCardFallback(info.title || undefined)
        if (!candidates.length && !suppressedTerminal && !muted && info.title && !fallbackUnrecognized.includes(info.title)) {
          fallbackUnrecognized.push(info.title)
        }
      }
      return {
        matched: result.matched || candidates.length > 0,
        signals: [],
        candidates,
        suppressedTerminal,
        muted,
        unrecognizedTemplates: fallbackUnrecognized,
      }
    }

    for (const sig of result.signals) {
      if (sig.template && this.store.superAgent.isMuted(this.owner, { template: sig.template })) {
        muted += 1
        this.store.superAgent.recordObserve({
          owner: this.owner,
          project,
          stream: row.stream,
          anchor: row.id,
          kind: 'card_template_muted',
          tier: 'L0',
          confidence: 'high',
          urgency: 'fyi',
          wouldNotify: false,
          sensitivity: 'normal',
          sensitivityBlocked: false,
          passthrough: false,
          summary: sig.template,
          quote: quote.slice(0, 120),
          reason: `卡片模板「${sig.template}」已静音`,
          dueAt: null,
          entityKey: sig.entityKey ?? null,
          model: 'tier0:' + sig.via.recognizer,
          promptVersion: 'd1-v1',
          occurredAt: row.occurredAt,
          recordedAt: atMs,
        })
        continue
      }

      if (sig.kind === 'noise') {
        this.store.superAgent.recordObserve({
          owner: this.owner,
          project,
          stream: row.stream,
          anchor: row.id,
          kind: 'card_noise',
          tier: 'L0',
          confidence: 'high',
          urgency: 'fyi',
          wouldNotify: false,
          sensitivity: 'normal',
          sensitivityBlocked: false,
          passthrough: false,
          summary: summarizeCardTitle(row, sig),
          quote: quote.slice(0, 120),
          reason: '确定性识别器判定为纯噪声/播报卡片',
          dueAt: null,
          entityKey: sig.entityKey ?? null,
          model: 'tier0:' + sig.via.recognizer,
          promptVersion: 'd1-v1',
          occurredAt: row.occurredAt,
          recordedAt: atMs,
        })
        continue
      }

      if (sig.via.recognizer === 'unrecognized') {
        routeCardFallback(sig.template ?? 'unknown-card')
        continue
      }

      if (sig.watchRepo) this.onWatchRepo?.(sig.watchRepo, atMs)
      if (sig.wakeDiscovery) this.onWakeDiscovery?.(sig)

      if (sig.entityKey) {
        this.store.superAgent.bumpContextRev(this.owner, sig.entityKey, row.id, atMs)
        if (this.persistSignals && sig.category && this.store.archive.event(row.id)) {
          const cardSignal: CardSignal = {
            id: sig.id,
            events: [row.id],
            kind: 'notification',
            category: sig.category,
            entityKey: sig.entityKey,
            via: { recognizer: sig.via.recognizer },
            occurredAt: sig.occurredAt,
          }
          this.store.recordCardSignal(cardSignal, new Date(atMs).toISOString())
        }
      }

      const terminal = sig.lifecycleHint === 'terminal' || (!!sig.entityKey && isEntityTerminal(this.store, sig.entityKey))
      if (terminal) {
        suppressedTerminal += 1
        if (sig.entityKey) {
          this.store.superAgent.markCandidateDoneByEntity(this.owner, sig.entityKey, atMs)
        }
        this.store.superAgent.recordObserve({
          owner: this.owner,
          project,
          stream: row.stream,
          anchor: row.id,
          kind: sig.category ?? 'card_terminal',
          tier: 'L0',
          confidence: 'high',
          urgency: 'fyi',
          wouldNotify: false,
          sensitivity: 'normal',
          sensitivityBlocked: false,
          passthrough: false,
          summary: summarizeCardTitle(row, sig),
          quote: quote.slice(0, 120),
          reason: '业务系统或卡片状态已终态，不重开待办',
          dueAt: sig.dueAt ?? null,
          entityKey: sig.entityKey ?? null,
          model: 'tier0:' + sig.via.recognizer,
          promptVersion: 'd1-v1',
          occurredAt: row.occurredAt,
          recordedAt: atMs,
        })
        continue
      }

      const priority = sig.severity === 'critical' ? 'P0' : sig.severity === 'high' ? 'P1' : sig.severity === 'low' ? 'P3' : 'P2'
      const urgency: UrgencyLevel = sig.severity === 'critical' ? 'immediate' : sig.severity === 'high' ? 'today' : 'soon'
      const tier: FunnelTier = classifyFunnelTier({
        state: 'pending_me',
        priority,
        category: sig.category ?? 'request',
        confidence: sig.entityKey ? 'high' : 'medium',
        urgency,
        dueAt: sig.dueAt ?? null,
        nowMs: atMs,
      })
      const title = summarizeCardTitle(row, sig)
      if (tier !== 'L0') {
        // Stable ID keyed by `entityKey` deduplicates the same BPM/MR/Oncall card across multiple chats!
        const stableKey = sig.entityKey ? `cand_ent_${sig.entityKey}` : undefined
        const existing = stableKey ? this.store.superAgent.getCandidate(this.owner, stableKey) : null
        const prevEvidence = existing?.evidence ?? []
        const evidence = prevEvidence.some(e => e.ref === row.id)
          ? prevEvidence
          : [...prevEvidence, { kind: 'event', ref: row.id }]
        const cand = this.store.superAgent.upsertCandidate({
          ...(stableKey ? { id: stableKey } : {}),
          owner: this.owner,
          project,
          tier,
          sourceKind: 'recognized_card',
          stream: row.stream,
          anchor: row.id,
          entityKey: sig.entityKey ?? null,
          sender: row.author,
          template: sig.template ?? sig.via.recognizer,
          title,
          quote,
          reason: `确定性识别（${sig.via.recognizer}）`,
          confidence: sig.entityKey ? 'high' : 'medium',
          urgency,
          dueAt: sig.dueAt ?? null,
          evidence,
          occurredAt: row.occurredAt,
          updatedAt: atMs,
        })
        candidates.push(cand)
      }
      this.store.superAgent.recordObserve({
        owner: this.owner,
        project,
        stream: row.stream,
        anchor: row.id,
        kind: sig.category ?? 'notification',
        tier,
        confidence: sig.entityKey ? 'high' : 'medium',
        urgency,
        wouldNotify: tier === 'L1' && !this.observeOnly,
        sensitivity: 'normal',
        sensitivityBlocked: false,
        passthrough: false,
        summary: title,
        quote,
        reason: `确定性识别（${sig.via.recognizer}）`,
        dueAt: sig.dueAt ?? null,
        entityKey: sig.entityKey ?? null,
        model: 'tier0:' + sig.via.recognizer,
        promptVersion: 'd1-v1',
        occurredAt: row.occurredAt,
        recordedAt: atMs,
      })
    }

    return {
      matched: result.matched || candidates.some(c => c.sourceKind !== 'unknown_card'),
      signals: result.signals,
      candidates,
      suppressedTerminal,
      muted,
      unrecognizedTemplates: fallbackUnrecognized,
    }
  }

  /** Helper to create a synthetic participant ref lookup map when caller has archived participants. */
  unrecognizedTop(limit = 20) {
    return this.tracker.top(limit)
  }

  /** Marks any open card candidate done once SoR confirms terminal state. */
  reconcileTerminal(entityKey: Ref, atMs = Date.now()): number {
    return this.store.superAgent.markCandidateDoneByEntity(this.owner, entityKey, atMs)
  }
}
