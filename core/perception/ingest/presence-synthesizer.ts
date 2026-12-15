import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { PresencePerceptionEvent, ReleaseBoundaryKind, WorkflowStateKind } from '../types.ts'

const CODING_APP_RE =
  /\b(?:cursor|visual studio code|code|xcode|intellij|goland|webstorm|pycharm|zed|antigravity|windsurf|neovim|nvim|vim|ghostty|iterm2?|terminal|warp|alacritty|kitty|wezterm)\b/iu
const BROWSER_APP_RE = /\b(?:chrome|google chrome|arc|safari|firefox|brave|edge)\b/iu
const CHAT_APP_RE = /\b(?:slack|wechat|微信|discord|telegram|mail)\b/iu
const IM_OR_SUPAMEC_APP_RE = /\b(?:slack|wechat|微信|discord|telegram|mail|supamec|supamecmac|messages)\b/iu
const ERROR_SNIPPET_RE = /(?:error:|exception|traceback|panic:|err_|exit\s+code\s+[1-9]|ts[0-9]{4}:|failed)/iu

const HEARTBEAT_PULSETIME_MS = 15_000
const MICRO_GLANCE_MAX_MS = 4_000
const POST_MEETING_WINDOW_MS = 12 * 60_000

interface ActiveSpanMemory {
  spanId: string
  owner: string
  frontApp: string
  windowTitle: string | null
  activeUrl: string | null
  contextKey: string | null
  axErrorSnippet: string | null
  micActive: boolean
  idleSeconds: number
  startTs: number
  endTs: number
  workflowState: WorkflowStateKind
}

export interface PresenceSynthesisResult {
  workflowState: WorkflowStateKind
  triggeredBoundary: ReleaseBoundaryKind | null
  contextKey: string | null
  resumedFromCold: boolean
  activePostMeetingId: string | null
  mergedIntoPreviousSpan: boolean
}

export interface PresenceMicBoundaryState {
  wasMicBusy: boolean
  releasedAt: number | null
  fired: boolean
}

export interface PresenceFocusBoundaryState {
  wasIde: boolean
  enteredImAt: number | null
  released: boolean
}

export function isCodingPresenceApp(appName: string): boolean {
  return CODING_APP_RE.test(appName.trim())
}

export function isImOrSupaMecPresenceApp(appName: string, patterns: readonly RegExp[] = []): boolean {
  return IM_OR_SUPAMEC_APP_RE.test(appName.trim()) || patterns.some(pattern => pattern.test(appName))
}

export function evaluatePresenceReleaseBoundaryState(params: {
  owner: string
  frontApp: string
  micActive: boolean
  inMeeting?: boolean
  gitChanged?: boolean
  locked?: boolean
  now: number
  micWatchByOwner: Map<string, PresenceMicBoundaryState>
  imAppPatterns?: readonly RegExp[]
  focusWatchByOwner: Map<string, PresenceFocusBoundaryState>
}): ReleaseBoundaryKind | null {
  const {
    owner,
    frontApp,
    micActive,
    inMeeting = false,
    gitChanged = false,
    locked = false,
    now,
    micWatchByOwner,
    focusWatchByOwner,
  } = params
  let triggeredBoundary: ReleaseBoundaryKind | null = gitChanged ? 'git_commit' : null
  const effectiveBusy = Boolean(micActive || inMeeting)

  const micState = micWatchByOwner.get(owner) ?? { wasMicBusy: false, releasedAt: null, fired: false }
  if (effectiveBusy) {
    micWatchByOwner.set(owner, { wasMicBusy: true, releasedAt: null, fired: false })
  } else if (micState.wasMicBusy && !micState.fired && !locked) {
    const releasedAt = micState.releasedAt ?? now
    if (now - releasedAt >= 15_000) {
      micWatchByOwner.set(owner, { wasMicBusy: false, releasedAt, fired: true })
      if (!triggeredBoundary) triggeredBoundary = 'mic_released_15s'
    } else {
      micWatchByOwner.set(owner, { wasMicBusy: true, releasedAt, fired: false })
    }
  }

  const focusState = focusWatchByOwner.get(owner) ?? { wasIde: false, enteredImAt: null, released: false }
  if (locked) {
    focusWatchByOwner.set(owner, { wasIde: focusState.wasIde, enteredImAt: null, released: false })
  } else if (isCodingPresenceApp(frontApp)) {
    focusWatchByOwner.set(owner, { wasIde: true, enteredImAt: null, released: false })
  } else if (focusState.wasIde && isImOrSupaMecPresenceApp(frontApp, params.imAppPatterns) && !effectiveBusy) {
    const enteredAt = focusState.enteredImAt ?? now
    if (!focusState.released && now - enteredAt >= 5_000) {
      focusWatchByOwner.set(owner, { wasIde: false, enteredImAt: enteredAt, released: true })
      if (!triggeredBoundary) triggeredBoundary = 'window_focus_5s'
    } else {
      focusWatchByOwner.set(owner, { wasIde: true, enteredImAt: enteredAt, released: focusState.released })
    }
  } else if (!isImOrSupaMecPresenceApp(frontApp, params.imAppPatterns)) {
    focusWatchByOwner.set(owner, { wasIde: false, enteredImAt: null, released: false })
  }
  return triggeredBoundary
}

