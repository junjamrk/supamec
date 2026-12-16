import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { upsertPresenceCurrent } from '../storage/retention.ts'
import { ensureRoutinesAndAttentionSchema } from './routines.ts'

export type AttentionChannel = 'silent' | 'digest' | 'decide' | 'interrupt'
export type AttentionIntentKind = 'chatter' | 'inform' | 'question' | 'decision'
export type AttentionConfidence = number | 'high' | 'medium' | 'low'

export const DEFAULT_INTERRUPT_QUOTA_PER_WORKDAY = 8
export const DEFAULT_CALIBRATION_DAYS = 7
export const DEFAULT_CALIBRATION_MIN_SAMPLES = 10
export const DEFAULT_CALIBRATION_MIN_POSITIVE_RATE = 0.8
export const DEFAULT_MAC_IDLE_SECONDS = 300
export const DEFAULT_HEARTBEAT_STALE_SECONDS = 20

const CHANNEL_ORDER: readonly AttentionChannel[] = ['silent', 'digest', 'decide', 'interrupt']

const DEEP_CODING_APP_PATTERNS = [
  /visual studio code/i,
  /^code$/i,
  /cursor/i,
  /xcode/i,
  /intellij/i,
  /goland/i,
  /webstorm/i,
  /pycharm/i,
  /clion/i,
  /rustrover/i,
  /android studio/i,
  /zed/i,
  /antigravity/i,
  /neovim/i,
  /\bvim\b/i,
]

export function isDeepCodingApp(frontApp?: string): boolean {
  const trimmed = frontApp?.trim()
  if (!trimmed) return false
  return DEEP_CODING_APP_PATTERNS.some((re) => re.test(trimmed))
}

function demoteChannel(channel: AttentionChannel, steps: number): AttentionChannel {
  if (steps <= 0) return channel
  const idx = CHANNEL_ORDER.indexOf(channel)
  const nextIdx = Math.max(0, idx - steps)
  return CHANNEL_ORDER[nextIdx] ?? 'silent'
}

export function formatAttentionDay(tsMs: number, timeZone = 'Asia/Shanghai'): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(tsMs))
  } catch {
    return new Date(tsMs).toISOString().slice(0, 10)
  }
}

function parseWorkdayWindow(spec: string): { startMin: number; endMin: number } {
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/u.exec(spec.trim())
  if (!m?.[1] || !m[2] || !m[3] || !m[4]) {
    return { startMin: 9 * 60, endMin: 21 * 60 }
  }
  return {
    startMin: Number(m[1]) * 60 + Number(m[2]),
    endMin: Number(m[3]) * 60 + Number(m[4]),
  }
}

function zonedClockInfo(tsMs: number, timeZone: string): { dayOfWeek: number; minuteOfDay: number } {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  })
  const parts = new Map(fmt.formatToParts(new Date(tsMs)).map((p) => [p.type, p.value]))
  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  }
  return {
    dayOfWeek: weekdayMap[parts.get('weekday') ?? ''] ?? new Date(tsMs).getUTCDay(),
    minuteOfDay: (Number(parts.get('hour') ?? 0) % 24) * 60 + Number(parts.get('minute') ?? 0),
  }
}

export interface PresenceSnapshot {
  owner: string
  frontApp: string
  focus: string
  inMeeting: boolean
  micActive: boolean
  charging: boolean | null
  locked: boolean
  idleSeconds: number
  canNotify: boolean
  canNotifyAt: number
  updatedAt: number
  source: 'state_probe' | 'osascript' | 'manual'
}

export interface PresenceSnapshotInput {
  owner?: string
  frontApp?: string
  front_app?: string
  focus?: string
  inMeeting?: boolean
  in_meeting?: boolean
  micActive?: boolean
  mic_active?: boolean
  charging?: boolean | null
  onAcPower?: boolean | null
  on_ac_power?: boolean | null
  locked?: boolean
  idleSeconds?: number
  idle?: number
  canNotify?: boolean
  can_notify?: boolean
  canNotifyAt?: number
  can_notify_at?: number
  updatedAt?: number
  updated_at?: number
  source?: 'state_probe' | 'osascript' | 'manual'
}

export interface AttentionEngineConfig {
  timeZone?: string
  workdayWindow?: string
  p0OnlyOutsideActiveHours?: boolean
  interruptPerWorkday?: number
  calibrateDays?: number
  calibrateMinSamples?: number
  calibrateMinPositiveRate?: number
  macIdleSeconds?: number
  macHeartbeatStaleSeconds?: number
  bossIds?: readonly string[]
  vipIds?: readonly string[]
  nowMs?: () => number
}

