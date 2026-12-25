import type { DatabaseSync } from 'node:sqlite'
import { AUTO_UNDO_WINDOW_MS, isAutoLevel } from '../policy/autonomy.ts'
import type { OutboundIntentRecord } from './intent-types.ts'

export const MAX_PULSE_GAP_MS = 4_000

export function pendingSessionSend(intent: OutboundIntentRecord) {
  return intent.autonomy === 'auto_undo' && awaitsAutoSend(intent)
}

/** The product still has to send this conversation draft or hand it to the owner, whatever its age. */
export function awaitsAutoSend(intent: OutboundIntentRecord) {
  return intent.state === 'draft' && !!intent.sourceAuto && !!intent.autonomy && isAutoLevel(intent.autonomy)
}

/** Only a draft that has asked since it was written expires unattended. One the product took on and gave back, or one
 * the owner has edited, waits for the owner or for a newer message, because nobody can tell whether they have seen it. */
export function expiresUnattended(intent: OutboundIntentRecord) {
  const edited = intent.originalBody !== undefined && 'text' in intent.op && intent.op.text !== intent.originalBody
  return !awaitsAutoSend(intent) && intent.revertedReason === undefined && !edited
}

export type UndoStatus =
  | { phase: 'waiting'; remainingMs: number; visibleMs: number }
  | { phase: 'counting'; remainingMs: number; visibleMs: number }
  | { phase: 'elapsed'; remainingMs: 0; visibleMs: number }
  | { phase: 'closed'; remainingMs: 0; visibleMs: number }

/** A reported interval can only shorten the gap between adjacent server observations. */
export function recordVisibilityPulse(
  db: DatabaseSync, intent: OutboundIntentRecord, at: number, continuousMs: number,
): void {
  const observed = Number.isSafeInteger(continuousMs) ? Math.max(0, continuousMs) : 0
  db.prepare(`
    INSERT INTO session_undo_visibility(owner, intent_key, revision, last_ms, visible_ms)
    VALUES (?, ?, ?, ?, 0)
    ON CONFLICT(owner, intent_key) DO UPDATE SET
      visible_ms = CASE
        WHEN revision <> excluded.revision THEN 0
        WHEN excluded.last_ms - last_ms BETWEEN 1 AND ? THEN visible_ms + MIN(excluded.last_ms - last_ms, ?)
        ELSE visible_ms END,
      last_ms = excluded.last_ms,
      revision = excluded.revision
    WHERE revision <> excluded.revision OR excluded.last_ms > last_ms
  `).run(intent.owner, intent.idempotencyKey, intent.draftRevision, at, MAX_PULSE_GAP_MS, observed)
}

export function undoStatusOf(
  db: DatabaseSync, intent: OutboundIntentRecord | null, now: number, windowMs = AUTO_UNDO_WINDOW_MS,
): UndoStatus {
  if (!intent) return { phase: 'closed', remainingMs: 0, visibleMs: 0 }
  const duration = Number.isSafeInteger(windowMs) ? Math.max(windowMs, AUTO_UNDO_WINDOW_MS) : AUTO_UNDO_WINDOW_MS
  const open = intent.state === 'draft' && intent.autonomy === 'auto_undo'
  let visibleMs = 0
  if (intent.sourceAuto) {
    const pulse = db.prepare(`
      SELECT last_ms, visible_ms FROM session_undo_visibility
      WHERE owner = ? AND intent_key = ? AND revision = ?
    `).get(intent.owner, intent.idempotencyKey, intent.draftRevision)
    if (pulse) {
      visibleMs = Number(pulse.visible_ms)
    }
  } else if (intent.visibleAt != null) {
    const end = open ? now : intent.submittedAt ?? intent.resolvedAt ?? intent.updatedAt
    visibleMs = Math.max(0, end - Math.max(intent.createdAt, intent.visibleAt))
  }
  // Plan-to-Nine §8: Retire visibility-gated undo timing. ALL `auto_undo` drafts count down
  // strictly from wall-clock `createdAt + duration` (fires once at 60s even when screen is locked).
  if (!open) return { phase: 'closed', remainingMs: 0, visibleMs }
  const remainingMs = Math.max(0, intent.createdAt + duration - now)
  return remainingMs === 0
    ? { phase: 'elapsed', remainingMs: 0, visibleMs }
    : { phase: 'counting', remainingMs, visibleMs }
}
