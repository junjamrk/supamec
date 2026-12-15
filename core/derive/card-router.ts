import { immutableSet } from '../sdk/collections.ts'
import { plainText, type CardSignal, type Change, type Participant, type Ref } from '../domain.ts'
import type { Store } from '../storage/store.ts'
import type { FunnelCandidate, FunnelTier, UrgencyLevel } from '../storage/funnel.ts'
import { line } from './chat-intake.ts'
import { classifyFunnelTier } from './funnel.ts'
import {
  cardDetailsFromChange,
  extractEntrySender,
  makeSubAnchor,
  parseTableFromLines,
  stableFallbackId,
  stripListPrefix,
} from './recognizers/card-helpers.ts'
import {
  recognizeBotEvent,
  UnrecognizedTemplateTracker,
  type ArgusBinding,
  type BatchDigestEntry,
  type CardFallbackHandler,
  type RecognizeResult,
  type RecognizedSignal,
  type RecognizerRegistry,
} from './recognizers/index.ts'

export type { BatchDigestEntry }

export interface CardRouterOptions {
  store: Store
  owner: string
  tenant: string
  defaultProject?: string
  argusBindings?: readonly ArgusBinding[]
  registry?: RecognizerRegistry
  cardHandlers?: readonly CardFallbackHandler[]
  tracker?: UnrecognizedTemplateTracker
  observeOnly?: boolean
  /** When true, skips FK-bound `signals` table writes if the event was not archived in `events`. */
  persistSignals?: boolean
  onWatchRepo?: (repo: string, atMs: number) => void
  onWakeDiscovery?: (signal: RecognizedSignal) => void
}

export type CardRecognition =
  | { kind: 'ignored' }
  | { kind: 'muted' }
  | { kind: 'recognized'; result: RecognizeResult }

export interface CardRouteOutcome {
  matched: boolean
  signals: RecognizedSignal[]
  candidates: FunnelCandidate[]
  suppressedTerminal: number
  muted: number
  unrecognizedTemplates: string[]
}

const TERMINAL_STATUS_WORDS = immutableSet([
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

const TERMINAL_ROW_RE = /^(?:已通过|已同意|已拒绝|已驳回|已撤回|已取消|已完成|已关闭|已解决|已恢复|closed|done|resolved|approved|rejected|withdrawn)$/iu
const NUMBERED_OR_CODED_LINE_RE = /^(?:(?:\d+[.、)])|(?:\[[A-Za-z0-9_-]{2,16}\])|(?:[A-Za-z]\d{2,5}\b))\s*(.+)$/u
const BULLETED_LINE_RE = /^[-*•]\s+(.+)$/u
const ACTIONABLE_ENTRY_RE = /(?:请|审批|确认|处理|提交|评审|修复|跟进|核对|待办|待审批|待处理|催办|逾期|超时|review|approve|check|fix|pending|todo|action|instance(?:Id|_id|Code|_code))/iu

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

  // Generic actionable markdown / structured table cards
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
          urgency: 'today',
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
        urgency: 'today',
        reason: '多事项汇总卡片逐条拆解',
        template: 'card.digest@1',
      })
    }
    if (out.length >= 2) return out
  }

  return []
}