export interface AttentionInput {
  owner: string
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

export interface AttentionFeedbackPosterior {
  total: number
  positive: number
  alpha: number
  beta: number
  posteriorMean: number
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
  byScope: Array<{
    scopeKey: string
    count: number
    latestTitle: string
    latestAt: number
    refs: string[]
    reasons: string[]
  }>
  entries: CoalescedDigestEntry[]
}

function normalizeConfidence(raw: AttentionConfidence | undefined): number {
  if (raw === undefined) return 1.0
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return 1.0
    return Math.max(0, Math.min(1, raw))
  }
  switch (raw) {
    case 'high':
      return 1.0
    case 'medium':
      return 0.7
    case 'low':
      return 0.4
  }
}

export function isStrictP0Whitelisted(input: {
  isP0?: boolean
  category?: string
  template?: string
  sourceKind?: string
  severity?: string
}): boolean {
  if (input.isP0 !== true) return false
  const cat = input.category?.trim().toLowerCase() ?? ''
  const tpl = input.template?.trim().toLowerCase() ?? ''
  const src = input.sourceKind?.trim().toLowerCase() ?? ''
  const sev = input.severity?.trim().toLowerCase() ?? ''

  // Batch BPM / approval / digest cards NEVER qualify for P0 interrupt breakthrough
  if (
    cat === 'bpm'
    || cat === 'approval'
    || cat === 'digest'
    || cat === 'batch_digest'
    || tpl.includes('digest-card')
    || tpl.includes('table-digest')
    || tpl.startsWith('bpm.digest')
    || tpl.startsWith('lark-approval.digest')
  ) {
    return false
  }

  // If no source metadata is supplied, honor explicit caller `isP0: true`
  if (!cat && !tpl && !src && !sev) {
    return true
  }

  if (cat === 'oncall' || tpl.startsWith('oncall.')) {
    return !sev || sev === 'p0' || sev === 's0' || sev === 'sev0' || sev === 'critical'
  }
  if (cat === 'security' || tpl.startsWith('security.') || tpl.startsWith('bytesoc.')) {
    return !sev || sev === 'critical' || sev === 'p0' || sev === 's0' || tpl === 'security.high-risk-card@1'
  }
  if (cat === 'sla_urgent' || cat === 'sla_breach' || src === 'explicit_urgent_sla') {
    return true
  }
  return false
}

export function normalizePresenceSnapshot(
  owner: string,
  raw: PresenceSnapshotInput,
  nowMs: number,
): PresenceSnapshot {
  const updatedAt = raw.updatedAt ?? raw.updated_at ?? nowMs
  const canNotify = raw.canNotify ?? raw.can_notify ?? true
  const canNotifyAt = raw.canNotifyAt ?? raw.can_notify_at ?? (canNotify ? updatedAt : 0)
  const rawCharging = raw.charging ?? raw.onAcPower ?? raw.on_ac_power
  return {
    owner,
    frontApp: String(raw.frontApp ?? raw.front_app ?? '').trim(),
    focus: String(raw.focus ?? '').trim(),
    inMeeting: Boolean(raw.inMeeting ?? raw.in_meeting ?? false),
    micActive: Boolean(raw.micActive ?? raw.mic_active ?? false),
    charging: rawCharging == null ? null : Boolean(rawCharging),
    locked: Boolean(raw.locked ?? false),
    idleSeconds: Math.max(0, Number(raw.idleSeconds ?? raw.idle ?? 0) || 0),
    canNotify: Boolean(canNotify),
    canNotifyAt: Number.isFinite(canNotifyAt) ? Number(canNotifyAt) : 0,
    updatedAt: Number.isFinite(updatedAt) ? Number(updatedAt) : nowMs,
    source: raw.source ?? 'state_probe',
  }
}

export class AttentionEngine {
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
    >
  >
  private readonly bossIds: Set<string>
  private readonly vipIds: Set<string>
  private readonly nowMs: () => number
  private readonly presenceCache = new Map<string, PresenceSnapshot>()