export function deriveContextKey(ev: PresencePerceptionEvent): string | null {
  if (ev.repoPath || ev.gitBranch) {
    const repo = (ev.repoPath ?? 'repo').split('/').filter(Boolean).pop() ?? 'repo'
    return `git:${repo}:${ev.gitBranch ?? 'HEAD'}`
  }
  if (ev.activeUrl) {
    const prMatch = /github\.com\/([^/]+\/[^/]+\/pull\/[0-9]+)/iu.exec(ev.activeUrl)
    if (prMatch) return `pr:${prMatch[1]!.toLowerCase()}`
    const docMatch = /((?:doxcn|doccn|wikcn)[A-Za-z0-9]{8,32})/u.exec(ev.activeUrl)
    if (docMatch) return `doc:${docMatch[1]!}`
  }
  return null
}

/**
 * ActivityWatch-style In-Memory Heartbeat Merger (`pulsetime = 15s`) + `<4s` Micro-Glance Debouncer
 * + Zero-Screenshot 4-State Semantic Workflow State Synthesizer:
 * - `DEEP_FLOW`: >=15m coherent coding/docs cluster, low switch rate, zero >15s chat breaches
 * - `STUCK_THRASHING`: rapid IDE <-> Terminal <-> Browser oscillation + error token + shallow tab skimming
 * - `CONTEXT_SWITCH_RESUMPTION`: returning to a cold `contextKey` dormant for >=45m
 * - `POST_MEETING_ACTION_WINDOW`: 12-minute golden follow-up window right after sustained mic/meeting ends
 */
export class PresenceSynthesizer {
  private readonly db: DatabaseSync
  private readonly currentSpanByOwner = new Map<string, ActiveSpanMemory>()
  private readonly pendingGlanceByOwner = new Map<string, PresencePerceptionEvent>()
  private readonly activeMeetingByOwner = new Map<
    string,
    { meetingId: string; startedAt: number; lastMicAt: number }
  >()
  private readonly postMeetingByOwner = new Map<string, { meetingId: string; expiresAt: number }>()
  private readonly micWatchByOwner = new Map<string, PresenceMicBoundaryState>()
  private readonly focusWatchByOwner = new Map<string, PresenceFocusBoundaryState>()

  private readonly imAppPatterns: readonly RegExp[]
  constructor(db: DatabaseSync, imAppPatterns: readonly RegExp[] = []) {
    this.imAppPatterns = imAppPatterns.map(pattern => new RegExp(pattern.source, pattern.flags.replace(/[gy]/gu, '')))
    this.db = db
  }

