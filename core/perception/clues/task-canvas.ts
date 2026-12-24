import { z } from 'zod'
import { acknowledgeScheduleChange, markChanges, type ScheduleChange } from './task-schedule.ts'
import { pendingCards } from '../../sessions/cards.ts'
import { cancelBlocked, taskCurrent } from '../../reading/task-gate.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { Obligation } from '../../domain.ts'
import type { PersonalLedger } from '../../personal/ledger.ts'
import type { Store } from '../../storage/store.ts'
import {
  canvasAction,
  CanvasConflict,
  fingerprint,
  lineKey,
  TaskLines,
  type CanvasAction,
  type TaskLine,
} from '../../storage/task-lines.ts'
import { taskClosures, type Closure } from './task-closures.ts'
import { meetingFacts } from './task-facts.ts'
import { ClueIndex } from './clue-index.ts'
import { chatEpisodeId } from '../ingest/disentangler.ts'
import { artifactEpisodeId } from '../graph/situation-graph.ts'
import { ensureUnifiedMattersReviewerSchema } from '../../storage/migrations/099-unified-matters-reviewer.ts'
import { MatterCycleError, UnifiedMatterLedger } from '../../personal/matters.ts'
import { getMatterLegacyOrigin, isSourceBackedMatterOrigin } from '../../personal/matters-projection.ts'

export type CardInput = Obligation & {
  project: string
  actionVersion?: string
  counterparty?: { ref: string; name: string }
  progress?: { kind: 'done' | 'progress' | 'rescheduled'; event: string; quote: string }
}

export type DisplayLine = TaskLine & {
  origin: 'agent' | 'owner' | 'reply' | 'overlap' | 'closure'
  event?: string
}

const id64 = z.string().regex(/^[a-f0-9]{64}$/u)
const cardIdSchema = z.string().min(1).max(160)
const frameIdSchema = z.string().min(1).max(160)
const requestBase = { requestId: z.string().uuid(), baseVersion: id64 }

/**
 * Extended canvas actions supporting Plan-to-Nine C7 & C8:
 * - `assign_frame`: drag card into a clue frame (clears exclusion for that frame)
 * - `merge_frames`: merge two clue frames, carrying matters & negative exclusions
 * - `detach` (with optional `frameId`): "not in THIS clue" rather than "never group anywhere"
 * - `acknowledge_schedule`: owner confirms predecessor date shift (`C8`)
 */
export const extendedCanvasAction = z.union([
  canvasAction,
  z.object({ ...requestBase, action: z.enum(['link', 'unlink']), from: cardIdSchema, to: cardIdSchema, kind: z.enum(['wait', 'order', 'conflict']) }).strict(),
  z.object({ ...requestBase, action: z.enum(['detach', 'restore', 'prune']), card: cardIdSchema }).strict(),
  z.object({ ...requestBase, action: z.literal('detach'), card: cardIdSchema, frameId: frameIdSchema }).strict(),
  z.object({ ...requestBase, action: z.literal('assign_frame'), card: cardIdSchema, frameId: frameIdSchema }).strict(),
  z.object({ ...requestBase, action: z.literal('merge_frames'), keepFrameId: frameIdSchema, dropFrameId: frameIdSchema }).strict(),
  z.object({
    ...requestBase,
    action: z.literal('acknowledge_schedule'),
    from: cardIdSchema,
    to: cardIdSchema,
    current: z.string().min(1).max(64).optional(),
  }).strict(),
])

export type ExtendedCanvasAction = z.infer<typeof extendedCanvasAction>

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
}

