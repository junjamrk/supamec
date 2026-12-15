import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

export type DelegationLifecycleState =
  | 'dispatched'
  | 'execution_finished'
  | 'receipt_verified'
  | 'outcome_unknown'
  | 'retryable_failed'
  | 'cancelled'
  | 'superseded'

export type ProactiveActionTier = 'note' | 'notify' | 'wake'

export interface ExternalVerificationReceipt {
  proofKind: string
  externalId?: string
  artifactRef?: string
  verifiedAt: number
  sourceRevision?: string
  details?: Record<string, unknown>
}

export function hasExternalReceiptProof(receipt: ExternalVerificationReceipt): boolean {
  return Boolean(receipt?.proofKind?.trim() && receipt.proofKind.trim() !== 'chief_self_check' && Number.isFinite(receipt.verifiedAt)
    && (receipt.externalId?.trim() || receipt.artifactRef?.trim()))
}

export interface DelegationRecord {
  delegationId: string
  owner: string
  triggerId: string
  sourceId: string
  logicalEventKey: string
  sourceRevision: string
  agentSpecId: string | null
  agentSpecRevision: number | null
  runId: string | null
  sessionId: string | null
  lifecycleState: DelegationLifecycleState
  leaseEpoch: number
  artifactRef: string | null
  completionCriteria: Record<string, unknown>
  receipt: ExternalVerificationReceipt | null
  attemptCount: number
  lastError: string | null
  createdAt: number
  updatedAt: number
}

export interface ClaimDelegationInput {
  owner: string
  triggerId: string
  sourceId: string
  logicalEventKey: string
  sourceRevision?: string
  agentSpecId?: string | null
  agentSpecRevision?: number | null
  runId?: string | null
  sessionId?: string | null
  artifactRef?: string | null
  completionCriteria?: Record<string, unknown>
  nowMs?: number
}

export interface ClaimDelegationOutcome {
  action: 'claimed' | 'retried' | 'attached_existing'
  record: DelegationRecord
  supersededIds: string[]
}

export type FencedMutationResult =
  | { ok: true; record: DelegationRecord }
  | {
      ok: false
      status: 404 | 409
      reason: 'not_found' | 'stale_lease' | 'cancelled' | 'superseded' | 'missing_receipt_proof'
      record: DelegationRecord | null
    }

export interface QuotaCheckInput {
  owner: string
  routineId: string
  actionTier: ProactiveActionTier
  logicalEventKey: string
  perRoutineHourlyCap: number
  globalHourlyCap: number
  windowMs?: number
  nowMs?: number
}

export interface QuotaCheckResult {
  allowed: boolean
  reason?: 'already_counted' | 'per_routine_hourly_quota_exceeded' | 'global_hourly_quota_exceeded'
  routineUsedLastHour: number
  globalUsedLastHour: number
}

