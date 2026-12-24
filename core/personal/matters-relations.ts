import type { DatabaseSync } from 'node:sqlite'
import type {
  MatterReadinessView,
  MatterRecord,
  MatterRelationEdge,
  MatterRelationKind,
} from '../contracts/plan-to-nine.ts'
import {
  hasTable,
  isTerminalMatterStatus,
  MatterCycleError,
  normalizeRelation,
  type MatterScheduleShift,
} from './matters-types.ts'

export interface RelationHost {
  readonly db: DatabaseSync
  withTx<T>(work: () => T): T
  getMatter(owner: string, matterId: string): MatterRecord | null
  resolveCanonicalMatterId(owner: string, idOrLegacy: string): string
}

/**
 * Checks whether adding a directed edge `fromMatterId -> toMatterId` would introduce a cycle
 * across ANY directed prerequisite/ordering edges (`wait` AND `order`, including mixed cycles).
 */
export function hasDirectedRelationCycle(
  db: DatabaseSync,
  owner: string,
  fromMatterId: string,
  toMatterId: string,
): boolean {
  if (fromMatterId === toMatterId) return true
  const hit = db.prepare(`
    WITH RECURSIVE reach(node) AS (
      VALUES(?)
      UNION
      SELECT r.to_matter_id FROM matter_relations r
      JOIN reach ON r.from_matter_id = reach.node
      WHERE r.owner = ? AND r.kind IN ('wait', 'order') AND r.origin <> 'removed'
    )
    SELECT 1 FROM reach WHERE node = ? LIMIT 1
  `).get(toMatterId, owner, fromMatterId)
  return Boolean(hit)
}

function mirrorToTaskLines(
  db: DatabaseSync,
  owner: string,
  edge: MatterRelationEdge,
  predecessorDueAtMs: number | null,
): void {
  if (!hasTable(db, 'task_lines')) return
  // `task_lines` enforces FK `event REFERENCES events(id)` & `CHECK((origin IN ('agent','reply')) = (event IS NOT NULL))`.
  // Agent/reply chat relations are already written to `task_lines` with their verified `events(id)` by `task-relations.ts`.
  if (edge.origin !== 'owner') return
  const scheduledAt = edge.kind === 'order' && predecessorDueAtMs != null
    ? new Date(predecessorDueAtMs).toISOString()
    : null
  db.prepare(`
    INSERT INTO task_lines (owner, predecessor, successor, kind, origin, event, scheduled_at, changed_at)
    VALUES (?, ?, ?, ?, 'owner', NULL, ?, ?)
    ON CONFLICT(owner, predecessor, successor, kind) DO UPDATE SET
      origin = 'owner',
      event = NULL,
      scheduled_at = excluded.scheduled_at,
      changed_at = excluded.changed_at
  `).run(owner, edge.fromMatterId, edge.toMatterId, edge.kind, scheduledAt, edge.updatedAtMs)
}

