import type { DatabaseSync } from 'node:sqlite'
import { DEFAULT_TIME_ZONE } from '../derive/chat-intake.ts'
import {
  tierToDisposition,
  type FunnelDisposition,
  type GradedFunnelView,
} from '../derive/funnel.ts'
import type { Obligation } from '../domain.ts'
import type { UnifiedPolicyGate, ScopeKey } from '../policy/gate.ts'
import type { Migration } from '../storage/migrations.ts'
import type { Store } from '../storage/store.ts'
import type { FunnelTier } from '../storage/super-agent.ts'
import {
  AttentionEngine,
  isDeepCodingApp,
  isStrictP0Whitelisted,
  type AttentionConfidence,
  type AttentionDecision,
  type AttentionIntentKind,
  type PresenceSnapshot,
} from './attention.ts'
import {
  DeferredAgency,
  DeferredAgencyCoordinator,
  isReadOnlyPreResearchTool,
  READ_ONLY_PRE_RESEARCH_TOOLS,
  stableCardId,
  type BoundedResearchResult,
  type BoundedResearchWorkerContext,
  type DeferredAgencyCard,
  type RunDeferredAgencyInput,
} from './deferred-agency.ts'
import { ensureRoutinesAndAttentionSchema } from './routines.ts'

export {
  DeferredAgency,
  DeferredAgencyCoordinator,
  isDeepCodingApp,
  isReadOnlyPreResearchTool,
  READ_ONLY_PRE_RESEARCH_TOOLS,
  type BoundedResearchResult,
  type BoundedResearchWorkerContext,
  type DeferredAgencyCard,
  type RunDeferredAgencyInput,
}

const PROACTIVITY_DESK_SQL = `
  CREATE TABLE IF NOT EXISTS triage_checkpoints (
    owner TEXT NOT NULL,
    stream TEXT NOT NULL,
    last_cursor TEXT NOT NULL,
    last_run_at INTEGER NOT NULL,
    model_used TEXT,
    PRIMARY KEY (owner, stream)
  );
  CREATE TABLE IF NOT EXISTS send_mode_promotion_events (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    contact_ref TEXT NOT NULL,
    category TEXT NOT NULL,
    modified INTEGER NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS send_mode_promotion_window
    ON send_mode_promotion_events(owner, contact_ref, category, at);
`

/**
 * Migration `028-proactivity-and-desk`:
 * Adds `triage_checkpoints` and `send_mode_promotion_events`, while reusing `proactive_cooldowns`
 * from `026-super-agent-core` (zero duplicate cooldown table).
 */
export const proactivityDeskMigration: Migration = {
  id: '028-proactivity-and-desk',
  dependsOn: ['026-super-agent-core', '027-outbound-v2'],
  sql: PROACTIVITY_DESK_SQL,
}

export function ensureProactivitySchema(db: DatabaseSync): void {
  db.exec(PROACTIVITY_DESK_SQL)
}

export interface TriageCheckpoint {
  owner: string
  stream: string
  lastCursor: string
  lastRunAt: number
  modelUsed: string | null
}

export function getTriageCheckpoint(db: DatabaseSync, owner: string, stream: string): TriageCheckpoint | null {
  ensureProactivitySchema(db)
  const row = db
    .prepare(`
      SELECT owner, stream, last_cursor, last_run_at, model_used
      FROM triage_checkpoints
      WHERE owner = ? AND stream = ?
    `)
    .get(owner, stream)
  if (!row) return null
  return {
    owner: String(row.owner),
    stream: String(row.stream),
    lastCursor: String(row.last_cursor),
    lastRunAt: Number(row.last_run_at),
    modelUsed: row.model_used == null ? null : String(row.model_used),
  }
}

export function upsertTriageCheckpoint(
  db: DatabaseSync,
  input: { owner: string; stream: string; lastCursor: string; lastRunAt: number; modelUsed?: string | null },
): TriageCheckpoint {
  ensureProactivitySchema(db)
  const modelUsed = input.modelUsed ?? null
  db.prepare(`
    INSERT INTO triage_checkpoints(owner, stream, last_cursor, last_run_at, model_used)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(owner, stream) DO UPDATE SET
      last_cursor = excluded.last_cursor,
      last_run_at = excluded.last_run_at,
      model_used = excluded.model_used
  `).run(input.owner, input.stream, input.lastCursor, input.lastRunAt, modelUsed)
  return {
    owner: input.owner,
    stream: input.stream,
    lastCursor: input.lastCursor,
    lastRunAt: input.lastRunAt,
    modelUsed,
  }
}

