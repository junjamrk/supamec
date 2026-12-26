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
import { ClueFrames } from './clue-frames.ts'
import { UnifiedMatterLedger } from '../../personal/matters.ts'
import { getMatterLegacyOrigin } from '../../personal/matters-projection.ts'
import { isSourceBackedMatterOrigin } from '../../personal/matters.ts'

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

/** 每张卡片所在的线索，和本人把它拖出过哪几条。归属只读事项账本。 */
function membership(db: DatabaseSync, owner: string) {
  const byTask = new Map(db.prepare('SELECT matter_id,clue_frame_id FROM matters WHERE owner=? AND clue_frame_id IS NOT NULL')
    .all(owner).map(row => [String(row.matter_id), String(row.clue_frame_id)]))
  const excluded = new Set(db.prepare('SELECT DISTINCT item_id FROM clue_frame_exclusions WHERE owner=?')
    .all(owner).map(row => String(row.item_id)))
  return { byTask, excluded }
}

/** What became of the cards that were handed to an assistant. */
function dispatched(db: DatabaseSync, owner: string) {
  const rows = db.prepare(`SELECT m.matter_id id, t.status FROM matters m JOIN shared_tasks t ON t.task_id=m.linked_harness_task_id
    WHERE m.owner=? AND t.status<>'cancelled'`).all(owner)
  return new Map(rows.map(row => [String(row.id), row.status === 'done' || row.status === 'ready_for_verification' ? 'finished' as const : 'running' as const]))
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
  const { byTask: group, excluded } = membership(db, owner)
  const boxes = new Map<string, { id: string; title: string; cards: string[] }>()
  const drawing = new Map<string, DisplayLine>()
  const schedule = meetingFacts(db, owner, items, drawing)
  const states = new Map(items.map(item => [item.id, item.state]))
  const titlesById = new Map(items.map(item => [item.id, item.conclusion]))

  const saved = links.list()
  // 冲突的双方都看得见、又都没办结，才说得出是和哪一件冲突。
  const conflicts = saved.filter(row => row.kind === 'conflict' && row.origin !== 'removed' &&
    [row.from, row.to].every(id => states.has(id) && states.get(id) !== 'done'))

  const cards = items.map(item => {
    // 看不见的前件只报一个标记。等待线和冲突线都挡着后件，闸门按同一份前件判断。
    const waitingFor = links.requires(item.id).filter(id => states.has(id) && states.get(id) !== 'done')
    const unverifiedWait = links.barriers(item.id).some(id => !states.has(id))
    const conflictPeers = conflicts.flatMap(row => row.from === item.id ? [row.to] : row.to === item.id ? [row.from] : [])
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
      detached: detached.has(item.id) || excluded.has(item.id) && !frame,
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
  const positions = Object.fromEntries(Object.entries(links.positions()).filter(([id]) => byId.has(id)))
  // An assistant getting on with it is no reason to refuse what the owner does next, so it is not part of the version.
  const version = fingerprint([cards, frames, lines, needsOwner])
  const work = dispatched(db, owner)
  return { version, cards: cards.map(card => ({ ...card, ...(work.has(card.id) && { work: work.get(card.id)! }) })), frames, lines, needsOwner, positions, verificationIncomplete }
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
    const state = project()
    const links = new TaskLines(db, owner)
    const atMs = now.getTime()

    const mattersLedger = new UnifiedMatterLedger(db, { nowMs: () => atMs })
    if (action.action === 'assign_frame') {
      if (links.replay(action.requestId, action)) return state
      if (state.version !== action.baseVersion) throw new CanvasConflict(409, '画布已更新')
      if (!state.cards.some(c => c.id === action.card)) throw new CanvasConflict(404, '未找到卡片')
      const canonical = new ClueIndex(db).find(owner, action.frameId)
      mattersLedger.assignClueFrame({ owner, matterId: action.card, clueFrameId: canonical, actor: 'owner', nowMs: atMs })
      links.record(action.requestId, action, atMs)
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
      return project()
    }

    if (action.action === 'acknowledge_schedule') {
      if (links.replay(action.requestId, action)) return state
      if (state.version !== action.baseVersion) throw new CanvasConflict(409, '画布已更新')
      const predCard = state.cards.find(c => c.id === action.from)
      const currentDue = action.current ?? predCard?.scheduledAt ?? predCard?.dueAt
      if (!currentDue) throw new CanvasConflict(400, '前件暂无已设定的日期')
      acknowledgeScheduleChange(db, owner, action.from, action.to, currentDue, atMs)
      links.record(action.requestId, action, atMs)
      return project()
    }

    // C7: dragging a card out of a clue means "not in THIS clue", not "never group it".
    if (action.action === 'detach') {
      const targetCard = state.cards.find(c => c.id === action.card)
      const frameId = ('frameId' in action && action.frameId) || targetCard?.frameId
      if (frameId) {
        if (links.replay(action.requestId, action)) return state
        if (state.version !== action.baseVersion) throw new CanvasConflict(409, '画布已更新')
        if (!targetCard) throw new CanvasConflict(404, '未找到卡片')
        const canonical = new ClueIndex(db).find(owner, frameId)
        mattersLedger.detachFromClueFrame({ owner, matterId: action.card, clueFrameId: canonical, nowMs: atMs })
        links.record(action.requestId, action, atMs)
        return project()
      }
    }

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

    links.edit(action as CanvasAction, state.version, visibleIds, atMs, {
      ...(parent ? { schedule: parent.scheduledAt ?? parent.dueAt } : {}),
      released: isReleased,
    })
    if (action.action === 'detach' || action.action === 'restore') new ClueFrames(db).refresh(owner, [action.card])
    if (gating) cancelBlocked(store, owner, atMs)
    return project()
  })
  if (gating) ledger.chats?.resumeTasks(owner)
  return edited
}
