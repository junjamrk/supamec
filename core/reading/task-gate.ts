import { refSchema, type Change, type Ref } from '../domain.ts'
import type { Store } from '../storage/store.ts'
import { withStoreSavepoint } from '../storage/savepoint.ts'
import { fingerprint, TaskLines } from '../storage/task-lines.ts'
import { ReadingWork, type WorkKey } from './work.ts'

/** `recovered` 表示放行它的那次办结是补读到的原话，不能按实时判断的等级发出。 */
export type TaskTicket = WorkKey & { item: string; anchor: Ref; proof?: string; completion?: Ref
  releasedAt?: number; recovered?: boolean }

/**
 * 前件办结没有，只问事项账本。忽略、并入别处、不再归本人管，都不算办结。
 * 只存任务、原话和办结时刻，来源检查仍然由账本做。
 */
function finished(store: Store, owner: string, id: string) {
  const matter = store.rawDb.prepare(`SELECT matter_id,status,resolved_at_ms FROM matters
    WHERE owner=? AND (matter_id=? OR legacy_id=?) AND status IN ('resolved','cancelled')`).get(owner, id, id)
  return matter && { matterId: String(matter.matter_id), status: String(matter.status), resolvedAtMs: Number(matter.resolved_at_ms) }
}

/** 说出办结的那条原话是在实时通道里读到的吗。 */
function heardLive(store: Store, owner: string, id: string, event: Ref) {
  const row = store.rawDb.prepare(`SELECT c.scope,c.version FROM chat_signals c JOIN reading_items i
    ON i.scope=c.scope AND i.version=c.version AND i.event=c.anchor WHERE i.owner=? AND c.item=? AND c.anchor=?`).get(owner, id, event)
  return !!row && new ReadingWork(store.rawDb).get({ scope: String(row.scope), version: String(row.version) }, event)?.lane === 'live'
}

function proof(store: Store, owner: string, parents: string[]) {
  if (!parents.length) return
  // 未办结不能作为凭据。读账本期间发生一次办结再重开，前后两次未办结也会相等。
  const rows = parents.map(id => [id, finished(store, owner, id)] as const)
  return rows.every(([, done]) => done) ? fingerprint(rows) : null
}

function closed(store: Store, owner: string, id: string) {
  return !!store.rawDb.prepare(`SELECT 1 FROM matters WHERE owner=? AND (matter_id=? OR legacy_id=?)
    AND status IN ('resolved','cancelled','ignored')`).get(owner, id, id)
}

export function taskCurrent(store: Store, owner: string, ticket: Pick<TaskTicket, 'item' | 'proof'>) {
  const parents = new TaskLines(store.rawDb, owner).barriers(ticket.item)
  return !closed(store, owner, ticket.item) && proof(store, owner, parents) === ticket.proof
}

export async function taskPermit<T extends Pick<TaskTicket, 'item' | 'completion'>>(store: Store, owner: string, task: T, now: number) {
  const parents = new TaskLines(store.rawDb, owner).barriers(task.item)
  const snapshot = proof(store, owner, parents)
  if (snapshot === null || closed(store, owner, task.item)) return
  const ticket = { ...task, proof: snapshot }
  const completed = new Set<string>()
  const current = () => taskCurrent(store, owner, ticket)
  // 这条后件是在最后一个前件办结时才答得上的。办结在聊天之外（合并的改动、日程、本人自己改的那笔）
  // 同样有时刻，取账本这件事的最后一次状态变化。有一个说不出时刻，就当放行时刻未知。
  const times: number[] = []
  // 拟稿只在实时通道里做。只要有一个前件是补读到的原话关掉的（哪怕在别处会话里），
  // 或者那条原话的通道说不清，这条后件就只能交本人过目。聊天之外的办结不受影响。
  let recovered = false
  if (parents.length) {
    const ledger = store.context.services.taskLedger?.()
    if (!ledger) return
    // 聚合前件要全部办结。静音、忽略、已到期或暂时查不到，都不是办结凭据。
    for (const id of parents) {
      const { detail } = await ledger.read(owner, new Date(now), id, 0)
      if (!detail || detail.state !== 'done' || !finished(store, owner, id)) return
      if (detail.resolution.kind === 'reply') {
        completed.add(detail.resolution.ref)
        if (!heardLive(store, owner, id, detail.resolution.ref)) recovered = true
      }
      times.push(Date.parse(detail.history.at(-1)?.occurredAt ?? ''))
    }
    if (ticket.completion && !completed.has(ticket.completion)) return
    const target = (await ledger.read(owner, new Date(now), task.item, 0)).detail
    if (!target || target.state === 'done' || target.state === 'snoozed' || target.state === 'ignored' || !current()) return
  }
  if (ticket.completion && !parents.length) return
  const releasedAt = times.length && times.every(value => Number.isSafeInteger(value)) ? Math.max(...times) : undefined
  return { ticket: { ...ticket, releasedAt, ...(recovered && { recovered: true }) }, current, completed }
}