/**
 * Initiative 0..4 (aligned with UnifiedPolicyGate / send-mode):
 * - 0: silent / archive only
 * - 1: passive ledger / drawer only
 * - 2: notify + pre-draft (never auto-sends)
 * - 3: requires owner approval via OutboundGate WAL
 * - 4: Deferred Agency — read-only pre-research helper + pre-draft attached to <=1 active card per conversation (never auto-sends without gate approval)
 */
export const AUTONOMY_MAX_LEVEL = 4 as const
export type AutonomyLevel = 0 | 1 | 2 | 3 | 4
export type ProactiveTriggerKind = 'event' | 'sla_time' | 'sor_drift' | 'review_learnings' | 'routine'

export interface ProactivityPolicy {
  timeZone?: string
  /** e.g. '22:00-08:30' (supports overnight wrap). */
  quietHours?: string
  /** Default 10 minutes (600_000 ms) burst coalescing per groupKey. */
  burstCooldownMs?: number
  /** Whether P0 Oncall / critical security may break through quiet hours and deep-coding focus. Default true. */
  allowP0Breakthrough?: boolean
  /** Optional hook returning current foreground macOS app name (demotes non-P0 L1 to digest while deep coding). */
  frontApp?: string
  /** Optional live presence snapshot (StateProbe / OS presence). */
  presence?: Partial<PresenceSnapshot>
  /** Optional shared AttentionEngine instance. */
  attentionEngine?: AttentionEngine
  /** When true, enforces AttentionEngine 7-day calibration gate during trigger evaluation. */
  enforceCalibration?: boolean
  /** Optional UnifiedPolicyGate for aligned dial/send-mode checks. */
  policyGate?: UnifiedPolicyGate
  /** Optional scope chain for UnifiedPolicyGate dial resolution. */
  scopeChain?: readonly ScopeKey[]
}

export interface ProactiveCandidateInput {
  owner: string
  trigger: ProactiveTriggerKind
  tier?: FunnelTier
  disposition?: FunnelDisposition
  groupKey: string
  conversationKey?: string
  ref: string
  title: string
  category?: string
  template?: string
  sourceKind?: string
  severity?: string
  isP0?: boolean
  requestedLevel?: AutonomyLevel
  senderId?: string
  isBoss?: boolean
  isVip?: boolean
  isBot?: boolean
  vipWeight?: number
  intent?: AttentionIntentKind
  ddlHours?: number
  confidence?: AttentionConfidence
  preDraftText?: string
  directAutoSendWithoutGate?: boolean
  nowMs: number
}

export type ProactiveDecision =
  | {
      action: 'notify_now'
      level: 2
      burstCount: number
      mergedRefs: string[]
      reason: string
      preDraft?: string
      attention?: AttentionDecision
    }
  | {
      action: 'coalesced'
      level: 2
      burstCount: number
      mergedRefs: string[]
      reason: string
      coalescedDigestId?: string
      attention?: AttentionDecision
    }
  | {
      action: 'defer_to_digest'
      level: 1 | 2
      reason: string
      coalescedDigestId?: string
      attention?: AttentionDecision
    }
  | { action: 'drawer_only'; level: 1; reason: string }
  | { action: 'require_owner_approval'; level: 3; reason: string; preDraft?: string }
  | {
      action: 'deferred_agency'
      level: 4
      preResearchDispatched: boolean
      preDraftAttached: boolean
      cardId: string
      activeCardCount: number
      autoSent: false
      reason: string
      preDraft?: string
      attention?: AttentionDecision
    }
  | { action: 'silent'; level: 0; reason: string }
  | { action: 'blocked_auto_send'; level: 0; reason: string }

const DEFAULT_BURST_COOLDOWN_MS = 10 * 60_000

