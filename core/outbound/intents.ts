import { consumeFollowUpTimer } from '../reading/follow-up.ts'
import { isDeepStrictEqual } from 'node:util'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { expiresUnattended, recordVisibilityPulse, undoStatusOf } from './undo.ts'
import { isAutoLevel } from '../policy/autonomy.ts'
import type { Op, OutboundOp } from '../domain.ts'
import { writeResultSchema } from '../ports.ts'
import type { WriteResult } from '../ports.ts'
import {
  actionKindFromDomainIntent,
  bindingOf,
  bindingsMatch,
  computeIntentIdempotencyKey,
  creationSnapshot,
  deriveChannelIdempotencyKey,
  deriveOpFromDomainIntent,
  detectStructuredMoneyCues,
  evaluateGroupAudience,
  evaluateRedLines,
  extractDomainIntentText,
  extractOpText,
  hasMentionAllCue,
  isSourceIntent,
  normalizeBinding,
  outboundKey,
  parseOp,
  requireText,
  sameOutcome,
  VALID_STATES,
  validTime,
} from './intent-policy.ts'
import {
  decodeIntent,
  getAllowRiskAutoSendDb,
  getChannelDb,
  getOutboundRuntimeConfigDb,
  hasV2SchemaDb,
  hasV3SchemaDb,
  insertDraftInTxDb,
  listChannelsDb,
  persistIntentUpdateDb,
  readIntentDb,
  readStopRowDb,
  registerChannelDb,
  setAllowRiskAutoSendDb,
  setOutboundRuntimeConfigDb,
  type OutboundRuntimeConfigRecord,
  type UpdateOutboundRuntimeConfigInput,
} from './intent-store-channels.ts'
import {
  CHANNELS_AND_POLICY_TABLES_SQL,
  ensurePolicyAndChannelsSchema,
  OutboundError,
  outboundMigration,
  outboundV2Migration,
  policyAndChannelsMigration,
  type ApprovalBinding,
  type AudienceWarning,
  type AudienceWarningCode,
  type ChannelRecord,
  type GroupAudienceInput,
  type IntentFilter,
  type IntentIdempotencyKeyInput,
  type NormalizedApprovalBinding,
  type OutboundActionKind,
  type OutboundErrorCode,
  type OutboundErrorStatus,
  type OutboundIntentRecord,
  type OutboundState,
  type ProvenanceItem,
  type RedLineCode,
  type RedLineHit,
  type RedLineInput,
  type SaveDraftIntentInput,
  type Sensitivity,
  type StopState,
  type TargetKind,
} from './intent-types.ts'

export {
  actionKindFromDomainIntent,
  bindingOf,
  bindingsMatch,
  CHANNELS_AND_POLICY_TABLES_SQL,
  computeIntentIdempotencyKey,
  deriveChannelIdempotencyKey,
  deriveOpFromDomainIntent,
  detectStructuredMoneyCues,
  ensurePolicyAndChannelsSchema,
  evaluateGroupAudience,
  evaluateRedLines,
  extractDomainIntentText,
  extractOpText,
  hasMentionAllCue,
  normalizeBinding,
  OutboundError,
  outboundKey,
  outboundMigration,
  outboundV2Migration,
  policyAndChannelsMigration,
  type ApprovalBinding,
  type AudienceWarning,
  type AudienceWarningCode,
  type ChannelRecord,
  type GroupAudienceInput,
  type IntentFilter,
  type IntentIdempotencyKeyInput,
  type NormalizedApprovalBinding,
  type OutboundActionKind,
  type OutboundErrorCode,
  type OutboundErrorStatus,
  type OutboundIntentRecord,
  type OutboundRuntimeConfigRecord,
  type OutboundState,
  type ProvenanceItem,
  type RedLineCode,
  type RedLineHit,
  type RedLineInput,
  type SaveDraftIntentInput,
  type Sensitivity,
  type StopState,
  type TargetKind,
  type UpdateOutboundRuntimeConfigInput,
}

