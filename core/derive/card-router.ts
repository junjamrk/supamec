import { plainText, type CardSignal, type Change, type Participant, type Ref } from '../domain.ts'
import type { Store } from '../storage/store.ts'
import type { FunnelCandidate, FunnelTier, UrgencyLevel } from '../storage/funnel.ts'
import { line } from './chat-intake.ts'
import { classifyFunnelTier } from './funnel.ts'
import { cardDetailsFromChange, stableFallbackId } from './recognizers/card-helpers.ts'
import { extractBatchDigestEntries, TERMINAL_STATUS_ENUM } from './recognizers/batch-digest.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import {
  recognizeBotEvent,
  UnrecognizedTemplateTracker,
  type ArgusBinding,
  type BatchDigestEntry,
  type CardFallbackHandler,
  type CardSemanticClassifierPort,
  type RecognizeResult,
  type RecognizedSignal,
  type RecognizerRegistry,
} from './recognizers/index.ts'

export { extractBatchDigestEntries }
export type { BatchDigestEntry, CardSemanticClassifierPort }

export interface CardRouterOptions {
  store: Store
  owner: string
  tenant: string
  defaultProject?: string
  argusBindings?: readonly ArgusBinding[]
  registry?: RecognizerRegistry
  cardHandlers?: readonly CardFallbackHandler[]
  /** Plan-to-Nine D2 typed rubric classifier port replacing hardcoded card phrase rules. */
  semanticClassifier?: CardSemanticClassifierPort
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

function isEntityTerminal(store: Store, entityKey: string): boolean {
  const existing = store.entity(entityKey)
  if (!existing) return false
  const fields = existing.observation.fields
  if (fields.lifecycle === 'terminal') return true
  if (fields.closed === true || fields.reviewClosed === true || fields.authoredClosed === true) return true
  if (typeof fields.status === 'string' && TERMINAL_STATUS_ENUM.has(fields.status.trim().toLowerCase())) {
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
  private readonly semanticClassifier?: CardSemanticClassifierPort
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
    this.semanticClassifier = options.semanticClassifier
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
      const info = cardDetailsFromChange(row)
      // Major #11 fix: run `semanticClassifier` BEFORE heuristic batch/bullet extraction so
      // non-task cards (e.g. menus, newsletters) classified as noise never spawn L2/L3 tasks.
      if (info && this.semanticClassifier) {
        const verdict = this.semanticClassifier.classify(row, info)
        if (verdict) {
          if (verdict.classification === 'noise') {
            this.store.funnel.recordObserve({
              owner: this.owner, project, stream: row.stream, anchor: row.id,
              kind: 'card_noise', tier: 'L0', confidence: 'high', urgency: 'fyi',
              wouldNotify: false, sensitivity: 'normal', sensitivityBlocked: false, passthrough: false,
              summary: verdict.title ?? info.title ?? 'noise-card', quote: (verdict.quote ?? quote).slice(0, 120),
              reason: '语义判断判定为通知噪声卡片', dueAt: null, entityKey: null,
              model: 'rubric:card-triage', promptVersion: 'plan9-rubric-v1', occurredAt: row.occurredAt, recordedAt: atMs,
            })
            return
          }
          if (verdict.classification === 'terminal') {
            suppressedTerminal += 1
            // Blocker #4 fix: Resolve at most ONE canonical target (`matterId` takes precedence;
            // NEVER resolve `matterId` and then ALSO run a second broad `entityKey` close!).
            if (verdict.matterId) {
              const ledger = new UnifiedMatterLedger(this.store.rawDb, { nowMs: () => atMs })
              const matched = ledger.getMatter(this.owner, verdict.matterId)
              if (matched && matched.status !== 'resolved' && matched.status !== 'cancelled' && matched.status !== 'ignored') {
                ledger.resolveMatter({
                  owner: this.owner,
                  matterId: matched.matterId,
                  reason: 'source_resolved',
                  evidence: { sourceId: 'card-router', ref: row.id, excerpt: quote.slice(0, 200), observedAtMs: atMs },
                  nowMs: atMs,
                })
              }
            } else if (verdict.entityKey) {
              this.store.funnel.markCandidateDoneByEntity(this.owner, verdict.entityKey, atMs)
            }
            return
          }
          if (verdict.classification === 'actionable') {
            const template = verdict.template ?? templateHint ?? (info.title || 'rubric-card')
            if (this.store.funnel.isMuted(this.owner, { template })) {
              muted += 1
              return
            }
            const id = stableFallbackId('cand_rubric', [this.owner, row.stream, template, row.id])
            const tier: Exclude<FunnelTier, 'L0'> = verdict.urgency === 'high' ? 'L1' : 'L2'
            const cand = this.store.funnel.upsertCandidate({
              id, owner: this.owner, project, tier, sourceKind: 'recognized_card',
              stream: row.stream, anchor: row.id, entityKey: verdict.entityKey ?? null, sender: row.author, template,
              title: (verdict.title || info.title || template).slice(0, 80),
              quote: (verdict.quote || quote).slice(0, 240),
              reason: '语义判断识别为待处理卡片',
              confidence: 'high',
              urgency: verdict.urgency === 'high' ? 'immediate' : verdict.urgency === 'low' ? 'fyi' : 'today',
              dueAt: null, evidence: [{ kind: 'event', ref: row.id }],
              occurredAt: row.occurredAt, updatedAt: atMs,
            })
            candidates.push(cand)
            return
          }
        }
      }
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
            sourceKind: item.tier === 'L3' ? 'unknown_card' : 'recognized_card',
            stream: row.stream,
            anchor: item.anchor,
            entityKey: item.entityKey,
            sender: item.sender,
            template: item.template,
            title: item.title,
            quote: item.quote,
            reason: item.reason,
            confidence: item.tier === 'L3' ? 'low' : 'high',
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
      if (!info) return
      for (const handler of this.cardHandlers) {
        const termPrefixes = handler.isTerminalStream?.(row, info)
        if (termPrefixes && termPrefixes.length > 0) {
          suppressedTerminal += 1
          // Blocker #8 fix: Run ONE unified uniqueness check across ALL terminal prefixes in a single tx!
          this.store.openLoops.markCandidateDoneByStream(this.owner, row.stream, { templatePrefixes: termPrefixes }, atMs)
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
          // Blocker #8 fix: Run ONE unified uniqueness check across ALL terminal prefixes in a single tx!
          this.store.openLoops.markCandidateDoneByStream(this.owner, row.stream, { templatePrefixes: res.templatePrefixes }, atMs)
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