export function upsertMatterRelation(
  host: RelationHost,
  owner: string,
  edge: MatterRelationEdge,
  opts: { readonly syncTaskLines?: boolean } = {},
): void {
  const canonicalEdge = normalizeRelation({
    ...edge,
    fromMatterId: host.resolveCanonicalMatterId(owner, edge.fromMatterId),
    toMatterId: host.resolveCanonicalMatterId(owner, edge.toMatterId),
  })
  if (canonicalEdge.fromMatterId === canonicalEdge.toMatterId) {
    throw new MatterCycleError(canonicalEdge.fromMatterId, canonicalEdge.toMatterId, canonicalEdge.kind)
  }
  host.withTx(() => {
    // Reject direct and transitive cycles across `wait`, `order`, AND mixed `wait`/`order` paths!
    if (
      (canonicalEdge.kind === 'wait' || canonicalEdge.kind === 'order')
      && hasDirectedRelationCycle(host.db, owner, canonicalEdge.fromMatterId, canonicalEdge.toMatterId)
    ) {
      throw new MatterCycleError(canonicalEdge.fromMatterId, canonicalEdge.toMatterId, canonicalEdge.kind)
    }
    const predecessor = host.getMatter(owner, canonicalEdge.fromMatterId)
    const baselineDueAtMs = canonicalEdge.kind === 'order' ? (predecessor?.dueAtMs ?? null) : null
    const hadBaselineDate = baselineDueAtMs !== null ? 1 : 0

    // C8 invariant: NEVER overwrite an unacknowledged baseline (including undated `had_baseline_date=0`)
    // when an agent/reply re-infers the same `order` edge. Only explicit owner edits/confirmations update baseline.
    host.db.prepare(`
      INSERT INTO matter_relations (
        owner, from_matter_id, to_matter_id, kind, origin, reason_quote,
        enforced_on_outbound, baseline_due_at_ms, had_baseline_date, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner, from_matter_id, to_matter_id, kind) DO UPDATE SET
        origin = excluded.origin,
        reason_quote = excluded.reason_quote,
        enforced_on_outbound = excluded.enforced_on_outbound,
        baseline_due_at_ms = CASE
          WHEN excluded.origin = 'owner' THEN excluded.baseline_due_at_ms
          ELSE matter_relations.baseline_due_at_ms
        END,
        had_baseline_date = CASE
          WHEN excluded.origin = 'owner' THEN excluded.had_baseline_date
          ELSE matter_relations.had_baseline_date
        END,
        updated_at_ms = excluded.updated_at_ms
      WHERE excluded.origin = 'owner' OR matter_relations.origin IN ('agent', 'reply')
    `).run(
      owner,
      canonicalEdge.fromMatterId,
      canonicalEdge.toMatterId,
      canonicalEdge.kind,
      canonicalEdge.origin,
      canonicalEdge.reasonQuote ?? null,
      canonicalEdge.enforcedOnOutbound ? 1 : 0,
      baselineDueAtMs,
      hadBaselineDate,
      canonicalEdge.updatedAtMs,
    )

    if (opts.syncTaskLines !== false) {
      mirrorToTaskLines(host.db, owner, canonicalEdge, predecessor?.dueAtMs ?? null)
    }
  })
}

export function removeMatterRelation(
  host: RelationHost,
  input: {
    readonly owner: string
    readonly fromMatterId: string
    readonly toMatterId: string
    readonly kind: MatterRelationKind
    readonly actor: 'owner' | 'agent'
    readonly nowMs: number
    readonly syncTaskLines?: boolean
  },
): void {
  const normalized = normalizeRelation({
    fromMatterId: host.resolveCanonicalMatterId(input.owner, input.fromMatterId),
    toMatterId: host.resolveCanonicalMatterId(input.owner, input.toMatterId),
    kind: input.kind,
    origin: input.actor,
    enforcedOnOutbound: false,
    updatedAtMs: input.nowMs,
  })
  host.withTx(() => {
    if (input.actor === 'owner') {
      host.db.prepare(`
        INSERT INTO matter_relations (
          owner, from_matter_id, to_matter_id, kind, origin, enforced_on_outbound, updated_at_ms
        ) VALUES (?, ?, ?, ?, 'removed', 0, ?)
        ON CONFLICT(owner, from_matter_id, to_matter_id, kind) DO UPDATE SET
          origin = 'removed',
          enforced_on_outbound = 0,
          updated_at_ms = excluded.updated_at_ms
      `).run(input.owner, normalized.fromMatterId, normalized.toMatterId, normalized.kind, input.nowMs)
      if (input.syncTaskLines !== false && hasTable(host.db, 'task_lines')) {
        host.db.prepare(`
          INSERT INTO task_lines (owner, predecessor, successor, kind, origin, event, scheduled_at, changed_at)
          VALUES (?, ?, ?, ?, 'removed', NULL, NULL, ?)
          ON CONFLICT(owner, predecessor, successor, kind) DO UPDATE SET
            origin = 'removed', changed_at = excluded.changed_at
        `).run(input.owner, normalized.fromMatterId, normalized.toMatterId, normalized.kind, input.nowMs)
      }
    } else {
      host.db.prepare(`
        DELETE FROM matter_relations
        WHERE owner = ? AND from_matter_id = ? AND to_matter_id = ? AND kind = ? AND origin IN ('agent', 'reply')
      `).run(input.owner, normalized.fromMatterId, normalized.toMatterId, normalized.kind)
    }
  })
}

