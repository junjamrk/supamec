export type AttentionChannel = 'silent' | 'digest' | 'decide' | 'interrupt'
import { hostTimeZone } from '../clock.ts'
export type AttentionIntentKind = 'chatter' | 'inform' | 'question' | 'decision'
export type AttentionConfidence = number | 'high' | 'medium' | 'low'

export const DEFAULT_INTERRUPT_QUOTA_PER_WORKDAY = 5
// 两小时是提前进入简报的窗口，临近截止才打断。
export const DEADLINE_ALERT_MS = 15 * 60_000
export const deadlineNear = (hours?: number) => hours !== undefined && hours <= DEADLINE_ALERT_MS / 3_600_000
export const DEFAULT_CALIBRATION_DAYS = 7
export const DEFAULT_CALIBRATION_MIN_SAMPLES = 10
export const DEFAULT_CALIBRATION_MIN_POSITIVE_RATE = 0.8
export const DEFAULT_MAC_IDLE_SECONDS = 300
export const DEFAULT_HEARTBEAT_STALE_SECONDS = 20
export const DEFAULT_MEETING_MUTE_GRACE_MS = 45_000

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

export interface PresenceSnapshot {
  owner: string
  frontApp: string
  focus: string
  inMeeting: boolean
  micActive: boolean
  charging: boolean | null
  batteryPercent: number | null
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
  batteryPercent?: number | null
  battery_percent?: number | null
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

export interface AttentionFeedbackPosterior {
  total: number
  positive: number
  alpha: number
  beta: number
  posteriorMean: number
}

export interface AttentionUtilityBreakdown {
  posteriorMean: number
  expectedValue: number
  interruptionCost: number
  netUtility: number
  negativeUtilityDemoted: boolean
}

export function isDeepCodingApp(frontApp?: string): boolean {
  const trimmed = frontApp?.trim()
  if (!trimmed) return false
  return DEEP_CODING_APP_PATTERNS.some((re) => re.test(trimmed))
}

export function demoteChannel(channel: AttentionChannel, steps: number): AttentionChannel {
  if (steps <= 0) return channel
  const idx = CHANNEL_ORDER.indexOf(channel)
  return CHANNEL_ORDER[Math.max(0, idx - steps)] ?? 'silent'
}

export function formatAttentionDay(tsMs: number, timeZone = hostTimeZone()): string {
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

export function parseWorkdayWindow(spec: string): { startMin: number; endMin: number } {
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/u.exec(spec.trim())
  if (!m?.[1] || !m[2] || !m[3] || !m[4]) return { startMin: 9 * 60, endMin: 21 * 60 }
  return { startMin: Number(m[1]) * 60 + Number(m[2]), endMin: Number(m[3]) * 60 + Number(m[4]) }
}

export function zonedClockInfo(tsMs: number, timeZone: string): { dayOfWeek: number; minuteOfDay: number } {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  })
  const parts = new Map(fmt.formatToParts(new Date(tsMs)).map((p) => [p.type, p.value]))
  const weekdayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
  return {
    dayOfWeek: weekdayMap[parts.get('weekday') ?? ''] ?? new Date(tsMs).getUTCDay(),
    minuteOfDay: (Number(parts.get('hour') ?? 0) % 24) * 60 + Number(parts.get('minute') ?? 0),
  }
}

export function normalizeConfidence(raw: AttentionConfidence | undefined): number {
  if (raw === undefined) return 1.0
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 1.0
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
}, urgentCategories: readonly string[] = []): boolean {
  if (input.isP0 !== true) return false
  const cat = input.category?.trim().toLowerCase() ?? ''
  const tpl = input.template?.trim().toLowerCase() ?? ''
  const src = input.sourceKind?.trim().toLowerCase() ?? ''
  const sev = input.severity?.trim().toLowerCase() ?? ''

  if (
    cat === 'approval' ||
    cat === 'digest' ||
    cat === 'batch_digest' ||
    tpl.includes('digest-card') ||
    tpl.includes('table-digest') ||
    tpl.includes('.digest') ||
    src.includes('digest-card')
  ) {
    return false
  }
  if (!cat && !tpl && !src && !sev) return true
  if (cat === 'incident' || urgentCategories.includes(cat) || tpl.startsWith('incident.')) {
    return !sev || sev === 'p0' || sev === 's0' || sev === 'sev0' || sev === 'critical'
  }
  if (cat === 'security' || tpl.startsWith('security.')) {
    return !sev || sev === 'critical' || sev === 'p0' || sev === 's0' || tpl === 'security.high-risk-card@1'
  }
  if (cat === 'sla_urgent' || cat === 'sla_breach' || src === 'explicit_urgent_sla') return true
  return false
}

