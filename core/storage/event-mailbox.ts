import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

export type EventTrustOrigin = 'owner_trusted' | 'external_untrusted' | 'system_timer'

export type EventMailboxStatus =
  | 'ingested'
  | 'baseline_skipped'
  | 'suppressed_silent'
  | 'noted'
  | 'notified'
  | 'delegated'
  | 'completed'
  | 'failed'

export interface EventMailboxRecord {
  mailboxId: string
  owner: string
  sourceId: string
  accountId: string
  logicalEventKey: string
  streamRef: string
  trustOrigin: EventTrustOrigin
  status: EventMailboxStatus
  routeDecision: string | null
  delegationId: string | null
  payloadHash: string | null
  attemptCount: number
  lastError: string | null
  ingestedAt: number
  updatedAt: number
}

export interface IngestMailboxEventInput {
  owner: string
  sourceId: string
  accountId?: string
  logicalEventKey: string
  streamRef: string
  trustOrigin?: EventTrustOrigin
  status?: EventMailboxStatus
  routeDecision?: string | null
  delegationId?: string | null
  payload?: unknown
  payloadHash?: string | null
  nowMs?: number
}

export interface TransitionMailboxInput {
  status: EventMailboxStatus
  routeDecision?: string | null
  delegationId?: string | null
  incrementAttempt?: boolean
  lastError?: string | null
  nowMs?: number
}

function hashPayload(payload: unknown): string | null {
  if (payload === undefined) return null
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload)
  return createHash('sha256').update(raw).digest('hex').slice(0, 32)
}

export class EventMailboxStore {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  private mapRow(row: Record<string, unknown>): EventMailboxRecord {
    return {
      mailboxId: String(row.mailbox_id),
      owner: String(row.owner),
      sourceId: String(row.source_id),
      accountId: String(row.account_id),
      logicalEventKey: String(row.logical_event_key),
      streamRef: String(row.stream_ref),
      trustOrigin: String(row.trust_origin) as EventTrustOrigin,
      status: String(row.status) as EventMailboxStatus,
      routeDecision: row.route_decision == null ? null : String(row.route_decision),
      delegationId: row.delegation_id == null ? null : String(row.delegation_id),
      payloadHash: row.payload_hash == null ? null : String(row.payload_hash),
      attemptCount: Number(row.attempt_count ?? 0),
      lastError: row.last_error == null ? null : String(row.last_error),
      ingestedAt: Number(row.ingested_at),
      updatedAt: Number(row.updated_at),
    }
  }

