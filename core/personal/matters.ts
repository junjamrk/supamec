import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  InboxTimerKind,
  MatterBoundTimer,
  MatterEvidence,
  MatterLedgerPort,
  MatterReadinessView,
  MatterRecord,
  MatterRelationEdge,
  MatterRelationKind,
  MatterRescheduleMarker,
  MatterResolutionReason,
  MatterSourceTransitionInput,
  MatterStatus,
} from '../contracts/plan-to-nine.ts'
import type { Ref } from '../domain.ts'
import { ensureUnifiedMattersReviewerSchema } from '../storage/migrations/099-unified-matters-reviewer.ts'
import {
  assignMatterClueFrame,
  detachMatterFromClueFrame,
  mergeMatterClueFrames,
} from './matters-frames.ts'
import {
  extractMatterFacets,
  hasTable,
  isTerminalMatterStatus,
  MatterCycleError,
  parseJsonArray,
  syncMatterFtsRow,
  uniqueStrings,
  type MatterCandidateMatch,
  type MatterScheduleShift,
  type MatterSimilarityPort,
  type UpsertMatterInput,
} from './matters-types.ts'
import {
  acknowledgeMatterSchedule,
  confirmMatterReschedule,
  detectMatterScheduleShifts,
  evaluateMatterReadiness,
  listMatterRelations,
  removeMatterRelation,
  upsertMatterRelation,
} from './matters-relations.ts'
import { nominateCrossAppMatterCandidates } from './matters-recall.ts'

export {
  extractMatterFacets,
  MatterCycleError,
  type MatterCandidateMatch,
  type MatterScheduleShift,
  type MatterSimilarityPort,
  type UpsertMatterInput,
}

/**
 * Authoritative Unified Matter Ledger (`C1` + `E7`):
 * - Single source of truth unifying `open_loops`, `chat_signals`, and `responsibility_loops`
 * - Every timer, deadline alert, check-in, and proactive follow-up hangs off `matter_id`
 * - Atomic closure cascade cancels ALL attached timers, pending outbound drafts, and follow-ups
 *   whenever a matter enters a terminal state (via `resolveMatter`, `applySourceItem`, OR `upsertMatter`)
 * - DAG cycle validation across `wait` & `order` (`matters-relations.ts`)
 * - Cross-app ID-less CJK FTS5 + write-time facet candidate nomination (`matters-recall.ts`)
 */
export class UnifiedMatterLedger implements MatterLedgerPort {
  readonly db: DatabaseSync
  private readonly nowMs: () => number
  readonly similarityPort?: MatterSimilarityPort

  constructor(
    db: DatabaseSync,
    opts: { readonly nowMs?: () => number; readonly similarityPort?: MatterSimilarityPort } = {},
  ) {
    this.db = db
    this.nowMs = opts.nowMs ?? (() => Date.now())
    this.similarityPort = opts.similarityPort
    ensureUnifiedMattersReviewerSchema(this.db)
  }