/** 本人从待办列表勾选的回复同样需要检查，未关联任务的普通发言不受影响。 */
export async function replyPermit(store: Store, owner: string, items: readonly { id: string }[], now: number) {
  const checks: Array<() => boolean> = []
  for (const { id } of items) {
    const ready = await taskPermit(store, owner, { item: id }, now)
    if (!ready) return
    checks.push(ready.current)
  }
  return () => checks.every(check => check())
}

/** 同一会话若刚收到前件的完成原话，以它重新核对会话头。别的消息不能代替它。 */
export function taskTrigger(store: Store, original: Change, ticket: TaskTicket, completed: Set<string>,
  source: { connector: string; sessionOwner: Ref }) {
  if (!completed.size) return original
  const latest = store.rawDb.prepare(`SELECT event FROM reading_items WHERE scope=? AND version=?
    ORDER BY occurred DESC,rowid DESC LIMIT 1`).get(ticket.scope, ticket.version)
  if (!latest || !completed.has(String(latest.event))) return original
  const row = store.archive.forAccount(refSchema.parse(latest.event), source)
  return row && (row.isSelf ? row.author === source.sessionOwner : row.author === original.author) && row.kind === 'message.created' &&
    row.stream === original.stream && row.thread === original.thread && row.occurredAt > original.occurredAt
    ? row : original
}

// 来源可以在阅读器停机时重开事项。每次唤醒先收回失效的稿件，再按最新的线决定能否重新拟稿。
export function resumeTasks(store: Store, owner: string, now: number) {
  cancelBlocked(store, owner, now)
  const holds = store.rawDb.prepare(`SELECT r.scope,r.version,r.event,c.item FROM reading_items r
    JOIN chat_signals c ON c.scope=r.scope AND c.version=r.version AND c.anchor=r.event
    WHERE r.owner=? AND r.deep_wait='prerequisite' AND r.rules IS NULL AND r.deep_at IS NULL AND r.resolved_at IS NULL`).all(owner)
  let changed = false
  for (const row of holds) {
    const itemId = String(row.item)
    if (closed(store, owner, itemId)) {
      store.rawDb.prepare(`UPDATE reading_items SET deep_wait=NULL,resolved_at=?
        WHERE scope=? AND version=? AND event=? AND deep_wait='prerequisite'`).run(now, row.scope!, row.version!, row.event!)
      continue
    }
    if (proof(store, owner, new TaskLines(store.rawDb, owner).barriers(itemId)) === null) continue
    const result = store.rawDb.prepare(`UPDATE reading_items SET deep_wait=NULL
      WHERE scope=? AND version=? AND event=? AND deep_wait='prerequisite'`).run(row.scope!, row.version!, row.event!)
    if (result.changes) changed = true
  }
  return changed
}

export function cancelBlocked(store: Store, owner: string, now: number) {
  for (const intent of store.outbound.listIntents(owner, { state: 'draft' })) {
    const task = intent.sourceReply?.task
    if (!task || taskCurrent(store, owner, task)) continue
    withStoreSavepoint(store.rawDb, () => {
      const discarded = store.outbound.discardDraft(owner, intent.idempotencyKey, now, 'prerequisite_changed')
      if (discarded.revertedReason !== 'prerequisite_changed') return
      if (intent.sourceReply?.followUp) {
        store.rawDb.prepare(`UPDATE reading_items SET draft=NULL,notified_at=NULL
          WHERE scope=? AND version=? AND event=? AND draft=?`).run(task.scope, task.version, task.anchor, intent.idempotencyKey)
        return
      }
      // 草稿先落盘，原话上的指针可能还没写。不覆盖后来已换过的稿件或本人已处理的原话。
      store.rawDb.prepare(`UPDATE reading_items SET draft=NULL,notified_at=NULL,deep_at=NULL,deep_wait='prerequisite'
        WHERE owner=? AND scope=? AND version=? AND event=? AND (draft IS NULL OR draft=?)
          AND rules IS NULL AND resolved_at IS NULL`)
        .run(owner, task.scope, task.version, task.anchor, intent.idempotencyKey)
    })
  }
}