  private inTx<T>(fn: () => T): T {
    if (this.db.isTransaction) {
      this.db.exec('SAVEPOINT sp_event_mailbox')
      try {
        const res = fn()
        this.db.exec('RELEASE SAVEPOINT sp_event_mailbox')
        return res
      } catch (err) {
        this.db.exec('ROLLBACK TO SAVEPOINT sp_event_mailbox; RELEASE SAVEPOINT sp_event_mailbox')
        throw err
      }
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const res = fn()
      this.db.exec('COMMIT')
      return res
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  getById(mailboxId: string): EventMailboxRecord | null {
    const row = this.db
      .prepare('SELECT * FROM event_mailbox WHERE mailbox_id = ?')
      .get(mailboxId) as Record<string, unknown> | undefined
    return row ? this.mapRow(row) : null
  }

  getByLogicalKey(
    owner: string,
    sourceId: string,
    logicalEventKey: string,
    accountId = 'default',
  ): EventMailboxRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM event_mailbox
         WHERE owner = ? AND source_id = ? AND account_id = ? AND logical_event_key = ?`,
      )
      .get(owner, sourceId, accountId, logicalEventKey) as Record<string, unknown> | undefined
    return row ? this.mapRow(row) : null
  }

  ingestOrGet(input: IngestMailboxEventInput): { record: EventMailboxRecord; inserted: boolean } {
    const owner = input.owner.trim() || 'default'
    const sourceId = input.sourceId.trim()
    const accountId = (input.accountId ?? 'default').trim() || 'default'
    const logicalEventKey = input.logicalEventKey.trim()
    const streamRef = input.streamRef.trim() || sourceId
    if (!sourceId || !logicalEventKey) {
      throw new Error('EventMailboxStore.ingestOrGet requires non-empty sourceId and logicalEventKey')
    }
    const now = Number.isFinite(input.nowMs) ? Math.trunc(input.nowMs!) : Date.now()
    const trustOrigin: EventTrustOrigin = input.trustOrigin ?? 'external_untrusted'
    const status: EventMailboxStatus = input.status ?? 'ingested'
    const payloadHash = input.payloadHash !== undefined ? input.payloadHash : hashPayload(input.payload)

    return this.inTx(() => {
      const existing = this.getByLogicalKey(owner, sourceId, logicalEventKey, accountId)
      if (existing) {
        return { record: existing, inserted: false }
      }
      const mailboxId = `mbx_${randomUUID()}`
      this.db
        .prepare(
          `INSERT INTO event_mailbox (
            mailbox_id, owner, source_id, account_id, logical_event_key, stream_ref,
            trust_origin, status, route_decision, delegation_id, payload_hash,
            attempt_count, last_error, ingested_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
        )
        .run(
          mailboxId,
          owner,
          sourceId,
          accountId,
          logicalEventKey,
          streamRef,
          trustOrigin,
          status,
          input.routeDecision ?? null,
          input.delegationId ?? null,
          payloadHash,
          now,
          now,
        )
      return { record: this.getById(mailboxId)!, inserted: true }
    })
  }

  recordBaselineBatch(
    entries: readonly Omit<IngestMailboxEventInput, 'status' | 'routeDecision'>[],
    nowMs = Date.now(),
  ): { skippedCount: number; alreadyKnownCount: number } {
    return this.inTx(() => {
      let skippedCount = 0
      let alreadyKnownCount = 0
      for (const entry of entries) {
        const res = this.ingestOrGet({
          ...entry,
          status: 'baseline_skipped',
          routeDecision: 'initial_sync_baseline',
          nowMs: entry.nowMs ?? nowMs,
        })
        if (res.inserted) skippedCount += 1
        else alreadyKnownCount += 1
      }
      return { skippedCount, alreadyKnownCount }
    })
  }

  transitionStatus(mailboxId: string, patch: TransitionMailboxInput): EventMailboxRecord | null {
    const existing = this.getById(mailboxId)
    if (!existing) return null
    const now = Number.isFinite(patch.nowMs) ? Math.trunc(patch.nowMs!) : Date.now()
    const nextAttempt = patch.incrementAttempt ? existing.attemptCount + 1 : existing.attemptCount
    const nextRoute = patch.routeDecision !== undefined ? patch.routeDecision : existing.routeDecision
    const nextDelegation = patch.delegationId !== undefined ? patch.delegationId : existing.delegationId
    const nextError = patch.lastError !== undefined ? patch.lastError : existing.lastError

    this.db
      .prepare(
        `UPDATE event_mailbox
         SET status = ?, route_decision = ?, delegation_id = ?, attempt_count = ?, last_error = ?, updated_at = ?
         WHERE mailbox_id = ?`,
      )
      .run(patch.status, nextRoute, nextDelegation, nextAttempt, nextError, now, mailboxId)
    return this.getById(mailboxId)
  }

  listByOwner(
    owner: string,
    opts: { status?: EventMailboxStatus; sourceId?: string; limit?: number } = {},
  ): EventMailboxRecord[] {
    const limit = Math.max(1, Math.min(500, Math.trunc(opts.limit ?? 100)))
    const rows = this.db
      .prepare(
        `SELECT * FROM event_mailbox
         WHERE owner = ?
           AND (? IS NULL OR status = ?)
           AND (? IS NULL OR source_id = ?)
         ORDER BY updated_at DESC, mailbox_id DESC
         LIMIT ?`,
      )
      .all(
        owner,
        opts.status ?? null,
        opts.status ?? null,
        opts.sourceId ?? null,
        opts.sourceId ?? null,
        limit,
      ) as Record<string, unknown>[]
    return rows.map((row) => this.mapRow(row))
  }
}