export class OutboundStore {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  get rawDb(): DatabaseSync {
    return this.db
  }

  hasV2Schema(): boolean {
    return hasV2SchemaDb(this.db)
  }

  hasV3Schema(): boolean {
    return hasV3SchemaDb(this.db)
  }

  listChannels(): ChannelRecord[] {
    return listChannelsDb(this.db)
  }

  getChannel(channelId: string): ChannelRecord | null {
    return getChannelDb(this.db, channelId)
  }

  registerChannel(input: {
    channelId: string
    packId: string
    kind: string
    displayName: string
    requiresRedlineCheck?: boolean
  }): ChannelRecord {
    return registerChannelDb(this.db, input)
  }

  private write<T>(work: () => T): T {
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT outbound_store_write' : 'BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec(nested ? 'RELEASE outbound_store_write' : 'COMMIT')
      return result
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO outbound_store_write; RELEASE outbound_store_write' : 'ROLLBACK')
      throw error
    }
  }

  private readIntent(owner: string, key: string): OutboundIntentRecord | null {
    return readIntentDb(this.db, owner, key)
  }

  private persistUpdate(record: OutboundIntentRecord): OutboundIntentRecord {
    return persistIntentUpdateDb(this.db, record)
  }

  private insertDraftInTx(input: SaveDraftIntentInput, at: number): OutboundIntentRecord {
    return insertDraftInTxDb(this.db, input, at)
  }

  private readStopRow(owner: string): StopState {
    return readStopRowDb(this.db, owner)
  }

  getStopState(owner: string): StopState {
    return this.readStopRow(requireText(owner, 'owner'))
  }

  isStopped(owner: string): boolean {
    return this.getStopState(owner).stopped
  }

  setStopped(owner: string, stopped: boolean, at: number, reason?: string): StopState {
    const normalizedOwner = requireText(owner, 'owner')
    const timestamp = validTime(at)
    const stoppedAt = stopped ? timestamp : null
    const savedReason = reason === undefined ? null : reason
    return this.write(() => {
      this.db
        .prepare(`
          INSERT INTO outbound_settings(owner, stopped, stopped_at, reason, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(owner) DO UPDATE SET
            stopped = excluded.stopped,
            stopped_at = excluded.stopped_at,
            reason = excluded.reason,
            updated_at = excluded.updated_at
        `)
        .run(normalizedOwner, stopped ? 1 : 0, stoppedAt, savedReason, timestamp)
      if (stopped) {
        // A later resume must not rearm an old session timer on any client.
        for (const intent of this.listIntents(normalizedOwner, { state: 'draft' })) {
          if (intent.sourceAuto && intent.autonomy && isAutoLevel(intent.autonomy)) {
            this.downgradeToAsk(normalizedOwner, intent.idempotencyKey, 'outbound_paused', timestamp)
          }
        }
      }
      return {
        owner: normalizedOwner,
        stopped,
        stoppedAt,
        reason: savedReason,
        updatedAt: timestamp,
      }
    })
  }

  getAllowRiskAutoSend(owner: string): boolean {
    const cfg = getOutboundRuntimeConfigDb(this.db, owner)
    return cfg.allowRiskAutoSend || getAllowRiskAutoSendDb(this.db, owner)
  }

  setAllowRiskAutoSend(owner: string, allow: boolean, at: number): { owner: string; allowRiskAutoSend: boolean; updatedAt: number } {
    const saved = setAllowRiskAutoSendDb(this.db, work => this.write(work), owner, allow, at)
    // Only update an existing runtime-config row (never synthesize a live default row over observe-only).
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbound_runtime_config'").get()) {
      this.write(() => {
        this.db.prepare('UPDATE outbound_runtime_config SET allow_risk_auto_send = ?, updated_at_ms = ? WHERE owner = ?')
          .run(allow ? 1 : 0, at, saved.owner)
      })
    }
    return saved
  }

  getRuntimeMode(owner: string, defaults?: Parameters<typeof getOutboundRuntimeConfigDb>[2]): OutboundRuntimeConfigRecord {
    return getOutboundRuntimeConfigDb(this.db, owner, defaults)
  }

  setRuntimeMode(owner: string, patch: UpdateOutboundRuntimeConfigInput, at: number, defaults?: Parameters<typeof setOutboundRuntimeConfigDb>[5]): OutboundRuntimeConfigRecord {
    return setOutboundRuntimeConfigDb(this.db, work => this.write(work), owner, patch, at, defaults)
  }

  saveDraftIntent(input: SaveDraftIntentInput, at: number): OutboundIntentRecord {
    const timestamp = validTime(at)
    return this.write(() => this.insertDraftInTx(input, timestamp))
  }

  getIntent(owner: string, key: string): OutboundIntentRecord | null {
    return this.readIntent(requireText(owner, 'owner'), requireText(key, 'idempotencyKey'))
  }

  listIntents(owner: string, filter: IntentFilter = {}): OutboundIntentRecord[] {
    const clauses: string[] = ['owner = ?']
    const params: SQLInputValue[] = [requireText(owner, 'owner')]

    if (filter.state !== undefined) {
      const states: readonly OutboundState[] = typeof filter.state === 'string' ? [filter.state] : filter.state
      if (states.length === 0) return []
      for (const state of states) {
        if (!VALID_STATES.has(state)) {
          throw new OutboundError(400, 'invalid_state', `Unknown outbound state: ${state}`)
        }
      }
      clauses.push(`state IN (${states.map(() => '?').join(', ')})`)
      params.push(...states)
    }
    if (filter.project !== undefined) {
      clauses.push('project = ?')
      params.push(requireText(filter.project, 'project'))
    }
    if (filter.sourceRef !== undefined) {
      clauses.push('source_ref = ?')
      params.push(requireText(filter.sourceRef, 'sourceRef'))
    }
    let limitClause = ''
    if (filter.limit !== undefined) {
      if (!Number.isSafeInteger(filter.limit) || filter.limit < 1) {
        throw new RangeError('limit must be a positive safe integer')
      }
      limitClause = ' LIMIT ?'
      params.push(filter.limit)
    }
    const rows = this.db
      .prepare(`SELECT data FROM personal_outbound_intents WHERE ${clauses.join(' AND ')} ORDER BY ${filter.order === 'desc' ? 'updated_at DESC, idempotency_key DESC' : 'updated_at ASC, idempotency_key ASC'}${limitClause}`)
      .all(...params)
    return rows.map(row => decodeIntent(String(row.data)))
  }

  markApproved(
    owner: string,
    key: string,
    expected: ApprovalBinding,
    at: number,
    acknowledgedRedLines?: boolean,
  ): OutboundIntentRecord {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedKey = requireText(key, 'idempotencyKey')
    const normalizedExpected = normalizeBinding(expected)
    const timestamp = validTime(at)

    const outcome = this.write<
      | { ok: true, intent: OutboundIntentRecord }
      | { ok: false, error: OutboundError }
    >(() => {
      if (this.readStopRow(normalizedOwner).stopped) {
        return { ok: false, error: new OutboundError(423, 'stopped', 'Outbound queue is frozen') }
      }
      const current = this.readIntent(normalizedOwner, normalizedKey)
      if (!current) {
        return { ok: false, error: new OutboundError(404, 'not_found', 'Outbound intent not found') }
      }
      if (current.state !== 'draft' && current.state !== 'approved') {
        return {
          ok: false,
          error: new OutboundError(409, 'invalid_state', `Cannot approve intent in state ${current.state}`),
        }
      }
      if (!bindingsMatch(bindingOf(current), normalizedExpected)) {
        if (current.state === 'approved') {
          const { acknowledgedRedLines: _ack, ...rest } = current
          this.persistUpdate({
            ...rest,
            state: 'draft',
            approvedAt: null,
            revertedReason: 'stale_approval',
            updatedAt: timestamp,
          })
        }
        return {
          ok: false,
          error: new OutboundError(409, 'stale_approval', 'Approval binding does not match current intent snapshot'),
        }
      }
      if (current.state === 'approved') {
        if (acknowledgedRedLines === true && current.acknowledgedRedLines !== true) {
          return {
            ok: true,
            intent: this.persistUpdate({ ...current, acknowledgedRedLines: true, updatedAt: timestamp }),
          }
        }
        return { ok: true, intent: current }
      }
      const { revertedReason: _reason, ...rest } = current
      const approved: OutboundIntentRecord = {
        ...rest,
        state: 'approved',
        approvedAt: timestamp,
        updatedAt: timestamp,
        ...(acknowledgedRedLines !== undefined ? { acknowledgedRedLines } : {}),
      }
      return { ok: true, intent: this.persistUpdate(approved) }
    })

    if (!outcome.ok) throw outcome.error
    return outcome.intent
  }

  /** Only the caller that still owns the reviewed revision can start a write. */
  claimSubmission(
    snapshot: OutboundIntentRecord, expected: ApprovalBinding, op: OutboundOp, at: number,
    permit: () => boolean, acknowledgedRedLines?: boolean,
  ): { claimed: boolean; intent: OutboundIntentRecord } {
    return this.write(() => {
      const { owner, idempotencyKey: key } = snapshot
      const current = this.getIntent(owner, key)
      if (!current) throw new OutboundError(404, 'not_found', 'Outbound intent not found')
      if (current.state !== snapshot.state) return { claimed: false, intent: current }
      if (!isDeepStrictEqual(creationSnapshot(current), creationSnapshot(snapshot))) {
        throw new OutboundError(409, 'stale_approval', 'The reviewed draft changed')
      }
      if (current.sourceAuto && current.autonomy === 'auto_undo' && undoStatusOf(this.db, current, at).phase !== 'elapsed') {
        throw new OutboundError(409, 'conflict', 'The undo window has not elapsed')
      }
      if (permit() !== true) throw new OutboundError(409, 'stale_approval', 'Conversation changed during approval')
      this.markApproved(owner, key, expected, at, acknowledgedRedLines)
      const replaces = current.sourceReply?.replaces
      if (replaces) {
        const original = this.readIntent(owner, replaces.id)
        if (!original || original.state !== 'draft' || original.draftRevision !== replaces.version ||
            original.project !== current.project || original.target !== current.target ||
            original.sendChannel !== current.sendChannel || original.grantVersion !== current.grantVersion ||
            (original.autonomy !== 'ask' && original.autonomy !== 'draft') || !isDeepStrictEqual(original.audience, current.audience)) {
          throw new OutboundError(409, 'stale_approval', 'Original draft changed during review')
        }
        this.persistUpdate({
          ...original, state: 'denied', rejectedExplicit: false, resolvedAt: at, updatedAt: at,
          revertedReason: 'superseded_by_reply',
        })
      }
      return { claimed: true, intent: this.markSubmitted(owner, key, at, op) }
    })
  }

  markSubmitted(owner: string, key: string, at: number, op?: OutboundOp): OutboundIntentRecord {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedKey = requireText(key, 'idempotencyKey')
    const timestamp = validTime(at)
    return this.write(() => {
      if (this.readStopRow(normalizedOwner).stopped) {
        throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
      }
      const current = this.readIntent(normalizedOwner, normalizedKey)
      if (!current) {
        throw new OutboundError(404, 'not_found', 'Outbound intent not found')
      }
      if (current.state === 'submitted') return current
      if (current.state !== 'approved') {
        throw new OutboundError(409, 'invalid_state', `Cannot submit intent in state ${current.state}`)
      }
      return this.persistUpdate({
        ...current,
        state: 'submitted',
        ...(op && (current.effectiveText !== undefined || extractOpText(op) !== extractOpText(current.op))
          ? { effectiveText: extractOpText(op) } : {}),
        submittedAt: timestamp,
        updatedAt: timestamp,
      })
    })
  }

  markOutcome(
    owner: string,
    key: string,
    result: WriteResult,
    at: number,
    meta?: { lastError?: string },
  ): OutboundIntentRecord {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedKey = requireText(key, 'idempotencyKey')
    const parsed = writeResultSchema.parse(result)
    const timestamp = validTime(at)
    const cleanError = typeof meta?.lastError === 'string' && meta.lastError.trim() ? meta.lastError.trim() : undefined
    return this.write(() => {
      const current = this.readIntent(normalizedOwner, normalizedKey)
      if (!current) {
        throw new OutboundError(404, 'not_found', 'Outbound intent not found')
      }
      if (sameOutcome(current, parsed) && (cleanError === undefined || current.lastError === cleanError)) return current
      // The source can settle an unknown outcome later. Nothing turns a settled one back.
      const settles = current.state === 'unknown' && (parsed.state === 'confirmed' || parsed.state === 'denied')
      if (current.state !== 'submitted' && !settles) {
        throw new OutboundError(409, 'invalid_state', `Cannot record outcome for intent in state ${current.state}`)
      }
      const { receipt: _r, deeplink: _d, degraded: _g, evidence: _e, lastError: _le, ...rest } = current
      const resolvedAt = parsed.state === 'unknown' ? null : timestamp
      const updated: OutboundIntentRecord = {
        ...rest,
        state: parsed.state,
        resolvedAt,
        updatedAt: timestamp,
        ...(parsed.state === 'confirmed' ? { receipt: parsed.receipt } : {}),
        ...(parsed.evidence ? { evidence: parsed.evidence } : {}),
        ...(parsed.state !== 'confirmed' && parsed.deeplink !== undefined ? { deeplink: parsed.deeplink } : {}),
        ...(parsed.degraded !== undefined ? { degraded: parsed.degraded } : {}),
        ...(parsed.state !== 'confirmed' && cleanError !== undefined ? { lastError: cleanError } : {}),
      }
      const saved = this.persistUpdate(updated)
      if (parsed.state === 'confirmed') this.fireFollowUpTimer(normalizedOwner, saved.sourceReply?.followUp?.timerId, timestamp)
      return saved
    })
  }

  private fireFollowUpTimer(owner: string, timerId: string | undefined, at: number): void {
    if (timerId && this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='timers'").get()) consumeFollowUpTimer(this.db, owner, timerId, at)
  }

  revertToDraft(owner: string, key: string, reason: string, at: number): OutboundIntentRecord {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedKey = requireText(key, 'idempotencyKey')
    const normalizedReason = requireText(reason, 'reason')
    const timestamp = validTime(at)
    return this.write(() => {
      const current = this.readIntent(normalizedOwner, normalizedKey)
      if (!current) {
        throw new OutboundError(404, 'not_found', 'Outbound intent not found')
      }
      if (current.state !== 'approved') {
        throw new OutboundError(409, 'invalid_state', `Cannot revert intent in state ${current.state}`)
      }
      const { acknowledgedRedLines: _ack, ...rest } = current
      return this.persistUpdate({
        ...rest,
        state: 'draft',
        approvedAt: null,
        revertedReason: normalizedReason,
        updatedAt: timestamp,
      })
    })
  }

  resolveUnknown(
    owner: string,
    key: string,
    resolution: 'mark_sent' | 'abandon',
    at: number,
    note?: string,
  ): OutboundIntentRecord {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedKey = requireText(key, 'idempotencyKey')
    const timestamp = validTime(at)
    return this.write(() => {
      const current = this.readIntent(normalizedOwner, normalizedKey)
      if (!current) {
        throw new OutboundError(404, 'not_found', 'Outbound intent not found')
      }
      if (current.state !== 'unknown') {
        throw new OutboundError(409, 'invalid_state', `Cannot resolve intent in state ${current.state}`)
      }
      const nextState: OutboundState = resolution === 'mark_sent' ? 'confirmed' : 'denied'
      const saved = this.persistUpdate({
        ...current, state: nextState, manualResolution: true, resolution,
        resolvedAt: timestamp, updatedAt: timestamp, ...(note !== undefined ? { resolutionNote: note } : {}),
      })
      if (nextState === 'confirmed') this.fireFollowUpTimer(normalizedOwner, saved.sourceReply?.followUp?.timerId, timestamp)
      return saved
    })
  }

  resubmitUnknown(
    owner: string,
    oldKey: string,
    newDraft: SaveDraftIntentInput,
    at: number,
    note?: string,
  ): { previous: OutboundIntentRecord, next: OutboundIntentRecord } {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedOldKey = requireText(oldKey, 'idempotencyKey')
    const timestamp = validTime(at)
    return this.write(() => {
      const current = this.readIntent(normalizedOwner, normalizedOldKey)
      if (!current) {
        throw new OutboundError(404, 'not_found', 'Outbound intent not found')
      }
      if (current.state !== 'unknown') {
        throw new OutboundError(409, 'invalid_state', `Cannot resolve intent in state ${current.state}`)
      }
      if (newDraft.idempotencyKey === normalizedOldKey) {
        throw new OutboundError(409, 'conflict', 'Resend intent must have a new idempotency key')
      }
      const next = this.insertDraftInTx(newDraft, timestamp)
      const previous = this.persistUpdate({
        ...current,
        state: 'denied',
        manualResolution: true,
        resolution: 'resend',
        resubmittedAs: next.idempotencyKey,
        resolvedAt: timestamp,
        updatedAt: timestamp,
        ...(note !== undefined ? { resolutionNote: note } : {}),
      })
      return { previous, next }
    })
  }

  confirmedCountInWindow(owner: string, fromMs: number, toMs: number): number {
    const normalizedOwner = requireText(owner, 'owner')
    const from = validTime(fromMs)
    const to = validTime(toMs)
    if (to < from) {
      throw new RangeError('toMs must be greater than or equal to fromMs')
    }
    const row = this.db
      .prepare(`
        SELECT COUNT(*) AS count
        FROM personal_outbound_intents
        WHERE owner = ? AND state = 'confirmed' AND resolved_at >= ? AND resolved_at < ?
      `)
      .get(normalizedOwner, from, to)
    return Number(row?.count ?? 0)
  }

  markVisible(owner: string, key: string, at: number, continuousMs: number): OutboundIntentRecord {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedKey = requireText(key, 'idempotencyKey')
    const timestamp = validTime(at)
    return this.write(() => {
      const current = this.readIntent(normalizedOwner, normalizedKey)
      if (!current) {
        throw new OutboundError(404, 'not_found', 'Outbound intent not found')
      }
      if (current.sourceAuto) {
        if (current.state !== 'draft' || current.autonomy !== 'auto_undo') return current
        recordVisibilityPulse(this.db, current, timestamp, continuousMs)
      }
      if (current.visibleAt != null) {
        return current
      }
      return this.persistUpdate({
        ...current,
        visibleAt: timestamp,
        updatedAt: timestamp,
      })
    })
  }

  markExpired(owner: string, key: string, at: number): OutboundIntentRecord {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedKey = requireText(key, 'idempotencyKey')
    const timestamp = validTime(at)
    return this.write(() => {
      const current = this.readIntent(normalizedOwner, normalizedKey)
      if (!current) {
        throw new OutboundError(404, 'not_found', 'Outbound intent not found')
      }
      if (current.state !== 'draft' && current.state !== 'approved') {
        return current
      }
      return this.persistUpdate({
        ...current,
        state: 'denied',
        expired: true,
        rejectedExplicit: false,
        resolvedAt: timestamp,
        revertedReason: 'expired_unattended',
        updatedAt: timestamp,
      })
    })
  }

  discardDraft(owner: string, key: string, at: number, reason: string): OutboundIntentRecord {
    return this.write(() => {
      const current = this.getIntent(owner, key)
      if (!current) throw new OutboundError(404, 'not_found', 'Outbound intent not found')
      if (current.state !== 'draft') return current
      return this.persistUpdate({
        ...current, state:'denied', rejectedExplicit:false, revertedReason:reason, resolvedAt:at, updatedAt:at,
      })
    })
  }

  markRejectedExplicit(owner: string, key: string, at: number, reason = 'rejected_explicit'): OutboundIntentRecord {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedKey = requireText(key, 'idempotencyKey')
    const timestamp = validTime(at)
    return this.write(() => {
      const current = this.readIntent(normalizedOwner, normalizedKey)
      if (!current) {
        throw new OutboundError(404, 'not_found', 'Outbound intent not found')
      }
      if (current.state !== 'draft' && current.state !== 'approved') {
        throw new OutboundError(409, 'invalid_state', `Cannot reject intent in state ${current.state}`)
      }
      const saved = this.persistUpdate({
        ...current, state: 'denied', rejectedExplicit: true, expired: false,
        resolvedAt: timestamp, revertedReason: reason, updatedAt: timestamp,
      })
      this.fireFollowUpTimer(normalizedOwner, saved.sourceReply?.followUp?.timerId, timestamp)
      return saved
    })
  }

  editDraftBody(owner: string, key: string, newOp: Op, at: number): OutboundIntentRecord {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedKey = requireText(key, 'idempotencyKey')
    const parsedOp = parseOp(newOp)
    const timestamp = validTime(at)
    return this.write(() => {
      const current = this.readIntent(normalizedOwner, normalizedKey)
      if (!current) {
        throw new OutboundError(404, 'not_found', 'Outbound intent not found')
      }
      if (current.state !== 'draft') {
        throw new OutboundError(409, 'invalid_state', `Cannot edit intent in state ${current.state}`)
      }
      if (current.op.kind === 'action' || parsedOp.kind === 'action') {
        throw new OutboundError(409, 'invalid_state', 'Review a new action instead of editing message text')
      }
      if (isDeepStrictEqual(current.op, parsedOp)) return current
      const originalBody = current.originalBody ?? extractOpText(current.op)
      const knownContact = !current.redLines.some(hit => hit.code === 'first_contact')
      const redLines = evaluateRedLines({
        ...current, op: parsedOp, ownerHasSentToTarget: knownContact, ownerHasPostedInTarget: knownContact,
      })
      for (const hit of current.redLines) {
        if (!redLines.some(next => next.code === hit.code)) redLines.push(hit)
      }
      const { effectiveText: _text, ...draft } = current
      return this.persistUpdate({
        ...draft,
        ...(isSourceIntent(draft) && { draftRevision: draft.draftRevision + 1 }),
        ...(draft.autonomy && isAutoLevel(draft.autonomy) ? { autonomy: 'ask' } : {}),
        redLines,
        op: parsedOp,
        originalBody,
        updatedAt: timestamp,
      })
    })
  }

  downgradeToAsk(owner: string, key: string, reason: string, at: number): OutboundIntentRecord {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedKey = requireText(key, 'idempotencyKey')
    const timestamp = validTime(at)
    return this.write(() => {
      const current = this.readIntent(normalizedOwner, normalizedKey)
      if (!current) {
        throw new OutboundError(404, 'not_found', 'Outbound intent not found')
      }
      if (current.state !== 'draft' || !current.autonomy || !isAutoLevel(current.autonomy)) return current
      const { effectiveText: _text, ...draft } = current
      return this.persistUpdate({
        ...draft,
        autonomy: 'ask',
        revertedReason: reason,
        updatedAt: timestamp,
      })
    })
  }

  freezeRunIntents(owner: string, runId: string, reason: string, at: number): number {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedRunId = requireText(runId, 'runId')
    const timestamp = validTime(at)
    return this.write(() => {
      const sourcePattern = `harness:${normalizedRunId}:%`
      const rows = this.hasV3Schema()
        ? this.db.prepare(`
            SELECT idempotency_key, data
            FROM personal_outbound_intents
            WHERE owner = ?
              AND (run_id = ? OR source_ref LIKE ?)
              AND state IN ('draft', 'approved')
          `).all(normalizedOwner, normalizedRunId, sourcePattern)
        : this.db.prepare(`
            SELECT idempotency_key, data
            FROM personal_outbound_intents
            WHERE owner = ?
              AND source_ref LIKE ?
              AND state IN ('draft', 'approved')
          `).all(normalizedOwner, sourcePattern)
      let count = 0
      for (const r of rows) {
        const record = decodeIntent(String(r.data))
        this.persistUpdate({
          ...record,
          state: 'denied',
          resolvedAt: record.resolvedAt ?? timestamp,
          revertedReason: reason,
          updatedAt: timestamp,
        })
        count += 1
      }
      return count
    })
  }

  /**
   * Forgets what these messages left in the outbound history. An answer nobody received goes with the message it
   * answered. A claimed one stays as the record of what the owner's account said, without the incoming words.
   */
  eraseBySourceRefs(owner: string, sourceRefs: readonly string[]): number {
    if (!sourceRefs.length) return 0
    return this.write(() => {
      const refs = JSON.stringify(sourceRefs)
      const rows = this.db.prepare(`WITH refs(ref) AS (SELECT value FROM json_each(?))
        SELECT data FROM personal_outbound_intents WHERE owner = ? AND (
          EXISTS(SELECT 1 FROM json_tree(data) n WHERE n.value IN (SELECT ref FROM refs))
          OR (json_valid(source_ref) AND EXISTS(SELECT 1 FROM json_tree(source_ref) n WHERE n.value IN (SELECT ref FROM refs))))`)
        .all(refs, requireText(owner, 'owner'))
      const audits = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='outbound_review_audits'").get()
      for (const row of rows) {
        const { reviewEvidence: _evidence, scopedFacts: _facts, ...record } = decodeIntent(String(row.data))
        if (record.submittedAt === null) {
          this.db.prepare('DELETE FROM personal_outbound_intents WHERE owner = ? AND idempotency_key = ?').run(owner, record.idempotencyKey)
        } else this.persistUpdate(record)
        // The reviewer quotes the conversation it judged.
        if (audits) this.db.prepare('DELETE FROM outbound_review_audits WHERE owner = ? AND intent_key = ?').run(owner, record.idempotencyKey)
      }
      return rows.length
    })
  }

  listUnattendedExpiredCandidates(owner: string, cutoffMs: number): OutboundIntentRecord[] {
    const normalizedOwner = requireText(owner, 'owner')
    const cutoff = validTime(cutoffMs)
    const rows = this.hasV3Schema()
      ? this.db.prepare(`
          SELECT data FROM personal_outbound_intents
          WHERE owner = ? AND state IN ('draft', 'approved') AND expired = 0
          ORDER BY updated_at ASC
        `).all(normalizedOwner)
      : this.db.prepare(`
          SELECT data FROM personal_outbound_intents
          WHERE owner = ? AND state IN ('draft', 'approved')
          ORDER BY updated_at ASC
        `).all(normalizedOwner)
    const out: OutboundIntentRecord[] = []
    for (const row of rows) {
      const rec = decodeIntent(String(row.data))
      if (rec.createdAt <= cutoff && !rec.expired && expiresUnattended(rec)) {
        out.push(rec)
      }
    }
    return out
  }
}
