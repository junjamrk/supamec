import type { PeopleDirectory } from '../pack-ports.ts'
import type { WorkflowStateKind } from '../perception/types.ts'
import type { UrgentLoop } from '../perception/urgent-loops.ts'
import { immutableSet } from '../sdk/collections.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { upsertPresenceCurrent } from '../storage/retention.ts'
import { ensureAttentionFeedbackSchema } from '../storage/migrations/index.ts'
import { ensureRoutinesAndAttentionSchema } from './routines.ts'
import {
  computeBayesianNetUtility,
  computeDynamicDailyBudget,
  deadlineNear,
  DEFAULT_CALIBRATION_DAYS,
  DEFAULT_CALIBRATION_MIN_POSITIVE_RATE,
  DEFAULT_CALIBRATION_MIN_SAMPLES,
  DEFAULT_HEARTBEAT_STALE_SECONDS,
  DEFAULT_INTERRUPT_QUOTA_PER_WORKDAY,
  DEFAULT_MAC_IDLE_SECONDS,
  DEFAULT_MEETING_MUTE_GRACE_MS,
  demoteChannel,
  evaluateWaitUntilBriefingCost,
  formatAttentionDay,
  hoursUntilNextBriefing,
  isDeepCodingApp,
  isStrictP0Whitelisted,
  normalizeConfidence,
  normalizePresenceSnapshot,
  parseWorkdayWindow,
  scoreToChannel,
  zonedClockInfo,
  type AttentionChannel,
  type AttentionConfidence,
  type AttentionFeedbackPosterior,
  type AttentionIntentKind,
  type PresenceSnapshot,
  type PresenceSnapshotInput,
  type WaitUntilBriefingAssessment,
} from './attention-math.ts'
import { hostTimeZone } from '../clock.ts'

export {
  DEFAULT_CALIBRATION_DAYS,
  DEFAULT_CALIBRATION_MIN_POSITIVE_RATE,
  DEFAULT_CALIBRATION_MIN_SAMPLES,
  DEFAULT_HEARTBEAT_STALE_SECONDS,
  DEFAULT_INTERRUPT_QUOTA_PER_WORKDAY,
  DEFAULT_MAC_IDLE_SECONDS,
  DEFAULT_MEETING_MUTE_GRACE_MS,
  formatAttentionDay,
  isDeepCodingApp,
  isStrictP0Whitelisted,
  normalizePresenceSnapshot,
}
export type {
  AttentionChannel,
  AttentionConfidence,
  AttentionFeedbackPosterior,
  AttentionIntentKind,
  PresenceSnapshot,
  PresenceSnapshotInput,
}

export interface AttentionEngineConfig {
  people?: Pick<PeopleDirectory, 'getVipWeight'>
  suppressPerceptionInterrupt?: (owner: string, scope: string, ref: string, isP0: boolean, now: number, near: boolean) => string | undefined
  urgentCategories?: () => readonly string[]
  /**
   * The owner's initiative dial (0–4) for a scope: the notification axis of the policy engine, next to
   * the autonomy levels that govern actions. 0 lets only P0 through; 1 drops everything else one step.
   */
  initiativeFor?: (owner: string, scopeKey: string | undefined) => number
  timeZone?: string
  workdayWindow?: string
  p0OnlyOutsideActiveHours?: boolean
  interruptPerWorkday?: number
  calibrateDays?: number
  calibrateMinSamples?: number
  calibrateMinPositiveRate?: number
  macIdleSeconds?: number
  macHeartbeatStaleSeconds?: number
  meetingMuteGraceMs?: number
  bossIds?: readonly string[]
  vipIds?: readonly string[]
  nowMs?: () => number
}

export interface AlertEvidence {
  kind: 'deadline' | 'waiting'
  source: 'chat' | 'loop' | 'message'
  sender?: string
  account?: string
  active?: boolean
  stream?: string
  room?: string
  event?: string
  due?: number
}

export interface AttentionInput {
  owner: string
  accountId?: string
  senderId?: string
  category?: string
  template?: string
  sourceKind?: string
  severity?: string
  appContext?: string
  isBoss?: boolean
  isVip?: boolean
  isBot?: boolean
  vipWeight?: number
  intent: AttentionIntentKind
  isP0?: boolean
  ddlHours?: number
  /** E3: Hours remaining until the next scheduled briefing (used for "is waiting worse?"). */
  timeToNextBriefingHours?: number
  /** E3: Number of downstream matters/cards blocked on this item. */
  blocksDownstreamCount?: number
  /** E3: Optional owner alert frequency dial (`less` | `default` | `more`). */
  alertFrequency?: 'less' | 'more' | 'default'
  confidence?: AttentionConfidence
  scopeKey?: string
  ref?: string
  title?: string
  demoteSteps?: number
  presence?: Partial<PresenceSnapshot>
  cooldownSuppressed?: boolean
  now?: number
}

export interface AttentionDecision {
  vipWeight: number
  intentWeight: 0 | 1 | 2 | 3
  urgency: 1 | 2 | 3
  confidence: number
  score: number
  posteriorMean: number
  expectedValue: number
  interruptionCost: number
  netUtility: number
  /** E3: "Is waiting until the next briefing worse?" assessment & dynamic daily budget. */
  waitCostScore: number
  waitingUntilBriefingIsWorse: boolean
  dynamicDailyBudget: number
  rawChannel: AttentionChannel
  channel: AttentionChannel
  wouldInterrupt: boolean
  calibrationPending: boolean
  quotaExceeded: boolean
  suppressedBy: string[]
  coalescedDigestId?: string
  delivery: 'mac' | 'remote'
  reasons: string[]
}

