import type { DatabaseSync } from 'node:sqlite'
import type { DecisionAuditEntry, DecisionAuditKind } from '../contracts/plan-to-nine.ts'
import { DecisionLogStore } from '../proactivity/scheduler/decision-log.ts'
import type { OutboundIntentRecord } from './intents.ts'

/** What the owner did with something the agent wrote. Words the owner typed themselves are not a verdict on it. */
export function logOutcome(
  db: DatabaseSync, kind: DecisionAuditKind, intent: OutboundIntentRecord, occurredAtMs: number, editDetail?: DecisionAuditEntry['editDetail'],
): void {
  if (intent.sourceRef.startsWith('["session",')) return
  const sessionId = intent.project.startsWith('session/') ? intent.project.slice('session/'.length) : undefined
  try {
    new DecisionLogStore(db).append({
      owner: intent.owner, kind, occurredAtMs, outboundIntentId: intent.idempotencyKey,
      ...(sessionId ? { sessionId } : {}), ...(editDetail ? { editDetail } : {}),
    })
  } catch (error) {
    // The message is already sent, edited or stopped. A statistic must not make that look like a failure.
    console.error('Decision log write failed', error)
  }
}
