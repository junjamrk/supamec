import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from '../storage/migrations.ts'

export type RoutineKind = 'cron' | 'event' | 'watch_diff' | 'sla_due' | 'daily_checkin'
export type RoutineState = 'active' | 'paused' | 'parked'
export type SlaEscalationStep = 'T-2h' | 'T' | 'T+24h'
export type SlaEscalationTone = 'soft' | 'standard' | 'draft_reminder'

export const DAILY_CHECKIN_ALLOWED_TOOLS = ['ask_user', 'NO_RESPONSE'] as const
export type DailyCheckinTool = (typeof DAILY_CHECKIN_ALLOWED_TOOLS)[number]

export const CHECKIN_IDLE_THRESHOLD_MS = 12 * 3_600_000
export const CHECKIN_MIN_INTERVAL_MS = 24 * 3_600_000
export const CHECKIN_FAILURE_COOLDOWN_MS = 7 * 86_400_000
export const CHECKIN_AUTO_PARK_MS = 14 * 86_400_000
export const CHECKIN_SCAN_INTERVAL_MS = 3_600_000
export const SLA_SOFT_WINDOW_MS = 2 * 3_600_000
export const SLA_DRAFT_REMINDER_OVERDUE_MS = 24 * 3_600_000

export const ROUTINES_AND_ATTENTION_SQL = `
  CREATE TABLE IF NOT EXISTS routines (
    routine_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    agent_spec_id TEXT REFERENCES agent_specs(spec_id) ON DELETE SET NULL,
    kind TEXT NOT NULL CHECK (kind IN ('cron','event','watch_diff','sla_due','daily_checkin')),
    title TEXT NOT NULL,
    schedule_expr TEXT,
    match_json TEXT,
    state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','paused','parked')),
    calibration_started_at INTEGER,
    calibration_positive INTEGER NOT NULL DEFAULT 0,
    calibration_total INTEGER NOT NULL DEFAULT 0,
    last_run_at INTEGER,
    last_occurrence_key TEXT,
    last_baseline_hash TEXT,
    last_failure_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS attention_ledger (
    entry_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    day TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('interrupt','coalesced_digest','calibration_sample','presence_snapshot')),
    scope_key TEXT,
    channel TEXT CHECK (channel IN ('silent','digest','decide','interrupt')),
    delivery TEXT CHECK (delivery IN ('mac','remote')),
    score REAL,
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_attention_day_kind ON attention_ledger(owner, day, kind, created_at DESC);
`

export const routinesAndAttentionMigration: Migration = {
  id: '036-routines-and-attention',
  dependsOn: ['028-proactivity-and-desk', '033-harness-v3-fixes'],
  sql: ROUTINES_AND_ATTENTION_SQL,
}

export function ensureRoutinesAndAttentionSchema(db: DatabaseSync): void {
  db.exec(ROUTINES_AND_ATTENTION_SQL)
}

export interface RoutineMatchConfig {
  eventKind?: string
  source?: string
  stream?: string
  category?: string
  sender?: string
  textPattern?: string
  cooldownMs?: number
  timeZone?: string
  wakeOnFirst?: boolean
  [key: string]: unknown
}

export interface RoutineRecord {
  routineId: string
  owner: string
  agentSpecId: string | null
  kind: RoutineKind
  title: string
  scheduleExpr: string | null
  match: RoutineMatchConfig | null
  state: RoutineState
  calibrationStartedAt: number | null
  calibrationPositive: number
  calibrationTotal: number
  lastRunAt: number | null
  lastOccurrenceKey: string | null
  lastBaselineHash: string | null
  lastFailureAt: number | null
  createdAt: number
  updatedAt: number
}

export interface CreateRoutineInput {
  routineId?: string
  owner: string
  agentSpecId?: string | null
  kind: RoutineKind
  title: string
  scheduleExpr?: string | null
  match?: RoutineMatchConfig | null
  state?: RoutineState
  nowMs?: number
}

export interface UpdateRoutineInput {
  title?: string
  agentSpecId?: string | null
  scheduleExpr?: string | null
  match?: RoutineMatchConfig | null
  state?: RoutineState
  lastBaselineHash?: string | null
  nowMs?: number
}

export interface CronTickResult {
  routineId: string
  occurrenceKey: string
  executed: boolean
  skippedReason?: 'not_due' | 'duplicate_occurrence' | 'previous_round_active' | 'inactive'
}

export interface EventTriggerInput {
  eventId?: string
  kind: string
  source?: string
  stream?: string
  category?: string
  sender?: string
  text?: string
  payload?: Record<string, unknown>
}

export interface EventDispatchResult {
  routineId: string
  matched: boolean
  executed: boolean
  skippedReason?: 'not_matched' | 'previous_round_active' | 'cooldown' | 'inactive'
}

export interface WatchDiffResult<T = unknown> {
  routineId: string
  changed: boolean
  woken: boolean
  llmInvoked: boolean
  previousHash: string | null
  currentHash: string
  snapshot?: T
}

export interface SlaCandidateItem {
  itemId: string
  source: 'watch' | 'funnel_candidate' | 'custom'
  title: string
  dueAtMs: number
  stream?: string | null
  entityKey?: string | null
  counterparty?: string | null
}

export interface SlaEscalationResult {
  itemId: string
  source: SlaCandidateItem['source']
  title: string
  step: SlaEscalationStep
  tone: SlaEscalationTone
  dueAtIso: string
  emitted: boolean
  channel?: 'digest' | 'decide' | 'interrupt'
  suppressedBy?: string[]
  draftReminderText?: string
}