function zonedMinuteOfDay(nowMs: number, timeZone: string): number {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  const parts = new Map(fmt.formatToParts(new Date(nowMs)).map((p) => [p.type, p.value]))
  return Number(parts.get('hour') ?? 0) * 60 + Number(parts.get('minute') ?? 0)
}

export function isWithinQuietHours(nowMs: number, spec: string | undefined, timeZone = DEFAULT_TIME_ZONE): boolean {
  if (!spec) return false
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(spec.trim())
  if (!m?.[1] || !m[2] || !m[3] || !m[4]) return false
  const start = Number(m[1]) * 60 + Number(m[2])
  const end = Number(m[3]) * 60 + Number(m[4])
  if (start === end) return false
  const cur = zonedMinuteOfDay(nowMs, timeZone)
  return start < end ? cur >= start && cur < end : cur >= start || cur < end
}

function resolveAttentionEngine(
  db: DatabaseSync | undefined,
  policy: ProactivityPolicy,
): AttentionEngine | undefined {
  if (policy.attentionEngine) return policy.attentionEngine
  if (!db) return undefined
  ensureRoutinesAndAttentionSchema(db)
  return new AttentionEngine(db, {
    timeZone: policy.timeZone ?? DEFAULT_TIME_ZONE,
  })
}

/**
 * Evaluates whether a proactive trigger should notify, coalesce, defer to digest,
 * stay in drawer, require owner approval (Level 3), or execute Deferred Agency (Level 4:
 * read-only pre-research + pre-draft attached to <=1 active card per conversation, NEVER auto-sending without gate approval).
 */
