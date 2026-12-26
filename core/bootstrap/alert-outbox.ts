import type { DrainResult, EnqueueOutboxInput, OutboxScheduledItem } from '../proactivity/scheduler/outbox-scheduler.ts'
import { deliverAlert, type AlertCandidate, type AlertHost } from './session-alerts.ts'

const runtimeOf = ({ store }: AlertHost) => store.context.services.inboxSourceRuntime

const keyOf = (candidate: AlertCandidate) => candidate.type === 'waiting' ? `waiting:${candidate.room}`
  : candidate.type === 'chat' ? `deadline:${candidate.id}:${candidate.due}`
    : candidate.type === 'matter' ? `matter:${candidate.id}`
    : candidate.type === 'app' ? `app:${candidate.room}:${candidate.about}`
      : `deadline:${candidate.escalation.itemId}:${candidate.escalation.dueAtIso}`

/**
 * Put something worth telling the owner in the outbox. Nothing is judged or shown yet: whether the Mac is locked,
 * a client is open, or the owner already dealt with it is asked when the outbox is drained, however much later.
 */
export function queueAlert(host: AlertHost, candidate: AlertCandidate, nowMs: number): void {
  const coalesceKey = keyOf(candidate)
  runtimeOf(host)?.outbox.enqueue({
    owner: host.ownerForKnowledge,
    recipientKey: 'room' in candidate && candidate.room ? candidate.room : host.ownerForKnowledge,
    kind: candidate.type === 'matter' ? 'reminder' : 'alert',
    // Quiet hours, the daily budget and what is worth an interruption are weighed on delivery, by one rule. The outbox only
    // holds and spaces; its own quiet hours and daily cap would keep a due deadline from ever reaching that rule.
    // An app's notice is no deadline, so the outbox's quiet hours and cap do hold it, except when an order's fate is unknown.
    urgent: candidate.type !== 'app' || candidate.about === 'action_unknown',
    coalesceKey,
    // The newest message of a room replaces the one queued before it. A deadline is the same fact every time.
    onQueued: candidate.type === 'waiting' || candidate.type === 'app' ? 'replace' : 'keep',
    payload: { alert: candidate },
    nowMs,
  } satisfies EnqueueOutboxInput)
}

/** Deliver what the outbox is holding. Safe to call from several places: each row is claimed once. */
export async function drainAlerts(host: AlertHost, nowMs: number): Promise<void> {
  const runtime = runtimeOf(host)
  if (!runtime) return
  await runtime.outbox.drainReady(host.ownerForKnowledge, async (item: OutboxScheduledItem): Promise<DrainResult> => {
    const candidate = item.payload.alert as AlertCandidate | undefined
    if (!candidate) return { ok: false, retryable: false, error: 'unknown_outbox_payload' }
    const outcome = await deliverAlert(host, candidate, nowMs)
    if (outcome.state === 'held') return { ok: false, hold: outcome.reason }
    if (outcome.state === 'dropped' && outcome.reason !== 'owner_handled') return { ok: true, dropped: true }
    runtime.decisionLog.append({
      ...(outcome.state === 'dropped' && candidate.type === 'waiting' ? { auditId: `missed:${candidate.room}:${candidate.message}` } : {}),
      owner: host.ownerForKnowledge,
      kind: outcome.state === 'shown' ? 'interrupt' : 'missed_reply',
      ...(outcome.state === 'shown' ? {} : { handledByOwnerBeforeAgent: true }),
      occurredAtMs: nowMs,
      ...('room' in candidate && candidate.room ? { sessionId: candidate.room } : {}),
      ...(candidate.type === 'matter' ? { matterId: candidate.id } : {}),
      note: `outbox:${candidate.type}:${item.entryId}`,
    })
    return outcome.state === 'shown' ? { ok: true } : { ok: true, dropped: true }
  }, nowMs)
}

/** An inbound message in a read-only session needs the owner now, not at the next scan. */
export async function notifyReadOnlyRequest(host: AlertHost, room: string, message: string, nowMs: number): Promise<void> {
  queueAlert(host, { type: 'waiting', room, message }, nowMs)
  await drainAlerts(host, nowMs)
}
