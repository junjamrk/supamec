import type { MailboxRouter } from './mailbox.ts'
import type { HarnessSession } from './schema.ts'
import type { HarnessCoreState, StallDetectionReport } from './types.ts'

/** A live session may be silent this many times longer than the stall threshold before the owner hears about it. */
const QUIET_FACTOR = 5

function isLiveChildPid(pid: number | null | undefined): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Core still drives the session's turn, or its agent process exists. */
function isSessionAlive(core: HarnessCoreState, session: HarnessSession): boolean {
  return core.executions.has(session.sessionId) || isLiveChildPid(session.pid)
}

/** Marks a silent but live session once per silence and tells the owner. Nothing is stopped. */
function reportQuietSession(core: HarnessCoreState, mailbox: MailboxRouter, session: HarnessSession, quietSince: number, now: number): void {
  const minutes = Math.max(1, Math.round((now - quietSince) / 60_000))
  const message = `${session.role} has produced no output for ${minutes} min. It is still running and was not stopped.`
  core.emitAndRecordEvent({
    runId: session.runId, sessionId: session.sessionId, kind: 'owner.notification', taintTags: session.taintTags,
    payload: { severity: 'info', sessionId: session.sessionId, role: session.role, quietSinceMs: quietSince, message },
    nowMs: now,
  })
  if (session.parentSessionId) {
    mailbox.enqueueWakeup({
      targetSessionId: session.parentSessionId, sourceSessionId: session.sessionId,
      priority: 4, kind: 'child_quiet', payload: { childSessionId: session.sessionId, role: session.role, message },
      dedupeKey: `child_quiet:${session.sessionId}:${quietSince}`,
    })
  }
}

/**
 * Silence is not failure: a long build prints nothing for many minutes. A live session is only
 * marked quiet; the owner, a budget or the turn's own time limit stops it. A session with neither
 * an execution nor a process is dead, so it is blocked and gives its slot back.
 */
export function detectSessionStalls(params: {
  core: HarnessCoreState
  mailbox: MailboxRouter
  revokeEgressTokens: (filter: { sessionId?: string; runId?: string; reason: string }) => void
  runId: string
  opts?: { stallThresholdMs?: number; maxNoProgressPolls?: number }
}): StallDetectionReport {
  const { core, mailbox, revokeEgressTokens, runId, opts = {} } = params
  const now = core.nowMs()
  const thresholdMs = opts.stallThresholdMs ?? core.stallThresholdMs
  const maxPolls = opts.maxNoProgressPolls ?? core.maxNoProgressPolls
  const running = core.store.listSessions({ runId, state: 'running' })
  const pendingGates = new Set(
    core.store.approvals.listPending({ runId }).map(g => g.sessionId),
  )
  const blockedSessions: HarnessSession[] = []
  const quietSessions: HarnessSession[] = []

  let checkedCount = 0
  for (const s of running) {
    if (
      (s.role === 'chief_coordinator' || s.kind === 'coordinator' || s.kind === 'chief') &&
      !core.executions.has(s.sessionId) &&
      !s.hasLiveExec
    ) {
      continue
    }
    checkedCount += 1
    let tracker = core.progress.get(s.sessionId)
    if (!tracker) {
      tracker = { lastProgressAt: s.updatedAt, lastSignature: 'init', noProgressPolls: 0 }
      core.progress.set(s.sessionId, tracker)
    }

    // Pending owner approval gate: reset progress clock & poll count without incrementing noProgressPolls
    if (pendingGates.has(s.sessionId)) {
      tracker.lastProgressAt = now
      tracker.noProgressPolls = 0
      delete tracker.quietSince
      continue
    }

    if (isSessionAlive(core, s)) {
      tracker.noProgressPolls = 0
      if (tracker.quietSince === undefined && now - tracker.lastProgressAt >= thresholdMs * QUIET_FACTOR) {
        tracker.quietSince = tracker.lastProgressAt
        quietSessions.push(s)
        reportQuietSession(core, mailbox, s, tracker.quietSince, now)
      }
      continue
    }

    const { lastProgressAt: lastAt, noProgressPolls: noProgPolls } = tracker
    const stalledByTime = now - lastAt >= thresholdMs
    const stalledByPolls = noProgPolls >= maxPolls
    if (!stalledByTime && !stalledByPolls) continue

    const reason = stalledByTime
      ? `Stall detected: no progress for ${now - lastAt}ms (threshold ${thresholdMs}ms)`
      : `Stall detected: ${noProgPolls} consecutive no-progress polls`

    core.activeToolCalls.delete(s.sessionId)
    const blocked = core.store.updateSession(
      s.sessionId,
      { state: 'blocked', hasLiveExec: false, pid: null, pgid: null, blockedReason: reason },
      now,
    )!
    blockedSessions.push(blocked)
    revokeEgressTokens({ sessionId: s.sessionId, runId, reason })
    core.onSessionSlotFreed?.()
    core.emitAndRecordEvent({
      runId, sessionId: s.sessionId, kind: 'session.blocked', taintTags: blocked.taintTags,
      payload: { reason, forceKilled: false }, nowMs: now,
      canonicalSse: { event: 'session.state', payload: { state: 'blocked', blockedReason: reason } },
    })
    core.emitAndRecordEvent({
      runId, sessionId: s.sessionId, kind: 'owner.notification', taintTags: blocked.taintTags,
      payload: { severity: 'attention', sessionId: s.sessionId, role: s.role, message: `Session ${s.sessionId} (${s.role}) is blocked: ${reason}` },
      nowMs: now,
    })
    if (blocked.parentSessionId) {
      mailbox.enqueueWakeup({
        targetSessionId: blocked.parentSessionId, sourceSessionId: blocked.sessionId,
        priority: 8, kind: 'child_blocked', payload: { childSessionId: blocked.sessionId, reason },
      })
    }
  }

  if (blockedSessions.length > 0) {
    const all = core.store.listSessions({ runId })
    if (!all.some((s) => s.state === 'running' || s.state === 'waiting')) {
      core.store.updateRunState(runId, 'blocked', {
        blockedReason: blockedSessions[0]?.blockedReason ?? 'Stall detected',
        nowMs: now,
      })
      core.emitSseEvent({
        event: 'run.state',
        runId,
        sessionId: null,
        ts: now,
        payload: { state: 'blocked', blockedReason: blockedSessions[0]?.blockedReason ?? 'Stall detected' },
      })
    }
  }

  return { checked: checkedCount, blockedSessions, quietSessions }
}
