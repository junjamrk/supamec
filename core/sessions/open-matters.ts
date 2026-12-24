import type { Store } from '../storage/store.ts'

/**
 * What is open between the owner and this person. The directory counts loops the owner tracks by hand or by follow-up;
 * requests read from the conversation live in the matter ledger, and one matter can be in both.
 */
export function openWith(store: Store, owner: string, session: string, counted: { waitingOnMe: number; waitingOnThem: number }) {
  const row = store.rawDb.prepare(`SELECT count(*) FILTER (WHERE status='pending_owner') mine, count(*) FILTER (WHERE status='waiting_other') theirs
    FROM matters WHERE owner=? AND primary_session_id=? AND category<>'life'`).get(owner, session)
  return {
    waitingOnMe: Math.max(counted.waitingOnMe, Number(row?.mine ?? 0)),
    waitingOnThem: Math.max(counted.waitingOnThem, Number(row?.theirs ?? 0)),
  }
}