export interface CalibrationStatus {
  unlocked: boolean
  elapsedDays: number
  calibrateDays: number
  totalSamples: number
  minSamples: number
  positiveSamples: number
  positiveRate: number
  bayesianPositiveRate: number
}

export interface CoalescedDigestEntry {
  entryId: string
  scopeKey: string
  channel: AttentionChannel
  score: number | null
  title: string
  ref: string | null
  reasons: string[]
  createdAt: number
}

export interface CoalescedDigestSummary {
  day: string
  totalCount: number
  byScope: Array<{ scopeKey: string; count: number; latestTitle: string; latestAt: number; refs: string[]; reasons: string[] }>
  entries: CoalescedDigestEntry[]
}

export class AttentionEngine {
  private readonly people?: AttentionEngineConfig['people']
  private readonly suppressPerceptionInterrupt?: AttentionEngineConfig['suppressPerceptionInterrupt']
  private readonly urgentCategories?: () => readonly string[]
  private readonly initiativeFor?: AttentionEngineConfig['initiativeFor']
  private readonly db: DatabaseSync
  private readonly config: Required<
    Pick<
      AttentionEngineConfig,
      | 'timeZone'
      | 'workdayWindow'
      | 'p0OnlyOutsideActiveHours'
      | 'interruptPerWorkday'
      | 'calibrateDays'
      | 'calibrateMinSamples'
      | 'calibrateMinPositiveRate'
      | 'macIdleSeconds'
      | 'macHeartbeatStaleSeconds'
      | 'meetingMuteGraceMs'
    >
  >
  private readonly bossIds: Set<string>
  private readonly vipIds: Set<string>
  private readonly nowMs: () => number
  private readonly presenceCache = new Map<string, PresenceSnapshot>()
  private readonly lastActiveMeetingAtByOwner = new Map<string, number>()

  constructor(db: DatabaseSync, config: AttentionEngineConfig = {}) {
    this.people = config.people
    this.urgentCategories = config.urgentCategories
    this.initiativeFor = config.initiativeFor
    this.db = db
    this.suppressPerceptionInterrupt = config.suppressPerceptionInterrupt
    this.nowMs = config.nowMs ?? (() => Date.now())
    this.config = {
      timeZone: config.timeZone ?? hostTimeZone(),
      workdayWindow: config.workdayWindow ?? '09:00-21:00',
      p0OnlyOutsideActiveHours: config.p0OnlyOutsideActiveHours ?? false,
      interruptPerWorkday: config.interruptPerWorkday ?? DEFAULT_INTERRUPT_QUOTA_PER_WORKDAY,
      calibrateDays: config.calibrateDays ?? DEFAULT_CALIBRATION_DAYS,
      calibrateMinSamples: config.calibrateMinSamples ?? DEFAULT_CALIBRATION_MIN_SAMPLES,
      calibrateMinPositiveRate: config.calibrateMinPositiveRate ?? DEFAULT_CALIBRATION_MIN_POSITIVE_RATE,
      macIdleSeconds: config.macIdleSeconds ?? DEFAULT_MAC_IDLE_SECONDS,
      macHeartbeatStaleSeconds: config.macHeartbeatStaleSeconds ?? DEFAULT_HEARTBEAT_STALE_SECONDS,
      meetingMuteGraceMs: Math.max(0, config.meetingMuteGraceMs ?? DEFAULT_MEETING_MUTE_GRACE_MS),
    }
    this.bossIds = new Set(config.bossIds ?? [])
    this.vipIds = new Set(config.vipIds ?? [])
    ensureRoutinesAndAttentionSchema(this.db)
  }

  private hasTable(name: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
  }

  lookupVipWeight(
    owner: string,
    input: Pick<AttentionInput, 'senderId' | 'accountId' | 'isBoss' | 'isVip' | 'isBot' | 'vipWeight'>,
  ): number {
    if (input.isBot) return 0
    if (typeof input.vipWeight === 'number' && Number.isFinite(input.vipWeight) && input.vipWeight >= 0) return input.vipWeight
    if (input.senderId && this.people) {
      const weight = this.people.getVipWeight(owner, input.senderId, input.accountId)
      if (Number.isFinite(weight) && weight !== 1) return weight
    }
    if (input.isBoss || (input.senderId !== undefined && this.bossIds.has(input.senderId))) return 3
    if (input.isVip || (input.senderId !== undefined && this.vipIds.has(input.senderId))) return 2
    return 1
  }

  computeIntentWeight(intent: AttentionIntentKind): 0 | 1 | 2 | 3 {
    switch (intent) {
      case 'chatter': return 0
      case 'inform': return 1
      case 'question': return 2
      case 'decision': return 3
    }
  }

  computeUrgency(input: Pick<AttentionInput, 'isP0' | 'ddlHours' | 'severity'>): 1 | 2 | 3 {
    if (!input.isP0 && (deadlineNear(input.ddlHours) || input.severity === 'urgent')) return 3
    if (input.isP0 || (input.ddlHours !== undefined && input.ddlHours < 4)) return 2
    return 1
  }

  scoreToChannel(score: number): AttentionChannel {
    return scoreToChannel(score)
  }

  isWithinActiveHours(tsMs: number = this.nowMs()): boolean {
    const { dayOfWeek, minuteOfDay } = zonedClockInfo(tsMs, this.config.timeZone)
    if (dayOfWeek === 0 || dayOfWeek === 6) return false
    const { startMin, endMin } = parseWorkdayWindow(this.config.workdayWindow)
    return minuteOfDay >= startMin && minuteOfDay < endMin
  }