  constructor(db: DatabaseSync, config: AttentionEngineConfig = {}) {
    this.db = db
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
    input: Pick<AttentionInput, 'senderId' | 'isBoss' | 'isVip' | 'isBot' | 'vipWeight'>,
  ): number {
    if (input.isBot) return 0
    if (typeof input.vipWeight === 'number' && Number.isFinite(input.vipWeight) && input.vipWeight >= 0) {
      return input.vipWeight
    }
    if (input.senderId && this.hasTable('kb_people_v2')) {
      const trimmed = input.senderId.trim()
      const personIdCandidate = `person:${owner}:${trimmed}`
      const direct = this.db
        .prepare('SELECT vip_weight FROM kb_people_v2 WHERE owner = ? AND person_id IN (?, ?) LIMIT 1')
        .get(owner, trimmed, personIdCandidate) as { vip_weight?: number } | undefined
      if (direct?.vip_weight != null && Number.isFinite(Number(direct.vip_weight))) {
        return Number(direct.vip_weight)
      }
      if (this.hasTable('kb_person_identities')) {
        const viaId = this.db
          .prepare(
            `SELECT p.vip_weight FROM kb_person_identities i
             JOIN kb_people_v2 p ON p.person_id = i.person_id
             WHERE p.owner = ? AND i.external_id = ? LIMIT 1`,
          )
          .get(owner, trimmed) as { vip_weight?: number } | undefined
        if (viaId?.vip_weight != null && Number.isFinite(Number(viaId.vip_weight))) {
          return Number(viaId.vip_weight)
        }
      }
    }
    if (input.isBoss || (input.senderId !== undefined && this.bossIds.has(input.senderId))) {
      return 3
    }
    if (input.isVip || (input.senderId !== undefined && this.vipIds.has(input.senderId))) {
      return 2
    }
    return 1
  }

  computeIntentWeight(intent: AttentionIntentKind): 0 | 1 | 2 | 3 {
    switch (intent) {
      case 'chatter':
        return 0
      case 'inform':
        return 1
      case 'question':
        return 2
      case 'decision':
        return 3
    }
  }

  computeUrgency(input: Pick<AttentionInput, 'isP0' | 'ddlHours'>): 1 | 2 {
    if (input.isP0) return 2
    if (input.ddlHours !== undefined && input.ddlHours < 4) return 2
    return 1
  }

  scoreToChannel(score: number): AttentionChannel {
    if (score >= 9) return 'interrupt'
    if (score >= 4) return 'decide'
    if (score >= 1) return 'digest'
    return 'silent'
  }

  isWithinActiveHours(tsMs: number = this.nowMs()): boolean {
    const { dayOfWeek, minuteOfDay } = zonedClockInfo(tsMs, this.config.timeZone)
    if (dayOfWeek === 0 || dayOfWeek === 6) return false
    const { startMin, endMin } = parseWorkdayWindow(this.config.workdayWindow)
    return minuteOfDay >= startMin && minuteOfDay < endMin
  }

  // ---- 7-Day Calibration Gate & Beta-Bernoulli Feedback ----

