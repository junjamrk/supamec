import type { DatabaseSync } from 'node:sqlite'
import type {
  MatterReadinessView,
  MatterRecord,
  MatterRelationEdge,
  MatterRelationKind,
} from '../contracts/plan-to-nine.ts'
import { TaskLines, type SavedLine } from '../storage/task-lines.ts'
import { MatterCycleError } from './matters-types.ts'

/** The ledger's relation methods. The lines themselves are kept only in `TaskLines`. */
export interface RelationHost {
  readonly db: DatabaseSync
  withTx<T>(work: () => T): T
  getMatter(owner: string, matterId: string): MatterRecord | null
  resolveCanonicalMatterId(owner: string, idOrLegacy: string): string
}

type Live = SavedLine & { origin: MatterRelationEdge['origin'] }

export function upsertMatterRelation(host: RelationHost, owner: string, edge: MatterRelationEdge): void {
  // An inferred line belongs to the message it was read from. `saveRelation` writes those, with the quote.
  if (edge.origin !== 'owner') throw new Error('Only the owner draws a line without a source message')
  const from = host.resolveCanonicalMatterId(owner, edge.fromMatterId)
  const to = host.resolveCanonicalMatterId(owner, edge.toMatterId)
  const due = host.getMatter(owner, from)?.dueAtMs
  const drawn = host.withTx(() => new TaskLines(host.db, owner)
    .draw({ from, to, kind: edge.kind }, edge.updatedAtMs, due == null ? undefined : new Date(due).toISOString()))
  if (!drawn) throw new MatterCycleError(from, to, edge.kind)
}

export function removeMatterRelation(host: RelationHost, input: {
  readonly owner: string
  readonly fromMatterId: string
  readonly toMatterId: string
  readonly kind: MatterRelationKind
  readonly nowMs: number
}): void {
  new TaskLines(host.db, input.owner).erase({
    from: host.resolveCanonicalMatterId(input.owner, input.fromMatterId),
    to: host.resolveCanonicalMatterId(input.owner, input.toMatterId),
    kind: input.kind,
  }, input.nowMs)
}

export function listMatterRelations(
  host: RelationHost,
  owner: string,
  filter: { readonly clueFrameId?: string; readonly matterId?: string } = {},
): readonly MatterRelationEdge[] {
  const id = filter.matterId && host.resolveCanonicalMatterId(owner, filter.matterId)
  const framed = filter.clueFrameId && new Set(host.db.prepare('SELECT matter_id FROM matters WHERE owner=? AND clue_frame_id=?')
    .all(owner, filter.clueFrameId).map(row => String(row.matter_id)))
  return new TaskLines(host.db, owner).list()
    .filter((line): line is Live => line.origin !== 'removed')
    .filter(line => (!id || line.from === id || line.to === id) && (!framed || framed.has(line.from) || framed.has(line.to)))
    .map(line => ({
      fromMatterId: line.from, toMatterId: line.to, kind: line.kind, origin: line.origin,
      ...(line.quote ? { reasonQuote: line.quote } : {}),
      enforcedOnOutbound: line.kind !== 'order', updatedAtMs: line.changedAt,
    }))
}

/** Only a finished matter lets others go on. One the owner ignored says nothing about what waited on it. */
function finished(matter: MatterRecord | null) {
  return matter?.status === 'resolved' || matter?.status === 'cancelled'
}

export function evaluateMatterReadiness(
  host: RelationHost,
  owner: string,
  matterId: string,
  opts: { readonly isMatterVisible?: (matter: MatterRecord) => boolean } = {},
): MatterReadinessView {
  const canonicalId = host.resolveCanonicalMatterId(owner, matterId)
  const waitingOnMatterIds: string[] = []
  const predecessorOrderMatterIds: string[] = []
  const conflictMatterIds: string[] = []
  const blockingReasons: string[] = []
  const canRevealTitle = (m: MatterRecord | null): m is MatterRecord =>
    Boolean(m && (!opts.isMatterVisible || opts.isMatterVisible(m)))

  for (const rel of listMatterRelations(host, owner, { matterId: canonicalId })) {
    if (rel.kind === 'wait' && rel.toMatterId === canonicalId) {
      const pred = host.getMatter(owner, rel.fromMatterId)
      if (finished(pred)) continue
      waitingOnMatterIds.push(rel.fromMatterId)
      blockingReasons.push(canRevealTitle(pred) ? `因「${pred.title}」未完成而暂缓` : '因存在未核实的前置任务而暂缓')
    } else if (rel.kind === 'order' && rel.toMatterId === canonicalId) {
      predecessorOrderMatterIds.push(rel.fromMatterId)
    } else if (rel.kind === 'conflict') {
      const otherId = rel.fromMatterId === canonicalId ? rel.toMatterId : rel.fromMatterId
      const other = host.getMatter(owner, otherId)
      if (finished(other)) continue
      conflictMatterIds.push(otherId)
      blockingReasons.push(canRevealTitle(other) ? `因与「${other.title}」冲突而暂缓` : '因存在未核实的冲突任务而暂缓')
    }
  }

  const canStart = waitingOnMatterIds.length === 0 && conflictMatterIds.length === 0
  return {
    matterId: canonicalId,
    canStart,
    waitingOnMatterIds,
    predecessorOrderMatterIds,
    conflictMatterIds,
    ...(!canStart ? { pausedBecause: blockingReasons.join('；') } : {}),
  }
}