  private ensureAttentionFeedbackTable(): void {
    if (!this.hasTable('attention_feedback')) ensureAttentionFeedbackSchema(this.db)
  }

  recordCalibrationSample(
    owner: string,
    positive: boolean,
    opts: { scopeKey?: string; ref?: string; note?: string; category?: string; senderId?: string; appContext?: string; action?: string; nowMs?: number } = {},
  ): string {
    ensureRoutinesAndAttentionSchema(this.db)
    this.ensureAttentionFeedbackTable()
    const now = opts.nowMs ?? this.nowMs()
    const day = formatAttentionDay(now, this.config.timeZone)
    const entryId = `cal_${randomUUID()}`
    this.db.prepare(`
      INSERT INTO attention_ledger (entry_id, owner, day, kind, scope_key, channel, delivery, score, payload_json, created_at)
      VALUES (?, ?, ?, 'calibration_sample', ?, NULL, NULL, NULL, ?, ?)
    `).run(entryId, owner, day, opts.scopeKey ?? null, JSON.stringify({ positive, ...(opts.ref ? { ref: opts.ref } : {}), ...(opts.note ? { note: opts.note } : {}) }), now)
    this.db.prepare(`
      INSERT OR REPLACE INTO attention_feedback (feedback_id, owner, category, sender_id, app_context, action, positive, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(entryId, owner, opts.category?.trim() || 'general', opts.senderId ?? null, opts.appContext ?? null, opts.action?.trim() || (positive ? 'useful' : 'dismiss'), positive ? 1 : 0, now)
    return entryId
  }

  getFeedbackPosterior(
    owner: string,
    opts: { category?: string; senderId?: string; appContext?: string; priorAlpha?: number; priorBeta?: number; cutoffMs?: number; nowMs?: number } = {},
  ): AttentionFeedbackPosterior {
    this.ensureAttentionFeedbackTable()
    const now = opts.nowMs ?? this.nowMs()
    const cutoff = opts.cutoffMs ?? (this.config.calibrateDays > 0 ? now - this.config.calibrateDays * 86_400_000 : 0)
    const priorAlpha = opts.priorAlpha ?? 2
    const priorBeta = opts.priorBeta ?? 2
    const row = this.db.prepare(`
      SELECT COUNT(*) AS total, COALESCE(SUM(positive), 0) AS positive
      FROM attention_feedback
      WHERE owner = ? AND (? IS NULL OR category = ?) AND (? IS NULL OR sender_id = ?) AND (? IS NULL OR app_context = ?)
        AND created_at >= ? AND created_at <= ?
    `).get(owner, opts.category ?? null, opts.category ?? null, opts.senderId ?? null, opts.senderId ?? null, opts.appContext ?? null, opts.appContext ?? null, cutoff, now) as { total?: number; positive?: number } | undefined
    const total = Number(row?.total ?? 0)
    const positive = Number(row?.positive ?? 0)
    const alpha = priorAlpha + positive
    const beta = priorBeta + Math.max(0, total - positive)
    return { total, positive, alpha, beta, posteriorMean: Number((alpha / (alpha + beta)).toFixed(4)) }
  }

  getCalibrationStatus(owner: string, nowMs: number = this.nowMs()): CalibrationStatus {
    ensureRoutinesAndAttentionSchema(this.db)
    this.ensureAttentionFeedbackTable()
    const cutoff = this.config.calibrateDays > 0 ? nowMs - this.config.calibrateDays * 86_400_000 : 0
    const fbRow = this.db.prepare(`
      SELECT COUNT(*) AS total, SUM(CASE WHEN positive = 1 THEN 1 ELSE 0 END) AS positive, MIN(created_at) AS started_at
      FROM attention_feedback WHERE owner = ? AND created_at >= ? AND created_at <= ?
    `).get(owner, cutoff, nowMs) as { total?: number; positive?: number | null; started_at?: number | null } | undefined
    const ledgerRow = this.db.prepare(`
      SELECT COUNT(*) AS total, SUM(CASE WHEN json_extract(payload_json, '$.positive') = 1 THEN 1 ELSE 0 END) AS positive, MIN(created_at) AS started_at
      FROM attention_ledger
      WHERE owner = ? AND kind = 'calibration_sample' AND created_at >= ? AND created_at <= ?
        AND entry_id NOT IN (SELECT feedback_id FROM attention_feedback WHERE owner = ?)
    `).get(owner, cutoff, nowMs, owner) as { total?: number; positive?: number | null; started_at?: number | null } | undefined
    const totalSamples = Number(fbRow?.total ?? 0) + Number(ledgerRow?.total ?? 0)
    const positiveSamples = Number(fbRow?.positive ?? 0) + Number(ledgerRow?.positive ?? 0)
    const positiveRate = totalSamples > 0 ? positiveSamples / totalSamples : 0
    const bayesianPositiveRate = Number(((positiveSamples + 2) / (totalSamples + 4)).toFixed(4))
    const startedCandidates = [fbRow?.started_at, ledgerRow?.started_at].filter((v): v is number => v != null).map(Number)
    const elapsedDays = Math.max(0, (nowMs - (startedCandidates.length > 0 ? Math.min(...startedCandidates) : nowMs)) / 86_400_000)
    return { unlocked: true, elapsedDays: Number(elapsedDays.toFixed(2)), calibrateDays: this.config.calibrateDays, totalSamples, minSamples: this.config.calibrateMinSamples, positiveSamples, positiveRate, bayesianPositiveRate }
  }

  recordPresenceSnapshot(owner: string, rawSnapshot: PresenceSnapshotInput, nowMs: number = this.nowMs()): PresenceSnapshot {
    ensureRoutinesAndAttentionSchema(this.db)
    const prev = this.getLatestPresenceSnapshot(owner)
    let snapshot = normalizePresenceSnapshot(owner, rawSnapshot, nowMs)
    if (snapshot.locked) {
      this.lastActiveMeetingAtByOwner.delete(owner)
    } else if (snapshot.inMeeting) {
      this.lastActiveMeetingAtByOwner.set(owner, snapshot.updatedAt)
    } else if (snapshot.source !== 'manual' && this.config.meetingMuteGraceMs > 0) {
      const lastMeetingAt = this.lastActiveMeetingAtByOwner.get(owner)
      if (
        lastMeetingAt !== undefined
        && snapshot.updatedAt >= lastMeetingAt
        && snapshot.updatedAt - lastMeetingAt <= this.config.meetingMuteGraceMs
      ) {
        snapshot = { ...snapshot, inMeeting: true }
      } else if (lastMeetingAt !== undefined && snapshot.updatedAt - lastMeetingAt > this.config.meetingMuteGraceMs) {
        this.lastActiveMeetingAtByOwner.delete(owner)
      }
    } else if (snapshot.source === 'manual' && !snapshot.inMeeting) {
      this.lastActiveMeetingAtByOwner.delete(owner)
    }
    this.presenceCache.set(owner, snapshot)
    upsertPresenceCurrent(this.db, { ...snapshot })
    const transitioned = !prev || prev.frontApp !== snapshot.frontApp || prev.focus !== snapshot.focus || prev.inMeeting !== snapshot.inMeeting || prev.micActive !== snapshot.micActive || prev.charging !== snapshot.charging || prev.locked !== snapshot.locked || prev.canNotify !== snapshot.canNotify || (prev.idleSeconds >= this.config.macIdleSeconds) !== (snapshot.idleSeconds >= this.config.macIdleSeconds)
    if (transitioned) {
      const day = formatAttentionDay(snapshot.updatedAt, this.config.timeZone)
      this.db.prepare(`
        INSERT INTO attention_ledger (entry_id, owner, day, kind, scope_key, channel, delivery, score, payload_json, created_at)
        VALUES (?, ?, ?, 'presence_snapshot', ?, NULL, NULL, NULL, ?, ?)
      `).run(`pres_${randomUUID()}`, owner, day, snapshot.source, JSON.stringify(snapshot), snapshot.updatedAt)
    }
    return snapshot
  }

  getLatestPresenceSnapshot(owner: string): PresenceSnapshot | null {
    const cached = this.presenceCache.get(owner)
    if (cached) return cached
    if (this.hasTable('presence_current')) {
      const curr = this.db.prepare('SELECT * FROM presence_current WHERE owner = ? LIMIT 1').get(owner) as Record<string, unknown> | undefined
      if (curr) {
        const snap = normalizePresenceSnapshot(owner, {
          frontApp: String(curr.front_app ?? ''), focus: String(curr.focus ?? ''),
          inMeeting: Number(curr.in_meeting ?? 0) === 1, micActive: Number(curr.mic_active ?? 0) === 1,
          charging: curr.charging == null ? null : Number(curr.charging) === 1, locked: Number(curr.locked ?? 0) === 1,
          idleSeconds: Number(curr.idle_seconds ?? 0), canNotify: Number(curr.can_notify ?? 1) === 1,
          source: String(curr.source ?? 'state_probe') as PresenceSnapshot['source'], updatedAt: Number(curr.updated_at ?? 0),
        }, Number(curr.updated_at ?? 0))
        this.presenceCache.set(owner, snap)
        return snap
      }
    }
    if (!this.hasTable('attention_ledger')) return null
    const row = this.db.prepare("SELECT payload_json FROM attention_ledger WHERE owner = ? AND kind = 'presence_snapshot' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(owner) as { payload_json?: string } | undefined
    if (!row?.payload_json) return null
    try {
      const parsed = normalizePresenceSnapshot(owner, JSON.parse(row.payload_json) as PresenceSnapshotInput, 0)
      this.presenceCache.set(owner, parsed)
      return parsed
    } catch { return null }
  }

  selectDeliveryTarget(owner: string, explicitPresence?: Partial<PresenceSnapshot>, nowMs: number = this.nowMs()): 'mac' | 'remote' {
    const base = this.getLatestPresenceSnapshot(owner)
    const state: PresenceSnapshot | null = explicitPresence ? normalizePresenceSnapshot(owner, { ...(base ?? {}), ...explicitPresence }, nowMs) : base
    if (!state || state.updatedAt <= 0) return 'remote'
    const staleThresholdMs = this.config.macHeartbeatStaleSeconds * 1000
    const ageMs = nowMs - state.updatedAt
    if (ageMs < 0 || ageMs > staleThresholdMs || state.canNotify !== true || !Number.isFinite(state.canNotifyAt) || state.canNotifyAt <= 0) return 'remote'
    const capAgeMs = nowMs - state.canNotifyAt
    if (capAgeMs < 0 || capAgeMs > staleThresholdMs) return 'remote'
    return !state.locked && !state.inMeeting && !state.micActive && state.idleSeconds < this.config.macIdleSeconds ? 'mac' : 'remote'
  }

  getDailyInterruptCount(owner: string, day = formatAttentionDay(this.nowMs(), this.config.timeZone)): number {
    ensureRoutinesAndAttentionSchema(this.db)
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM attention_ledger WHERE owner = ? AND day = ? AND kind = 'interrupt' AND coalesce(json_extract(payload_json, '$.isP0'), 0) != 1").get(owner, day) as { count?: number } | undefined
    return Number(row?.count ?? 0)
  }

  recordInterrupt(owner: string, opts: { alert?: AlertEvidence; scopeKey?: string; delivery: 'mac' | 'remote'; score: number; isP0?: boolean; ref?: string; title?: string; nowMs?: number }): string {
    ensureRoutinesAndAttentionSchema(this.db)
    const now = opts.nowMs ?? this.nowMs()
    const entryId = `int_${randomUUID()}`
    this.db.prepare(`
      INSERT INTO attention_ledger (entry_id, owner, day, kind, scope_key, channel, delivery, score, payload_json, created_at)
      VALUES (?, ?, ?, 'interrupt', ?, 'interrupt', ?, ?, ?, ?)
    `).run(entryId, owner, formatAttentionDay(now, this.config.timeZone), opts.scopeKey ?? null, opts.delivery, opts.score, JSON.stringify({ alert:opts.alert, isP0: Boolean(opts.isP0), ...(opts.ref ? { ref: opts.ref } : {}), ...(opts.title ? { title: opts.title } : {}) }), now)
    return entryId
  }

  recordCoalescedDigest(owner: string, opts: { due?: number; scopeKey: string; channel: AttentionChannel; score?: number | null; title: string; ref?: string | null; reasons: readonly string[]; nowMs?: number }): string {
    ensureRoutinesAndAttentionSchema(this.db)
    const now = opts.nowMs ?? this.nowMs()
    if (opts.due != null && opts.ref) {
      const previous = this.db.prepare(`SELECT entry_id FROM attention_ledger WHERE owner=? AND kind='coalesced_digest'
        AND scope_key=? AND payload_json->>'ref'=? AND payload_json->>'due'=? LIMIT 1`).get(owner, opts.scopeKey, opts.ref, opts.due)
      if (previous) return String(previous.entry_id)
    }
    const entryId = `cdg_${randomUUID()}`
    this.db.prepare(`
      INSERT INTO attention_ledger (entry_id, owner, day, kind, scope_key, channel, delivery, score, payload_json, created_at)
      VALUES (?, ?, ?, 'coalesced_digest', ?, ?, NULL, ?, ?, ?)
    `).run(entryId, owner, formatAttentionDay(now, this.config.timeZone), opts.scopeKey, opts.channel, opts.score ?? null, JSON.stringify({ title: opts.title, ref: opts.ref ?? null, due: opts.due, reasons: [...opts.reasons] }), now)
    return entryId
  }

  getCoalescedDigestSummary(owner: string, day: string = formatAttentionDay(this.nowMs(), this.config.timeZone)): CoalescedDigestSummary {
    ensureRoutinesAndAttentionSchema(this.db)
    const rows = this.db.prepare("SELECT entry_id, scope_key, channel, score, payload_json, created_at FROM attention_ledger WHERE owner = ? AND day = ? AND kind = 'coalesced_digest' ORDER BY created_at DESC, rowid DESC").all(owner, day)
    const entries: CoalescedDigestEntry[] = []
    const grouped = new Map<string, { scopeKey: string; count: number; latestTitle: string; latestAt: number; refs: string[]; reasons: Set<string> }>()
    for (const r of rows) {
      let payload: { title?: string; ref?: string | null; reasons?: string[] } = {}
      try { payload = JSON.parse(String(r.payload_json)) as typeof payload } catch {}
      const scopeKey = r.scope_key == null ? 'general' : String(r.scope_key)
      const entry: CoalescedDigestEntry = { entryId: String(r.entry_id), scopeKey, channel: (r.channel ? String(r.channel) : 'digest') as AttentionChannel, score: r.score == null ? null : Number(r.score), title: payload.title ?? scopeKey, ref: payload.ref ?? null, reasons: Array.isArray(payload.reasons) ? payload.reasons : [], createdAt: Number(r.created_at) }
      entries.push(entry)
      const g = grouped.get(scopeKey)
      if (!g) grouped.set(scopeKey, { scopeKey, count: 1, latestTitle: entry.title, latestAt: entry.createdAt, refs: entry.ref ? [entry.ref] : [], reasons: new Set(entry.reasons) })
      else {
        g.count += 1
        if (entry.ref && !g.refs.includes(entry.ref)) g.refs.push(entry.ref)
        for (const reason of entry.reasons) g.reasons.add(reason)
      }
    }
    return { day, totalCount: entries.length, byScope: [...grouped.values()].map((g) => ({ ...g, reasons: [...g.reasons] })), entries }
  }

  /**
   * Counts active downstream matters blocked (`wait`/`order`) on `refOrMatterId` for E3 wait-cost ranking.
   */
  countBlockedDownstreamMatters(owner: string, refOrMatterId: string | undefined): number {
    if (!refOrMatterId || !this.hasTable('matter_relations')) return 0
    const hasMatters = this.hasTable('matters')
    if (hasMatters) {
      const row = this.db.prepare(`
        SELECT COUNT(DISTINCT r.to_matter_id) AS n
        FROM matter_relations r
        JOIN matters m_from ON m_from.owner = r.owner AND m_from.matter_id = r.from_matter_id
        JOIN matters m_to ON m_to.owner = r.owner AND m_to.matter_id = r.to_matter_id
        WHERE r.owner = ?
          AND r.origin <> 'removed'
          AND r.kind IN ('wait', 'order')
          AND (m_from.matter_id = ? OR m_from.legacy_id = ?)
          AND m_to.status NOT IN ('resolved', 'cancelled', 'ignored')
      `).get(owner, refOrMatterId, refOrMatterId) as { n?: number } | undefined
      return Number(row?.n ?? 0)
    }
    const row = this.db.prepare(`
      SELECT COUNT(DISTINCT to_matter_id) AS n
      FROM matter_relations
      WHERE owner = ? AND from_matter_id = ? AND origin <> 'removed' AND kind IN ('wait', 'order')
    `).get(owner, refOrMatterId) as { n?: number } | undefined
    return Number(row?.n ?? 0)
  }

  /**
   * Decides how a loop the owner must act on reaches them: an interrupt when budget and presence
   * allow it, otherwise the coalesced digest. A near deadline may interrupt coding, but never overrides a meeting.
   */
  routeUrgentLoop(urgent: UrgentLoop, workflowState: WorkflowStateKind): 'interrupt' | 'digest' | 'silent' {
    const { loop, isP0, atMs } = urgent
    const ddlHours = loop.dueAt == null ? undefined : (loop.dueAt - atMs) / 3_600_000
    const scopeKey = loop.situationId ?? loop.streamId
    const title = `[${loop.priority}] ${loop.title.slice(0, 60)}`
    const timeToNextBriefingHours = hoursUntilNextBriefing(atMs, this.config.timeZone)
    const blocksDownstreamCount = this.countBlockedDownstreamMatters(loop.owner, loop.loopId)
    const decision = this.evaluate({
      owner: loop.owner, category: 'urgent_obligation_interrupt', intent: 'decision', ref: loop.loopId, title, scopeKey,
      confidence: urgent.confidence, now: atMs, isP0, ddlHours,
      timeToNextBriefingHours, blocksDownstreamCount,
      accountId: loop.accountId,
      senderId: loop.counterpartyId ?? undefined, ...(isP0 ? { template: 'incident.perception', severity: 'p0' } : {}),
    }, { recordLedger: false })
    const held = !isP0 && ((workflowState === 'DEEP_FLOW' && !deadlineNear(ddlHours)) || workflowState === 'IN_MEETING') ? workflowState : undefined
    const suppressed = held ?? (decision.channel === 'interrupt'
      ? this.suppressPerceptionInterrupt?.(loop.owner, scopeKey, loop.loopId, isP0, atMs, deadlineNear(ddlHours)) : undefined)
    if (decision.channel === 'interrupt' && !suppressed) {
      this.recordInterrupt(loop.owner, { scopeKey, score: decision.score, delivery: decision.delivery, isP0, ref: loop.loopId, title, nowMs: atMs })
      return 'interrupt'
    }
    if (!suppressed && decision.channel !== 'digest' && !decision.wouldInterrupt) return 'silent'
    this.recordCoalescedDigest(loop.owner, { scopeKey, channel: 'digest', score: decision.score, ref: loop.loopId, title,
      reasons: suppressed ? [...decision.reasons, suppressed] : decision.reasons, nowMs: atMs })
    return 'digest'
  }

  /** Something left unanswered only counts as ignored if the owner was at the Mac to see it (Priority Inbox rule). */
  ownerWasActive(owner: string, nowMs: number = this.nowMs()): boolean {
    const state = this.getLatestPresenceSnapshot(owner)
    if (!state || state.updatedAt <= 0) return false
    const ageMs = nowMs - state.updatedAt
    return ageMs >= 0 && ageMs <= this.config.macHeartbeatStaleSeconds * 1000 && !state.locked && state.idleSeconds < this.config.macIdleSeconds
  }

  /**
   * E3: Computes the owner's dynamic daily attention budget from feedback posterior and
   * `alertFrequency` dial (retiring the rigid fixed-5 cap).
   */
  getDynamicDailyBudget(
    owner: string,
    opts: { alertFrequency?: 'less' | 'more' | 'default'; nowMs?: number } = {},
  ): number {
    const now = opts.nowMs ?? this.nowMs()
    const overallPosterior = this.getFeedbackPosterior(owner, { nowMs: now })
    let dial = opts.alertFrequency
    if (!dial && this.hasTable('policy_dials')) {
      const row = this.db.prepare(
        "SELECT value_json FROM policy_dials WHERE owner = ? AND scope_key = 'owner' AND field = 'alertFrequency' LIMIT 1",
      ).get(owner) as { value_json?: string } | undefined
      if (row?.value_json) {
        try {
          const parsed = JSON.parse(String(row.value_json))
          if (parsed === 'less' || parsed === 'more') dial = parsed
        } catch {
          // ignore
        }
      }
    }
    return computeDynamicDailyBudget({
      baseBudget: this.config.interruptPerWorkday,
      posterior: overallPosterior,
      alertFrequency: dial ?? 'default',
    })
  }

  /**
   * E3: Ranks a batch of attention candidates by "is waiting until the next briefing worse?"
   * within the owner's remaining dynamic daily attention budget.
   */
  rankCandidatesForBriefingBudget(
    owner: string,
    candidates: readonly AttentionInput[],
    opts: { nowMs?: number; alertFrequency?: 'less' | 'more' | 'default' } = {},
  ): Array<{ readonly input: AttentionInput; readonly decision: AttentionDecision; readonly wait: WaitUntilBriefingAssessment }> {
    const now = opts.nowMs ?? this.nowMs()
    const budget = this.getDynamicDailyBudget(owner, opts)
    const used = this.getDailyInterruptCount(owner, formatAttentionDay(now, this.config.timeZone))
    let remaining = Math.max(0, budget - used)

    const evaluated = candidates.map(input => {
      const decision = this.evaluate({ ...input, now: input.now ?? now, alertFrequency: input.alertFrequency ?? opts.alertFrequency }, { recordLedger: false })
      const wait = evaluateWaitUntilBriefingCost({
        isP0: input.isP0,
        ddlHours: input.ddlHours,
        timeToNextBriefingHours: input.timeToNextBriefingHours,
        blocksDownstreamCount: input.blocksDownstreamCount,
        intent: input.intent,
        vipWeight: decision.vipWeight,
        confidence: decision.confidence,
      })
      return { input, decision, wait }
    })

    evaluated.sort((a, b) =>
      Number(Boolean(b.input.isP0)) - Number(Boolean(a.input.isP0))
      || b.wait.waitCostScore - a.wait.waitCostScore
      || b.decision.score - a.decision.score,
    )

    return evaluated.map(item => {
      if (item.decision.channel === 'interrupt' && !item.input.isP0) {
        if (!item.wait.waitingIsWorse || remaining <= 0) {
          return {
            ...item,
            decision: {
              ...item.decision,
              channel: 'digest',
              quotaExceeded: remaining <= 0,
              suppressedBy: [...item.decision.suppressedBy, !item.wait.waitingIsWorse ? 'wait_for_briefing' : 'daily_quota'],
              reasons: [...item.decision.reasons, !item.wait.waitingIsWorse ? item.wait.reason : `超出动态注意力预算（${budget}）`],
            },
          }
        }
        remaining -= 1
      }
      return item
    })
  }

  evaluate(input: AttentionInput, opts: { recordLedger?: boolean; enforceCalibration?: boolean } = {}): AttentionDecision {
    const now = input.now ?? this.nowMs()
    const isBossUrgentDm = Boolean(
      input.isBoss === true && (
        input.category === 'dm_urgent'
        || input.category === 'urgent_dm'
        || ((input.sourceKind === 'dm' || input.scopeKey?.startsWith('dm:'))
          && (input.isP0 === true || input.severity === 'urgent' || input.severity === 'p0' || input.severity === 'critical'))
      ),
    )
    const isP0 = isStrictP0Whitelisted(input, this.urgentCategories?.()) || isBossUrgentDm
    const vipWeight = this.lookupVipWeight(input.owner, input)
    const intentWeight = this.computeIntentWeight(input.intent)
    const urgency = this.computeUrgency({ ...input, isP0 })
    const confidence = normalizeConfidence(input.confidence)
    const baseScore = vipWeight * intentWeight * urgency * confidence
    const score = Number(baseScore.toFixed(4))

    const posterior = this.getFeedbackPosterior(input.owner, {
      ...(input.category ? { category: input.category } : {}),
      ...(input.senderId ? { senderId: input.senderId } : {}),
      ...(input.appContext ? { appContext: input.appContext } : {}),
      nowMs: now,
    })

    const rawChannel: AttentionChannel = isP0 ? 'interrupt' : scoreToChannel(score)
    let channel: AttentionChannel = rawChannel
    let wouldInterrupt = rawChannel === 'interrupt'
    const calibrationPending = false
    let quotaExceeded = false
    const suppressedBy: string[] = []
    const reasons: string[] = [isBossUrgentDm ? 'Boss 紧急私聊白名单穿透' : isP0 ? 'P0 紧急告警穿透' : `注意力评分 ${score}（VIP ${vipWeight} × 意图 ${intentWeight} × 紧迫 ${urgency} × 置信度 ${confidence}）`]

    const storedPresence = this.getLatestPresenceSnapshot(input.owner)
    const effectivePresence: PresenceSnapshot | null = input.presence ? normalizePresenceSnapshot(input.owner, { ...(storedPresence ?? {}), ...input.presence }, now) : storedPresence
    const staleThresholdMs = this.config.macHeartbeatStaleSeconds * 1000
    const hasFreshPresence = Boolean(input.presence) || (effectivePresence !== null && effectivePresence.updatedAt > 0 && now - effectivePresence.updatedAt >= 0 && now - effectivePresence.updatedAt <= staleThresholdMs)

    const utility = computeBayesianNetUtility({ baseScore, rawChannel, posterior, presence: effectivePresence, hasFreshPresence, isP0 })
    const effectiveNextBriefingHours = input.timeToNextBriefingHours ?? hoursUntilNextBriefing(now, this.config.timeZone)
    const effectiveBlocksCount = input.blocksDownstreamCount ?? this.countBlockedDownstreamMatters(input.owner, input.ref)
    const waitAssessment = evaluateWaitUntilBriefingCost({
      isP0,
      ddlHours: input.ddlHours,
      timeToNextBriefingHours: effectiveNextBriefingHours,
      blocksDownstreamCount: effectiveBlocksCount,
      intent: input.intent,
      vipWeight,
      confidence,
    })
    const dynamicDailyBudget = this.getDynamicDailyBudget(input.owner, {
      alertFrequency: input.alertFrequency,
      nowMs: now,
    })
    if (!isP0 && channel === 'interrupt' && !waitAssessment.waitingIsWorse && input.timeToNextBriefingHours !== undefined) {
      suppressedBy.push('wait_for_briefing')
      channel = 'digest'
      reasons.push(waitAssessment.reason)
    }
    if (utility.negativeUtilityDemoted && (channel === 'interrupt' || channel === 'decide')) {
      suppressedBy.push('negative_net_utility')
      channel = 'digest'
      reasons.push(`贝叶斯净效用过低 U=${utility.netUtility} (P_hat=${utility.posteriorMean}, V=${baseScore}, C=${utility.interruptionCost})，归入摘要`)
    }

    if (input.demoteSteps && input.demoteSteps > 0) {
      const prev = channel
      channel = demoteChannel(channel, input.demoteSteps)
      if (prev !== channel) reasons.push(`策略降权（-${input.demoteSteps} 档）`)
    }
    const initiative = isP0 ? undefined : this.initiativeFor?.(ownerOrFallback(input.owner), input.scopeKey)
    if (initiative === 0 && channel !== 'silent' && channel !== 'digest') {
      suppressedBy.push('initiative_quiet'); channel = 'digest'; reasons.push('主动性为 0：只放行 P0，其余归入摘要')
    } else if (initiative === 1) {
      const prev = channel
      channel = demoteChannel(channel, 1)
      if (prev !== channel) { suppressedBy.push('initiative_low'); reasons.push('主动性为 1：非 P0 事项降一档') }
    }
    if (this.config.p0OnlyOutsideActiveHours && !this.isWithinActiveHours(now) && !isP0 && (channel === 'interrupt' || channel === 'decide')) {
      suppressedBy.push('outside_active_hours'); channel = 'digest'; reasons.push('非工作时段（仅放行 P0，其余归入摘要）')
    }
    if (hasFreshPresence && effectivePresence && !isP0) {
      if (effectivePresence.inMeeting && (channel === 'interrupt' || channel === 'decide')) { suppressedBy.push('meeting'); channel = 'digest'; reasons.push('会议中暂缓非 P0 打断，归入摘要') }
      if (effectivePresence.micActive && channel !== 'silent') { suppressedBy.push('mic_active'); if (channel === 'interrupt' || channel === 'decide') { channel = 'digest'; reasons.push('麦克风活跃中，非 P0 事项归入摘要') } }
      if (effectivePresence.locked && channel === 'interrupt') { suppressedBy.push('screen_locked'); channel = 'decide'; reasons.push('屏幕锁定中，暂缓桌面打断') }
      if (effectivePresence.idleSeconds >= this.config.macIdleSeconds && channel === 'interrupt') { suppressedBy.push('hid_idle'); channel = 'decide'; reasons.push(`键鼠空闲 ${effectivePresence.idleSeconds}s，暂缓桌面打断`) }
      if (isDeepCodingApp(effectivePresence.frontApp) && !effectivePresence.inMeeting && urgency < 3) { const prev = channel; channel = demoteChannel(channel, 1); if (prev !== channel) { suppressedBy.push('deep_coding'); reasons.push(`深度编码中（${effectivePresence.frontApp}）降权一档`) } }
      if (effectivePresence.focus.length > 0 && channel !== 'silent') { const prev = channel; channel = demoteChannel(channel, 1); if (prev !== channel) { suppressedBy.push('focus_mode'); reasons.push(`专注模式（${effectivePresence.focus}）降权一档`) } }
    }
    if (input.cooldownSuppressed && !isP0 && channel !== 'silent') { suppressedBy.push('cooldown'); channel = 'digest'; reasons.push('冷却期内合并至摘要（绝不静默丢弃）') }
    if (channel === 'interrupt' && !isP0) {
      const used = this.getDailyInterruptCount(input.owner, formatAttentionDay(now, this.config.timeZone))
      if (used >= dynamicDailyBudget) {
        quotaExceeded = true; wouldInterrupt = true; channel = 'digest'; suppressedBy.push('daily_quota'); reasons.push(`今日动态注意力预算已满（${used}/${dynamicDailyBudget}），合并至摘要`)
      }
    }

    const delivery = this.selectDeliveryTarget(input.owner, input.presence, now)
    let coalescedDigestId: string | undefined
    if (opts.recordLedger !== false) {
      if (channel === 'interrupt') {
        this.recordInterrupt(input.owner, { scopeKey: input.scopeKey, delivery, score, isP0, ref: input.ref, title: input.title, nowMs: now })
      } else if (suppressedBy.length > 0 || wouldInterrupt) {
        coalescedDigestId = this.recordCoalescedDigest(input.owner, { scopeKey: input.scopeKey ?? 'general', channel, score, title: input.title ?? input.ref ?? '待处理通知', ref: input.ref ?? null, reasons, nowMs: now })
      }
    }
    return {
      vipWeight, intentWeight, urgency, confidence, score,
      posteriorMean: utility.posteriorMean, expectedValue: utility.expectedValue,
      interruptionCost: utility.interruptionCost, netUtility: utility.netUtility,
      waitCostScore: waitAssessment.waitCostScore,
      waitingUntilBriefingIsWorse: waitAssessment.waitingIsWorse,
      dynamicDailyBudget,
      rawChannel, channel, wouldInterrupt, calibrationPending, quotaExceeded, suppressedBy,
      ...(coalescedDigestId !== undefined ? { coalescedDigestId } : {}), delivery, reasons,
    }
  }
}

function ownerOrFallback(owner: string): string { return owner.trim() || 'owner' }

const POSITIVE_DESK_FEEDBACK_ACTIONS = immutableSet(['accept', 'useful', 'approve', 'promote'])
const NEGATIVE_DESK_FEEDBACK_ACTIONS = immutableSet(['dismiss', 'mute', 'mute_stream', 'mute_sender', 'mute_template', 'snooze', 'reject'])

export function classifyDeskFeedbackPositive(action: string): boolean | null {
  const norm = action.trim().toLowerCase()
  if (POSITIVE_DESK_FEEDBACK_ACTIONS.has(norm)) return true
  if (NEGATIVE_DESK_FEEDBACK_ACTIONS.has(norm)) return false
  return null
}