export function evaluateProactiveTrigger(
  store: Store,
  input: ProactiveCandidateInput,
  policy: ProactivityPolicy = {},
): ProactiveDecision {
  const db = (store as unknown as { db?: DatabaseSync }).db
  if (db) {
    ensureProactivitySchema(db)
    ensureRoutinesAndAttentionSchema(db)
  }

  const disposition: FunnelDisposition = input.disposition ?? tierToDisposition(input.tier ?? 'L2')
  const requested: AutonomyLevel = input.requestedLevel ?? (disposition === 'interrupt' ? 2 : 1)

  // Hard invariant: direct unapproved auto-send bypassing UnifiedPolicyGate / OutboundGate is ALWAYS rejected.
  if (input.directAutoSendWithoutGate === true) {
    return {
      action: 'blocked_auto_send',
      level: 0,
      reason: '未经 UnifiedPolicyGate / OutboundGate 审批禁止直接自动外发',
    }
  }

  if (requested === 0) {
    return { action: 'silent', level: 0, reason: '主动性级别为 0（静默归档）' }
  }

  // Resolve effective policy dial when UnifiedPolicyGate is wired
  const gateDials = policy.policyGate?.resolveDials(input.owner, policy.scopeChain ?? [input.groupKey])

  if (requested === 3) {
    return {
      action: 'require_owner_approval',
      level: 3,
      reason: '外部写操作必须经 OutboundGate WAL 与 UnifiedPolicyGate 审批',
      ...(input.preDraftText ? { preDraft: input.preDraftText } : {}),
    }
  }

  const attention = resolveAttentionEngine(db, policy)
  const presenceOverride: Partial<PresenceSnapshot> | undefined =
    policy.presence || policy.frontApp
      ? {
          ...(policy.presence ?? {}),
          ...(policy.frontApp ? { frontApp: policy.frontApp } : {}),
        }
      : undefined

  const enforceCalibration = policy.enforceCalibration !== false
  const effectiveIntent: AttentionIntentKind =
    input.intent ?? (disposition === 'interrupt' ? 'decision' : disposition === 'ledger' ? 'question' : 'inform')
  const whitelistedP0 = isStrictP0Whitelisted({
    isP0: input.isP0,
    category: input.category,
    template: input.template,
    sourceKind: input.sourceKind,
    severity: input.severity,
  })

  const attentionDecision = attention?.evaluate(
    {
      owner: input.owner,
      senderId: input.senderId,
      category: input.category,
      template: input.template,
      sourceKind: input.sourceKind,
      severity: input.severity,
      isBoss: input.isBoss ?? disposition === 'interrupt',
      isVip: input.isVip,
      isBot: input.isBot,
      vipWeight: input.vipWeight,
      intent: effectiveIntent,
      isP0: whitelistedP0,
      ddlHours: input.ddlHours,
      confidence: input.confidence,
      scopeKey: input.groupKey,
      ref: input.ref,
      title: input.title,
      presence: presenceOverride,
      now: input.nowMs,
    },
    {
      recordLedger: false,
      enforceCalibration,
    },
  )

  if (requested >= 4) {
    // Level 4 Deferred Agency: NEVER auto-sends without OutboundGate approval.
    // Collapses onto <= 1 active card per conversation and prepares read-only research + pre-draft.
    const conversationKey = input.conversationKey ?? input.groupKey
    const cardId = stableCardId(input.owner, conversationKey)
    if (gateDials && gateDials.initiative.value === 0) {
      return { action: 'silent', level: 0, reason: 'UnifiedPolicyGate Initiative=0 禁止主动触达' }
    }
    return {
      action: 'deferred_agency',
      level: 4,
      preResearchDispatched: true,
      preDraftAttached: Boolean(input.preDraftText),
      cardId,
      activeCardCount: 1,
      autoSent: false,
      reason: 'Deferred Agency (Level 4)：已派发只读预研并收敛至单会话单卡（<=1），等待 Gate 审批后方可外发',
      ...(input.preDraftText ? { preDraft: input.preDraftText } : {}),
      ...(attentionDecision ? { attention: attentionDecision } : {}),
    }
  }

  if (input.trigger === 'review_learnings') {
    return { action: 'defer_to_digest', level: 2, reason: '候选学习规则每日汇总确认，绝不逐条弹窗' }
  }
  if (disposition === 'suppress') {
    return { action: 'silent', level: 0, reason: '静默项（已终态/静音/重复）' }
  }
  if (disposition === 'brief') {
    return { action: 'drawer_only', level: 1, reason: '低置信度/待核项永不弹窗，仅收入简报折叠区' }
  }
  if (disposition === 'ledger') {
    return { action: 'defer_to_digest', level: 2, reason: '今日台账仅在早/午/晚简报汇总，不即时打断' }
  }

  const tz = policy.timeZone ?? DEFAULT_TIME_ZONE
  const allowP0 = policy.allowP0Breakthrough !== false
  const p0Breakthrough = whitelistedP0 && allowP0

  const recordCoalesced = (reason: string): string | undefined =>
    attention?.recordCoalescedDigest(input.owner, {
      scopeKey: input.groupKey,
      channel: 'digest',
      score: attentionDecision?.score ?? null,
      title: input.title,
      ref: input.ref,
      reasons: [reason],
      nowMs: input.nowMs,
    })

  if (!p0Breakthrough && isWithinQuietHours(input.nowMs, policy.quietHours, tz)) {
    const reason = `静默时段（${policy.quietHours}），非 P0 项延迟到下次简报`
    const coalescedDigestId = recordCoalesced(reason)
    return {
      action: 'defer_to_digest',
      level: 2,
      reason,
      ...(coalescedDigestId ? { coalescedDigestId } : {}),
      ...(attentionDecision ? { attention: attentionDecision } : {}),
    }
  }

  const effectiveFrontApp = presenceOverride?.frontApp ?? attention?.getLatestPresenceSnapshot(input.owner)?.frontApp
  if (!p0Breakthrough && isDeepCodingApp(effectiveFrontApp)) {
    const reason = `深度编码专注中（${effectiveFrontApp}），非 P0 项降级为简报`
    const coalescedDigestId = recordCoalesced(reason)
    return {
      action: 'defer_to_digest',
      level: 2,
      reason,
      ...(coalescedDigestId ? { coalescedDigestId } : {}),
      ...(attentionDecision ? { attention: attentionDecision } : {}),
    }
  }

  if (
    !p0Breakthrough &&
    attentionDecision &&
    (attentionDecision.suppressedBy.includes('meeting') ||
      attentionDecision.suppressedBy.includes('mic_active') ||
      attentionDecision.suppressedBy.includes('calibration_gate') ||
      attentionDecision.suppressedBy.includes('daily_quota'))
  ) {
    const reason = attentionDecision.reasons[attentionDecision.reasons.length - 1] ?? '注意力策略暂缓至摘要'
    const coalescedDigestId = recordCoalesced(reason)
    return {
      action: 'defer_to_digest',
      level: 2,
      reason,
      ...(coalescedDigestId ? { coalescedDigestId } : {}),
      attention: attentionDecision,
    }
  }

  const windowMs = Math.max(1_000, Math.floor(policy.burstCooldownMs ?? DEFAULT_BURST_COOLDOWN_MS))
  const cd = store.superAgent.checkAndRecordCooldown(input.owner, input.groupKey, input.ref, input.nowMs, windowMs)
  if (!cd.emit) {
    const reason = `同主题 ${Math.round(windowMs / 60_000)} 分钟冷却期内已合并第 ${cd.burstCount} 条提醒`
    const coalescedDigestId = recordCoalesced(reason)
    return {
      action: 'coalesced',
      level: 2,
      burstCount: cd.burstCount,
      mergedRefs: cd.mergedRefs,
      reason,
      ...(coalescedDigestId ? { coalescedDigestId } : {}),
      ...(attentionDecision ? { attention: attentionDecision } : {}),
    }
  }

  attention?.recordInterrupt(input.owner, {
    scopeKey: input.groupKey,
    delivery: attentionDecision?.delivery ?? 'remote',
    score: attentionDecision?.score ?? (p0Breakthrough ? 18 : 9),
    isP0: p0Breakthrough,
    ref: input.ref,
    title: input.title,
    nowMs: input.nowMs,
  })

  return {
    action: 'notify_now',
    level: 2,
    burstCount: cd.burstCount,
    mergedRefs: cd.mergedRefs,
    reason: p0Breakthrough ? 'P0 紧急告警穿透提醒' : '高置信度紧急事项立即提醒',
    ...(input.preDraftText ? { preDraft: input.preDraftText } : {}),
    ...(attentionDecision ? { attention: attentionDecision } : {}),
  }
}

