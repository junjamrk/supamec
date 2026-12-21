import { createHash } from 'node:crypto'
import type { UnavailableReason } from '../reading/models.ts'
import type { Store } from '../storage/store.ts'

export function maintenanceKey(data: unknown) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex')
}

// Store no text, prompts or generated answers in the scheduler's checkpoint.
export function maintenanceReceipt(store: Store, owner: string, job: string) {
  const db = store.rawDb
  const row = db.prepare('SELECT fingerprint, reason FROM reading_maintenance WHERE owner=? AND job=?').get(owner, job)
  const reason = row?.reason ? String(row.reason) : null
  return {
    reason,
    matches: (fingerprint: string) => row?.fingerprint === fingerprint,
    // These require a changed input or source. Clock ticks alone cannot repair a malformed reply.
    blocked: (fingerprint: string) => row?.fingerprint === fingerprint &&
      (reason === 'invalid_response' || reason === 'provider_error' || reason === 'deadline' || reason === 'unsupported'),
    save(fingerprint: string, reason: UnavailableReason | null, now: number) {
      db.prepare(`INSERT INTO reading_maintenance(owner,job,fingerprint,reason,updated_at)
        VALUES(?,?,?,?,?) ON CONFLICT(owner,job) DO UPDATE SET fingerprint=excluded.fingerprint,
        reason=excluded.reason,updated_at=excluded.updated_at`).run(owner, job, fingerprint, reason, now)
    },
  }
}