  private ensureAttentionFeedbackTable(): void {
    if (this.hasTable('attention_feedback')) return
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS attention_feedback (
        feedback_id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        category TEXT NOT NULL,
        sender_id TEXT,
        app_context TEXT,
        action TEXT NOT NULL,
        positive INTEGER NOT NULL CHECK (positive IN (0,1)),
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_attention_feedback_owner ON attention_feedback(owner, category, created_at DESC);
    `)
  }

  recordCalibrationSample(
    owner: string,
    positive: boolean,
    opts: {
      scopeKey?: string
      ref?: string
      note?: string
      category?: string
      senderId?: string
      appContext?: string
      action?: string
      nowMs?: number
    } = {},
  ): string {
    ensureRoutinesAndAttentionSchema(this.db)
    this.ensureAttentionFeedbackTable()
    const now = opts.nowMs ?? this.nowMs()
    const day = formatAttentionDay(now, this.config.timeZone)
    const entryId = `cal_${randomUUID()}`
    this.db
      .prepare(
        `INSERT INTO attention_ledger (
          entry_id, owner, day, kind, scope_key, channel, delivery, score, payload_json, created_at
        ) VALUES (?, ?, ?, 'calibration_sample', ?, NULL, NULL, NULL, ?, ?)`,
      )
      .run(
        entryId,
        owner,
        day,
        opts.scopeKey ?? null,
        JSON.stringify({
          positive,
          ...(opts.ref ? { ref: opts.ref } : {}),
          ...(opts.note ? { note: opts.note } : {}),
        }),
        now,
      )
    this.db
      .prepare(
        `INSERT OR REPLACE INTO attention_feedback (
          feedback_id, owner, category, sender_id, app_context, action, positive, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entryId,
        owner,
        opts.category?.trim() || 'general',
        opts.senderId ?? null,
        opts.appContext ?? null,
        opts.action?.trim() || (positive ? 'useful' : 'dismiss'),
        positive ? 1 : 0,
        now,
      )
    return entryId
  }

  getFeedbackPosterior(
    owner: string,
    opts: {
      category?: string
      senderId?: string
      appContext?: string
      priorAlpha?: number
      priorBeta?: number
      cutoffMs?: number
      nowMs?: number
    } = {},
  ): AttentionFeedbackPosterior {
    this.ensureAttentionFeedbackTable()
    const now = opts.nowMs ?? this.nowMs()
    const cutoff = opts.cutoffMs ?? (this.config.calibrateDays > 0 ? now - this.config.calibrateDays * 86_400_000 : 0)
    const priorAlpha = opts.priorAlpha ?? 2
    const priorBeta = opts.priorBeta ?? 2
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(positive), 0) AS positive
         FROM attention_feedback
         WHERE owner = ?
           AND (? IS NULL OR category = ?)
           AND (? IS NULL OR sender_id = ?)
           AND (? IS NULL OR app_context = ?)
           AND created_at >= ? AND created_at <= ?`,
      )
      .get(
        owner,
        opts.category ?? null,
        opts.category ?? null,
        opts.senderId ?? null,
        opts.senderId ?? null,
        opts.appContext ?? null,
        opts.appContext ?? null,
        cutoff,
        now,
      ) as { total?: number; positive?: number } | undefined
    const total = Number(row?.total ?? 0)
    const positive = Number(row?.positive ?? 0)
    const alpha = priorAlpha + positive
    const beta = priorBeta + Math.max(0, total - positive)
    const posteriorMean = Number((alpha / (alpha + beta)).toFixed(4))
    return { total, positive, alpha, beta, posteriorMean }
  }

  getCalibrationStatus(owner: string, nowMs: number = this.nowMs()): CalibrationStatus {
    ensureRoutinesAndAttentionSchema(this.db)
    this.ensureAttentionFeedbackTable()
    const cutoff =
      this.config.calibrateDays > 0 ? nowMs - this.config.calibrateDays * 86_400_000 : 0
    const fbRow = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN positive = 1 THEN 1 ELSE 0 END) AS positive,
           MIN(created_at) AS started_at
         FROM attention_feedback
         WHERE owner = ? AND created_at >= ? AND created_at <= ?`,
      )
      .get(owner, cutoff, nowMs) as { total?: number; positive?: number | null; started_at?: number | null } | undefined