export function normalizePresenceSnapshot(owner: string, raw: PresenceSnapshotInput, nowMs: number): PresenceSnapshot {
  const updatedAt = raw.updatedAt ?? raw.updated_at ?? nowMs
  const canNotify = raw.canNotify ?? raw.can_notify ?? true
  const canNotifyAt = raw.canNotifyAt ?? raw.can_notify_at ?? (canNotify ? updatedAt : 0)
  const rawCharging = raw.charging ?? raw.onAcPower ?? raw.on_ac_power
  const rawBattery = raw.batteryPercent ?? raw.battery_percent
  const batteryPercent = typeof rawBattery === 'number' && Number.isFinite(rawBattery)
    ? Math.max(0, Math.min(100, Math.round(rawBattery)))
    : null
  return {
    owner,
    frontApp: String(raw.frontApp ?? raw.front_app ?? '').trim(),
    focus: String(raw.focus ?? '').trim(),
    inMeeting: Boolean(raw.inMeeting ?? raw.in_meeting ?? false),
    micActive: Boolean(raw.micActive ?? raw.mic_active ?? false),
    charging: rawCharging == null ? null : Boolean(rawCharging),
    batteryPercent,
    locked: Boolean(raw.locked ?? false),
    idleSeconds: Math.max(0, Number(raw.idleSeconds ?? raw.idle ?? 0) || 0),
    canNotify: Boolean(canNotify),
    canNotifyAt: Number.isFinite(canNotifyAt) ? Number(canNotifyAt) : 0,
    updatedAt: Number.isFinite(updatedAt) ? Number(updatedAt) : nowMs,
    source: raw.source ?? 'state_probe',
  }
}

export function scoreToChannel(score: number): AttentionChannel {
  if (score >= 9) return 'interrupt'
  if (score >= 4) return 'decide'
  if (score >= 1) return 'digest'
  return 'silent'
}

/**
 * AttentionEngine v2 Bayesian net utility: U = P_hat * V - (1 - P_hat) * C
 * using Beta(alpha0=2, beta0=2) feedback posterior + base/presence interruption cost.
 */
export function computeBayesianNetUtility(input: {
  baseScore: number
  rawChannel: AttentionChannel
  posterior: AttentionFeedbackPosterior
  presence: PresenceSnapshot | null
  hasFreshPresence: boolean
  isP0: boolean
}): AttentionUtilityBreakdown {
  const pHat = input.posterior.posteriorMean
  const value = input.baseScore
  const baseCost = input.rawChannel === 'interrupt' ? 3 : input.rawChannel === 'decide' ? 1.5 : 0.5
  let presencePenalty = 0
  if (input.hasFreshPresence && input.presence) {
    if (input.presence.inMeeting) presencePenalty += 6
    if (input.presence.micActive) presencePenalty += 5
    if (isDeepCodingApp(input.presence.frontApp)) presencePenalty += 3
    if (input.presence.focus.length > 0) presencePenalty += 3
  }
  const interruptionCost = Number((baseCost + presencePenalty).toFixed(4))
  const expectedValue = Number((pHat * value).toFixed(4))
  const expectedPenalty = (1 - pHat) * interruptionCost
  const netUtility = Number((expectedValue - expectedPenalty).toFixed(4))
  const negativeUtilityDemoted =
    !input.isP0 &&
    input.posterior.total >= 3 &&
    netUtility <= 0 &&
    (input.rawChannel === 'interrupt' || input.rawChannel === 'decide')
  return { posteriorMean: pHat, expectedValue, interruptionCost, netUtility, negativeUtilityDemoted }
}