  getCurrentState(owner: string): { workflowState: WorkflowStateKind; activePostMeetingId: string | null } {
    const cur = this.currentSpanByOwner.get(owner)
    const pm = this.postMeetingByOwner.get(owner)
    const activePostMeetingId = pm && cur && cur.endTs <= pm.expiresAt ? pm.meetingId : null
    return {
      workflowState: cur?.workflowState ?? 'NORMAL_ACTIVE',
      activePostMeetingId,
    }
  }

  ingestPresence(ev: PresencePerceptionEvent): PresenceSynthesisResult {
    const triggeredBoundary = evaluatePresenceReleaseBoundaryState({
      owner: ev.owner,
      frontApp: ev.frontApp,
      micActive: ev.micActive,
      inMeeting: Boolean(ev.inMeeting || ev.inCalendarMeetingId),
      gitChanged: Boolean(ev.gitChanged),
      locked: Boolean(ev.locked),
      now: ev.timestampMs,
      micWatchByOwner: this.micWatchByOwner,
      focusWatchByOwner: this.focusWatchByOwner,
      imAppPatterns: this.imAppPatterns,
    })
    const cur = this.currentSpanByOwner.get(ev.owner)
    const contextKey = deriveContextKey(ev)

    // 1. Micro-glance debounce (<4s transient Cmd+Tab App A -> App B -> App A)
    const pendingGlance = this.pendingGlanceByOwner.get(ev.owner)
    if (pendingGlance && cur) {
      const glanceDur = ev.timestampMs - pendingGlance.timestampMs
      if (glanceDur <= MICRO_GLANCE_MAX_MS && ev.frontApp === cur.frontApp) {
        this.pendingGlanceByOwner.delete(ev.owner)
      } else {
        this.pendingGlanceByOwner.delete(ev.owner)
        this.commitNewOrExtendedSpan(pendingGlance, deriveContextKey(pendingGlance), null)
      }
    } else if (
      cur &&
      ev.frontApp !== cur.frontApp &&
      ev.timestampMs - cur.endTs <= HEARTBEAT_PULSETIME_MS + 5_000 &&
      !ev.micActive &&
      !ev.inMeeting &&
      !ev.locked &&
      !triggeredBoundary
    ) {
      this.pendingGlanceByOwner.set(ev.owner, ev)
      return {
        workflowState: cur.workflowState,
        triggeredBoundary,
        contextKey: cur.contextKey,
        resumedFromCold: false,
        activePostMeetingId: this.resolvePostMeetingWindow(ev),
        mergedIntoPreviousSpan: true,
      }
    }

    return this.commitNewOrExtendedSpan(ev, contextKey, triggeredBoundary)
  }