    const ledgerRow = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN json_extract(payload_json, '$.positive') = 1 THEN 1 ELSE 0 END) AS positive,
           MIN(created_at) AS started_at
         FROM attention_ledger
         WHERE owner = ? AND kind = 'calibration_sample' AND created_at >= ? AND created_at <= ?
           AND entry_id NOT IN (SELECT feedback_id FROM attention_feedback WHERE owner = ?)`,
      )
      .get(owner, cutoff, nowMs, owner) as { total?: number; positive?: number | null; started_at?: number | null } | undefined

    const totalSamples = Number(fbRow?.total ?? 0) + Number(ledgerRow?.total ?? 0)
    const positiveSamples = Number(fbRow?.positive ?? 0) + Number(ledgerRow?.positive ?? 0)
    const positiveRate = totalSamples > 0 ? positiveSamples / totalSamples : 0
    const bayesianPositiveRate = Number(((positiveSamples + 2) / (totalSamples + 4)).toFixed(4))
    const startedCandidates = [fbRow?.started_at, ledgerRow?.started_at]
      .filter((v): v is number => v != null)
      .map(Number)
    const startedAt = startedCandidates.length > 0 ? Math.min(...startedCandidates) : nowMs
    const elapsedDays = Math.max(0, (nowMs - startedAt) / 86_400_000)

    const unlocked =
      this.config.calibrateDays <= 0 ||
      (totalSamples >= this.config.calibrateMinSamples &&
        positiveRate >= this.config.calibrateMinPositiveRate)

    return {
      unlocked,
      elapsedDays: Number(elapsedDays.toFixed(2)),
      calibrateDays: this.config.calibrateDays,
      totalSamples,
      minSamples: this.config.calibrateMinSamples,
      positiveSamples,
      positiveRate,
      bayesianPositiveRate,
    }
  }

  // ---- Presence Snapshot Ingestion & Single-Device Routing ----

  recordPresenceSnapshot(
    owner: string,
    rawSnapshot: PresenceSnapshotInput,
    nowMs: number = this.nowMs(),
  ): PresenceSnapshot {
    ensureRoutinesAndAttentionSchema(this.db)
    const prev = this.getLatestPresenceSnapshot(owner)
    const snapshot = normalizePresenceSnapshot(owner, rawSnapshot, nowMs)
    this.presenceCache.set(owner, snapshot)

    upsertPresenceCurrent(this.db, {
      owner: snapshot.owner,
      frontApp: snapshot.frontApp,
      focus: snapshot.focus,
      inMeeting: snapshot.inMeeting,
      micActive: snapshot.micActive,
      charging: snapshot.charging,
      locked: snapshot.locked,
      idleSeconds: snapshot.idleSeconds,
      canNotify: snapshot.canNotify,
      source: snapshot.source,
      updatedAt: snapshot.updatedAt,
    })

    const transitioned =
      !prev
      || prev.frontApp !== snapshot.frontApp
      || prev.focus !== snapshot.focus
      || prev.inMeeting !== snapshot.inMeeting
      || prev.micActive !== snapshot.micActive
      || prev.charging !== snapshot.charging
      || prev.locked !== snapshot.locked
      || prev.canNotify !== snapshot.canNotify
      || (prev.idleSeconds >= this.config.macIdleSeconds) !== (snapshot.idleSeconds >= this.config.macIdleSeconds)

    if (transitioned) {
      const day = formatAttentionDay(snapshot.updatedAt, this.config.timeZone)
      const entryId = `pres_${randomUUID()}`
      this.db
        .prepare(
          `INSERT INTO attention_ledger (
            entry_id, owner, day, kind, scope_key, channel, delivery, score, payload_json, created_at
          ) VALUES (?, ?, ?, 'presence_snapshot', ?, NULL, NULL, NULL, ?, ?)`,
        )
        .run(entryId, owner, day, snapshot.source, JSON.stringify(snapshot), snapshot.updatedAt)
    }

    return snapshot
  }

  getLatestPresenceSnapshot(owner: string): PresenceSnapshot | null {
    const cached = this.presenceCache.get(owner)
    if (cached) return cached
    if (this.hasTable('presence_current')) {
      const curr = this.db
        .prepare('SELECT * FROM presence_current WHERE owner = ? LIMIT 1')
        .get(owner) as Record<string, unknown> | undefined
      if (curr) {
        const snap = normalizePresenceSnapshot(
          owner,
          {
            frontApp: String(curr.front_app ?? ''),
            focus: String(curr.focus ?? ''),
            inMeeting: Number(curr.in_meeting ?? 0) === 1,
            micActive: Number(curr.mic_active ?? 0) === 1,
            charging: curr.charging == null ? null : Number(curr.charging) === 1,
            locked: Number(curr.locked ?? 0) === 1,
            idleSeconds: Number(curr.idle_seconds ?? 0),
            canNotify: Number(curr.can_notify ?? 1) === 1,
            source: (String(curr.source ?? 'state_probe') as PresenceSnapshot['source']),
            updatedAt: Number(curr.updated_at ?? 0),
          },
          Number(curr.updated_at ?? 0),
        )
        this.presenceCache.set(owner, snap)
        return snap
      }
    }
    if (!this.hasTable('attention_ledger')) return null
    const row = this.db
      .prepare(
        `SELECT payload_json FROM attention_ledger
         WHERE owner = ? AND kind = 'presence_snapshot'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(owner) as { payload_json?: string } | undefined
    if (!row?.payload_json) return null
    try {
      const parsed = normalizePresenceSnapshot(owner, JSON.parse(row.payload_json) as PresenceSnapshotInput, 0)
      this.presenceCache.set(owner, parsed)
      return parsed
    } catch {
      return null
    }
  }

  selectDeliveryTarget(
    owner: string,
    explicitPresence?: Partial<PresenceSnapshot>,
    nowMs: number = this.nowMs(),
  ): 'mac' | 'remote' {
    const base = this.getLatestPresenceSnapshot(owner)
    const state: PresenceSnapshot | null = explicitPresence
      ? normalizePresenceSnapshot(owner, { ...(base ?? {}), ...explicitPresence }, nowMs)
      : base
    if (!state || state.updatedAt <= 0) {
      return 'remote'
    }
    const staleThresholdMs = this.config.macHeartbeatStaleSeconds * 1000
    const ageMs = nowMs - state.updatedAt
    if (ageMs < 0 || ageMs > staleThresholdMs) {
      return 'remote'
    }
    if (state.canNotify !== true) {
      return 'remote'
    }
    if (!Number.isFinite(state.canNotifyAt) || state.canNotifyAt <= 0) {
      return 'remote'
    }
    const capAgeMs = nowMs - state.canNotifyAt
    if (capAgeMs < 0 || capAgeMs > staleThresholdMs) {
      return 'remote'
    }
    const macActive =
      !state.locked &&
      !state.inMeeting &&
      !state.micActive &&
      state.idleSeconds < this.config.macIdleSeconds
    return macActive ? 'mac' : 'remote'
  }

  // ---- Daily Quota & Coalesced Digest Ledger ----

  getDailyInterruptCount(owner: string, day = formatAttentionDay(this.nowMs(), this.config.timeZone)): number {
    ensureRoutinesAndAttentionSchema(this.db)
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM attention_ledger
         WHERE owner = ? AND day = ? AND kind = 'interrupt'
           AND coalesce(json_extract(payload_json, '$.isP0'), 0) != 1`,
      )
      .get(owner, day) as { count?: number } | undefined
    return Number(row?.count ?? 0)
  }

  recordInterrupt(
    owner: string,
    opts: {
      scopeKey?: string
      delivery: 'mac' | 'remote'
      score: number
      isP0?: boolean
      ref?: string
      title?: string
      nowMs?: number
    },
  ): string {
    ensureRoutinesAndAttentionSchema(this.db)
    const now = opts.nowMs ?? this.nowMs()
    const day = formatAttentionDay(now, this.config.timeZone)
    const entryId = `int_${randomUUID()}`
    this.db
      .prepare(
        `INSERT INTO attention_ledger (
          entry_id, owner, day, kind, scope_key, channel, delivery, score, payload_json, created_at
        ) VALUES (?, ?, ?, 'interrupt', ?, 'interrupt', ?, ?, ?, ?)`,
      )
      .run(
        entryId,
        owner,
        day,
        opts.scopeKey ?? null,
        opts.delivery,
        opts.score,
        JSON.stringify({
          isP0: Boolean(opts.isP0),
          ...(opts.ref ? { ref: opts.ref } : {}),
          ...(opts.title ? { title: opts.title } : {}),
        }),
        now,
      )
    return entryId
  }

  recordCoalescedDigest(
    owner: string,
    opts: {
      scopeKey: string
      channel: AttentionChannel
      score?: number | null
      title: string
      ref?: string | null
      reasons: readonly string[]
      nowMs?: number
    },
  ): string {
    ensureRoutinesAndAttentionSchema(this.db)
    const now = opts.nowMs ?? this.nowMs()
    const day = formatAttentionDay(now, this.config.timeZone)
    const entryId = `cdg_${randomUUID()}`
    this.db
      .prepare(
        `INSERT INTO attention_ledger (
          entry_id, owner, day, kind, scope_key, channel, delivery, score, payload_json, created_at
        ) VALUES (?, ?, ?, 'coalesced_digest', ?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        entryId,
        owner,
        day,
        opts.scopeKey,
        opts.channel,
        opts.score ?? null,
        JSON.stringify({
          title: opts.title,
          ref: opts.ref ?? null,
          reasons: [...opts.reasons],
        }),
        now,
      )
    return entryId
  }

  getCoalescedDigestSummary(
    owner: string,
    day: string = formatAttentionDay(this.nowMs(), this.config.timeZone),
  ): CoalescedDigestSummary {
    ensureRoutinesAndAttentionSchema(this.db)
    const rows = this.db
      .prepare(
        `SELECT entry_id, scope_key, channel, score, payload_json, created_at
         FROM attention_ledger
         WHERE owner = ? AND day = ? AND kind = 'coalesced_digest'
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(owner, day)

    const entries: CoalescedDigestEntry[] = []
    const grouped = new Map<
      string,
      {
        scopeKey: string
        count: number
        latestTitle: string
        latestAt: number
        refs: string[]
        reasons: Set<string>
      }
    >()

    for (const r of rows) {
      let payload: { title?: string; ref?: string | null; reasons?: string[] } = {}
      try {
        payload = JSON.parse(String(r.payload_json)) as typeof payload
      } catch {
        payload = {}
      }
      const scopeKey = r.scope_key == null ? 'general' : String(r.scope_key)
      const entry: CoalescedDigestEntry = {
        entryId: String(r.entry_id),
        scopeKey,
        channel: (r.channel ? String(r.channel) : 'digest') as AttentionChannel,
        score: r.score == null ? null : Number(r.score),
        title: payload.title ?? scopeKey,
        ref: payload.ref ?? null,
        reasons: Array.isArray(payload.reasons) ? payload.reasons : [],
        createdAt: Number(r.created_at),
      }
      entries.push(entry)

      const existing = grouped.get(scopeKey)
      if (!existing) {
        grouped.set(scopeKey, {
          scopeKey,
          count: 1,
          latestTitle: entry.title,
          latestAt: entry.createdAt,
          refs: entry.ref ? [entry.ref] : [],
          reasons: new Set(entry.reasons),
        })
      } else {
        existing.count += 1
        if (entry.ref && !existing.refs.includes(entry.ref)) {
          existing.refs.push(entry.ref)
        }
        for (const reason of entry.reasons) existing.reasons.add(reason)
      }
    }

    return {
      day,
      totalCount: entries.length,
      byScope: [...grouped.values()].map((g) => ({
        scopeKey: g.scopeKey,
        count: g.count,
        latestTitle: g.latestTitle,
        latestAt: g.latestAt,
        refs: g.refs,
        reasons: [...g.reasons],
      })),
      entries,
    }
  }

  // ---- Unified Attention Evaluation ----

  evaluate(
    input: AttentionInput,
    opts: { recordLedger?: boolean; enforceCalibration?: boolean } = {},
  ): AttentionDecision {
    const now = input.now ?? this.nowMs()
    const isP0 = isStrictP0Whitelisted(input)
    const vipWeight = this.lookupVipWeight(input.owner, input)
    const intentWeight = this.computeIntentWeight(input.intent)
    const urgency = this.computeUrgency({ ...input, isP0 })
    const confidence = normalizeConfidence(input.confidence)
    const baseScore = vipWeight * intentWeight * urgency * confidence
    let score = Number(baseScore.toFixed(4))

    // Apply contextual Beta-Bernoulli smoothing when category/sender/app feedback exists
    if (!isP0 && (input.category || input.senderId || input.appContext)) {
      const posterior = this.getFeedbackPosterior(input.owner, {
        category: input.category,
        senderId: input.senderId,
        appContext: input.appContext,
        nowMs: now,
      })
      if (posterior.total >= 3) {
        const multiplier = 0.5 + posterior.posteriorMean // [0.5 .. 1.5]
        score = Number((baseScore * multiplier).toFixed(4))
      }
    }

    const rawChannel: AttentionChannel = isP0 ? 'interrupt' : this.scoreToChannel(score)
    let channel: AttentionChannel = rawChannel
    let wouldInterrupt = rawChannel === 'interrupt'
    let calibrationPending = false
    let quotaExceeded = false
    const suppressedBy: string[] = []
    const reasons: string[] = []

    if (isP0) {
      reasons.push('P0 紧急告警穿透')
    } else {
      reasons.push(
        `注意力评分 ${score}（VIP ${vipWeight} × 意图 ${intentWeight} × 紧迫 ${urgency} × 置信度 ${confidence}）`,
      )
    }

    if (input.demoteSteps && input.demoteSteps > 0) {
      const prev = channel
      channel = demoteChannel(channel, input.demoteSteps)
      if (prev !== channel) {
        reasons.push(`策略降权（-${input.demoteSteps} 档）`)
      }
    }

    if (this.config.p0OnlyOutsideActiveHours && !this.isWithinActiveHours(now) && !isP0) {
      if (channel === 'interrupt' || channel === 'decide') {
        suppressedBy.push('outside_active_hours')
        channel = 'digest'
        reasons.push('非工作时段（仅放行 P0，其余归入摘要）')
      }
    }

    // Presence & focus suppression (non-P0)
    const storedPresence = this.getLatestPresenceSnapshot(input.owner)
    const effectivePresence: PresenceSnapshot | null = input.presence
      ? normalizePresenceSnapshot(input.owner, { ...(storedPresence ?? {}), ...input.presence }, now)
      : storedPresence
    const staleThresholdMs = this.config.macHeartbeatStaleSeconds * 1000
    const hasFreshPresence =
      Boolean(input.presence) ||
      (effectivePresence !== null &&
        effectivePresence.updatedAt > 0 &&
        now - effectivePresence.updatedAt >= 0 &&
        now - effectivePresence.updatedAt <= staleThresholdMs)

    if (hasFreshPresence && effectivePresence && !isP0) {
      if (effectivePresence.inMeeting) {
        if (channel === 'interrupt' || channel === 'decide') {
          suppressedBy.push('meeting')
          channel = 'digest'
          reasons.push('会议中暂缓非 P0 打断，归入摘要')
        }
      }
      if (effectivePresence.micActive && channel !== 'silent') {
        suppressedBy.push('mic_active')
        if (channel === 'interrupt' || channel === 'decide') {
          channel = 'digest'
          reasons.push('麦克风活跃中，非 P0 事项归入摘要')
        }
      }
      if (effectivePresence.locked) {
        if (channel === 'interrupt') {
          suppressedBy.push('screen_locked')
          channel = 'decide'
          reasons.push('屏幕锁定中，暂缓桌面打断')
        }
      }
      if (effectivePresence.idleSeconds >= this.config.macIdleSeconds) {
        if (channel === 'interrupt') {
          suppressedBy.push('hid_idle')
          channel = 'decide'
          reasons.push(`键鼠空闲 ${effectivePresence.idleSeconds}s，暂缓桌面打断`)
        }
      }
      if (isDeepCodingApp(effectivePresence.frontApp) && !effectivePresence.inMeeting) {
        const prev = channel
        channel = demoteChannel(channel, 1)
        if (prev !== channel) {
          suppressedBy.push('deep_coding')
          reasons.push(`深度编码中（${effectivePresence.frontApp}）降权一档`)
        }
      }
      if (effectivePresence.focus.length > 0 && channel !== 'silent') {
        const prev = channel
        channel = demoteChannel(channel, 1)
        if (prev !== channel) {
          suppressedBy.push('focus_mode')
          reasons.push(`专注模式（${effectivePresence.focus}）降权一档`)
        }
      }
    }

    // Cooldown suppression -> NEVER silently dropped; coalesced into digest!
    if (input.cooldownSuppressed && !isP0 && channel !== 'silent') {
      suppressedBy.push('cooldown')
      channel = 'digest'
      reasons.push('冷却期内合并至摘要（绝不静默丢弃）')
    }

    // 7-day calibration gate (>=80% positive unlocks interrupts; otherwise digest-only)
    const enforceCal = opts.enforceCalibration !== false
    if (enforceCal && !isP0 && (channel === 'interrupt' || channel === 'decide')) {
      const cal = this.getCalibrationStatus(ownerOrFallback(input.owner), now)
      if (!cal.unlocked) {
        calibrationPending = true
        if (channel === 'interrupt') wouldInterrupt = true
        channel = 'digest'
        suppressedBy.push('calibration_gate')
        const pct = Math.round(cal.positiveRate * 100)
        reasons.push(
          `7日校准门控中（${cal.totalSamples}/${cal.minSamples} 样本，点赞率 ${pct}% < 80%，仅入摘要）`,
        )
      }
    }

    // Daily interrupt quota (default 8/workday; P0 breaks through)
    if (channel === 'interrupt' && !isP0) {
      const day = formatAttentionDay(now, this.config.timeZone)
      const used = this.getDailyInterruptCount(input.owner, day)
      const cap = this.config.interruptPerWorkday
      if (used >= cap) {
        quotaExceeded = true
        wouldInterrupt = true
        channel = 'digest'
        suppressedBy.push('daily_quota')
        reasons.push(`今日打断配额已满（${used}/${cap}），合并至摘要`)
      }
    }

    const delivery = this.selectDeliveryTarget(input.owner, input.presence, now)
    let coalescedDigestId: string | undefined

    if (opts.recordLedger !== false) {
      if (channel === 'interrupt') {
        this.recordInterrupt(input.owner, {
          scopeKey: input.scopeKey,
          delivery,
          score,
          isP0,
          ref: input.ref,
          title: input.title,
          nowMs: now,
        })
      } else if (suppressedBy.length > 0 || wouldInterrupt) {
        coalescedDigestId = this.recordCoalescedDigest(input.owner, {
          scopeKey: input.scopeKey ?? 'general',
          channel,
          score,
          title: input.title ?? input.ref ?? '待处理通知',
          ref: input.ref ?? null,
          reasons,
          nowMs: now,
        })
      }
    }

    return {
      vipWeight,
      intentWeight,
      urgency,
      confidence,
      score,
      rawChannel,
      channel,
      wouldInterrupt,
      calibrationPending,
      quotaExceeded,
      suppressedBy,
      ...(coalescedDigestId !== undefined ? { coalescedDigestId } : {}),
      delivery,
      reasons,
    }
  }
}

function ownerOrFallback(owner: string): string {
  return owner.trim() || 'owner'
}
