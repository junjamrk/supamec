import { isLegacyProductWindowTitle, readMecEnv } from '../bootstrap/legacy-compat.ts'
import { execFile } from 'node:child_process'
import {
  normalizePresenceSnapshot,
  type AttentionEngine,
  type PresenceSnapshot,
  type PresenceSnapshotInput,
} from './attention.ts'
import type { ProactiveDecision } from './engine.ts'

export type { PresenceSnapshot, PresenceSnapshotInput }

export interface ProactiveNotificationRecord {
  at: number
  kind: 'candidate' | 'receipt'
  ref: string
  title: string
  action: ProactiveDecision['action']
  reason: string
  level: number
  burstCount?: number
  deliveredMacOs: boolean
}

const OSASCRIPT_NOTIFY = [
  'on run argv',
  'display notification (item 2 of argv) with title (item 1 of argv)',
  'end run',
].join('\n')

const OSASCRIPT_NOTIFY_WITH_SUBTITLE = [
  'on run argv',
  'display notification (item 2 of argv) with title (item 1 of argv) subtitle (item 3 of argv)',
  'end run',
].join('\n')

export function sanitizeNotificationText(raw: string): string {
  const cleaned = raw
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .trim()
  return [...cleaned].slice(0, 240).join('')
}

export type MacOsNotifier = (title: string, body: string, subtitle?: string) => void

export function isHeadlessOrNonDarwin(): boolean {
  return process.platform !== 'darwin' || readMecEnv(process.env, 'MEC_HEADLESS') === '1'
}

export function isImOrSupaMecApp(frontApp?: string, patterns: readonly RegExp[] = []): boolean {
  const trimmed = frontApp?.trim()
  if (!trimmed) return false
  if (isLegacyProductWindowTitle(trimmed)) return true
  if (/\b(?:supamec|slack|discord|telegram|wechat|messages|mail)\b|微信/iu.test(trimmed)) return true
  return patterns.some((re) => re.test(trimmed))
}

export function createMacOsNotifier(): MacOsNotifier {
  return (title, body, subtitle) => {
    if (isHeadlessOrNonDarwin()) return
    const safeTitle = sanitizeNotificationText(title)
    const safeBody = sanitizeNotificationText(body)
    const safeSub = subtitle ? sanitizeNotificationText(subtitle) : ''
    const args = safeSub
      ? ['-e', OSASCRIPT_NOTIFY_WITH_SUBTITLE, safeTitle, safeBody, safeSub]
      : ['-e', OSASCRIPT_NOTIFY, safeTitle, safeBody]
    try {
      const child = execFile('/usr/bin/osascript', args, { timeout: 3_000 }, () => {
        // Notification failure must never crash daemon ingestion.
      })
      child.unref?.()
    } catch {
      // Never throw synchronously inside connector ingestion callbacks.
    }
  }
}

export interface FrontAppTracker {
  current(): string | undefined
  presence(): PresenceSnapshot | undefined
  isNativeProbeActive(): boolean
  updatePresence(snapshot: PresenceSnapshotInput, nowMs?: number): PresenceSnapshot
  refresh(): void
  stop(): void
}

/**
 * Updates cached OS presence snapshot (e.g. from Swift `StateProbe` via `POST /api/presence`).
 * Optionally forwards directly into `AttentionEngine` and/or `FrontAppTracker`, replacing
 * mandatory `osascript` foreground polling.
 */
export function updatePresenceSnapshot(
  owner: string,
  input: PresenceSnapshotInput,
  opts: {
    nowMs?: number
    attentionEngine?: AttentionEngine
    tracker?: FrontAppTracker
  } = {},
): PresenceSnapshot {
  const now = opts.nowMs ?? Date.now()
  const inputSnapshot = opts.tracker?.updatePresence({ ...input, owner }, now)
  if (opts.attentionEngine) {
    return opts.attentionEngine.recordPresenceSnapshot(owner, inputSnapshot ?? input, now)
  }
  return inputSnapshot ?? normalizePresenceSnapshot(owner, input, now)
}

/**
 * Non-blocking cached reader for the active macOS foreground application & OS presence.
 * Accepts native `StateProbe` snapshots via `updatePresence()`; once a native `StateProbe`
 * snapshot is received, periodic `osascript` polling is automatically disabled.
 */