  withTx<T>(work: () => T): T {
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT unified_matter_tx' : 'BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec(nested ? 'RELEASE unified_matter_tx' : 'COMMIT')
      return result
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO unified_matter_tx; RELEASE unified_matter_tx' : 'ROLLBACK')
      throw error
    }
  }

  private getActiveTimerIds(owner: string, matterId: string): string[] {
    const rows = this.db.prepare(
      "SELECT timer_id FROM matter_timers WHERE owner = ? AND matter_id = ? AND status = 'scheduled' ORDER BY due_at_ms ASC",
    ).all(owner, matterId) as Array<{ timer_id: string }>
    return rows.map(r => String(r.timer_id))
  }

  mapMatter(row: Record<string, unknown>): MatterRecord {
    const matterId = String(row.matter_id)
    const owner = String(row.owner)
    let reschedule: MatterRescheduleMarker | undefined
    if (typeof row.reschedule_json === 'string' && row.reschedule_json) {
      try {
        reschedule = JSON.parse(row.reschedule_json) as MatterRescheduleMarker
      } catch {
        reschedule = undefined
      }
    }
    return {
      matterId,
      owner,
      title: String(row.title),
      summary: String(row.summary ?? ''),
      status: String(row.status) as MatterStatus,
      urgency: (String(row.urgency || 'normal') as 'low' | 'normal' | 'high'),
      category: (String(row.category || 'work') as 'work' | 'life'),
      ...(row.primary_session_id ? { primarySessionId: String(row.primary_session_id) } : {}),
      sessionIds: parseJsonArray<string>(row.session_ids_json),
      sourceIds: parseJsonArray<string>(row.source_ids_json),
      counterpartRefs: parseJsonArray<Ref | string>(row.counterpart_refs_json),
      entityRefs: parseJsonArray<Ref | string>(row.entity_refs_json),
      clueFrameId: row.clue_frame_id == null ? null : String(row.clue_frame_id),
      excludedClueFrameIds: parseJsonArray<string>(row.excluded_clue_frame_ids_json),
      ...(row.linked_harness_task_id ? { linkedHarnessTaskId: String(row.linked_harness_task_id) } : {}),
      dueAtMs: row.due_at_ms == null ? null : Number(row.due_at_ms),
      snoozedUntilMs: row.snoozed_until_ms == null ? null : Number(row.snoozed_until_ms),
      ...(reschedule ? { reschedule } : {}),
      activeTimerIds: this.getActiveTimerIds(owner, matterId),
      evidence: parseJsonArray<MatterEvidence>(row.evidence_json),
      touchedByUntrustedSource: Number(row.touched_by_untrusted_source) === 1,
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
      resolvedAtMs: row.resolved_at_ms == null ? null : Number(row.resolved_at_ms),
      ...(row.resolution_reason ? { resolutionReason: String(row.resolution_reason) as MatterResolutionReason } : {}),
    }
  }

  private mapTimer(row: Record<string, unknown>): MatterBoundTimer {
    return {
      timerId: String(row.timer_id),
      owner: String(row.owner),
      matterId: String(row.matter_id),
      kind: String(row.kind) as InboxTimerKind,
      dueAtMs: Number(row.due_at_ms),
      ...(row.repeat_interval_ms != null ? { repeatIntervalMs: Number(row.repeat_interval_ms) } : {}),
      ...(row.note != null ? { note: String(row.note) } : {}),
      status: String(row.status) as MatterBoundTimer['status'],
      createdAtMs: Number(row.created_at_ms),
    }
  }

  resolveCanonicalMatterId(owner: string, idOrLegacy: string): string {
    const exact = this.db.prepare(
      'SELECT matter_id FROM matters WHERE owner = ? AND matter_id = ? LIMIT 1',
    ).get(owner, idOrLegacy) as { matter_id?: string } | undefined
    if (exact?.matter_id) return String(exact.matter_id)
    // Blocker #8 fix: Detect >1 active `legacy_id` matches and avoid arbitrary LIMIT 1 collapse!
    const byLegacy = this.db.prepare(
      'SELECT matter_id, status FROM matters WHERE owner = ? AND legacy_id = ? ORDER BY updated_at_ms DESC LIMIT 3',
    ).all(owner, idOrLegacy) as Array<{ matter_id: string; status: string }>
    const active = byLegacy.filter(r => !isTerminalMatterStatus(r.status))
    if (active.length > 1) return idOrLegacy
    if (active.length === 1) return String(active[0]!.matter_id)
    return byLegacy.length === 1 ? String(byLegacy[0]!.matter_id) : idOrLegacy
  }

  getMatter(owner: string, matterId: string): MatterRecord | null {
    const exact = this.db.prepare(
      'SELECT * FROM matters WHERE owner = ? AND matter_id = ? LIMIT 1',
    ).get(owner, matterId) as Record<string, unknown> | undefined
    if (exact) return this.mapMatter(exact)
    // Blocker #8 fix: If >1 active matters share a `legacy_id`, return `null` (ambiguous) instead of arbitrary LIMIT 1!
    const byLegacy = this.db.prepare(
      'SELECT * FROM matters WHERE owner = ? AND legacy_id = ? ORDER BY updated_at_ms DESC LIMIT 3',
    ).all(owner, matterId) as Array<Record<string, unknown>>
    const active = byLegacy.filter(r => !isTerminalMatterStatus(String(r.status ?? '')))
    if (active.length > 1) return null
    if (active.length === 1) return this.mapMatter(active[0]!)
    return byLegacy.length === 1 ? this.mapMatter(byLegacy[0]!) : null
  }

  /**
   * Blocker #6 fix: Returns the active matter matching `entityRef` ONLY when the match is UNIQUE
   * (`rows.length === 1`). Returns `null` when ambiguous (`>1` open matters share the entityRef).
   */
  findUniqueActiveByEntityRef(owner: string, entityRef: string): MatterRecord | null {
    const rows = this.db.prepare(`
      SELECT * FROM matters
      WHERE owner = ?
        AND status NOT IN ('resolved', 'cancelled', 'ignored')
        AND (
          matter_id = ?
          OR legacy_id = ?
          OR EXISTS(SELECT 1 FROM json_each(entity_refs_json) WHERE value = ?)
        )
      ORDER BY updated_at_ms DESC
      LIMIT 2
    `).all(owner, entityRef, entityRef, entityRef) as Array<Record<string, unknown>>
    return rows.length === 1 ? this.mapMatter(rows[0]!) : null
  }

  findByEntityRef(owner: string, entityRef: string): MatterRecord | null {
    const row = this.db.prepare(`
      SELECT * FROM matters
      WHERE owner = ?
        AND (
          legacy_id = ?
          OR EXISTS(SELECT 1 FROM json_each(entity_refs_json) WHERE value = ?)
        )
      ORDER BY updated_at_ms DESC
      LIMIT 1
    `).get(owner, entityRef, entityRef) as Record<string, unknown> | undefined
    return row ? this.mapMatter(row) : null
  }

  listMatters(
    owner: string,
    filter: {
      readonly statuses?: readonly MatterStatus[]
      readonly sessionId?: string
      readonly clueFrameId?: string
      readonly includeResolvedSinceMs?: number
    } = {},
  ): readonly MatterRecord[] {
    const clauses: string[] = ['owner = ?']
    const params: Array<string | number> = [owner]

    if (filter.statuses && filter.statuses.length > 0) {
      clauses.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`)
      params.push(...filter.statuses)
    } else if (filter.includeResolvedSinceMs !== undefined) {
      clauses.push("(status NOT IN ('resolved', 'cancelled', 'ignored') OR resolved_at_ms >= ?)")
      params.push(filter.includeResolvedSinceMs)
    }

    if (filter.sessionId) {
      clauses.push(
        "(primary_session_id = ? OR EXISTS(SELECT 1 FROM json_each(session_ids_json) WHERE value = ?))",
      )
      params.push(filter.sessionId, filter.sessionId)
    }
    if (filter.clueFrameId) {
      clauses.push('clue_frame_id = ?')
      params.push(filter.clueFrameId)
    }

    const rows = this.db.prepare(
      `SELECT * FROM matters WHERE ${clauses.join(' AND ')} ORDER BY updated_at_ms DESC, matter_id ASC`,
    ).all(...params) as Array<Record<string, unknown>>
    return rows.map(r => this.mapMatter(r))
  }

  /**
   * Cancels all bound timers, pending outbound drafts, and reading follow-ups attached to a terminal matter.
   * Must be called inside a transaction.
   */
  private cascadeCancelForTerminalMatter(
    owner: string,
    matterId: string,
    now: number,
    aliases: readonly (string | null | undefined)[] = [],
  ): {
    readonly cancelledTimerIds: string[]
    readonly cancelledDraftKeys: string[]
    readonly unblockedMatterIds: string[]
  } {
    const timerRows = this.db.prepare(
      "SELECT timer_id FROM matter_timers WHERE owner = ? AND matter_id = ? AND status = 'scheduled'",
    ).all(owner, matterId) as Array<{ timer_id: string }>
    const cancelledTimerIds = timerRows.map(r => String(r.timer_id))
    if (cancelledTimerIds.length > 0) {
      this.db.prepare(`
        UPDATE matter_timers
        SET status = 'cancelled_with_matter', updated_at_ms = ?
        WHERE owner = ? AND matter_id = ? AND status = 'scheduled'
      `).run(now, owner, matterId)
    }

    const cancelledDraftKeys: string[] = []
    if (hasTable(this.db, 'personal_outbound_intents')) {
      const matchIds = uniqueStrings([matterId, ...aliases])
      const ph = matchIds.map(() => '?').join(',')
      const draftRows = this.db.prepare(`
        SELECT idempotency_key, data
        FROM personal_outbound_intents
        WHERE owner = ? AND state = 'draft'
          AND (
            json_extract(data, '$.matterId') IN (${ph})
            OR json_extract(data, '$.sourceReply.task.item') IN (${ph})
            OR json_extract(data, '$.sourceReply.followUp.item') IN (${ph})
            OR json_extract(data, '$.sourceReply.followUp.matterId') IN (${ph})
          )
      `).all(owner, ...matchIds, ...matchIds, ...matchIds, ...matchIds) as Array<{
        idempotency_key: string
        data: string
      }>

      for (const row of draftRows) {
        let parsed: Record<string, unknown>
        try {
          parsed = JSON.parse(String(row.data)) as Record<string, unknown>
        } catch {
          continue
        }
        const updatedIntent = {
          ...parsed,
          state: 'denied',
          revertedReason: 'matter_resolved',
          updatedAt: now,
          resolvedAt: now,
        }
        this.db.prepare(`
          UPDATE personal_outbound_intents
          SET state = 'denied', updated_at = ?, data = ?
          WHERE owner = ? AND idempotency_key = ? AND state = 'draft'
        `).run(now, JSON.stringify(updatedIntent), owner, String(row.idempotency_key))
        cancelledDraftKeys.push(String(row.idempotency_key))
      }
    }

    if (hasTable(this.db, 'reading_items') && cancelledDraftKeys.length > 0) {
      const clearDraft = this.db.prepare(
        'UPDATE reading_items SET draft = NULL WHERE owner = ? AND draft = ?',
      )
      for (const key of cancelledDraftKeys) clearDraft.run(owner, key)
    }

    const dependents = this.db.prepare(`
      SELECT to_matter_id FROM matter_relations
      WHERE owner = ? AND from_matter_id = ? AND kind = 'wait' AND origin <> 'removed'
    `).all(owner, matterId) as Array<{ to_matter_id: string }>
    const unblockedMatterIds: string[] = []
    for (const dep of dependents) {
      const depId = String(dep.to_matter_id)
      const readiness = this.evaluateReadiness(owner, depId)
      if (readiness.canStart) unblockedMatterIds.push(depId)
    }

    return { cancelledTimerIds, cancelledDraftKeys, unblockedMatterIds }
  }

  upsertMatter(input: UpsertMatterInput): MatterRecord {
    const now = input.nowMs ?? this.nowMs()
    return this.withTx(() => {
      const existing = input.matterId
        ? this.getMatter(input.owner, input.matterId)
        : input.legacyId
          ? this.getMatter(input.owner, input.legacyId)
          : null

      const matterId = existing?.matterId ?? input.matterId ?? `mat_${randomUUID().replace(/-/g, '').slice(0, 16)}`
      // Blocker #7 fix: Reject cross-owner matter_id collisions atomically before mutation!
      const foreignOwner = this.db.prepare(
        'SELECT owner FROM matters WHERE matter_id = ? AND owner <> ? LIMIT 1',
      ).get(matterId, input.owner) as { owner?: string } | undefined
      if (foreignOwner) {
        throw new Error(`Cross-owner matter_id collision: ${matterId}`)
      }
      const title = (input.title || existing?.title || 'Untitled matter').trim().slice(0, 240)
      const summary = input.summary !== undefined ? input.summary : (existing?.summary ?? '')
      const status: MatterStatus = input.status ?? existing?.status ?? 'pending_owner'
      const urgency = input.urgency ?? existing?.urgency ?? 'normal'
      const category = input.category ?? existing?.category ?? 'work'
      const primarySessionId = input.primarySessionId ?? existing?.primarySessionId ?? null
      const sessionIds = uniqueStrings([
        ...(existing?.sessionIds ?? []),
        ...(input.sessionIds ?? []),
        primarySessionId,
      ])
      const sourceIds = uniqueStrings([...(existing?.sourceIds ?? []), ...(input.sourceIds ?? [])])
      const counterpartRefs = uniqueStrings([
        ...(existing?.counterpartRefs ?? []).map(String),
        ...(input.counterpartRefs ?? []).map(String),
      ])
      const entityRefs = uniqueStrings([
        ...(existing?.entityRefs ?? []).map(String),
        ...(input.entityRefs ?? []).map(String),
      ])

      const excludedClueFrameIds = existing?.excludedClueFrameIds ?? []
      let clueFrameId = input.clueFrameId !== undefined ? input.clueFrameId : (existing?.clueFrameId ?? null)
      if (clueFrameId && excludedClueFrameIds.includes(clueFrameId)) {
        clueFrameId = null
      }

      const prevDueAtMs = existing?.dueAtMs ?? null
      const dueAtMs = input.dueAtMs !== undefined ? input.dueAtMs : prevDueAtMs
      const snoozedUntilMs = input.snoozedUntilMs !== undefined ? input.snoozedUntilMs : (existing?.snoozedUntilMs ?? null)

      let reschedule: MatterRescheduleMarker | undefined = existing?.reschedule
      if (existing && dueAtMs !== null && prevDueAtMs !== dueAtMs) {
        reschedule = {
          detectedAtMs: now,
          previousDueAtMs: prevDueAtMs,
          updatedDueAtMs: dueAtMs,
          evidenceRef: input.evidence?.[0]?.ref ?? entityRefs[0] ?? matterId,
          confirmedByOwner: false,
        }
      }

      const evidence = [...(existing?.evidence ?? []), ...(input.evidence ?? [])].slice(-50)
      const touchedByUntrustedSource = Boolean(
        existing?.touchedByUntrustedSource || input.touchedByUntrustedSource,
      )
      const facets = extractMatterFacets({ title, summary, entityRefs, counterpartRefs })
      const resolvedAtMs = isTerminalMatterStatus(status)
        ? (existing?.resolvedAtMs ?? now)
        : null
      const resolutionReason = isTerminalMatterStatus(status)
        ? (existing?.resolutionReason ?? (status === 'ignored' ? 'owner_dismissed' : 'completed'))
        : null

      this.db.prepare(`
        INSERT INTO matters (
          matter_id, owner, title, summary, status, urgency, category,
          primary_session_id, session_ids_json, source_ids_json, counterpart_refs_json,
          entity_refs_json, facets_json, clue_frame_id, excluded_clue_frame_ids_json,
          linked_harness_task_id, due_at_ms, snoozed_until_ms, reschedule_json,
          evidence_json, touched_by_untrusted_source, legacy_origin, legacy_id,
          created_at_ms, updated_at_ms, resolved_at_ms, resolution_reason
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?
        )
        ON CONFLICT(owner, matter_id) DO UPDATE SET
          title = excluded.title,
          summary = excluded.summary,
          status = excluded.status,
          urgency = excluded.urgency,
          category = excluded.category,
          primary_session_id = excluded.primary_session_id,
          session_ids_json = excluded.session_ids_json,
          source_ids_json = excluded.source_ids_json,
          counterpart_refs_json = excluded.counterpart_refs_json,
          entity_refs_json = excluded.entity_refs_json,
          facets_json = excluded.facets_json,
          clue_frame_id = excluded.clue_frame_id,
          due_at_ms = excluded.due_at_ms,
          snoozed_until_ms = excluded.snoozed_until_ms,
          reschedule_json = excluded.reschedule_json,
          evidence_json = excluded.evidence_json,
          touched_by_untrusted_source = excluded.touched_by_untrusted_source,
          legacy_origin = COALESCE(excluded.legacy_origin, matters.legacy_origin),
          legacy_id = COALESCE(excluded.legacy_id, matters.legacy_id),
          updated_at_ms = excluded.updated_at_ms,
          resolved_at_ms = excluded.resolved_at_ms,
          resolution_reason = excluded.resolution_reason
      `).run(
        matterId, input.owner, title, summary, status, urgency, category,
        primarySessionId, JSON.stringify(sessionIds), JSON.stringify(sourceIds), JSON.stringify(counterpartRefs),
        JSON.stringify(entityRefs), JSON.stringify(facets), clueFrameId, JSON.stringify(excludedClueFrameIds),
        existing?.linkedHarnessTaskId ?? null, dueAtMs, snoozedUntilMs, reschedule ? JSON.stringify(reschedule) : null,
        JSON.stringify(evidence), touchedByUntrustedSource ? 1 : 0, input.legacyOrigin ?? null, input.legacyId ?? null,
        existing?.createdAtMs ?? now, now, resolvedAtMs, resolutionReason,
      )

      syncMatterFtsRow(this.db, { matterId, owner: input.owner, title, summary, facets })

      // Blocker #7 + Major #6 fix: transitioning to a terminal status via `upsertMatter()` atomically
      // cancels ALL bound timers & pending drafts matching `matterId`, stored `legacy_id`, `input.legacyId`, and `entityRefs`!
      if (isTerminalMatterStatus(status)) {
        const storedLegacy = this.db.prepare(
          'SELECT legacy_id FROM matters WHERE owner = ? AND matter_id = ?',
        ).get(input.owner, matterId) as { legacy_id?: string | null } | undefined
        this.cascadeCancelForTerminalMatter(input.owner, matterId, now, [
          storedLegacy?.legacy_id,
          input.legacyId,
          ...entityRefs,
        ])
      }

      return this.getMatter(input.owner, matterId)!
    })
  }

  applySourceItem(input: MatterSourceTransitionInput): {
    readonly matter: MatterRecord
    readonly effect: 'opened' | 'updated' | 'resolved' | 'noop'
    readonly cancelledTimerIds: readonly string[]
  } {
    return this.withTx(() => {
      // Blocker #4 fix: Resolve at most ONE canonical active target from pre-mutation state;
      // if multiple active matters share the item's entity ref, treat as ambiguous and no-op!
      let existing: MatterRecord | null = null
      let ambiguousTarget: MatterRecord | null = null
      if (input.matchedMatterId) {
        existing = this.getMatter(input.owner, input.matchedMatterId)
      } else {
        const keys = uniqueStrings([input.item.ref, `${input.sourceId}:${input.item.id}`])
        const ph = keys.map(() => '?').join(',')
        const activeRows = this.db.prepare(`
          SELECT * FROM matters
          WHERE owner = ?
            AND status NOT IN ('resolved', 'cancelled', 'ignored')
            AND (
              matter_id IN (${ph})
              OR legacy_id IN (${ph})
              OR EXISTS(SELECT 1 FROM json_each(entity_refs_json) WHERE value IN (${ph}))
            )
          ORDER BY updated_at_ms DESC
          LIMIT 2
        `).all(input.owner, ...keys, ...keys, ...keys) as Array<Record<string, unknown>>
        if (activeRows.length > 1) {
          ambiguousTarget = this.mapMatter(activeRows[0]!)
        } else if (activeRows.length === 1) {
          existing = this.mapMatter(activeRows[0]!)
        } else {
          existing = this.findByEntityRef(input.owner, input.item.ref)
            ?? this.findByEntityRef(input.owner, `${input.sourceId}:${input.item.id}`)
        }
      }
      if (ambiguousTarget) {
        return { matter: ambiguousTarget, effect: 'noop', cancelledTimerIds: [] }
      }

      const evidence: MatterEvidence = {
        sourceId: input.sourceId,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ref: input.item.ref,
        ...(input.inboxId ? { inboxId: input.inboxId } : {}),
        ...(input.item.body ? { excerpt: input.item.body.slice(0, 240) } : {}),
        observedAtMs: input.item.occurredAtMs,
      }

      const entityRefs = uniqueStrings([
        input.item.ref,
        `${input.sourceId}:${input.item.id}`,
        ...(input.item.crossRefs ?? []),
      ])

      if (input.item.status === 'resolved') {
        const target = existing ?? this.upsertMatter({
          owner: input.owner,
          title: input.item.title,
          summary: input.item.body,
          status: 'pending_owner',
          urgency: input.urgency,
          category: input.category,
          primarySessionId: input.sessionId ?? input.item.sessionKey,
          sourceIds: [input.sourceId],
          counterpartRefs: input.item.counterpartRef ? [input.item.counterpartRef] : [],
          entityRefs,
          clueFrameId: input.clueFrameId,
          dueAtMs: input.dueAtMs,
          evidence: [evidence],
          touchedByUntrustedSource: !input.trustedSource,
          nowMs: input.nowMs,
        })
        if (target.status === 'resolved') {
          return { matter: target, effect: 'noop', cancelledTimerIds: [] }
        }
        const closed = this.resolveMatter({
          owner: input.owner,
          matterId: target.matterId,
          status: 'resolved',
          reason: 'source_resolved',
          evidence,
          nowMs: input.nowMs,
        })
        return { matter: closed.matter, effect: 'resolved', cancelledTimerIds: closed.cancelledTimerIds }
      }

      if (existing && isTerminalMatterStatus(existing.status) && input.item.status === 'progressed') {
        return { matter: existing, effect: 'noop', cancelledTimerIds: [] }
      }

      const nextStatus: MatterStatus = input.item.status === 'progressed'
        ? (existing && !isTerminalMatterStatus(existing.status) ? existing.status : 'in_progress')
        : 'pending_owner'

      const updated = this.upsertMatter({
        ...(existing ? { matterId: existing.matterId } : {}),
        owner: input.owner,
        title: input.item.title || existing?.title || 'Untitled matter',
        summary: input.item.body ?? existing?.summary ?? '',
        status: nextStatus,
        urgency: input.urgency ?? existing?.urgency,
        category: input.category ?? existing?.category,
        primarySessionId: input.sessionId ?? input.item.sessionKey ?? existing?.primarySessionId,
        sourceIds: [input.sourceId],
        counterpartRefs: input.item.counterpartRef ? [input.item.counterpartRef] : [],
        entityRefs,
        clueFrameId: input.clueFrameId !== undefined ? input.clueFrameId : existing?.clueFrameId,
        dueAtMs: input.dueAtMs !== undefined ? input.dueAtMs : existing?.dueAtMs,
        evidence: [evidence],
        touchedByUntrustedSource: !input.trustedSource,
        nowMs: input.nowMs,
      })
      return {
        matter: updated,
        effect: existing ? 'updated' : 'opened',
        cancelledTimerIds: [],
      }
    })
  }

  bindTimer(input: Omit<MatterBoundTimer, 'status'>): MatterBoundTimer {
    const now = input.createdAtMs || this.nowMs()
    return this.withTx(() => {
      const matter = this.getMatter(input.owner, input.matterId)
      if (!matter) throw new Error(`Cannot bind timer to unknown matter: ${input.matterId}`)
      // Blocker #7 & #10 fix: Reject cross-owner collisions AND same-owner `(matter_id, kind)` mismatches!
      const foreignTimer = this.db.prepare(
        'SELECT owner FROM matter_timers WHERE timer_id = ? AND owner <> ? LIMIT 1',
      ).get(input.timerId, input.owner) as { owner?: string } | undefined
      if (foreignTimer) {
        throw new Error(`Cross-owner timer_id collision: ${input.timerId}`)
      }
      const existingSameOwner = this.db.prepare(
        'SELECT matter_id, kind FROM matter_timers WHERE owner = ? AND timer_id = ? LIMIT 1',
      ).get(input.owner, input.timerId) as { matter_id?: string; kind?: string } | undefined
      if (existingSameOwner && (String(existingSameOwner.matter_id) !== matter.matterId || String(existingSameOwner.kind) !== input.kind)) {
        throw new Error(`Timer ${input.timerId} already bound to different matter/kind`)
      }
      const status: MatterBoundTimer['status'] = isTerminalMatterStatus(matter.status)
        ? 'cancelled_with_matter'
        : 'scheduled'
      this.db.prepare(`
        INSERT INTO matter_timers (
          timer_id, owner, matter_id, kind, due_at_ms, repeat_interval_ms, note,
          status, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner, timer_id) DO UPDATE SET
          due_at_ms = excluded.due_at_ms,
          repeat_interval_ms = excluded.repeat_interval_ms,
          note = excluded.note,
          status = CASE
            WHEN matter_timers.status = 'cancelled_with_matter' THEN 'cancelled_with_matter'
            ELSE excluded.status
          END,
          updated_at_ms = excluded.updated_at_ms
      `).run(
        input.timerId, input.owner, matter.matterId, input.kind, input.dueAtMs,
        input.repeatIntervalMs ?? null, input.note ?? null, status, now, now,
      )
      const row = this.db.prepare('SELECT * FROM matter_timers WHERE owner = ? AND timer_id = ?')
        .get(input.owner, input.timerId) as Record<string, unknown>
      return this.mapTimer(row)
    })
  }

  listBoundTimers(owner: string, matterId: string): readonly MatterBoundTimer[] {
    const canonical = this.resolveCanonicalMatterId(owner, matterId)
    const rows = this.db.prepare(
      'SELECT * FROM matter_timers WHERE owner = ? AND matter_id = ? ORDER BY due_at_ms ASC, timer_id ASC',
    ).all(owner, canonical) as Array<Record<string, unknown>>
    return rows.map(r => this.mapTimer(r))
  }

  listDueTimers(owner: string, nowMs: number = this.nowMs()): readonly MatterBoundTimer[] {
    const rows = this.db.prepare(`
      SELECT t.* FROM matter_timers t
      JOIN matters m ON m.matter_id = t.matter_id AND m.owner = t.owner
      WHERE t.owner = ?
        AND t.status = 'scheduled'
        AND t.due_at_ms <= ?
        AND m.status NOT IN ('resolved', 'cancelled', 'ignored')
      ORDER BY t.due_at_ms ASC, t.timer_id ASC
    `).all(owner, nowMs) as Array<Record<string, unknown>>
    return rows.map(r => this.mapTimer(r))
  }

  resolveMatter(input: {
    readonly owner: string
    readonly matterId: string
    readonly status?: 'resolved' | 'cancelled' | 'ignored'
    readonly reason: MatterResolutionReason
    readonly evidence?: MatterEvidence
    readonly nowMs: number
  }): {
    readonly matter: MatterRecord
    readonly cancelledTimerIds: readonly string[]
    readonly cancelledDraftKeys: readonly string[]
    readonly unblockedMatterIds: readonly string[]
  } {
    const status = input.status ?? 'resolved'
    const now = input.nowMs
    return this.withTx(() => {
      const existing = this.getMatter(input.owner, input.matterId)
      if (!existing) throw new Error(`Unknown matter: ${input.matterId}`)

      const nextEvidence = [...existing.evidence]
      if (input.evidence) nextEvidence.push(input.evidence)

      this.db.prepare(`
        UPDATE matters
        SET status = ?,
            resolved_at_ms = COALESCE(resolved_at_ms, ?),
            resolution_reason = ?,
            evidence_json = ?,
            updated_at_ms = ?
        WHERE owner = ? AND matter_id = ?
      `).run(status, now, input.reason, JSON.stringify(nextEvidence.slice(-50)), now, input.owner, existing.matterId)

      const legacyRow = this.db.prepare(
        'SELECT legacy_id FROM matters WHERE owner = ? AND matter_id = ?',
      ).get(input.owner, existing.matterId) as { legacy_id?: string | null } | undefined
      const cascaded = this.cascadeCancelForTerminalMatter(
        input.owner,
        existing.matterId,
        now,
        [legacyRow?.legacy_id, input.matterId, ...existing.entityRefs.map(String)],
      )

      return {
        matter: this.getMatter(input.owner, existing.matterId)!,
        ...cascaded,
      }
    })
  }

  upsertRelation(owner: string, edge: MatterRelationEdge, opts?: { readonly syncTaskLines?: boolean }): void {
    upsertMatterRelation(this, owner, edge, opts)
  }

  removeRelation(input: Parameters<typeof removeMatterRelation>[1]): void { removeMatterRelation(this, input) }
  listRelations(owner: string, filter?: { readonly clueFrameId?: string; readonly matterId?: string }): readonly MatterRelationEdge[] { return listMatterRelations(this, owner, filter) }
  evaluateReadiness(
    owner: string,
    matterId: string,
    opts?: { readonly isMatterVisible?: (matter: MatterRecord) => boolean },
  ): MatterReadinessView {
    return evaluateMatterReadiness(this, owner, matterId, opts)
  }
  detectScheduleShifts(owner: string): readonly MatterScheduleShift[] { return detectMatterScheduleShifts(this, owner) }
  acknowledgeSchedule(input: Parameters<typeof acknowledgeMatterSchedule>[1]): void { acknowledgeMatterSchedule(this, input) }
  confirmReschedule(owner: string, matterId: string, nowMs: number): MatterRecord | null { return confirmMatterReschedule(this, owner, matterId, nowMs) }
  assignClueFrame(input: Parameters<typeof assignMatterClueFrame>[1]): MatterRecord { return assignMatterClueFrame(this, input) }
  detachFromClueFrame(input: Parameters<typeof detachMatterFromClueFrame>[1]): MatterRecord { return detachMatterFromClueFrame(this, input) }
  mergeClueFrames(input: Parameters<typeof mergeMatterClueFrames>[1]) { return mergeMatterClueFrames(this, input) }

  linkHarnessTask(input: {
    readonly owner: string
    readonly matterId: string
    readonly harnessTaskId: string
    readonly nowMs: number
  }): MatterRecord {
    return this.withTx(() => {
      const existing = this.getMatter(input.owner, input.matterId)
      if (!existing) throw new Error(`Unknown matter: ${input.matterId}`)
      this.db.prepare(
        'UPDATE matters SET linked_harness_task_id = ?, updated_at_ms = ? WHERE owner = ? AND matter_id = ?',
      ).run(input.harnessTaskId, input.nowMs, input.owner, existing.matterId)
      return this.getMatter(input.owner, existing.matterId)!
    })
  }

  nominateCrossAppCandidates(
    owner: string,
    input: {
      readonly text: string
      readonly excludeMatterIds?: readonly string[]
      readonly excludeSessionId?: string
      readonly limit?: number
    },
  ): readonly MatterCandidateMatch[] {
    return nominateCrossAppMatterCandidates(this, owner, input)
  }

  static timerIdFor(matterId: string, kind: InboxTimerKind, suffix = 'default'): string {
    return `mt_${createHash('sha256').update(`${matterId}|${kind}|${suffix}`).digest('hex').slice(0, 20)}`
  }
}