export interface DailyCheckinItem {
  itemId: string
  routineId?: string
  title: string
  stream?: string | null
  idleSinceMs: number
  lastCheckedAtMs?: number | null
  lastFailureAtMs?: number | null
  context?: Record<string, unknown>
}

export interface DailyCheckinOutcome {
  itemId: string
  routineId?: string
  action: 'ask_user' | 'no_response' | 'parked' | 'skipped'
  reason: string
  allowedTools: readonly DailyCheckinTool[]
  deliveredToInbox?: boolean
  message?: string
}

export interface FollowupWatchCapsule {
  capsuleId: string
  kind: 'watch_confirmation'
  title: string
  followupKind: 'waiting_reply' | 'commitment_followup'
  target: string | null
  dueAt: string | null
  quote: string
  watchSpec: {
    subject: string
    predicateKind: 'elapsed'
    dueAt: string | null
    target: string | null
  }
  confirmAction: {
    label: string
    endpoint: string
    payload: Record<string, unknown>
  }
  dismissAction: {
    label: string
  }
  reason: string
}

export interface OutboundFollowupDetection {
  detected: boolean
  kind: 'waiting_reply' | 'commitment_followup' | null
  dueAt: string | null
  summary: string
  capsule: FollowupWatchCapsule | null
}

function stableCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableCanonicalJson(v)).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableCanonicalJson(v)}`).join(',')}}`
}

export function hashWatchSnapshot(snapshot: unknown): string {
  return createHash('sha256').update(stableCanonicalJson(snapshot), 'utf8').digest('hex')
}

function formatDayUtcOrZoned(tsMs: number, timeZone?: string): string {
  if (!timeZone) {
    return new Date(tsMs).toISOString().slice(0, 10)
  }
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  return fmt.format(new Date(tsMs))
}

function zonedDateParts(tsMs: number, timeZone = 'UTC'): {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  dayOfWeek: number
} {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    calendar: 'iso8601',
    numberingSystem: 'latn',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  })
  const map = new Map(fmt.formatToParts(new Date(tsMs)).map((p) => [p.type, p.value]))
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
    year: Number(map.get('year') ?? 1970),
    month: Number(map.get('month') ?? 1),
    day: Number(map.get('day') ?? 1),
    hour: Number(map.get('hour') ?? 0) % 24,
    minute: Number(map.get('minute') ?? 0),
    dayOfWeek: weekdayMap[map.get('weekday') ?? ''] ?? new Date(tsMs).getUTCDay(),
  }
}

function matchCronField(expr: string, value: number, min: number, max: number): boolean {
  const trimmed = expr.trim()
  if (trimmed === '*') return true
  const parts = trimmed.split(',')
  for (const part of parts) {
    const seg = part.trim()
    if (!seg) continue
    if (seg.startsWith('*/')) {
      const step = Number(seg.slice(2))
      if (Number.isInteger(step) && step > 0 && (value - min) % step === 0) {
        return true
      }
      continue
    }
    if (seg.includes('-')) {
      const [rangePart, stepPart] = seg.split('/')
      const [loRaw, hiRaw] = (rangePart ?? '').split('-')
      const lo = Number(loRaw)
      const hi = Number(hiRaw)
      const step = stepPart ? Number(stepPart) : 1
      if (
        Number.isInteger(lo) &&
        Number.isInteger(hi) &&
        Number.isInteger(step) &&
        step > 0 &&
        lo >= min &&
        hi <= max &&
        value >= lo &&
        value <= hi &&
        (value - lo) % step === 0
      ) {
        return true
      }
      continue
    }
    const exact = Number(seg)
    if (Number.isInteger(exact) && exact === value) {
      return true
    }
  }
  return false
}

export function evaluateCronMatch(
  scheduleExpr: string,
  nowMs: number,
  timeZone = 'UTC',
): { matches: boolean; occurrenceIso: string } {
  const truncated = Math.floor(nowMs / 60_000) * 60_000
  const occurrenceIso = new Date(truncated).toISOString()
  const expr = scheduleExpr.trim()
  if (!expr) return { matches: false, occurrenceIso }

  const p = zonedDateParts(truncated, timeZone)

  if (expr === '@hourly') {
    return { matches: p.minute === 0, occurrenceIso }
  }
  if (expr === '@daily') {
    return { matches: p.hour === 0 && p.minute === 0, occurrenceIso }
  }
  const hhmm = /^(\d{1,2}):(\d{2})$/u.exec(expr)
  if (hhmm) {
    const h = Number(hhmm[1])
    const m = Number(hhmm[2])
    return { matches: p.hour === h && p.minute === m, occurrenceIso }
  }
  const everyMatch = /^@every\s+(\d+)\s*(m|min|h|hr)$/iu.exec(expr)
  if (everyMatch) {
    const n = Math.max(1, Number(everyMatch[1]))
    const unit = (everyMatch[2] ?? 'm').toLowerCase()
    const totalMinutes = Math.floor(truncated / 60_000)
    const stepMinutes = unit.startsWith('h') ? n * 60 : n
    return { matches: totalMinutes % stepMinutes === 0, occurrenceIso }
  }

  const fields = expr.split(/\s+/u)
  if (fields.length !== 5) {
    return { matches: false, occurrenceIso }
  }
  const [fMin, fHour, fDom, fMonth, fDow] = fields as [string, string, string, string, string]
  const dowMatch =
    matchCronField(fDow, p.dayOfWeek, 0, 7) ||
    (p.dayOfWeek === 0 && matchCronField(fDow, 7, 0, 7))
  const matches =
    matchCronField(fMin, p.minute, 0, 59) &&
    matchCronField(fHour, p.hour, 0, 23) &&
    matchCronField(fDom, p.day, 1, 31) &&
    matchCronField(fMonth, p.month, 1, 12) &&
    dowMatch
  return { matches, occurrenceIso }
}