export function listMatterRelations(
  host: RelationHost,
  owner: string,
  filter: { readonly clueFrameId?: string; readonly matterId?: string } = {},
): readonly MatterRelationEdge[] {
  let rows: Array<Record<string, unknown>>
  if (filter.matterId) {
    const id = host.resolveCanonicalMatterId(owner, filter.matterId)
    rows = host.db.prepare(`
      SELECT * FROM matter_relations
      WHERE owner = ? AND origin <> 'removed' AND (from_matter_id = ? OR to_matter_id = ?)
      ORDER BY kind, from_matter_id, to_matter_id
    `).all(owner, id, id) as Array<Record<string, unknown>>
  } else if (filter.clueFrameId) {
    rows = host.db.prepare(`
      SELECT r.* FROM matter_relations r
      JOIN matters m1 ON m1.owner = r.owner AND m1.matter_id = r.from_matter_id
      JOIN matters m2 ON m2.owner = r.owner AND m2.matter_id = r.to_matter_id
      WHERE r.owner = ? AND r.origin <> 'removed'
        AND (m1.clue_frame_id = ? OR m2.clue_frame_id = ?)
      ORDER BY r.kind, r.from_matter_id, r.to_matter_id
    `).all(owner, filter.clueFrameId, filter.clueFrameId) as Array<Record<string, unknown>>
  } else {
    rows = host.db.prepare(`
      SELECT * FROM matter_relations
      WHERE owner = ? AND origin <> 'removed'
      ORDER BY kind, from_matter_id, to_matter_id
    `).all(owner) as Array<Record<string, unknown>>
  }

  return rows.map(r => ({
    fromMatterId: String(r.from_matter_id),
    toMatterId: String(r.to_matter_id),
    kind: String(r.kind) as MatterRelationKind,
    origin: String(r.origin) as MatterRelationEdge['origin'],
    ...(r.reason_quote != null ? { reasonQuote: String(r.reason_quote) } : {}),
    enforcedOnOutbound: Number(r.enforced_on_outbound) === 1,
    updatedAtMs: Number(r.updated_at_ms),
  }))
}

export function evaluateMatterReadiness(
  host: RelationHost,
  owner: string,
  matterId: string,
  opts: { readonly isMatterVisible?: (matter: MatterRecord) => boolean } = {},
): MatterReadinessView {
  const canonicalId = host.resolveCanonicalMatterId(owner, matterId)
  const relations = listMatterRelations(host, owner, { matterId: canonicalId })
  const waitingOnMatterIds: string[] = []
  const predecessorOrderMatterIds: string[] = []
  const conflictMatterIds: string[] = []
  const blockingReasons: string[] = []
  const canRevealTitle = (m: MatterRecord | null): m is MatterRecord =>
    Boolean(m && (!opts.isMatterVisible || opts.isMatterVisible(m)))

  for (const rel of relations) {
    if (rel.kind === 'wait' && rel.toMatterId === canonicalId) {
      const pred = host.getMatter(owner, rel.fromMatterId)
      if (!pred || !isTerminalMatterStatus(pred.status)) {
        waitingOnMatterIds.push(rel.fromMatterId)
        blockingReasons.push(canRevealTitle(pred) ? `因「${pred.title}」未完成而暂缓` : '因存在未核实的前置任务而暂缓')
      }
    } else if (rel.kind === 'order' && rel.toMatterId === canonicalId) {
      predecessorOrderMatterIds.push(rel.fromMatterId)
    } else if (rel.kind === 'conflict') {
      const otherId = rel.fromMatterId === canonicalId ? rel.toMatterId : rel.fromMatterId
      const other = host.getMatter(owner, otherId)
      if (!other || !isTerminalMatterStatus(other.status)) {
        conflictMatterIds.push(otherId)
        blockingReasons.push(canRevealTitle(other) ? `因与「${other.title}」冲突而暂缓` : '因存在未核实的冲突任务而暂缓')
      }
    }
  }

  const canStart = waitingOnMatterIds.length === 0 && conflictMatterIds.length === 0
  const pausedBecause = !canStart && blockingReasons.length > 0 ? blockingReasons.join('；') : undefined

  return {
    matterId: canonicalId,
    canStart,
    waitingOnMatterIds,
    predecessorOrderMatterIds,
    conflictMatterIds,
    ...(pausedBecause ? { pausedBecause } : {}),
  }
}

/**
 * C8: Detects downstream `order` schedule shifts — including when a previously undated
 * predecessor (`had_baseline_date = 0`) receives a due date!
 */
