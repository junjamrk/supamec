import { readKnownPerson } from '../knowledge/person-identity.ts'
import { attentionProposalSql } from '../storage/migrations/050-attention.ts'
import type { GraphAssimilationEvent } from '../perception/graph/situation-graph.ts'
import type { ProactiveKind, ProactiveLevel, ProactiveProposal, WorkflowStateKind } from '../perception/types.ts'
import { AttentionProposals, proposalDedupeKey } from './attention-proposals.ts'
import { collectPerceptionThoughts, type CandidateThought } from './perception-thoughts.ts'
import { immutableSet } from '../sdk/collections.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { upsertPresenceCurrent } from '../storage/retention.ts'
import { ensureAttentionFeedbackSchema } from '../storage/migrations/index.ts'
import { ensureRoutinesAndAttentionSchema } from './routines.ts'
import {
  computeBayesianNetUtility,
  DEFAULT_CALIBRATION_DAYS,
  DEFAULT_CALIBRATION_MIN_POSITIVE_RATE,
  DEFAULT_CALIBRATION_MIN_SAMPLES,
  DEFAULT_HEARTBEAT_STALE_SECONDS,
  DEFAULT_INTERRUPT_QUOTA_PER_WORKDAY,
  DEFAULT_MAC_IDLE_SECONDS,
  DEFAULT_MEETING_MUTE_GRACE_MS,
  demoteChannel,
  formatAttentionDay,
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
} from './attention-math.ts'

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
  suppressPerceptionInterrupt?: (owner: string, scope: string, ref: string, isP0: boolean, now: number) => string | undefined
  urgentCategories?: () => readonly string[]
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
  urgency: 1 | 2
  confidence: number
  score: number
  posteriorMean: number
  expectedValue: number
  interruptionCost: number
  netUtility: number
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
  private readonly suppressPerceptionInterrupt?: AttentionEngineConfig['suppressPerceptionInterrupt']
  private readonly proposals: AttentionProposals
  private readonly proposalListeners = new Set<(proposal: ProactiveProposal) => void>()

  private readonly urgentCategories?: () => readonly string[]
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
    this.urgentCategories = config.urgentCategories
    this.db = db
    db.exec(attentionProposalSql)
    this.proposals = new AttentionProposals(db)
    this.suppressPerceptionInterrupt = config.suppressPerceptionInterrupt
    this.nowMs = config.nowMs ?? (() => Date.now())
    this.config = {
      timeZone: config.timeZone ?? 'Asia/Shanghai',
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
    if (input.senderId && this.hasTable('kb_people_v2')) {
      const person = readKnownPerson(this.db, owner, input.senderId, input.accountId)
      if (person && Number.isFinite(person.vip_weight)) return Number(person.vip_weight)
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

  computeUrgency(input: Pick<AttentionInput, 'isP0' | 'ddlHours'>): 1 | 2 {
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
    opts: { category?: string; senderId?: string; appContext?: string; priorAlpha?: number; priorBeta?: number; excludeProposalFeedback?: boolean; cutoffMs?: number; nowMs?: number } = {},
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
        AND (? = 0 OR action NOT IN ('proposal_accepted','proposal_edited','proposal_fast_dismissed','proposal_unattended_expired'))
        AND created_at >= ? AND created_at <= ?
    `).get(owner, opts.category ?? null, opts.category ?? null, opts.senderId ?? null, opts.senderId ?? null, opts.appContext ?? null, opts.appContext ?? null, Number(Boolean(opts.excludeProposalFeedback)), cutoff, now) as { total?: number; positive?: number } | undefined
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
    const unlocked = this.config.calibrateDays <= 0 || (totalSamples >= this.config.calibrateMinSamples && positiveRate >= this.config.calibrateMinPositiveRate)
    return { unlocked, elapsedDays: Number(elapsedDays.toFixed(2)), calibrateDays: this.config.calibrateDays, totalSamples, minSamples: this.config.calibrateMinSamples, positiveSamples, positiveRate, bayesianPositiveRate }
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

  recordInterrupt(owner: string, opts: { scopeKey?: string; delivery: 'mac' | 'remote'; score: number; isP0?: boolean; ref?: string; title?: string; nowMs?: number }): string {
    ensureRoutinesAndAttentionSchema(this.db)
    const now = opts.nowMs ?? this.nowMs()
    const entryId = `int_${randomUUID()}`
    this.db.prepare(`
      INSERT INTO attention_ledger (entry_id, owner, day, kind, scope_key, channel, delivery, score, payload_json, created_at)
      VALUES (?, ?, ?, 'interrupt', ?, 'interrupt', ?, ?, ?, ?)
    `).run(entryId, owner, formatAttentionDay(now, this.config.timeZone), opts.scopeKey ?? null, opts.delivery, opts.score, JSON.stringify({ isP0: Boolean(opts.isP0), ...(opts.ref ? { ref: opts.ref } : {}), ...(opts.title ? { title: opts.title } : {}) }), now)
    return entryId
  }

  recordCoalescedDigest(owner: string, opts: { scopeKey: string; channel: AttentionChannel; score?: number | null; title: string; ref?: string | null; reasons: readonly string[]; nowMs?: number }): string {
    ensureRoutinesAndAttentionSchema(this.db)
    const now = opts.nowMs ?? this.nowMs()
    const entryId = `cdg_${randomUUID()}`
    this.db.prepare(`
      INSERT INTO attention_ledger (entry_id, owner, day, kind, scope_key, channel, delivery, score, payload_json, created_at)
      VALUES (?, ?, ?, 'coalesced_digest', ?, ?, NULL, ?, ?, ?)
    `).run(entryId, owner, formatAttentionDay(now, this.config.timeZone), opts.scopeKey, opts.channel, opts.score ?? null, JSON.stringify({ title: opts.title, ref: opts.ref ?? null, reasons: [...opts.reasons] }), now)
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

  evaluateAssimilation(
    ev: GraphAssimilationEvent,
    workflowState: WorkflowStateKind,
    nowMs: number,
  ): { emitted: ProactiveProposal[]; cancelledProposalIds: string[] } {
    const cancelledProposalIds: string[] = []

    // 1. Out-of-Band Cancellation FIRST! If any loop in this situation was fulfilled, self-healed,
    //    peer-claimed, or ball-flipped to counterparty, immediately cancel pending nudges/interrupts!
    if (
      ev.loopMutations.resolvedLoops.length > 0 ||
      ev.loopMutations.peerClaimedLoops.length > 0 ||
      ev.loopMutations.flippedToWaitingLoops.length > 0
    ) {
      const reason =
        ev.loopMutations.resolvedLoops[0]?.resolution ??
        (ev.loopMutations.peerClaimedLoops.length > 0 ? 'peer_claimed_in_subthread' : 'ball_flipped_to_counterparty')
      const changed = [...ev.loopMutations.resolvedLoops, ...ev.loopMutations.peerClaimedLoops, ...ev.loopMutations.flippedToWaitingLoops]
      cancelledProposalIds.push(...this.cancelActiveProposalsForSituation(ev.situation.owner, ev.situation.situationId, reason, nowMs,
        { evidence: changed.map(loop => loop.sourceRef) }))
    }

    const candidates = collectPerceptionThoughts(ev, nowMs)
    const emitted: ProactiveProposal[] = []
    for (const thought of candidates) {
      const prop = this.considerThought(thought, workflowState, ev.confidence)
      if (prop) emitted.push(prop)
    }
    return { emitted, cancelledProposalIds }
  }

  emitWorkflowBoundaryProposal(input: {
    owner: string
    situationId: string | null
    workflowState: WorkflowStateKind
    contextKey: string | null
    summaryTitle: string
    rationale: string
    evidenceRefs: string[]
    nowMs: number
  }): ProactiveProposal | null {
    const kind: ProactiveKind =
      input.workflowState === 'STUCK_THRASHING' ? 'stuck_thrashing_assist' : 'jit_context_surfacing'
    return this.considerThought(
      {
        owner: input.owner,
        situationId: input.situationId,
        kind,
        title: input.summaryTitle,
        rationale: input.rationale,
        suggestedDraft: null,
        targetAudienceScope: 'local_private',
        evidenceRefs: input.evidenceRefs,
        softEdgeTainted: false,
        redlineFlags: [],
        relevance: 4.3,
        informationGap: 4.5,
        urgencyImpact: 3.4,
        isStrictP0: false,
        timestampMs: input.nowMs,
      },
      input.workflowState,
    )
  }


  private considerThought(thought: CandidateThought, workflowState: WorkflowStateKind, confidence = 1): ProactiveProposal | null {
    const imScore = Number((0.38 * thought.relevance + 0.37 * thought.informationGap + 0.25 * thought.urgencyImpact).toFixed(3))
    if (!thought.isStrictP0 && imScore < 3.15) return null
    const boundary = thought.kind === 'jit_context_surfacing' || thought.kind === 'stuck_thrashing_assist'
    const key = proposalDedupeKey(thought.situationId, thought.kind, thought.evidenceRefs, thought.timestampMs)
    const saved = this.proposals.atomic(() => {
      if (this.proposals.hasSeen(thought.owner, key)) return null
      const prior = this.proposals.getOrInitPosterior(thought.owner, thought.kind, thought.timestampMs)
      if (!thought.isStrictP0 && prior.cooldownUntil > thought.timestampMs) return null
      const id = 'prp_' + randomUUID().replaceAll('-', '').slice(0, 16)
      const deferred = !thought.isStrictP0 && (workflowState === 'DEEP_FLOW' || workflowState === 'IN_MEETING')
      const decision = this.evaluate({
        owner: thought.owner, category: thought.kind, intent: 'decision', ref: id, title: thought.title,
        scopeKey: thought.situationId ?? thought.kind, confidence, now: thought.timestampMs,
        isP0: thought.isStrictP0, ...(thought.isStrictP0 ? { template: 'incident.perception', severity: 'p0' } : {}),
      }, { recordLedger: false, patternPrior: prior })
      if (deferred || decision.channel === 'interrupt') {
        const reason = deferred ? workflowState : this.suppressPerceptionInterrupt?.(thought.owner, thought.situationId ?? thought.kind, id, thought.isStrictP0, thought.timestampMs)
        if (reason) { decision.channel = 'digest'; decision.reasons.push(reason) }
      }
      let level: ProactiveLevel = thought.suggestedDraft ? 'L2_staged_draft' : 'L1_ambient_badge'
      if (!deferred && decision.channel === 'interrupt') level = 'L4_interrupt'
      else if (!deferred && decision.channel === 'decide') {
        level = boundary || thought.suggestedDraft ? 'L2_staged_draft' : 'L3_boundary_pill'
      }
      if (level === 'L4_interrupt') {
        this.recordInterrupt(thought.owner, { scopeKey: thought.situationId ?? thought.kind, score: decision.score,
          delivery: decision.delivery, isP0: thought.isStrictP0, ref: id, title: thought.title, nowMs: thought.timestampMs })
      } else if (!deferred && (decision.channel === 'digest' || decision.wouldInterrupt)) {
        this.recordCoalescedDigest(thought.owner, { scopeKey: thought.situationId ?? thought.kind, channel: decision.channel,
          score: decision.score, ref: id, title: thought.title, reasons: decision.reasons, nowMs: thought.timestampMs })
      }
      return { proposal: this.proposals.save(thought, workflowState, level, imScore, decision, id, key, deferred), deferred }
    })
    if (saved && !saved.deferred) for (const notify of this.proposalListeners) notify(saved.proposal)
    return saved?.proposal ?? null
  }

  onProposal(listener: (proposal: ProactiveProposal) => void): () => void {
    this.proposalListeners.add(listener)
    return () => { this.proposalListeners.delete(listener) }
  }

  cancelActiveProposalsForSituation(...args: Parameters<AttentionProposals['cancelActiveProposalsForSituation']>): string[] {
    return this.proposals.cancelActiveProposalsForSituation(...args)
  }

  recordProposalFeedback(input: Parameters<AttentionProposals['applyFeedback']>[0] & { category?: string; senderId?: string; appContext?: string }): void {
    this.proposals.atomic(() => {
      if (this.proposals.applyFeedback(input)) this.recordCalibrationSample(input.owner, input.outcome === 'proposal_accepted', {
        scopeKey: input.proposalId, ref: input.proposalId, category: input.category ?? 'proactive_proposal',
        senderId: input.senderId, appContext: input.appContext, action: input.outcome, nowMs: input.nowMs,
      })
    })
  }

  getProposal(owner: string, id: string) { return this.proposals.getProposal(owner, id) }
  listProposals(...args: Parameters<AttentionProposals['listProposals']>) { return this.proposals.listProposals(...args) }
  deferredProposalCount(owner: string) { return this.proposals.bufferedCount(owner) }

  proposalDisposition(owner: string, proposals: readonly ProactiveProposal[]) {
    return {
      bufferedCount: proposals.filter(p => this.proposals.isDeferred(owner, p.proposalId)).length,
      p0BreakthroughIds: proposals.filter(p => p.level === 'L4_interrupt' && p.kind === 'urgent_obligation_interrupt').map(p => p.proposalId),
    }
  }

  releaseDeferredProposals(owner: string, boundary: string, nowMs: number): ProactiveProposal[] {
    return this.proposals.atomic(() => {
      const proposals = this.proposals.release(owner)
      for (const p of proposals) this.recordCoalescedDigest(owner, {
        scopeKey: p.situationId ?? boundary, channel: 'digest', score: p.netUtility, title: p.title,
        ref: p.proposalId, reasons: ['release_boundary:' + boundary], nowMs,
      })
      return proposals
    })
  }

  evaluate(input: AttentionInput, opts: { recordLedger?: boolean; enforceCalibration?: boolean; patternPrior?: { alpha: number; beta: number } } = {}): AttentionDecision {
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
      priorAlpha: opts.patternPrior?.alpha, priorBeta: opts.patternPrior?.beta, excludeProposalFeedback: Boolean(opts.patternPrior),
      ...(input.category ? { category: input.category } : {}),
      ...(input.senderId ? { senderId: input.senderId } : {}),
      ...(input.appContext ? { appContext: input.appContext } : {}),
      nowMs: now,
    })

    const rawChannel: AttentionChannel = isP0 ? 'interrupt' : scoreToChannel(score)
    let channel: AttentionChannel = rawChannel
    let wouldInterrupt = rawChannel === 'interrupt'
    let calibrationPending = false
    let quotaExceeded = false
    const suppressedBy: string[] = []
    const reasons: string[] = [isBossUrgentDm ? 'Boss 紧急私聊白名单穿透' : isP0 ? 'P0 紧急告警穿透' : `注意力评分 ${score}（VIP ${vipWeight} × 意图 ${intentWeight} × 紧迫 ${urgency} × 置信度 ${confidence}）`]

    const storedPresence = this.getLatestPresenceSnapshot(input.owner)
    const effectivePresence: PresenceSnapshot | null = input.presence ? normalizePresenceSnapshot(input.owner, { ...(storedPresence ?? {}), ...input.presence }, now) : storedPresence
    const staleThresholdMs = this.config.macHeartbeatStaleSeconds * 1000
    const hasFreshPresence = Boolean(input.presence) || (effectivePresence !== null && effectivePresence.updatedAt > 0 && now - effectivePresence.updatedAt >= 0 && now - effectivePresence.updatedAt <= staleThresholdMs)

    const utility = computeBayesianNetUtility({ baseScore, rawChannel, posterior, presence: effectivePresence, hasFreshPresence, isP0 })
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
    if (this.config.p0OnlyOutsideActiveHours && !this.isWithinActiveHours(now) && !isP0 && (channel === 'interrupt' || channel === 'decide')) {
      suppressedBy.push('outside_active_hours'); channel = 'digest'; reasons.push('非工作时段（仅放行 P0，其余归入摘要）')
    }
    if (hasFreshPresence && effectivePresence && !isP0) {
      if (effectivePresence.inMeeting && (channel === 'interrupt' || channel === 'decide')) { suppressedBy.push('meeting'); channel = 'digest'; reasons.push('会议中暂缓非 P0 打断，归入摘要') }
      if (effectivePresence.micActive && channel !== 'silent') { suppressedBy.push('mic_active'); if (channel === 'interrupt' || channel === 'decide') { channel = 'digest'; reasons.push('麦克风活跃中，非 P0 事项归入摘要') } }
      if (effectivePresence.locked && channel === 'interrupt') { suppressedBy.push('screen_locked'); channel = 'decide'; reasons.push('屏幕锁定中，暂缓桌面打断') }
      if (effectivePresence.idleSeconds >= this.config.macIdleSeconds && channel === 'interrupt') { suppressedBy.push('hid_idle'); channel = 'decide'; reasons.push(`键鼠空闲 ${effectivePresence.idleSeconds}s，暂缓桌面打断`) }
      if (isDeepCodingApp(effectivePresence.frontApp) && !effectivePresence.inMeeting) { const prev = channel; channel = demoteChannel(channel, 1); if (prev !== channel) { suppressedBy.push('deep_coding'); reasons.push(`深度编码中（${effectivePresence.frontApp}）降权一档`) } }
      if (effectivePresence.focus.length > 0 && channel !== 'silent') { const prev = channel; channel = demoteChannel(channel, 1); if (prev !== channel) { suppressedBy.push('focus_mode'); reasons.push(`专注模式（${effectivePresence.focus}）降权一档`) } }
    }
    if (input.cooldownSuppressed && !isP0 && channel !== 'silent') { suppressedBy.push('cooldown'); channel = 'digest'; reasons.push('冷却期内合并至摘要（绝不静默丢弃）') }
    if (opts.enforceCalibration !== false && !isP0 && (channel === 'interrupt' || channel === 'decide')) {
      const cal = this.getCalibrationStatus(ownerOrFallback(input.owner), now)
      if (!cal.unlocked) {
        calibrationPending = true; if (channel === 'interrupt') wouldInterrupt = true; channel = 'digest'; suppressedBy.push('calibration_gate')
        reasons.push(`7日校准门控中（${cal.totalSamples}/${cal.minSamples} 样本，点赞率 ${Math.round(cal.positiveRate * 100)}% < 80%，仅入摘要）`)
      }
    }
    if (channel === 'interrupt' && !isP0) {
      const used = this.getDailyInterruptCount(input.owner, formatAttentionDay(now, this.config.timeZone))
      if (used >= this.config.interruptPerWorkday) {
        quotaExceeded = true; wouldInterrupt = true; channel = 'digest'; suppressedBy.push('daily_quota'); reasons.push(`今日打断配额已满（${used}/${this.config.interruptPerWorkday}），合并至摘要`)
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
