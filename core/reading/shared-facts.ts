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

function speaker(db: DatabaseSync, claim: Pick<KbClaimRecord, 'sourceRef'>) {
  return claim.sourceRef ? db.prepare(`SELECT e.data->>'author' AS author,
      EXISTS(SELECT 1 FROM message_receipts r WHERE r.event = e.id AND r.own = 1) AS own
    FROM events e WHERE e.id = ? LIMIT 1`).get(claim.sourceRef) : undefined
}

/** People know what they said themselves, wherever they said it. */
export function saidBy(db: DatabaseSync, claim: Pick<KbClaimRecord, 'sourceRef'>, person: string): boolean {
  return speaker(db, claim)?.author === person
}

/** Learned from a message by someone other than the owner or the person it is about. Never repeated to them, even in a draft the owner reviews. */
export function isHearsay(db: DatabaseSync, claim: Pick<KbClaimRecord, 'sourceRef' | 'trustTag'>, about: string): boolean {
  const source = claim.trustTag === 'agent_consolidated' ? speaker(db, claim) : undefined
  return source !== undefined && Number(source.own) !== 1 && source.author !== about
}