const OUTBOUND_WAITING_PATTERNS = [
  /(?:等|等待)(?:你|你们|对方|他|她)?.{0,12}(?:回复|确认|反馈|审批|消息)/iu,
  /(?:麻烦|请|烦请).{0,16}(?:确认|看下|看看|核对|过一下|review|审批|反馈)/iu,
  /(?:发给你了|同步给你|提交给你|已发).{0,20}(?:确认|看下|回复|反馈)/iu,
  /(?:please|kindly)\s+(?:confirm|review|check|approve|let me know)/iu,
  /(?:waiting\s+(?:for|on)|let me know when|ping me once)/iu,
]

const OUTBOUND_COMMITMENT_PATTERNS = [
  /(?:我|这边)(?:今天|明早|明天|下午|晚上|周[一二三四五六日天]|下周|稍后|晚点).{0,16}(?:发你|给你|同步|处理|搞定|回复|提交|确认)/iu,
  /(?:i'll|i will|will)\s+(?:send|share|follow up|check|get back|update|confirm)/iu,
]

function extractFollowupDueIso(text: string, nowMs: number): string | null {
  const isoMatch = /\b(20\d{2}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?)?)\b/u.exec(text)
  if (isoMatch?.[1]) {
    const parsed = Date.parse(isoMatch[1])
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  const base = new Date(nowMs)
  if (/(?:明早|明天上午|tomorrow\s+morning)/iu.test(text)) {
    const d = new Date(base.getTime() + 86_400_000)
    d.setUTCHours(2, 0, 0, 0) // 10:00 +08:00
    return d.toISOString()
  }
  if (/(?:明天下午|tomorrow\s+afternoon)/iu.test(text)) {
    const d = new Date(base.getTime() + 86_400_000)
    d.setUTCHours(7, 0, 0, 0) // 15:00 +08:00
    return d.toISOString()
  }
  if (/(?:明天|tomorrow)/iu.test(text)) {
    const d = new Date(base.getTime() + 86_400_000)
    d.setUTCHours(10, 0, 0, 0)
    return d.toISOString()
  }
  if (/(?:今天|下班前|today|eod)/iu.test(text)) {
    const d = new Date(base)
    d.setUTCHours(10, 0, 0, 0)
    if (d.getTime() < nowMs) d.setTime(nowMs + 2 * 3_600_000)
    return d.toISOString()
  }
  if (/周五|friday/iu.test(text)) {
    const day = base.getUTCDay()
    const delta = (5 - day + 7) % 7 || 7
    const d = new Date(base.getTime() + delta * 86_400_000)
    d.setUTCHours(10, 0, 0, 0)
    return d.toISOString()
  }
  return null
}

/**
 * Sniffs outbound message text for follow-up / reply-wait / commitment intents and builds
 * a 1-click white-box watch confirmation capsule (NEVER silently creates a watch or sends messages).
 */
export function detectOutboundFollowupIntent(input: {
  text: string
  target?: string | null
  stream?: string | null
  nowMs?: number
}): OutboundFollowupDetection {
  const text = input.text.trim()
  const nowMs = input.nowMs ?? Date.now()
  if (!text) {
    return { detected: false, kind: null, dueAt: null, summary: '', capsule: null }
  }

  const isWaiting = OUTBOUND_WAITING_PATTERNS.some((re) => re.test(text))
  const isCommitment = !isWaiting && OUTBOUND_COMMITMENT_PATTERNS.some((re) => re.test(text))

  if (!isWaiting && !isCommitment) {
    return { detected: false, kind: null, dueAt: null, summary: '', capsule: null }
  }

  const kind: 'waiting_reply' | 'commitment_followup' = isWaiting ? 'waiting_reply' : 'commitment_followup'
  const dueAt = extractFollowupDueIso(text, nowMs)
  const target = input.target ?? input.stream ?? null
  const snippet = text.replace(/\s+/gu, ' ').slice(0, 60)
  const summary =
    kind === 'waiting_reply'
      ? `跟进对方回复：${snippet}`
      : `跟进我的承诺：${snippet}`

  const capsuleId = `cap_${createHash('sha256').update(`${kind}|${target ?? ''}|${snippet}`).digest('hex').slice(0, 16)}`
  const capsule: FollowupWatchCapsule = {
    capsuleId,
    kind: 'watch_confirmation',
    title: kind === 'waiting_reply' ? '是否建立跟进提醒（等待对方回复）？' : '是否建立自我履约提醒？',
    followupKind: kind,
    target,
    dueAt,
    quote: text.slice(0, 200),
    watchSpec: {
      subject: summary,
      predicateKind: 'elapsed',
      dueAt,
      target,
    },
    confirmAction: {
      label: '一键开启跟进 Watch',
      endpoint: '/api/routines',
      payload: {
        kind: 'sla_due',
        title: summary,
        match: {
          followupKind: kind,
          target,
          dueAt,
        },
      },
    },
    dismissAction: {
      label: '暂不关注',
    },
    reason: kind === 'waiting_reply' ? '检测到你发出待对方确认/回复的消息' : '检测到你作出了带时间窗口的承诺',
  }

  return {
    detected: true,
    kind,
    dueAt,
    summary,
    capsule,
  }
}

export class RoutineScheduler {
  private readonly db: DatabaseSync
  private readonly nowMs: () => number
  private readonly activeRounds = new Set<string>()
  private lastCheckinScanAt = 0

  constructor(db: DatabaseSync, opts: { nowMs?: () => number } = {}) {
    this.db = db
    this.nowMs = opts.nowMs ?? (() => Date.now())
    ensureRoutinesAndAttentionSchema(this.db)
  }

  private mapRoutine(row: Record<string, unknown>): RoutineRecord {
    let match: RoutineMatchConfig | null = null
    if (typeof row.match_json === 'string' && row.match_json.trim()) {
      try {
        match = JSON.parse(row.match_json) as RoutineMatchConfig
      } catch {
        match = null
      }
    }
    return {
      routineId: String(row.routine_id),
      owner: String(row.owner),
      agentSpecId: row.agent_spec_id == null ? null : String(row.agent_spec_id),
      kind: String(row.kind) as RoutineKind,
      title: String(row.title),
      scheduleExpr: row.schedule_expr == null ? null : String(row.schedule_expr),
      match,
      state: String(row.state) as RoutineState,
      calibrationStartedAt: row.calibration_started_at == null ? null : Number(row.calibration_started_at),
      calibrationPositive: Number(row.calibration_positive ?? 0),
      calibrationTotal: Number(row.calibration_total ?? 0),
      lastRunAt: row.last_run_at == null ? null : Number(row.last_run_at),
      lastOccurrenceKey: row.last_occurrence_key == null ? null : String(row.last_occurrence_key),
      lastBaselineHash: row.last_baseline_hash == null ? null : String(row.last_baseline_hash),
      lastFailureAt: row.last_failure_at == null ? null : Number(row.last_failure_at),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  createRoutine(input: CreateRoutineInput): RoutineRecord {
    ensureRoutinesAndAttentionSchema(this.db)
    const now = input.nowMs ?? this.nowMs()
    const routineId = input.routineId?.trim() || `rtn_${randomUUID()}`
    const matchJson = input.match ? JSON.stringify(input.match) : null
    const state: RoutineState = input.state ?? 'active'
    this.db
      .prepare(
        `INSERT INTO routines (
          routine_id, owner, agent_spec_id, kind, title, schedule_expr, match_json, state,
          calibration_started_at, calibration_positive, calibration_total,
          last_run_at, last_occurrence_key, last_baseline_hash, last_failure_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, NULL, NULL, NULL, NULL, ?, ?)`,
      )
      .run(
        routineId,
        input.owner,
        input.agentSpecId ?? null,
        input.kind,
        input.title,
        input.scheduleExpr ?? null,
        matchJson,
        state,
        now,
        now,
      )
    return this.getRoutine(routineId)!
  }

  getRoutine(routineId: string): RoutineRecord | null {
    const row = this.db.prepare('SELECT * FROM routines WHERE routine_id = ?').get(routineId)
    return row ? this.mapRoutine(row) : null
  }

  listRoutines(
    owner: string,
    opts: { kind?: RoutineKind; state?: RoutineState } = {},
  ): RoutineRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM routines
         WHERE owner = ?
           AND (? IS NULL OR kind = ?)
           AND (? IS NULL OR state = ?)
         ORDER BY created_at ASC, routine_id ASC`,
      )
      .all(owner, opts.kind ?? null, opts.kind ?? null, opts.state ?? null, opts.state ?? null)
    return rows.map((r) => this.mapRoutine(r))
  }

  updateRoutine(routineId: string, patch: UpdateRoutineInput): RoutineRecord | null {
    const existing = this.getRoutine(routineId)
    if (!existing) return null
    const now = patch.nowMs ?? this.nowMs()
    const nextTitle = patch.title ?? existing.title
    const nextSpecId = patch.agentSpecId !== undefined ? patch.agentSpecId : existing.agentSpecId
    const nextExpr = patch.scheduleExpr !== undefined ? patch.scheduleExpr : existing.scheduleExpr
    const nextMatchJson =
      patch.match !== undefined
        ? patch.match
          ? JSON.stringify(patch.match)
          : null
        : existing.match
          ? JSON.stringify(existing.match)
          : null
    const nextState = patch.state ?? existing.state
    const nextHash = patch.lastBaselineHash !== undefined ? patch.lastBaselineHash : existing.lastBaselineHash

    this.db
      .prepare(
        `UPDATE routines
         SET title = ?, agent_spec_id = ?, schedule_expr = ?, match_json = ?, state = ?, last_baseline_hash = ?, updated_at = ?
         WHERE routine_id = ?`,
      )
      .run(nextTitle, nextSpecId, nextExpr, nextMatchJson, nextState, nextHash, now, routineId)
    return this.getRoutine(routineId)
  }

  deleteRoutine(owner: string, routineId: string): boolean {
    const res = this.db.prepare('DELETE FROM routines WHERE owner = ? AND routine_id = ?').run(owner, routineId)
    return Number(res.changes) > 0
  }

  markRoundActive(routineId: string): void {
    this.activeRounds.add(routineId)
  }

  markRoundFinished(routineId: string): void {
    this.activeRounds.delete(routineId)
  }

  isRoundActive(routineId: string): boolean {
    return this.activeRounds.has(routineId)
  }

  recordFailure(routineId: string, at = this.nowMs()): RoutineRecord | null {
    this.db
      .prepare('UPDATE routines SET last_failure_at = ?, last_run_at = ?, updated_at = ? WHERE routine_id = ?')
      .run(at, at, at, routineId)
    return this.getRoutine(routineId)
  }

  recordSuccess(routineId: string, at = this.nowMs()): RoutineRecord | null {
    this.db
      .prepare('UPDATE routines SET last_run_at = ?, updated_at = ? WHERE routine_id = ?')
      .run(at, at, routineId)
    return this.getRoutine(routineId)
  }

  // ---- Trigger Kind 1: cron ----

  async runCronTick(
    owner: string,
    nowMs = this.nowMs(),
    opts: {
      timeZone?: string
      isPreviousRoundActive?: (routine: RoutineRecord) => boolean
      onTrigger?: (routine: RoutineRecord, occurrenceIso: string) => Promise<void> | void
    } = {},
  ): Promise<CronTickResult[]> {
    const routines = this.listRoutines(owner, { kind: 'cron' })
    const results: CronTickResult[] = []

    for (const routine of routines) {
      if (routine.state !== 'active') {
        results.push({
          routineId: routine.routineId,
          occurrenceKey: '',
          executed: false,
          skippedReason: 'inactive',
        })
        continue
      }
      if (!routine.scheduleExpr) {
        results.push({
          routineId: routine.routineId,
          occurrenceKey: '',
          executed: false,
          skippedReason: 'not_due',
        })
        continue
      }

      const tz = routine.match?.timeZone ?? opts.timeZone ?? 'UTC'
      const { matches, occurrenceIso } = evaluateCronMatch(routine.scheduleExpr, nowMs, tz)
      if (!matches) {
        results.push({
          routineId: routine.routineId,
          occurrenceKey: occurrenceIso,
          executed: false,
          skippedReason: 'not_due',
        })
        continue
      }

      if (routine.lastOccurrenceKey === occurrenceIso) {
        results.push({
          routineId: routine.routineId,
          occurrenceKey: occurrenceIso,
          executed: false,
          skippedReason: 'duplicate_occurrence',
        })
        continue
      }

      if (this.activeRounds.has(routine.routineId) || opts.isPreviousRoundActive?.(routine)) {
        results.push({
          routineId: routine.routineId,
          occurrenceKey: occurrenceIso,
          executed: false,
          skippedReason: 'previous_round_active',
        })
        continue
      }

      this.db
        .prepare(
          `UPDATE routines
           SET last_occurrence_key = ?, last_run_at = ?, updated_at = ?
           WHERE routine_id = ?`,
        )
        .run(occurrenceIso, nowMs, nowMs, routine.routineId)

      if (opts.onTrigger) {
        this.activeRounds.add(routine.routineId)
        try {
          await opts.onTrigger(this.getRoutine(routine.routineId)!, occurrenceIso)
        } finally {
          this.activeRounds.delete(routine.routineId)
        }
      }

      results.push({
        routineId: routine.routineId,
        occurrenceKey: occurrenceIso,
        executed: true,
      })
    }

    return results
  }

  // ---- Trigger Kind 2: event ----

  async dispatchEvent(
    owner: string,
    event: EventTriggerInput,
    nowMs = this.nowMs(),
    opts: {
      onTrigger?: (routine: RoutineRecord, event: EventTriggerInput) => Promise<void> | void
    } = {},
  ): Promise<EventDispatchResult[]> {
    const routines = this.listRoutines(owner, { kind: 'event' })
    const results: EventDispatchResult[] = []

    for (const routine of routines) {
      if (routine.state !== 'active') {
        results.push({
          routineId: routine.routineId,
          matched: false,
          executed: false,
          skippedReason: 'inactive',
        })
        continue
      }

      const m = routine.match ?? {}
      const matchesKind = !m.eventKind || m.eventKind === event.kind
      const matchesSource = !m.source || m.source === event.source
      const matchesStream = !m.stream || m.stream === event.stream
      const matchesCategory = !m.category || m.category === event.category
      const matchesSender = !m.sender || m.sender === event.sender
      let matchesText = true
      if (m.textPattern) {
        try {
          matchesText = new RegExp(m.textPattern, 'u').test(event.text ?? '')
        } catch {
          matchesText = (event.text ?? '').includes(m.textPattern)
        }
      }
      const matched = matchesKind && matchesSource && matchesStream && matchesCategory && matchesSender && matchesText
      if (!matched) {
        results.push({
          routineId: routine.routineId,
          matched: false,
          executed: false,
          skippedReason: 'not_matched',
        })
        continue
      }

      if (this.activeRounds.has(routine.routineId)) {
        results.push({
          routineId: routine.routineId,
          matched: true,
          executed: false,
          skippedReason: 'previous_round_active',
        })
        continue
      }

      const cooldownMs = typeof m.cooldownMs === 'number' && m.cooldownMs > 0 ? m.cooldownMs : 0
      if (cooldownMs > 0 && routine.lastRunAt !== null && nowMs - routine.lastRunAt < cooldownMs) {
        results.push({
          routineId: routine.routineId,
          matched: true,
          executed: false,
          skippedReason: 'cooldown',
        })
        continue
      }

      const occurrenceKey = event.eventId ?? `evt:${nowMs}:${randomUUID().slice(0, 8)}`
      this.db
        .prepare('UPDATE routines SET last_run_at = ?, last_occurrence_key = ?, updated_at = ? WHERE routine_id = ?')
        .run(nowMs, occurrenceKey, nowMs, routine.routineId)

      if (opts.onTrigger) {
        this.activeRounds.add(routine.routineId)
        try {
          await opts.onTrigger(this.getRoutine(routine.routineId)!, event)
        } finally {
          this.activeRounds.delete(routine.routineId)
        }
      }

      results.push({
        routineId: routine.routineId,
        matched: true,
        executed: true,
      })
    }

    return results
  }

  // ---- Trigger Kind 3: watch_diff (zero LLM/token wake when unchanged) ----

  async evaluateWatchDiff<T>(
    routineId: string,
    fetchSnapshot: () => Promise<T> | T,
    opts: {
      nowMs?: number
      onDiff?: (change: {
        routine: RoutineRecord
        previousHash: string | null
        currentHash: string
        snapshot: T
      }) => Promise<void> | void
    } = {},
  ): Promise<WatchDiffResult<T>> {
    const routine = this.getRoutine(routineId)
    if (!routine) {
      throw new Error(`Routine not found: ${routineId}`)
    }
    if (routine.state !== 'active') {
      const currentHash = routine.lastBaselineHash ?? ''
      return {
        routineId,
        changed: false,
        woken: false,
        llmInvoked: false,
        previousHash: routine.lastBaselineHash,
        currentHash,
      }
    }

    const now = opts.nowMs ?? this.nowMs()
    const snapshot = await fetchSnapshot()
    const currentHash = hashWatchSnapshot(snapshot)
    const previousHash = routine.lastBaselineHash

    if (previousHash === currentHash) {
      this.db
        .prepare('UPDATE routines SET last_run_at = ?, updated_at = ? WHERE routine_id = ?')
        .run(now, now, routineId)
      return {
        routineId,
        changed: false,
        woken: false,
        llmInvoked: false,
        previousHash,
        currentHash,
      }
    }

    const wakeOnFirst = routine.match?.wakeOnFirst !== false
    const shouldWake = previousHash !== null || wakeOnFirst

    this.db
      .prepare('UPDATE routines SET last_baseline_hash = ?, last_run_at = ?, updated_at = ? WHERE routine_id = ?')
      .run(currentHash, now, now, routineId)

    let llmInvoked = false
    if (shouldWake && opts.onDiff) {
      this.activeRounds.add(routineId)
      try {
        await opts.onDiff({
          routine: this.getRoutine(routineId)!,
          previousHash,
          currentHash,
          snapshot,
        })
        llmInvoked = true
      } finally {
        this.activeRounds.delete(routineId)
      }
    }

    return {
      routineId,
      changed: true,
      woken: shouldWake,
      llmInvoked,
      previousHash,
      currentHash,
      snapshot,
    }
  }

  // ---- Trigger Kind 4: sla_due (Watch + funnel_candidates.due_at, 3-step ladder T-2h -> T -> T+24h) ----

  collectSlaCandidates(owner: string): SlaCandidateItem[] {
    const items: SlaCandidateItem[] = []
    const hasTable = (name: string) =>
      Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))

    if (hasTable('funnel_candidates')) {
      const rows = this.db
        .prepare(
          `SELECT id, title, due_at, stream, entity_key, sender
           FROM funnel_candidates
           WHERE owner = ? AND state IN ('open', 'promoted') AND due_at IS NOT NULL`,
        )
        .all(owner)
      for (const r of rows) {
        const dueMs = Date.parse(String(r.due_at))
        if (!Number.isFinite(dueMs)) continue
        items.push({
          itemId: `fc:${String(r.id)}`,
          source: 'funnel_candidate',
          title: String(r.title),
          dueAtMs: dueMs,
          stream: r.stream == null ? null : String(r.stream),
          entityKey: r.entity_key == null ? null : String(r.entity_key),
          counterparty: r.sender == null ? null : String(r.sender),
        })
      }
    }

    if (hasTable('watches')) {
      const watchRows = this.db
        .prepare('SELECT id, project, data FROM watches WHERE owner = ?')
        .all(owner)
      for (const w of watchRows) {
        const watchId = String(w.id)
        let data: { dueAt?: string | number; title?: string; goalRef?: string; entity?: string; subject?: string } = {}
        try {
          data = JSON.parse(String(w.data)) as typeof data
        } catch {
          continue
        }
        let dueAtMs =
          typeof data.dueAt === 'number'
            ? data.dueAt
            : typeof data.dueAt === 'string'
              ? Date.parse(data.dueAt)
              : Number.NaN

        if (!Number.isFinite(dueAtMs) && hasTable('wake_jobs')) {
          const job = this.db
            .prepare(
              `SELECT MIN(run_at) AS next_due FROM wake_jobs
               WHERE watch_id = ? AND kind = 'due' AND status = 'pending'`,
            )
            .get(watchId) as { next_due?: number | null } | undefined
          if (job?.next_due != null) {
            dueAtMs = Number(job.next_due)
          }
        }
        if (!Number.isFinite(dueAtMs)) continue
        items.push({
          itemId: `watch:${watchId}`,
          source: 'watch',
          title: data.title ?? `${String(w.project)} · ${String(data.subject ?? watchId)}`,
          dueAtMs,
          entityKey: data.entity ?? null,
          stream: data.goalRef ?? null,
        })
      }
    }

    return items
  }

  private resolveSlaStep(dueAtMs: number, nowMs: number): { step: SlaEscalationStep; tone: SlaEscalationTone } | null {
    const remainingMs = dueAtMs - nowMs
    if (remainingMs > SLA_SOFT_WINDOW_MS) {
      return null
    }
    if (remainingMs > 0) {
      return { step: 'T-2h', tone: 'soft' }
    }
    const overdueMs = nowMs - dueAtMs
    if (overdueMs < SLA_DRAFT_REMINDER_OVERDUE_MS) {
      return { step: 'T', tone: 'standard' }
    }
    return { step: 'T+24h', tone: 'draft_reminder' }
  }

  private hasSlaEscalationRecorded(owner: string, scopeKey: string): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM attention_ledger WHERE owner = ? AND scope_key = ? LIMIT 1')
      .get(owner, scopeKey)
    return Boolean(row)
  }

  async runSlaDueScan(
    owner: string,
    nowMs = this.nowMs(),
    opts: {
      extraItems?: readonly SlaCandidateItem[]
      timeZone?: string
      interruptPerWorkday?: number
      enforceCalibration?: boolean
      isExplicitUrgentSla?: (item: SlaCandidateItem) => boolean
      onEscalate?: (escalation: SlaEscalationResult) => Promise<void> | void
    } = {},
  ): Promise<SlaEscalationResult[]> {
    ensureRoutinesAndAttentionSchema(this.db)
    const items = [...this.collectSlaCandidates(owner), ...(opts.extraItems ?? [])]
    const results: SlaEscalationResult[] = []
    const day = formatDayUtcOrZoned(nowMs, opts.timeZone)
    const quotaCap = Math.max(0, opts.interruptPerWorkday ?? 8)

    for (const item of items) {
      const resolved = this.resolveSlaStep(item.dueAtMs, nowMs)
      if (!resolved) continue
      const scopeKey = `sla:${item.itemId}:${resolved.step}`
      const alreadyEmitted = this.hasSlaEscalationRecorded(owner, scopeKey)
      const dueAtIso = new Date(item.dueAtMs).toISOString()

      const draftReminderText =
        resolved.step === 'T+24h'
          ? `【跟进提醒草稿】关于「${item.title}」（原定 ${dueAtIso} 到期，已超时 24h+），方便同步一下当前进展吗？`
          : undefined

      // T+24h draft reminders must NEVER blindly burn daily interrupt quota or bypass calibration gate.
      let ledgerKind: 'coalesced_digest' | 'interrupt' = 'coalesced_digest'
      let channel: 'digest' | 'decide' | 'interrupt' =
        resolved.step === 'T-2h' ? 'digest' : 'decide'
      const suppressedBy: string[] = []

      if (resolved.step === 'T+24h' && opts.isExplicitUrgentSla?.(item) === true) {
        const usedRow = this.db
          .prepare(
            `SELECT COUNT(*) AS count FROM attention_ledger
             WHERE owner = ? AND day = ? AND kind = 'interrupt'
               AND coalesce(json_extract(payload_json, '$.isP0'), 0) != 1`,
          )
          .get(owner, day) as { count?: number } | undefined
        const used = Number(usedRow?.count ?? 0)
        if (used >= quotaCap) {
          suppressedBy.push('daily_quota')
          channel = 'digest'
        } else if (opts.enforceCalibration === true) {
          const calRow = this.db
            .prepare(
              `SELECT COUNT(*) AS total,
                      SUM(CASE WHEN json_extract(payload_json, '$.positive') = 1 THEN 1 ELSE 0 END) AS positive
               FROM attention_ledger
               WHERE owner = ? AND kind = 'calibration_sample'`,
            )
            .get(owner) as { total?: number; positive?: number | null } | undefined
          const total = Number(calRow?.total ?? 0)
          const pos = Number(calRow?.positive ?? 0)
          if (total < 10 || pos / total < 0.8) {
            suppressedBy.push('calibration_gate')
            channel = 'digest'
          } else {
            ledgerKind = 'interrupt'
            channel = 'interrupt'
          }
        } else {
          ledgerKind = 'interrupt'
          channel = 'interrupt'
        }
      }

      const escalation: SlaEscalationResult = {
        itemId: item.itemId,
        source: item.source,
        title: item.title,
        step: resolved.step,
        tone: resolved.tone,
        dueAtIso,
        emitted: !alreadyEmitted,
        channel,
        ...(suppressedBy.length > 0 ? { suppressedBy } : {}),
        ...(draftReminderText !== undefined ? { draftReminderText } : {}),
      }

      if (!alreadyEmitted) {
        const entryId = `sla_${createHash('sha256').update(`${owner}|${scopeKey}`).digest('hex').slice(0, 20)}`
        this.db
          .prepare(
            `INSERT OR IGNORE INTO attention_ledger (
              entry_id, owner, day, kind, scope_key, channel, delivery, score, payload_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
          )
          .run(
            entryId,
            owner,
            day,
            ledgerKind,
            scopeKey,
            channel,
            JSON.stringify({
              itemId: item.itemId,
              source: item.source,
              title: item.title,
              step: resolved.step,
              tone: resolved.tone,
              dueAtIso,
              ...(draftReminderText ? { draftReminderText } : {}),
            }),
            nowMs,
          )
        await opts.onEscalate?.(escalation)
      }

      results.push(escalation)
    }

    return results
  }

  // ---- Trigger Kind 5: daily_checkin (hourly scan, >=12h idle, skip busy/<24h/<7d-failed, 14d auto-park, ask_user/NO_RESPONSE) ----

  async runDailyCheckinScan(
    owner: string,
    nowMs = this.nowMs(),
    opts: {
      items?: readonly DailyCheckinItem[]
      isBusy?: boolean
      forceScan?: boolean
      deliverToInbox?: boolean
      onDeliverInbox?: (outcome: DailyCheckinOutcome) => Promise<void> | void
      evaluateCheckin?: (args: {
        item: DailyCheckinItem
        allowedTools: readonly DailyCheckinTool[]
      }) => Promise<{ tool: DailyCheckinTool; message?: string }> | { tool: DailyCheckinTool; message?: string }
    } = {},
  ): Promise<DailyCheckinOutcome[]> {
    if (!opts.forceScan && this.lastCheckinScanAt > 0 && nowMs - this.lastCheckinScanAt < CHECKIN_SCAN_INTERVAL_MS) {
      return []
    }
    this.lastCheckinScanAt = nowMs

    const dbRoutines = this.listRoutines(owner, { kind: 'daily_checkin', state: 'active' })
    const items: DailyCheckinItem[] = [
      ...(opts.items ?? []),
      ...dbRoutines
        .filter((r) => !(opts.items ?? []).some((i) => i.routineId === r.routineId))
        .map((r) => ({
          itemId: r.routineId,
          routineId: r.routineId,
          title: r.title,
          idleSinceMs: r.lastRunAt ?? r.createdAt,
          lastCheckedAtMs: r.lastRunAt,
          lastFailureAtMs: r.lastFailureAt,
        })),
    ]

    const outcomes: DailyCheckinOutcome[] = []

    for (const item of items) {
      const idleMs = nowMs - item.idleSinceMs
      if (idleMs < CHECKIN_IDLE_THRESHOLD_MS) {
        outcomes.push({
          itemId: item.itemId,
          ...(item.routineId ? { routineId: item.routineId } : {}),
          action: 'skipped',
          reason: 'idle_under_12h',
          allowedTools: DAILY_CHECKIN_ALLOWED_TOOLS,
        })
        continue
      }

      // Auto-park at 14d idle
      if (idleMs >= CHECKIN_AUTO_PARK_MS) {
        if (item.routineId) {
          this.updateRoutine(item.routineId, { state: 'parked', nowMs })
        }
        outcomes.push({
          itemId: item.itemId,
          ...(item.routineId ? { routineId: item.routineId } : {}),
          action: 'parked',
          reason: 'auto_parked_at_14d_idle',
          allowedTools: DAILY_CHECKIN_ALLOWED_TOOLS,
        })
        continue
      }

      if (opts.isBusy) {
        outcomes.push({
          itemId: item.itemId,
          ...(item.routineId ? { routineId: item.routineId } : {}),
          action: 'skipped',
          reason: 'owner_busy',
          allowedTools: DAILY_CHECKIN_ALLOWED_TOOLS,
        })
        continue
      }

      if (item.lastCheckedAtMs != null && nowMs - item.lastCheckedAtMs < CHECKIN_MIN_INTERVAL_MS) {
        outcomes.push({
          itemId: item.itemId,
          ...(item.routineId ? { routineId: item.routineId } : {}),
          action: 'skipped',
          reason: 'checked_within_24h',
          allowedTools: DAILY_CHECKIN_ALLOWED_TOOLS,
        })
        continue
      }

      if (item.lastFailureAtMs != null && nowMs - item.lastFailureAtMs < CHECKIN_FAILURE_COOLDOWN_MS) {
        outcomes.push({
          itemId: item.itemId,
          ...(item.routineId ? { routineId: item.routineId } : {}),
          action: 'skipped',
          reason: 'failed_within_7d',
          allowedTools: DAILY_CHECKIN_ALLOWED_TOOLS,
        })
        continue
      }

      // Strictly restrict toolset to ['ask_user', 'NO_RESPONSE']
      const evalResult = opts.evaluateCheckin
        ? await opts.evaluateCheckin({ item, allowedTools: DAILY_CHECKIN_ALLOWED_TOOLS })
        : { tool: 'NO_RESPONSE' as const }

      const selectedTool: DailyCheckinTool =
        evalResult.tool === 'ask_user' ? 'ask_user' : 'NO_RESPONSE'

      if (item.routineId) {
        this.recordSuccess(item.routineId, nowMs)
      }

      if (selectedTool === 'ask_user' && evalResult.message?.trim()) {
        const message = evalResult.message.trim()
        let deliveredToInbox = false
        const outcome: DailyCheckinOutcome = {
          itemId: item.itemId,
          ...(item.routineId ? { routineId: item.routineId } : {}),
          action: 'ask_user',
          reason: 'idle_checkin_question',
          allowedTools: DAILY_CHECKIN_ALLOWED_TOOLS,
          message,
        }
        if (opts.onDeliverInbox) {
          await opts.onDeliverInbox(outcome)
          deliveredToInbox = true
        } else if (opts.deliverToInbox !== false) {
          const hasFunnel = Boolean(
            this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='funnel_candidates'").get(),
          )
          if (hasFunnel) {
            const candId = `chk_${createHash('sha256').update(`${owner}|${item.itemId}|${formatDayUtcOrZoned(nowMs)}`).digest('hex').slice(0, 16)}`
            this.db
              .prepare(
                `INSERT INTO funnel_candidates (
                  id, owner, project, tier, source_kind, stream, anchor, entity_key, sender, template,
                  title, quote, reason, confidence, urgency, due_at, evidence_json, state, occurred_at, updated_at
                ) VALUES (?, ?, 'default', 'L2', 'recognized_card', ?, NULL, ?, NULL, 'daily_checkin', ?, ?, '每日静置跟进询问', 'medium', 'today', NULL, '[]', 'open', ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                  title = excluded.title,
                  quote = excluded.quote,
                  updated_at = excluded.updated_at`,
              )
              .run(
                candId,
                owner,
                item.stream ?? `checkin:${item.itemId}`,
                item.itemId,
                item.title,
                message.slice(0, 240),
                new Date(nowMs).toISOString(),
                nowMs,
              )
            deliveredToInbox = true
          }
        }
        outcomes.push({ ...outcome, deliveredToInbox })
      } else {
        outcomes.push({
          itemId: item.itemId,
          ...(item.routineId ? { routineId: item.routineId } : {}),
          action: 'no_response',
          reason: 'no_response_collapsed',
          allowedTools: DAILY_CHECKIN_ALLOWED_TOOLS,
        })
      }
    }

    return outcomes
  }
}

export class TriggerEngine extends RoutineScheduler {}