function loadFrameOverrides(db: DatabaseSync, owner: string) {
  const assignments = new Map<string, string>()
  const exclusions = new Map<string, Set<string>>()
  if (hasTable(db, 'task_frame_assignments')) {
    for (const row of db.prepare('SELECT item_id, frame_id FROM task_frame_assignments WHERE owner=?').all(owner) as Array<{ item_id: string; frame_id: string }>) {
      assignments.set(String(row.item_id), String(row.frame_id))
    }
  }
  if (hasTable(db, 'clue_frame_exclusions')) {
    for (const row of db.prepare('SELECT item_id, frame_id FROM clue_frame_exclusions WHERE owner=?').all(owner) as Array<{ item_id: string; frame_id: string }>) {
      const id = String(row.item_id)
      const set = exclusions.get(id) ?? new Set<string>()
      set.add(String(row.frame_id))
      exclusions.set(id, set)
    }
  }
  return { assignments, exclusions }
}

function membership(db: DatabaseSync, owner: string, items: CardInput[], detached: Set<string>) {
  const index = new ClueIndex(db)
  const byTask = new Map<string, string>()
  const { assignments, exclusions } = loadFrameOverrides(db, owner)

  const byEvent = db.prepare(`SELECT r.member,r.stream,r.event FROM chat_signals c JOIN reading_items r
    ON r.scope=c.scope AND r.version=c.version AND r.event=c.root
    WHERE r.owner=? AND c.item=? AND c.root=c.anchor AND r.rules IS NULL`)
  const episode = db.prepare(`SELECT situation_id FROM situation_episodes WHERE owner=? AND episode_id IN (?,?)
    AND json_extract(event_refs_json,'$[0]')=? AND (source_kind='artifact_event' OR stream_id=?)`)
  const artifact = db.prepare('SELECT situation_id FROM artifacts_index WHERE owner=? AND artifact_key=?')
  const matterFrame = hasTable(db, 'matters')
    ? db.prepare('SELECT clue_frame_id FROM matters WHERE owner=? AND (matter_id=? OR legacy_id=?) AND clue_frame_id IS NOT NULL LIMIT 1')
    : null

  for (const item of items) {
    // 1. Explicit owner drag-card-into-clue assignment always wins (`C7`).
    const assigned = assignments.get(item.id)
    if (assigned) {
      const canonical = index.find(owner, assigned)
      if (!exclusions.get(item.id)?.has(canonical)) {
        byTask.set(item.id, canonical)
        continue
      }
    }

    // Legacy blanket detachment applies only if the item has no per-frame exclusion record.
    if (detached.has(item.id) && !exclusions.has(item.id)) continue

    // 2. Major #14 fix: Read authoritative `matters.clue_frame_id` directly for unified matters!
    const mRow = matterFrame?.get(owner, item.id, item.id) as { clue_frame_id?: string | null } | undefined
    if (mRow?.clue_frame_id) {
      const canonical = index.find(owner, String(mRow.clue_frame_id))
      if (!exclusions.get(item.id)?.has(canonical)) {
        byTask.set(item.id, canonical)
        continue
      }
    }

    let row
    if (item.systemOfRecord === 'chat') {
      const root = byEvent.get(owner, item.id)
      if (!root || !item.evidence.some(e => e.ref === root.event)) continue
      const stream = String(root.stream), eventId = String(root.event)
      row = episode.get(
        owner,
        chatEpisodeId(owner, { accountId: String(root.member), stream, eventId }),
        artifactEpisodeId(owner, eventId),
        eventId,
        stream,
      )
    } else {
      row = artifact.get(owner, item.entityKey)
    }
    if (row?.situation_id) {
      const canonical = index.find(owner, String(row.situation_id))
      // C7: Frame-scoped exclusion means "not in THIS clue", NOT "never group anywhere"!
      if (exclusions.get(item.id)?.has(canonical)) continue
      byTask.set(item.id, canonical)
    }
  }
  return { byTask, exclusions }
}

