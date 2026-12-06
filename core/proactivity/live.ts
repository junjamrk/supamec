import { execFile } from 'node:child_process'
import type { ProactiveDecision } from './engine.ts'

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

export function createMacOsNotifier(): MacOsNotifier {
  return (title, body, subtitle) => {
    if (process.platform !== 'darwin') return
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
  refresh(): void
  stop(): void
}

/**
 * Non-blocking cached reader for the active macOS foreground application.
 * Used by `ProactivityPolicy.frontApp` to demote non-P0 notifications while deep coding.
 */
export function createFrontAppTracker(options: {
  enabled?: boolean
  pollIntervalMs?: number
} = {}): FrontAppTracker {
  const enabled = options.enabled === true && process.platform === 'darwin'
  let latest: string | undefined
  let inflight = false
  let timer: NodeJS.Timeout | undefined

  const refresh = () => {
    if (!enabled || inflight) return
    inflight = true
    const child = execFile(
      '/usr/bin/osascript',
      ['-e', 'tell application "System Events" to get name of first application process whose frontmost is true'],
      { timeout: 2_000 },
      (err, stdout) => {
        inflight = false
        if (err) return
        const name = stdout.trim()
        if (name) latest = name
      },
    )
    child.unref?.()
  }

  if (enabled) {
    refresh()
    const interval = Math.max(5_000, options.pollIntervalMs ?? 15_000)
    timer = setInterval(refresh, interval)
    timer.unref?.()
  }

  return {
    current: () => latest,
    refresh,
    stop() {
      if (timer) {
        clearInterval(timer)
        timer = undefined
      }
    },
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
      this.notifyMacOs('Pachat 工作台', context.title, subtitle)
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