export function detectMatterScheduleShifts(
  host: RelationHost,
  owner: string,
): readonly MatterScheduleShift[] {
  const rows = host.db.prepare(`
    SELECT r.from_matter_id, r.to_matter_id, r.baseline_due_at_ms, r.had_baseline_date, r.schedule_acked_at_ms,
           m.due_at_ms AS current_due_at_ms
    FROM matter_relations r
    JOIN matters m ON m.owner = r.owner AND m.matter_id = r.from_matter_id
    WHERE r.owner = ? AND r.kind = 'order' AND r.origin <> 'removed'
      AND m.due_at_ms IS NOT NULL
  `).all(owner) as Array<{
    from_matter_id: string
    to_matter_id: string
    baseline_due_at_ms: number | null
    had_baseline_date: number
    schedule_acked_at_ms: number | null
    current_due_at_ms: number
  }>

  const shifts: MatterScheduleShift[] = []
  for (const row of rows) {
    const currentDue = Number(row.current_due_at_ms)
    const baselineDue = row.baseline_due_at_ms != null ? Number(row.baseline_due_at_ms) : null
    const hadBaseline = Number(row.had_baseline_date) === 1
    if (hadBaseline && baselineDue === currentDue) continue
    shifts.push({
      fromMatterId: String(row.from_matter_id),
      toMatterId: String(row.to_matter_id),
      previousDueAtMs: baselineDue,
      currentDueAtMs: currentDue,
      hadPreviousDate: hadBaseline,
    })
  }
  return shifts
}

/**
 * C8: Owner acknowledges a predecessor schedule shift (updating baseline due date & ack timestamp).
 */
export function acknowledgeMatterSchedule(
  host: RelationHost,
  input: {
    readonly owner: string
    readonly fromMatterId: string
    readonly toMatterId: string
    readonly nowMs: number
  },
): void {
  const fromId = host.resolveCanonicalMatterId(input.owner, input.fromMatterId)
  const toId = host.resolveCanonicalMatterId(input.owner, input.toMatterId)
  const pred = host.getMatter(input.owner, fromId)
  const currentDue = pred?.dueAtMs ?? null
  host.withTx(() => {
    host.db.prepare(`
      UPDATE matter_relations
      SET baseline_due_at_ms = ?,
          had_baseline_date = CASE WHEN ? IS NOT NULL THEN 1 ELSE had_baseline_date END,
          schedule_acked_at_ms = ?,
          updated_at_ms = ?
      WHERE owner = ? AND from_matter_id = ? AND to_matter_id = ? AND kind = 'order' AND origin <> 'removed'
    `).run(currentDue, currentDue, input.nowMs, input.nowMs, input.owner, fromId, toId)

    if (currentDue !== null && hasTable(host.db, 'task_schedule_acks')) {
      const iso = new Date(currentDue).toISOString()
      host.db.prepare(`
        INSERT INTO task_schedule_acks (owner, predecessor, successor, acked_due_at, acked_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(owner, predecessor, successor) DO UPDATE SET
          acked_due_at = excluded.acked_due_at,
          acked_at = excluded.acked_at
      `).run(input.owner, fromId, toId, iso, input.nowMs)
    }
  })
}

export function confirmMatterReschedule(
  host: RelationHost,
  owner: string,
  matterId: string,
  nowMs: number,
): MatterRecord | null {
  const existing = host.getMatter(owner, matterId)
  if (!existing) return null
  const updatedReschedule = existing.reschedule
    ? { ...existing.reschedule, confirmedByOwner: true }
    : null

  host.withTx(() => {
    host.db.prepare(`
      UPDATE matters
      SET reschedule_json = ?, updated_at_ms = ?
      WHERE owner = ? AND matter_id = ?
    `).run(updatedReschedule ? JSON.stringify(updatedReschedule) : null, nowMs, owner, existing.matterId)

    // Confirm all incoming `order` edges targeting this matter AND record per-destination acks
    const incoming = host.db.prepare(`
      SELECT r.from_matter_id, m.due_at_ms
      FROM matter_relations r
      JOIN matters m ON m.owner = r.owner AND m.matter_id = r.from_matter_id
      WHERE r.owner = ? AND r.to_matter_id = ? AND r.kind = 'order' AND r.origin <> 'removed'
    `).all(owner, existing.matterId) as Array<{ from_matter_id: string; due_at_ms: number | null }>
    for (const row of incoming) {
      const due = row.due_at_ms != null ? Number(row.due_at_ms) : null
      host.db.prepare(`
        UPDATE matter_relations
        SET baseline_due_at_ms = ?,
            had_baseline_date = CASE WHEN ? IS NOT NULL THEN 1 ELSE had_baseline_date END,
            schedule_acked_at_ms = ?,
            updated_at_ms = ?
        WHERE owner = ? AND from_matter_id = ? AND to_matter_id = ? AND kind = 'order' AND origin <> 'removed'
      `).run(due, due, nowMs, nowMs, owner, String(row.from_matter_id), existing.matterId)
    }
  })
  return host.getMatter(owner, existing.matterId)
}