/** 先让账本验证来源。不得从未授权的线索摘要、未显示的相邻卡片或旧版本拼出标题。 */
export function projectCanvas(
  store: Store,
  owner: string,
  visible: CardInput[],
  verificationIncomplete = false,
  closures: Closure[] = [],
) {
  const db = store.rawDb
  const links = new TaskLines(db, owner)
  const detached = links.detached()
  const items = [...visible].sort((a, b) => a.pendingSince.localeCompare(b.pendingSince) || a.id.localeCompare(b.id))
  const { byTask: group, exclusions } = membership(db, owner, items, detached)
  const boxes = new Map<string, { id: string; title: string; cards: string[] }>()
  const drawing = new Map<string, DisplayLine>()
  const schedule = meetingFacts(db, owner, items, drawing)
  const states = new Map(items.map(item => [item.id, item.state]))
  const titlesById = new Map(items.map(item => [item.id, item.conclusion]))

  const taskSaved = links.list()
  // Major #13 fix: Merge authoritative `matter_relations` (including agent-origin wait/order/conflict)
  // alongside `task_lines` so canvas readiness NEVER disagrees with `UnifiedMatterLedger`!
  const savedByKey = new Map(taskSaved.map(r => [lineKey(r), r]))
  if (hasTable(db, 'matter_relations')) {
    const mRels = db.prepare(`
      SELECT from_matter_id, to_matter_id, kind, origin, baseline_due_at_ms
      FROM matter_relations
      WHERE owner = ? AND origin <> 'removed'
    `).all(owner) as Array<{
      from_matter_id: string
      to_matter_id: string
      kind: 'wait' | 'order' | 'conflict'
      origin: 'agent' | 'owner' | 'reply'
      baseline_due_at_ms: number | null
    }>
    for (const r of mRels) {
      const candidate = {
        from: String(r.from_matter_id),
        to: String(r.to_matter_id),
        kind: r.kind,
        origin: r.origin,
        event: null as string | null,
        scheduledAt: r.baseline_due_at_ms != null ? new Date(Number(r.baseline_due_at_ms)).toISOString() : null,
      }
      const k = lineKey(candidate)
      if (!savedByKey.has(k)) savedByKey.set(k, candidate)
    }
  }
  const saved = [...savedByKey.values()]
  const activeConflictPeers = new Map<string, string[]>()
  const extraWaitingPredecessors = new Map<string, string[]>()
  const unverifiedUnifiedHolds = new Set<string>()
  const hasMattersTable = hasTable(db, 'matters')
  const isMatterClosedInDb = (matterId: string): boolean => {
    if (!hasMattersTable) return false
    const row = db.prepare(
      'SELECT status FROM matters WHERE owner = ? AND (matter_id = ? OR legacy_id = ?) LIMIT 1',
    ).get(owner, matterId, matterId) as { status?: string } | undefined
    // Blocker #11 fix: Align with `taskPermit()` — `'ignored'` predecessors STILL hold until pruned!
    return row?.status === 'resolved' || row?.status === 'cancelled'
  }
  for (const row of saved) {
    if (row.origin === 'removed') continue
    if (row.kind === 'wait') {
      if (states.has(row.from)) {
        if (states.get(row.from) !== 'done') {
          extraWaitingPredecessors.set(row.to, [...(extraWaitingPredecessors.get(row.to) ?? []), row.from])
        }
      } else if (!isMatterClosedInDb(row.from)) {
        // Major #15 (M7): Unified-only `matter_relations` wait on an invisible/unauthorized
        // predecessor surfaces an anonymous hold (`unverifiedWait`) matching `taskPermit()`!
        unverifiedUnifiedHolds.add(row.to)
      }
      continue
    }
    if (row.kind !== 'conflict') continue
    const leftVisible = states.has(row.from)
    const rightVisible = states.has(row.to)
    if (leftVisible && rightVisible) {
      if (states.get(row.from) === 'done' || states.get(row.to) === 'done') continue
      activeConflictPeers.set(row.from, [...(activeConflictPeers.get(row.from) ?? []), row.to])
      activeConflictPeers.set(row.to, [...(activeConflictPeers.get(row.to) ?? []), row.from])
    } else if (leftVisible && !isMatterClosedInDb(row.to)) {
      unverifiedUnifiedHolds.add(row.from)
    } else if (rightVisible && !isMatterClosedInDb(row.from)) {
      unverifiedUnifiedHolds.add(row.to)
    }
  }

  const cards = items.map(item => {
    // 看不见的前件只报一个标记。等待线和冲突线都挡着后件，闸门按同一份前件判断。
    const waitingFor = [...new Set([
      ...links.requires(item.id).filter(id => states.has(id) && states.get(id) !== 'done'),
      ...(extraWaitingPredecessors.get(item.id) ?? []),
    ])]
    const unverifiedWait = links.barriers(item.id).some(id => !states.has(id)) || unverifiedUnifiedHolds.has(item.id)
    const conflictPeers = activeConflictPeers.get(item.id) ?? []
    const readiness: 'waiting' | 'ready' | 'paused' | 'done' =
      item.state === 'done' ? 'done'
        : item.state === 'snoozed' ? 'paused'
          : waitingFor.length || unverifiedWait || conflictPeers.length ? 'waiting'
            : 'ready'

    // C6: Human-readable `"pausedBecause"` hold reasons for visible blocking predecessors / conflicts.
    // Security invariant: never leak raw IDs of invisible/unverified tasks into canvas JSON.
    const pausedBecause: string[] = []
    for (const predId of waitingFor) {
      const predTitle = titlesById.get(predId)
      if (predTitle) pausedBecause.push(`因「${predTitle}」未完成而暂缓`)
    }
    for (const conflictId of conflictPeers) {
      const conflictTitle = titlesById.get(conflictId)
      if (conflictTitle) pausedBecause.push(`因与「${conflictTitle}」冲突而暂缓`)
    }
    if (unverifiedWait) {
      pausedBecause.push('因存在未核实的前置任务而暂缓')
    }

    const frame = group.get(item.id)
    if (frame) {
      const entry = boxes.get(frame) ?? { id: frame, title: item.conclusion, cards: [] }
      entry.cards.push(item.id)
      boxes.set(frame, entry)
    }

    const frameExclusions = exclusions.get(item.id)
    const isDetached = detached.has(item.id) || (frameExclusions !== undefined && frameExclusions.size > 0 && !frame)

    return {
      id: item.id,
      title: item.conclusion,
      state: item.state,
      category: item.category,
      project: item.project,
      source: item.systemOfRecord,
      person: item.counterparty,
      dueAt: item.dueAt,
      pendingSince: item.pendingSince,
      streams: item.streams,
      evidence: item.evidence.map(e => ({ kind: String(e.kind), ref: e.ref })),
      progress: item.progress,
      actionVersion: item.actionVersion,
      readiness,
      waitingFor,
      unverifiedWait,
      ...(pausedBecause.length > 0 ? { pausedBecause } : {}),
      ...(frame ? { frameId: frame } : {}),
      scheduleChanges: [] as ScheduleChange[],
      scheduledAt: schedule.get(item.id),
      detached: isDetached,
    }
  })

  const frames = [...boxes.values()].filter(f => f.cards.length > 1)
  const byId = new Map(cards.map(c => [c.id, c]))
  for (const { edge, merge, current } of closures) {
    const left = byId.get(edge.from), right = byId.get(edge.to)
    if (!current() || !left || !right || !edge.event) continue
    if (!left.evidence.some(e => e.ref === merge)) left.evidence.push({ kind: 'event', ref: merge })
    if (!right.evidence.some(e => e.ref === edge.event)) right.evidence.push({ kind: 'event', ref: edge.event })
    drawing.set(lineKey(edge), edge)
  }
  for (const row of saved) {
    const { from, to, kind, event, origin } = row
    const left = byId.get(from), right = byId.get(to)
    if (!left || !right) continue
    if (origin === 'removed') { drawing.delete(lineKey(row)); continue }
    if (event && ![left, right].some(c => c.evidence.some(e => e.ref === event))) continue
    drawing.set(lineKey(row), { from, to, kind, origin, ...(event && { event }) })
  }
  const lines = [...drawing.values()].sort((a, b) => lineKey(a).localeCompare(lineKey(b)))
  markChanges(byId, lines, saved, { db, owner })

  const needs = new Set(lines.filter(l => l.kind === 'conflict' && byId.get(l.from)?.state !== 'done' &&
    byId.get(l.to)?.state !== 'done').flatMap(l => [l.from, l.to]))
  for (const { intent, attention } of pendingCards(store, owner)) {
    const task = intent.sourceReply?.task
    if (!task) continue
    const card = byId.get(task.item)
    if (!card || card.readiness !== 'ready' || !card.streams.includes(intent.target) ||
        !card.evidence.some(e => e.ref === task.anchor) || !taskCurrent(store, owner, task)) continue
    const lane = store.context.services.readingLane?.(owner, task.scope, task.version)
    if (!lane || lane.scope.muted || lane.scope.stream !== intent.target) continue
    card.evidence.push({ kind: 'draft', ref: intent.idempotencyKey })
    if (attention === 'needs') needs.add(card.id)
  }
  const needsOwner = [...needs].sort()
  return { version: fingerprint([cards, frames, lines, needsOwner]), cards, frames, lines, needsOwner, verificationIncomplete }
}