  private commitNewOrExtendedSpan(
    ev: PresencePerceptionEvent,
    contextKey: string | null,
    triggeredBoundary: ReleaseBoundaryKind | null,
  ): PresenceSynthesisResult {
    const activePostMeetingId = this.updateMeetingLifecycle(ev)
    const cur = this.currentSpanByOwner.get(ev.owner)

    // Check cold resumption BEFORE writing current span
    let resumedFromCold = false
    if (contextKey && (!cur || cur.contextKey !== contextKey)) {
      const lastSeenRow = this.db
        .prepare('SELECT MAX(end_ts) AS last_end FROM presence_spans WHERE owner = ? AND context_key = ?')
        .get(ev.owner, contextKey) as { last_end?: number | null } | undefined
      if (lastSeenRow?.last_end) {
        const gapMs = ev.timestampMs - Number(lastSeenRow.last_end)
        if (gapMs >= 45 * 60_000 && gapMs <= 14 * 86_400_000) {
          resumedFromCold = true
        }
      }
    }

    const canMerge =
      cur !== undefined &&
      cur.frontApp === ev.frontApp &&
      (cur.contextKey ?? '') === (contextKey ?? '') &&
      cur.micActive === ev.micActive &&
      Boolean(ev.idleSeconds >= 90 || ev.locked) === Boolean(cur.idleSeconds >= 90) &&
      ev.timestampMs <= cur.endTs + HEARTBEAT_PULSETIME_MS + 5_000

    let activeSpan: ActiveSpanMemory
    if (canMerge && cur) {
      cur.endTs = Math.max(cur.endTs, ev.timestampMs)
      cur.idleSeconds = ev.idleSeconds
      if (ev.axErrorSnippet) cur.axErrorSnippet = ev.axErrorSnippet
      if (ev.windowTitle) cur.windowTitle = ev.windowTitle
      if (ev.activeUrl) cur.activeUrl = ev.activeUrl
      activeSpan = cur
    } else {
      activeSpan = {
        spanId: `spn_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        owner: ev.owner,
        frontApp: ev.frontApp,
        windowTitle: ev.windowTitle ?? null,
        activeUrl: ev.activeUrl ?? null,
        contextKey,
        axErrorSnippet: ev.axErrorSnippet ?? null,
        micActive: ev.micActive,
        idleSeconds: ev.idleSeconds,
        startTs: ev.timestampMs,
        endTs: ev.timestampMs,
        workflowState: 'NORMAL_ACTIVE',
      }
      this.currentSpanByOwner.set(ev.owner, activeSpan)
    }

    const workflowState = this.classifyWorkflowState(ev, activeSpan, resumedFromCold, activePostMeetingId)
    activeSpan.workflowState = workflowState
    this.persistSpan(activeSpan)

    return {
      workflowState,
      triggeredBoundary,
      contextKey,
      resumedFromCold,
      activePostMeetingId,
      mergedIntoPreviousSpan: canMerge,
    }
  }

  private updateMeetingLifecycle(ev: PresencePerceptionEvent): string | null {
    const existingMtg = this.activeMeetingByOwner.get(ev.owner)
    if (ev.micActive || ev.inMeeting || ev.inCalendarMeetingId) {
      const mtgId = ev.inCalendarMeetingId ?? existingMtg?.meetingId ?? `adhoc_mtg_${ev.timestampMs}`
      if (!existingMtg) {
        this.activeMeetingByOwner.set(ev.owner, {
          meetingId: mtgId,
          startedAt: ev.timestampMs,
          lastMicAt: ev.timestampMs,
        })
      } else {
        existingMtg.lastMicAt = ev.timestampMs
      }
      return null
    }

    // Mic dropped to false -> check 60s grace period after >= 5 min meeting
    if (existingMtg) {
      const silenceMs = ev.timestampMs - existingMtg.lastMicAt
      const meetingDurMs = existingMtg.lastMicAt - existingMtg.startedAt
      if (silenceMs >= 60_000) {
        this.activeMeetingByOwner.delete(ev.owner)
        if (meetingDurMs >= 5 * 60_000) {
          this.postMeetingByOwner.set(ev.owner, {
            meetingId: existingMtg.meetingId,
            expiresAt: ev.timestampMs + POST_MEETING_WINDOW_MS,
          })
        }
      }
    }

    return this.resolvePostMeetingWindow(ev)
  }

  private resolvePostMeetingWindow(ev: PresencePerceptionEvent): string | null {
    const pm = this.postMeetingByOwner.get(ev.owner)
    if (!pm) return null
    if (ev.timestampMs > pm.expiresAt) {
      this.postMeetingByOwner.delete(ev.owner)
      return null
    }
    return pm.meetingId
  }

  private classifyWorkflowState(
    ev: PresencePerceptionEvent,
    activeSpan: ActiveSpanMemory,
    resumedFromCold: boolean,
    activePostMeetingId: string | null,
  ): WorkflowStateKind {
    if (ev.locked || (ev.idleSeconds >= 90 && !ev.micActive && !ev.inMeeting)) return 'IDLE'
    if (ev.micActive || ev.inMeeting || ev.inCalendarMeetingId) return 'IN_MEETING'
    if (resumedFromCold) return 'CONTEXT_SWITCH_RESUMPTION'
    if (activePostMeetingId) return 'POST_MEETING_ACTION_WINDOW'

    // Inspect rolling 5-minute window for STUCK_THRASHING
    const recent3m = this.db
      .prepare('SELECT * FROM presence_spans WHERE owner = ? AND end_ts >= ? ORDER BY start_ts ASC')
      .all(ev.owner, ev.timestampMs - 3 * 60_000) as Array<Record<string, unknown>>

    if (recent3m.length >= 6) {
      const distinctTools = new Set(
        recent3m.map((r) => {
          const app = String(r.front_app)
          if (CODING_APP_RE.test(app)) return 'code'
          if (BROWSER_APP_RE.test(app)) return 'browser'
          return 'other'
        }),
      )
      const hasErrorSignal =
        Boolean(ev.axErrorSnippet && ERROR_SNIPPET_RE.test(ev.axErrorSnippet)) ||
        recent3m.some((r) => r.ax_error_snippet && ERROR_SNIPPET_RE.test(String(r.ax_error_snippet)))
      const shortBrowserSkims = recent3m.filter(
        (r) => BROWSER_APP_RE.test(String(r.front_app)) && Number(r.duration_ms) < 20_000,
      ).length

      let thrashScore = 0
      if (recent3m.length >= 8) thrashScore += 1
      if (distinctTools.has('code') && distinctTools.has('browser')) thrashScore += 1
      if (hasErrorSignal) thrashScore += 2
      if (shortBrowserSkims >= 3) thrashScore += 1
      if (thrashScore >= 3) return 'STUCK_THRASHING'
    }

    // Inspect rolling 15-minute window for DEEP_FLOW
    const recent15m = this.db
      .prepare('SELECT * FROM presence_spans WHERE owner = ? AND end_ts >= ? ORDER BY start_ts ASC')
      .all(ev.owner, ev.timestampMs - 15 * 60_000) as Array<Record<string, unknown>>

    const currentDur = activeSpan.endTs - activeSpan.startTs
    const totalCodingMs =
      (CODING_APP_RE.test(activeSpan.frontApp) ? currentDur : 0) +
      recent15m
        .filter((r) => r.span_id !== activeSpan.spanId && CODING_APP_RE.test(String(r.front_app)))
        .reduce((sum, r) => sum + Number(r.duration_ms), 0)
    const isChatApp = (app: string) => CHAT_APP_RE.test(app) || this.imAppPatterns.some(pattern => pattern.test(app))
    const chatBreach =
      isChatApp(activeSpan.frontApp) ||
      recent15m.some((r) => isChatApp(String(r.front_app)) && Number(r.duration_ms) > 15_000)

    if ((CODING_APP_RE.test(ev.frontApp) && totalCodingMs >= 12 * 60_000 && !chatBreach) || ev.focusMode === 'deep_work') {
      return 'DEEP_FLOW'
    }

    return 'NORMAL_ACTIVE'
  }

  private persistSpan(span: ActiveSpanMemory): void {
    const durationMs = Math.max(0, span.endTs - span.startTs)
    this.db
      .prepare(
        `INSERT INTO presence_spans(
          span_id, owner, front_app, window_title, active_url, context_key,
          ax_error_snippet, mic_active, idle_seconds, start_ts, end_ts, duration_ms, workflow_state
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(span_id) DO UPDATE SET
          window_title = COALESCE(excluded.window_title, presence_spans.window_title),
          active_url = COALESCE(excluded.active_url, presence_spans.active_url),
          ax_error_snippet = COALESCE(excluded.ax_error_snippet, presence_spans.ax_error_snippet),
          idle_seconds = excluded.idle_seconds,
          end_ts = excluded.end_ts,
          duration_ms = excluded.duration_ms,
          workflow_state = excluded.workflow_state`,
      )
      .run(
        span.spanId,
        span.owner,
        span.frontApp,
        span.windowTitle,
        span.activeUrl,
        span.contextKey,
        span.axErrorSnippet,
        span.micActive ? 1 : 0,
        span.idleSeconds,
        span.startTs,
        span.endTs,
        durationMs,
        span.workflowState,
      )
  }
}
