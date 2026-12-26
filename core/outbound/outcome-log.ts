import type { DatabaseSync } from 'node:sqlite'
import type { DecisionAuditKind } from '../proactivity/scheduler/decision-log.ts'
import { DecisionLogStore } from '../proactivity/scheduler/decision-log.ts'
import type { OutboundIntentRecord } from './intent-types.ts'

/** What the owner did with something the agent wrote. Words the owner typed themselves are not a verdict on it. */
export function logOutcome(db: DatabaseSync, kind: DecisionAuditKind, intent: OutboundIntentRecord, occurredAtMs: number): void {
  if (!intent.sourceReply?.replaces && intent.sourceRef.startsWith('["session",')) return
  const sessionId = intent.project.startsWith('session/') ? intent.project.slice('session/'.length) : undefined
  try {
    new DecisionLogStore(db).append({
      owner: intent.owner, kind, occurredAtMs, outboundIntentId: intent.idempotencyKey,
      ...(sessionId ? { sessionId } : {}),
    })
  } catch (error) {
    // The message is already sent, edited or stopped. A statistic must not make that look like a failure.
    console.error('Decision log write failed', error)
  }
}