export async function taskCanvas(
  store: Store,
  ledger: PersonalLedger,
  owner: string,
  now: Date,
  action?: ExtendedCanvasAction | CanvasAction,
) {
  // 包括今天之前已做完的前件，不能因为过了零点或来源不可用就推断完成。
  const view = await ledger.read(owner, now, undefined, 0)
  const items = Object.values(view.groups).flat()
  const closures = ledger.chats ? await taskClosures(store, owner, ledger.chats, items) : []
  const project = () => projectCanvas(store, owner, items, view.verificationIncomplete, closures)
  if (!action) return project()

  const gating = 'kind' in action ? action.kind !== 'order' : action.action === 'prune'
  const edited = store.transaction(() => {
    const db = store.rawDb
    ensureUnifiedMattersReviewerSchema(db)
    const state = project()
    const links = new TaskLines(db, owner)
    const atMs = now.getTime()

    const mattersLedger = new UnifiedMatterLedger(db, { nowMs: () => atMs })
    // Major #16 (M8): Refresh native matter `.project` (derived from `clue_frame_id`) in `items`
    // after frame mutations so the returned canvas `version` matches an immediate fresh read!
    const refreshMatterProjects = () => {
      for (const item of items) {
        const m = mattersLedger.getMatter(owner, item.id)
        if (m && item.systemOfRecord !== 'chat') {
          item.project = m.clueFrameId ?? 'default'
        }
      }
    }

    if (action.action === 'assign_frame') {
      if (links.replay(action.requestId, action)) return state
      if (state.version !== action.baseVersion) throw new CanvasConflict(409, '画布已更新')
      if (!state.cards.some(c => c.id === action.card)) throw new CanvasConflict(404, '未找到卡片')
      const canonical = new ClueIndex(db).find(owner, action.frameId)
      if (mattersLedger.getMatter(owner, action.card)) {
        mattersLedger.assignClueFrame({
          owner,
          matterId: action.card,
          clueFrameId: canonical,
          actor: 'owner',
          nowMs: atMs,
        })
      } else {
        db.prepare('DELETE FROM clue_frame_exclusions WHERE owner=? AND item_id=? AND frame_id=?')
          .run(owner, action.card, canonical)
        db.prepare('DELETE FROM task_detachments WHERE owner=? AND item=?').run(owner, action.card)
        db.prepare(`
          INSERT INTO task_frame_assignments(owner, item_id, frame_id, assigned_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(owner, item_id) DO UPDATE SET frame_id = excluded.frame_id, assigned_at = excluded.assigned_at
        `).run(owner, action.card, canonical, atMs)
      }
      links.record(action.requestId, action, atMs)
      refreshMatterProjects()
      return project()
    }

    if (action.action === 'merge_frames') {
      if (links.replay(action.requestId, action)) return state
      if (state.version !== action.baseVersion) throw new CanvasConflict(409, '画布已更新')
      if (action.keepFrameId === action.dropFrameId) throw new CanvasConflict(400, '不能合并相同的线索框')
      const index = new ClueIndex(db)
      // Major #14 fix: Abort merge transaction if `index.union` refuses due to owner tombstone!
      const mergedOk = index.union(owner, action.keepFrameId, action.dropFrameId, 'owner_merged_frames', atMs)
      if (!mergedOk) throw new CanvasConflict(409, '这两条线索曾被手动拆分，无法合并')
      mattersLedger.mergeClueFrames({
        owner,
        fromFrameId: action.dropFrameId,
        intoFrameId: index.find(owner, action.keepFrameId),
        actor: 'owner',
        nowMs: atMs,
      })
      links.record(action.requestId, action, atMs)
      refreshMatterProjects()
      return project()
    }

    if (action.action === 'acknowledge_schedule') {
      if (links.replay(action.requestId, action)) return state
      if (state.version !== action.baseVersion) throw new CanvasConflict(409, '画布已更新')
      const predCard = state.cards.find(c => c.id === action.from)
      const currentDue = action.current ?? predCard?.scheduledAt ?? predCard?.dueAt
      if (!currentDue) throw new CanvasConflict(400, '前件暂无已设定的日期')
      acknowledgeScheduleChange(db, owner, action.from, action.to, currentDue, atMs)
      mattersLedger.acknowledgeSchedule({ owner, fromMatterId: action.from, toMatterId: action.to, nowMs: atMs })
      links.record(action.requestId, action, atMs)
      return project()
    }

    // C7: Detaching a card from a clue records "not in THIS clue" in ONE transactional path
    // shared by canvas (`clue_frame_exclusions`) and `UnifiedMatterLedger` (`excluded_clue_frame_ids_json`).
    if (action.action === 'detach') {
      const targetCard = state.cards.find(c => c.id === action.card)
      const frameId = ('frameId' in action && action.frameId) || targetCard?.frameId
      if (frameId) {
        if (links.replay(action.requestId, action)) return state
        if (state.version !== action.baseVersion) throw new CanvasConflict(409, '画布已更新')
        if (!targetCard) throw new CanvasConflict(404, '未找到卡片')
        const canonical = new ClueIndex(db).find(owner, frameId)
        if (mattersLedger.getMatter(owner, action.card)) {
          mattersLedger.detachFromClueFrame({
            owner,
            matterId: action.card,
            clueFrameId: canonical,
            nowMs: atMs,
          })
        } else {
          db.prepare(`
            INSERT OR IGNORE INTO clue_frame_exclusions(owner, item_id, frame_id, reason, created_at_ms)
            VALUES (?, ?, ?, 'owner_detached', ?)
          `).run(owner, action.card, canonical, atMs)
          db.prepare('DELETE FROM task_frame_assignments WHERE owner=? AND item_id=? AND frame_id=?')
            .run(owner, action.card, canonical)
        }
        links.record(action.requestId, action, atMs)
        refreshMatterProjects()
        return project()
      }
    }

    // Major #13 fix: Check idempotent replay BEFORE mutating `matter_relations` so replaying an old
    // `link` request NEVER resurrects a subsequently unlinked ledger relation!
    if (links.replay(action.requestId, action)) return state
    const visibleIds = new Set(state.cards.map(c => c.id))
    const isReleased = (other: string): boolean => {
      if (view.ignored.some(item => item.id === other) || view.gone.includes(other)) return true
      if (store.responsibilities.candidates(owner, '', other).length) return false
      const chats = store.chats.scopesOf(owner, other)
      if (chats.length) return !view.chatsIncomplete && !!ledger.chats?.connectedTo(chats)
      const origin = getMatterLegacyOrigin(db, owner, other)
      if (isSourceBackedMatterOrigin(origin)) return true
      const m = mattersLedger.getMatter(owner, other)
      return !m || m.status === 'resolved' || m.status === 'cancelled' || m.status === 'ignored'
    }
    const parent = 'from' in action && state.cards.find(c => c.id === action.from)

    // Major #15 (M7): Prune eligible unified-only `matter_relations` holds alongside `task_lines`!
    if (action.action === 'prune') {
      if (state.version !== action.baseVersion) throw new CanvasConflict(409, '画布已更新')
      if (!visibleIds.has(action.card)) throw new CanvasConflict(404, '未找到卡片')
      const unifiedPrunable = hasTable(db, 'matter_relations')
        ? (db.prepare(`
            SELECT from_matter_id, to_matter_id, kind FROM matter_relations
            WHERE owner = ? AND origin <> 'removed'
              AND ((kind = 'wait' AND to_matter_id = ?) OR (kind = 'conflict' AND (from_matter_id = ? OR to_matter_id = ?)))
          `).all(owner, action.card, action.card, action.card) as Array<{ from_matter_id: string; to_matter_id: string; kind: 'wait' | 'conflict' }>)
            .filter(r => {
              const other = String(r.from_matter_id) === action.card ? String(r.to_matter_id) : String(r.from_matter_id)
              return !visibleIds.has(other) && isReleased(other)
            })
        : []
      let prunedViaTaskLines = false
      try {
        links.edit(action as CanvasAction, state.version, visibleIds, atMs, { released: isReleased })
        prunedViaTaskLines = true
      } catch (err) {
        if (unifiedPrunable.length === 0) throw err
      }
      const removedTaskLines = db.prepare(`
        SELECT predecessor, successor, kind FROM task_lines
        WHERE owner = ? AND origin = 'removed' AND (predecessor = ? OR successor = ?)
          AND kind IN ('wait', 'conflict')
      `).all(owner, action.card, action.card) as Array<{ predecessor: string; successor: string; kind: 'wait' | 'conflict' }>
      for (const r of removedTaskLines) {
        mattersLedger.removeRelation({
          owner, fromMatterId: String(r.predecessor), toMatterId: String(r.successor),
          kind: r.kind, actor: 'owner', nowMs: atMs, syncTaskLines: false,
        })
      }
      for (const r of unifiedPrunable) {
        mattersLedger.removeRelation({
          owner, fromMatterId: String(r.from_matter_id), toMatterId: String(r.to_matter_id),
          kind: r.kind, actor: 'owner', nowMs: atMs, syncTaskLines: false,
        })
      }
      if (!prunedViaTaskLines) links.record(action.requestId, action, atMs)
      if (gating) cancelBlocked(store, owner, atMs)
      return project()
    }

    links.edit(action as CanvasAction, state.version, visibleIds, atMs, {
      ...(parent ? { schedule: parent.scheduledAt ?? parent.dueAt } : {}),
      released: isReleased,
    })
    // Major #8 & #13: Synchronize canvas link/unlink mutations (exact `action.kind` only!) onto `matter_relations`.
    if (action.action === 'link') {
      try {
        mattersLedger.upsertRelation(
          owner,
          {
            fromMatterId: action.from,
            toMatterId: action.to,
            kind: action.kind,
            origin: 'owner',
            enforcedOnOutbound: true,
            updatedAtMs: atMs,
          },
          { syncTaskLines: false },
        )
      } catch (error) {
        if (error instanceof MatterCycleError) {
          throw new CanvasConflict(409, '连线会形成循环依赖')
        }
        throw error
      }
    } else if (action.action === 'unlink') {
      mattersLedger.removeRelation({
        owner,
        fromMatterId: action.from,
        toMatterId: action.to,
        kind: action.kind,
        actor: 'owner',
        nowMs: atMs,
        syncTaskLines: false,
      })
    }
    if (gating) cancelBlocked(store, owner, atMs)
    return project()
  })
  if (gating) ledger.chats?.resumeTasks(owner)
  return edited
}