export class DelegationStore {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  private mapRow(row: Record<string, unknown>): DelegationRecord {
    let completionCriteria: Record<string, unknown> = {}
    if (typeof row.completion_criteria_json === 'string' && row.completion_criteria_json) {
      try {
        completionCriteria = JSON.parse(row.completion_criteria_json) as Record<string, unknown>
      } catch {
        completionCriteria = {}
      }
    }
    let receipt: ExternalVerificationReceipt | null = null
    if (typeof row.receipt_json === 'string' && row.receipt_json) {
      try {
        receipt = JSON.parse(row.receipt_json) as ExternalVerificationReceipt
      } catch {
        receipt = null
      }
    }
    return {
      delegationId: String(row.delegation_id),
      owner: String(row.owner),
      triggerId: String(row.trigger_id),
      sourceId: String(row.source_id),
      logicalEventKey: String(row.logical_event_key),
      sourceRevision: String(row.source_revision),
      agentSpecId: row.agent_spec_id == null ? null : String(row.agent_spec_id),
      agentSpecRevision: row.agent_spec_revision == null ? null : Number(row.agent_spec_revision),
      runId: row.run_id == null ? null : String(row.run_id),
      sessionId: row.session_id == null ? null : String(row.session_id),
      lifecycleState: String(row.lifecycle_state) as DelegationLifecycleState,
      leaseEpoch: Number(row.lease_epoch ?? 1),
      artifactRef: row.artifact_ref == null ? null : String(row.artifact_ref),
      completionCriteria,
      receipt,
      attemptCount: Number(row.attempt_count ?? 1),
      lastError: row.last_error == null ? null : String(row.last_error),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  private inTx<T>(fn: () => T): T {
    if (this.db.isTransaction) {
      this.db.exec('SAVEPOINT sp_delegation_store')
      try {
        const res = fn()
        this.db.exec('RELEASE SAVEPOINT sp_delegation_store')
        return res
      } catch (err) {
        this.db.exec('ROLLBACK TO SAVEPOINT sp_delegation_store; RELEASE SAVEPOINT sp_delegation_store')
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

  getById(delegationId: string): DelegationRecord | null {
    const row = this.db
      .prepare('SELECT * FROM delegation_records WHERE delegation_id = ?')
      .get(delegationId) as Record<string, unknown> | undefined
    return row ? this.mapRow(row) : null
  }

  getByRunId(runId: string): DelegationRecord | null {
    const row = this.db
      .prepare('SELECT * FROM delegation_records WHERE run_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(runId) as Record<string, unknown> | undefined
    return row ? this.mapRow(row) : null
  }

  getByUniqueKey(
    owner: string,
    triggerId: string,
    logicalEventKey: string,
    sourceRevision = 'v1',
  ): DelegationRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM delegation_records
         WHERE owner = ? AND trigger_id = ? AND logical_event_key = ? AND source_revision = ?`,
      )
      .get(owner, triggerId, logicalEventKey, sourceRevision) as Record<string, unknown> | undefined
    return row ? this.mapRow(row) : null
  }

  claimOrAttach(input: ClaimDelegationInput): ClaimDelegationOutcome {
    const owner = input.owner.trim() || 'default'
    const triggerId = input.triggerId.trim()
    const sourceId = input.sourceId.trim() || 'unknown'
    const logicalEventKey = input.logicalEventKey.trim()
    const sourceRevision = (input.sourceRevision ?? 'v1').trim() || 'v1'
    if (!triggerId || !logicalEventKey) {
      throw new Error('DelegationStore.claimOrAttach requires triggerId and logicalEventKey')
    }
    const now = Number.isFinite(input.nowMs) ? Math.trunc(input.nowMs!) : Date.now()
    const criteriaJson = JSON.stringify(input.completionCriteria ?? {})

    return this.inTx(() => {
      const supersededRows = this.db
        .prepare(
          `SELECT delegation_id FROM delegation_records
           WHERE owner = ? AND trigger_id = ? AND logical_event_key = ?
             AND source_revision != ?
             AND lifecycle_state NOT IN ('cancelled', 'superseded')`,
        )
        .all(owner, triggerId, logicalEventKey, sourceRevision) as Array<{ delegation_id: string }>

      const supersededIds: string[] = []
      for (const prior of supersededRows) {
        this.db
          .prepare(
            `UPDATE delegation_records
             SET lifecycle_state = 'superseded',
                 lease_epoch = lease_epoch + 1,
                 last_error = ?,
                 updated_at = ?
             WHERE delegation_id = ?`,
          )
          .run(`Superseded by sourceRevision ${sourceRevision}`, now, prior.delegation_id)
        supersededIds.push(prior.delegation_id)
      }

      const existing = this.getByUniqueKey(owner, triggerId, logicalEventKey, sourceRevision)
      if (existing) {
        if (existing.lifecycleState === 'retryable_failed') {
          const mergedCriteriaJson =
            input.completionCriteria && Object.keys(input.completionCriteria).length > 0
              ? JSON.stringify({ ...existing.completionCriteria, ...input.completionCriteria })
              : JSON.stringify(existing.completionCriteria)
          this.db
            .prepare(
              `UPDATE delegation_records
               SET lifecycle_state = 'dispatched',
                   lease_epoch = lease_epoch + 1,
                   attempt_count = attempt_count + 1,
                   run_id = COALESCE(?, run_id),
                   session_id = COALESCE(?, session_id),
                   artifact_ref = COALESCE(?, artifact_ref),
                   completion_criteria_json = ?,
                   last_error = NULL,
                   updated_at = ?
               WHERE delegation_id = ?`,
            )
            .run(
              input.runId ?? null,
              input.sessionId ?? null,
              input.artifactRef ?? null,
              mergedCriteriaJson,
              now,
              existing.delegationId,
            )
          return {
            action: 'retried',
            record: this.getById(existing.delegationId)!,
            supersededIds,
          }
        }
        return {
          action: 'attached_existing',
          record: existing,
          supersededIds,
        }
      }

      const delegationId = `dlg_${randomUUID()}`
      this.db
        .prepare(
          `INSERT INTO delegation_records (
            delegation_id, owner, trigger_id, source_id, logical_event_key, source_revision,
            agent_spec_id, agent_spec_revision, run_id, session_id, lifecycle_state, lease_epoch,
            artifact_ref, completion_criteria_json, receipt_json, attempt_count, last_error,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'dispatched', 1, ?, ?, NULL, 1, NULL, ?, ?)`,
        )
        .run(
          delegationId,
          owner,
          triggerId,
          sourceId,
          logicalEventKey,
          sourceRevision,
          input.agentSpecId ?? null,
          input.agentSpecRevision ?? null,
          input.runId ?? null,
          input.sessionId ?? null,
          input.artifactRef ?? null,
          criteriaJson,
          now,
          now,
        )
      return {
        action: 'claimed',
        record: this.getById(delegationId)!,
        supersededIds,
      }
    })
  }

  private verifyFence(delegationId: string, leaseEpoch?: number): FencedMutationResult {
    const existing = this.getById(delegationId)
    if (!existing) {
      return { ok: false, status: 404, reason: 'not_found', record: null }
    }
    if (existing.lifecycleState === 'cancelled') {
      return { ok: false, status: 409, reason: 'cancelled', record: existing }
    }
    if (existing.lifecycleState === 'superseded') {
      return { ok: false, status: 409, reason: 'superseded', record: existing }
    }
    if (leaseEpoch !== undefined && existing.leaseEpoch !== leaseEpoch) {
      return { ok: false, status: 409, reason: 'stale_lease', record: existing }
    }
    return { ok: true, record: existing }
  }

  bindExecution(
    delegationId: string,
    input: { runId?: string | null; sessionId?: string | null; artifactRef?: string | null; leaseEpoch?: number; nowMs?: number },
  ): FencedMutationResult {
    return this.inTx(() => {
      const check = this.verifyFence(delegationId, input.leaseEpoch)
      if (!check.ok) return check
      const now = Number.isFinite(input.nowMs) ? Math.trunc(input.nowMs!) : Date.now()
      const nextRunId = input.runId !== undefined ? (input.runId ?? check.record.runId) : check.record.runId
      const runChanged = input.runId != null && input.runId !== check.record.runId
      const nextSessionId =
        input.sessionId !== undefined
          ? input.sessionId
          : runChanged
            ? null
            : check.record.sessionId
      const nextArtifactRef = input.artifactRef ?? check.record.artifactRef
      this.db
        .prepare(
          `UPDATE delegation_records
           SET run_id = ?,
               session_id = ?,
               artifact_ref = ?,
               updated_at = ?
           WHERE delegation_id = ?`,
        )
        .run(nextRunId, nextSessionId, nextArtifactRef, now, delegationId)
      return { ok: true, record: this.getById(delegationId)! }
    })
  }

  markExecutionFinished(
    delegationId: string,
    input: { leaseEpoch?: number; artifactRef?: string | null; nowMs?: number } = {},
  ): FencedMutationResult {
    return this.inTx(() => {
      const check = this.verifyFence(delegationId, input.leaseEpoch)
      if (!check.ok) return check
      const now = Number.isFinite(input.nowMs) ? Math.trunc(input.nowMs!) : Date.now()
      const nextState: DelegationLifecycleState =
        check.record.lifecycleState === 'receipt_verified' ? 'receipt_verified' : 'execution_finished'
      this.db
        .prepare(
          `UPDATE delegation_records
           SET lifecycle_state = ?,
               artifact_ref = COALESCE(?, artifact_ref),
               updated_at = ?
           WHERE delegation_id = ?`,
        )
        .run(nextState, input.artifactRef ?? null, now, delegationId)
      return { ok: true, record: this.getById(delegationId)! }
    })
  }

  markReceiptVerified(
    delegationId: string,
    input: { receipt: ExternalVerificationReceipt; leaseEpoch?: number; artifactRef?: string | null; nowMs?: number },
  ): FencedMutationResult {
    return this.inTx(() => {
      const check = this.verifyFence(delegationId, input.leaseEpoch)
      if (!check.ok) return check
      if (!hasExternalReceiptProof(input.receipt)) {
        return { ok: false, status: 409, reason: 'missing_receipt_proof', record: check.record }
      }
      if (
        input.receipt.sourceRevision
        && input.receipt.sourceRevision !== check.record.sourceRevision
      ) {
        return { ok: false, status: 409, reason: 'superseded', record: check.record }
      }
      const now = Number.isFinite(input.nowMs) ? Math.trunc(input.nowMs!) : Date.now()
      this.db
        .prepare(
          `UPDATE delegation_records
           SET lifecycle_state = 'receipt_verified',
               receipt_json = ?,
               artifact_ref = COALESCE(?, artifact_ref),
               last_error = NULL,
               updated_at = ?
           WHERE delegation_id = ?`,
        )
        .run(
          JSON.stringify(input.receipt),
          input.artifactRef ?? input.receipt.artifactRef ?? null,
          now,
          delegationId,
        )
      return { ok: true, record: this.getById(delegationId)! }
    })
  }

  markOutcomeUnknown(
    delegationId: string,
    input: { reason: string; leaseEpoch?: number; receipt?: ExternalVerificationReceipt | null; nowMs?: number },
  ): FencedMutationResult {
    return this.inTx(() => {
      const check = this.verifyFence(delegationId, input.leaseEpoch)
      if (!check.ok) return check
      const now = Number.isFinite(input.nowMs) ? Math.trunc(input.nowMs!) : Date.now()
      this.db
        .prepare(
          `UPDATE delegation_records
           SET lifecycle_state = 'outcome_unknown',
               receipt_json = COALESCE(?, receipt_json),
               last_error = ?,
               updated_at = ?
           WHERE delegation_id = ?`,
        )
        .run(input.receipt ? JSON.stringify(input.receipt) : null, input.reason, now, delegationId)
      return { ok: true, record: this.getById(delegationId)! }
    })
  }

  markRetryableFailed(
    delegationId: string,
    input: { error: string; leaseEpoch?: number; nowMs?: number },
  ): FencedMutationResult {
    return this.inTx(() => {
      const check = this.verifyFence(delegationId, input.leaseEpoch)
      if (!check.ok) return check
      const now = Number.isFinite(input.nowMs) ? Math.trunc(input.nowMs!) : Date.now()
      this.db
        .prepare(
          `UPDATE delegation_records
           SET lifecycle_state = 'retryable_failed',
               last_error = ?,
               updated_at = ?
           WHERE delegation_id = ?`,
        )
        .run(input.error, now, delegationId)
      return { ok: true, record: this.getById(delegationId)! }
    })
  }

  cancelAndFence(
    delegationId: string,
    input: { reason?: string; nowMs?: number } = {},
  ): DelegationRecord | null {
    return this.inTx(() => {
      const existing = this.getById(delegationId)
      if (!existing) return null
      const now = Number.isFinite(input.nowMs) ? Math.trunc(input.nowMs!) : Date.now()
      this.db
        .prepare(
          `UPDATE delegation_records
           SET lifecycle_state = 'cancelled',
               lease_epoch = lease_epoch + 1,
               last_error = ?,
               updated_at = ?
           WHERE delegation_id = ?`,
        )
        .run(input.reason ?? 'Cancelled by owner', now, delegationId)
      return this.getById(delegationId)
    })
  }

  invalidateBySourceRevision(
    owner: string,
    logicalEventKey: string,
    newSourceRevision: string,
    nowMs = Date.now(),
  ): DelegationRecord[] {
    return this.inTx(() => {
      const rows = this.db
        .prepare(
          `SELECT delegation_id FROM delegation_records
           WHERE owner = ? AND logical_event_key = ? AND source_revision != ?
             AND lifecycle_state NOT IN ('cancelled', 'superseded')`,
        )
        .all(owner, logicalEventKey, newSourceRevision) as Array<{ delegation_id: string }>
      const updated: DelegationRecord[] = []
      for (const row of rows) {
        this.db
          .prepare(
            `UPDATE delegation_records
             SET lifecycle_state = 'superseded',
                 lease_epoch = lease_epoch + 1,
                 last_error = ?,
                 updated_at = ?
             WHERE delegation_id = ?`,
          )
          .run(`Invalidated by revision ${newSourceRevision}`, nowMs, row.delegation_id)
        const rec = this.getById(row.delegation_id)
        if (rec) updated.push(rec)
      }
      return updated
    })
  }

  listByOwner(
    owner: string,
    opts: { state?: DelegationLifecycleState; artifactRef?: string; limit?: number } = {},
  ): DelegationRecord[] {
    const limit = Math.max(1, Math.min(500, Math.trunc(opts.limit ?? 100)))
    const rows = this.db
      .prepare(
        `SELECT * FROM delegation_records
         WHERE owner = ?
           AND (? IS NULL OR lifecycle_state = ?)
           AND (? IS NULL OR artifact_ref = ?)
         ORDER BY updated_at DESC, delegation_id DESC
         LIMIT ?`,
      )
      .all(
        owner,
        opts.state ?? null,
        opts.state ?? null,
        opts.artifactRef ?? null,
        opts.artifactRef ?? null,
        limit,
      ) as Record<string, unknown>[]
    return rows.map((r) => this.mapRow(r))
  }

  consumeHourlyQuota(input: QuotaCheckInput): QuotaCheckResult {
    const owner = input.owner.trim() || 'default'
    const routineId = input.routineId.trim()
    const logicalEventKey = input.logicalEventKey.trim()
    const now = Number.isFinite(input.nowMs) ? Math.trunc(input.nowMs!) : Date.now()
    const windowMs = Math.max(1_000, Math.trunc(input.windowMs ?? 3_600_000))
    const cutoff = now - windowMs

    return this.inTx(() => {
      const existing = this.db
        .prepare(
          `SELECT 1 FROM proactive_quota_ledger
           WHERE owner = ? AND routine_id = ? AND logical_event_key = ?`,
        )
        .get(owner, routineId, logicalEventKey)

      const routineCountRow = this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM proactive_quota_ledger
           WHERE owner = ? AND routine_id = ? AND recorded_at >= ? AND action_tier IN ('notify', 'wake')`,
        )
        .get(owner, routineId, cutoff) as { n?: number } | undefined
      const globalCountRow = this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM proactive_quota_ledger
           WHERE owner = ? AND recorded_at >= ? AND action_tier IN ('notify', 'wake')`,
        )
        .get(owner, cutoff) as { n?: number } | undefined

      const routineUsed = Number(routineCountRow?.n ?? 0)
      const globalUsed = Number(globalCountRow?.n ?? 0)

      if (existing) {
        return {
          allowed: true,
          reason: 'already_counted',
          routineUsedLastHour: routineUsed,
          globalUsedLastHour: globalUsed,
        }
      }

      if (input.actionTier === 'notify' || input.actionTier === 'wake') {
        if (input.perRoutineHourlyCap >= 0 && routineUsed >= input.perRoutineHourlyCap) {
          return {
            allowed: false,
            reason: 'per_routine_hourly_quota_exceeded',
            routineUsedLastHour: routineUsed,
            globalUsedLastHour: globalUsed,
          }
        }
        if (input.globalHourlyCap >= 0 && globalUsed >= input.globalHourlyCap) {
          return {
            allowed: false,
            reason: 'global_hourly_quota_exceeded',
            routineUsedLastHour: routineUsed,
            globalUsedLastHour: globalUsed,
          }
        }
      }

      this.db
        .prepare(
          `INSERT INTO proactive_quota_ledger (
            entry_id, owner, routine_id, action_tier, logical_event_key, recorded_at
          ) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(`pql_${randomUUID()}`, owner, routineId, input.actionTier, logicalEventKey, now)

      const bump = input.actionTier === 'notify' || input.actionTier === 'wake' ? 1 : 0
      return {
        allowed: true,
        routineUsedLastHour: routineUsed + bump,
        globalUsedLastHour: globalUsed + bump,
      }
    })
  }
}