export type DigestSlot = 'morning' | 'noon' | 'evening'

function scrubLegacyTierTokens(text: string): string {
  return text
    .replace(/（默认归入\s*L[0-3]\s*待核）/gu, '（简报待核）')
    .replace(/\b[LT][0-3]\b/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export interface GradedDigest {
  owner: string
  slot: DigestSlot
  generatedAt: string
  timeZone: string
  counts: {
    interrupt: number
    ledger: number
    brief: number
    suppress: number
    done_today: number
    snoozed: number
    total_open: number
    sensitivity_blocked: number
    owe_other: number
    owed_by_other: number
    pending_learnings: number
    open_gaps: number
    dead_letter_batches: number
  }
  sections: {
    interrupt: Array<{
      id: string
      title: string
      project: string
      category: string
      disposition: 'interrupt'
      dueAt: string | null
      reason: string
    }>
    ledger: {
      pending_me: Array<{
        id: string
        title: string
        project: string
        category: string
        disposition: 'ledger'
        dueAt: string | null
      }>
      waiting_other: Array<{
        id: string
        title: string
        project: string
        category: string
        disposition: 'ledger'
        dueAt: string | null
      }>
    }
    brief: Array<{ id: string; title: string; category: string; disposition: 'brief'; reason: string }>
    pending_learnings: Array<{
      id: string
      section: string
      key: string
      proposedValue: string
      reason: string
    }>
  }
  text: string
}

export function inferDigestSlot(nowMs: number, timeZone = DEFAULT_TIME_ZONE): DigestSlot {
  const minute = zonedMinuteOfDay(nowMs, timeZone)
  if (minute < 11 * 60 + 30) return 'morning'
  if (minute < 16 * 60 + 30) return 'noon'
  return 'evening'
}

export function buildGradedDigest<T extends Obligation & { project?: string }>(
  store: Store,
  owner: string,
  now: Date,
  funnel: GradedFunnelView<T>,
  opts: { slot?: DigestSlot; timeZone?: string } = {},
): GradedDigest {
  const timeZone = opts.timeZone ?? DEFAULT_TIME_ZONE
  const slot = opts.slot ?? inferDigestSlot(now.getTime(), timeZone)
  const slotLabel = slot === 'morning' ? '早报' : slot === 'noon' ? '午报' : '晚报'

  const interrupt = funnel.dispositions.interrupt.map((i) => ({
    id: i.id,
    title: scrubLegacyTierTokens(i.title),
    project: i.project,
    category: i.category,
    disposition: 'interrupt' as const,
    dueAt: i.dueAt ?? null,
    reason: scrubLegacyTierTokens(i.reason ?? ''),
  }))
  const pendingMe: GradedDigest['sections']['ledger']['pending_me'] = []
  const waitingOther: GradedDigest['sections']['ledger']['waiting_other'] = []
  for (const i of funnel.dispositions.ledger) {
    const dir = i.item?.direction
    const row = {
      id: i.id,
      title: scrubLegacyTierTokens(i.title),
      project: i.project,
      category: i.category,
      disposition: 'ledger' as const,
      dueAt: i.dueAt ?? null,
    }
    if (dir === 'owed_by_other' || dir === 'waiting') waitingOther.push(row)
    else pendingMe.push(row)
  }
  const brief = funnel.dispositions.brief.slice(0, 5).map((i) => ({
    id: i.id,
    title: scrubLegacyTierTokens(i.title),
    category: i.category,
    disposition: 'brief' as const,
    reason: scrubLegacyTierTokens(i.reason ?? ''),
  }))
  const learnings = store.superAgent.listLearnings(owner, 'pending')
  const openGaps = store.allGaps().length
  const deadLetters = store.superAgent.listDeadLetters().length

  const lines: string[] = [
    `【工作大脑${slotLabel}】待你处理 ${interrupt.length + pendingMe.length} · 等对方 ${waitingOther.length} · 简报 ${funnel.dispositions.brief.length} · 已替你挡下 ${funnel.counts.suppress} 条`,
  ]
  if (interrupt.length) {
    lines.push('立即处理：')
    for (const i of interrupt.slice(0, 8)) {
      lines.push(`- [${i.project}] ${i.title}${i.dueAt ? `（截止 ${i.dueAt}）` : ''}`)
    }
  }
  if (pendingMe.length) {
    lines.push('待你处理：')
    for (const i of pendingMe.slice(0, 10)) lines.push(`- [${i.project}] ${i.title}`)
  }
  if (waitingOther.length) {
    lines.push('等对方：')
    for (const i of waitingOther.slice(0, 10)) lines.push(`- [${i.project}] ${i.title}`)
  }
  if (funnel.dispositions.brief.length) {
    lines.push(`简报（已折叠 ${funnel.dispositions.brief.length} 条，可一键升格或静音）`)
  }
  if (learnings.length) {
    lines.push(`待你确认的新记忆/偏好提议：${learnings.length} 条`)
  }
  if (funnel.counts.sensitivity_blocked > 0) {
    lines.push(`隐私路由拦截：${funnel.counts.sensitivity_blocked} 条高敏/未知敏感度消息未发给外部模型`)
  }
  if (openGaps > 0) {
    lines.push(`提示：当前有 ${openGaps} 个未闭合的历史消息缺口`)
  }
  if (deadLetters > 0) {
    lines.push(`告警：有 ${deadLetters} 个分类失败批次已进入死信队列`)
  }

  return {
    owner,
    slot,
    generatedAt: now.toISOString(),
    timeZone,
    counts: {
      interrupt: funnel.counts.interrupt,
      ledger: funnel.counts.ledger,
      brief: funnel.counts.brief,
      suppress: funnel.counts.suppress,
      done_today: funnel.counts.done_today,
      snoozed: funnel.counts.snoozed,
      total_open: funnel.counts.total_open,
      sensitivity_blocked: funnel.counts.sensitivity_blocked,
      owe_other: pendingMe.length,
      owed_by_other: waitingOther.length,
      pending_learnings: learnings.length,
      open_gaps: openGaps,
      dead_letter_batches: deadLetters,
    },
    sections: {
      interrupt,
      ledger: {
        pending_me: pendingMe,
        waiting_other: waitingOther,
      },
      brief,
      pending_learnings: learnings.slice(0, 10).map((l) => ({
        id: l.id,
        section: l.section,
        key: l.key,
        proposedValue: scrubLegacyTierTokens(l.proposedValue),
        reason: scrubLegacyTierTokens(l.reason),
      })),
    },
    text: lines.join('\n'),
  }
}
