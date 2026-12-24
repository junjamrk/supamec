import type { DatabaseSync } from 'node:sqlite'
import type { KbClaimRecord } from '../knowledge/claims-schema.ts'

/**
 * Was this fact said in this conversation? What someone else said about a person is a fact about them,
 * but it was never shared with them. The archive knows where a message was posted and by whom;
 * a fact whose source is not such a message does not count as shared.
 */
export function sharedInConversation(
  db: DatabaseSync, claim: Pick<KbClaimRecord, 'sourceRef'>, conversation: string, participants?: readonly string[],
): boolean {
  if (!claim.sourceRef) return false
  const row = db.prepare(`SELECT COALESCE(a.canonical, e.stream) AS stream, e.data->>'author' AS author,
      EXISTS(SELECT 1 FROM message_receipts r WHERE r.event = e.id AND r.own = 1) AS own
    FROM events e LEFT JOIN stream_alias a ON a.alias = e.stream WHERE e.id = ? LIMIT 1`).get(claim.sourceRef)
  if (!row || row.stream !== conversation) return false
  return !participants || Number(row.own) === 1 || participants.includes(String(row.author))
}