/**
 * Tier-0 deterministic bot card router iterating pack-registered `Recognizers` and `CardFallbackHandlers`:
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
  private readonly cardHandlers: readonly CardFallbackHandler[]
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
    this.cardHandlers = options.cardHandlers ?? []
    this.tracker = options.tracker ?? new UnrecognizedTemplateTracker()
    this.observeOnly = options.observeOnly === true
    this.persistSignals = options.persistSignals !== false
    this.onWatchRepo = options.onWatchRepo
    this.onWakeDiscovery = options.onWakeDiscovery
  }

  recognize(row: Change, author?: Participant): CardRecognition {
    if (row.kind !== 'message.created' || row.isSelf || row.authorKind !== 'bot') return { kind: 'ignored' }
    if (this.store.funnel.isMuted(this.owner, { stream: row.stream, sender: row.author })) return { kind: 'muted' }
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
    return { kind: 'recognized', result }
  }

  route(row: Change, author?: Participant, atMs = Date.now(), project = this.defaultProject): CardRouteOutcome {
    return this.dispose(row, this.recognize(row, author), atMs, project)
  }

  dispose(row: Change, recognition: CardRecognition, atMs: number, project = this.defaultProject): CardRouteOutcome {
    const empty: CardRouteOutcome = {
      matched: false,
      signals: [],
      candidates: [],
      suppressedTerminal: 0,
      muted: 0,
      unrecognizedTemplates: [],
    }
    if (recognition.kind === 'ignored') {
      return empty
    }

    if (recognition.kind === 'muted') {
      this.store.funnel.recordObserve({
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

    const { result } = recognition
    const candidates: FunnelCandidate[] = []
    let suppressedTerminal = 0
    let muted = 0
    const quote = summarizeCardQuote(row)
    const fallbackUnrecognized: string[] = [...result.unrecognizedTemplates]

    const routeCardFallback = (templateHint?: string) => {
      const batchItems = extractBatchDigestEntries(row, this.tenant, this.cardHandlers)
      if (batchItems.length > 0) {
        for (const item of batchItems) {
          if (this.store.funnel.isMuted(this.owner, { template: item.template, sender: item.sender })) {
            muted += 1
            continue
          }
          if (item.entityKey && isEntityTerminal(this.store, item.entityKey)) {
            suppressedTerminal += 1
            this.store.funnel.markCandidateDoneByEntity(this.owner, item.entityKey, atMs)
            continue
          }
          const existing = this.store.funnel.getCandidate(this.owner, item.id)
          const prevEv = existing?.evidence ?? []
          const evidence = prevEv.some(e => e.ref === row.id) ? prevEv : [...prevEv.slice(-19), { kind: 'event', ref: row.id }]
          const cand = this.store.funnel.upsertCandidate({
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
      const info = cardDetailsFromChange(row)
      if (!info) return
      for (const handler of this.cardHandlers) {
        const termPrefixes = handler.isTerminalStream?.(row, info)
        if (termPrefixes && termPrefixes.length > 0) {
          suppressedTerminal += 1
          for (const prefix of termPrefixes) {
            this.store.funnel.markCandidateDoneByStream(this.owner, row.stream, { templatePrefix: prefix }, atMs)
          }
          return
        }
      }
      for (const handler of this.cardHandlers) {
        if (handler.isNoiseCard?.(row, info)) {
          this.store.funnel.recordObserve({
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
      }
      for (const handler of this.cardHandlers) {
        const res = handler.classifyFallback?.(row, info, quote)
        if (!res) continue
        if (res.kind === 'terminal_stream') {
          suppressedTerminal += 1
          for (const prefix of res.templatePrefixes) {
            this.store.funnel.markCandidateDoneByStream(this.owner, row.stream, { templatePrefix: prefix }, atMs)
          }
          return
        }
        if (res.kind === 'noise') {
          this.store.funnel.recordObserve({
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
        const cls = res.match
        if (this.store.funnel.isMuted(this.owner, { template: cls.template })) {
          muted += 1
          return
        }
        const existing = this.store.funnel.getCandidate(this.owner, cls.id)
        const prevEv = existing?.evidence ?? []
        const evidence = prevEv.some(e => e.ref === row.id) ? prevEv : [...prevEv.slice(-19), { kind: 'event', ref: row.id }]
        const cand = this.store.funnel.upsertCandidate({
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
      const template = templateHint ?? (info.title || 'unknown-card')
      if (this.store.funnel.isMuted(this.owner, { template })) {
        muted += 1
        return
      }
      const dedupId = stableFallbackId('cand_unk', [this.owner, row.stream, template])
      const existing = this.store.funnel.getCandidate(this.owner, dedupId)
      const prevEv = existing?.evidence ?? []
      const evidence = prevEv.some(e => e.ref === row.id) ? prevEv : [...prevEv.slice(-19), { kind: 'event', ref: row.id }]
      const title = (info.title || template).slice(0, 80)
      const cand = this.store.funnel.upsertCandidate({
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
      this.store.funnel.recordObserve({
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
      const info = cardDetailsFromChange(row)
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
      if (sig.template && this.store.funnel.isMuted(this.owner, { template: sig.template })) {
        muted += 1
        this.store.funnel.recordObserve({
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
        this.store.funnel.recordObserve({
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
        this.store.funnel.bumpContextRev(this.owner, sig.entityKey, row.id, atMs)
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
          this.store.funnel.markCandidateDoneByEntity(this.owner, sig.entityKey, atMs)
        }
        this.store.funnel.recordObserve({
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
        urgentCategories: this.store.context.packRegistry.allUrgentCategories(),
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
        // Stable ID keyed by `entityKey` deduplicates the same entity card across multiple chats.
        const stableKey = sig.entityKey ? `cand_ent_${sig.entityKey}` : undefined
        const existing = stableKey ? this.store.funnel.getCandidate(this.owner, stableKey) : null
        const prevEvidence = existing?.evidence ?? []
        const evidence = prevEvidence.some(e => e.ref === row.id)
          ? prevEvidence
          : [...prevEvidence, { kind: 'event', ref: row.id }]
        const cand = this.store.funnel.upsertCandidate({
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
      this.store.funnel.recordObserve({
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
    return this.store.funnel.markCandidateDoneByEntity(this.owner, entityKey, atMs)
  }
}