export function createFrontAppTracker(options: {
  enabled?: boolean
  pollIntervalMs?: number
  owner?: string
  attentionEngine?: AttentionEngine
  nowMs?: () => number
  onPresence?: (snapshot: PresenceSnapshot) => void
} = {}): FrontAppTracker {
  const owner = options.owner ?? 'owner'
  const nowMs = options.nowMs ?? (() => Date.now())
  let latest: string | undefined
  let latestSnapshot: PresenceSnapshot | undefined
  let nativeProbeActive = false
  let inflight = false
  let timer: NodeJS.Timeout | undefined

  const applySnapshot = (raw: PresenceSnapshotInput, at: number): PresenceSnapshot => {
    const snap = normalizePresenceSnapshot(owner, raw, at)
    latestSnapshot = snap
    if (snap.frontApp) {
      latest = snap.frontApp
    }

    if (options.attentionEngine) {
      options.attentionEngine.recordPresenceSnapshot(owner, snap, at)
    }
    options.onPresence?.(snap)
    return snap
  }

  const stopPolling = () => {
    if (timer) {
      clearInterval(timer)
      timer = undefined
    }
  }

  const refresh = () => {
    if (options.enabled !== true || isHeadlessOrNonDarwin() || nativeProbeActive || inflight) {
      return
    }
    inflight = true
    try {
      const child = execFile(
        '/usr/bin/osascript',
        ['-e', 'tell application "System Events" to get name of first application process whose frontmost is true'],
        { timeout: 2_000 },
        (err, stdout) => {
          inflight = false
          if (err || nativeProbeActive) return
          const name = stdout.trim()
          if (name) {
            applySnapshot({ frontApp: name, source: 'osascript' }, nowMs())
          }
        },
      )
      child.unref?.()
    } catch {
      inflight = false
    }
  }

  if (options.enabled === true && !isHeadlessOrNonDarwin()) {
    refresh()
    const interval = Math.max(5_000, options.pollIntervalMs ?? 15_000)
    timer = setInterval(refresh, interval)
    timer.unref?.()
  }

  return {
    current: () => latestSnapshot?.frontApp || latest,
    presence: () => latestSnapshot,
    isNativeProbeActive: () => nativeProbeActive,
    updatePresence(snapshot, at = nowMs()) {
      nativeProbeActive = true
      stopPolling()
      return applySnapshot({ ...snapshot, source: snapshot.source ?? 'state_probe' }, at)
    },
    refresh,
    stop: stopPolling,
  }
}

export class ProactiveDecisionDispatcher {
  private readonly records: ProactiveNotificationRecord[] = []
  private readonly maxRecords: number
  private readonly notifyMacOs: MacOsNotifier | null
  private readonly onRecord?: (record: ProactiveNotificationRecord) => void

  constructor(options: {
    maxRecords?: number
    macosNotifications?: boolean
    notifier?: MacOsNotifier
    onRecord?: (record: ProactiveNotificationRecord) => void
  } = {}) {
    this.maxRecords = Math.max(10, options.maxRecords ?? 200)
    this.notifyMacOs = options.macosNotifications
      ? (options.notifier ?? createMacOsNotifier())
      : null
    this.onRecord = options.onRecord
  }

  handle(
    decision: ProactiveDecision,
    context: { kind: 'candidate' | 'receipt', ref: string, title: string },
    at = Date.now(),
  ): ProactiveNotificationRecord {
    let deliveredMacOs = false
    if (decision.action === 'notify_now' && this.notifyMacOs) {
      const subtitle = decision.burstCount > 1 ? `已合并 ${decision.burstCount} 条` : undefined
      this.notifyMacOs('SupaMec', context.title, subtitle)
      deliveredMacOs = true
    }
    const record: ProactiveNotificationRecord = {
      at,
      kind: context.kind,
      ref: context.ref,
      title: context.title,
      action: decision.action,
      reason: decision.reason,
      level: decision.level,
      ...('burstCount' in decision ? { burstCount: decision.burstCount } : {}),
      deliveredMacOs,
    }
    this.records.unshift(record)
    if (this.records.length > this.maxRecords) {
      this.records.length = this.maxRecords
    }
    this.onRecord?.(record)
    return record
  }

  recent(limit = 50): ProactiveNotificationRecord[] {
    return this.records.slice(0, Math.max(1, Math.min(this.maxRecords, limit)))
  }
}
