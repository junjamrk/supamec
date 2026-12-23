import { refSchema, type Change, type Ref } from '../domain.ts'
import type { Store } from '../storage/store.ts'
import { fingerprint, TaskLines } from '../storage/task-lines.ts'
import { ReadingWork, type WorkKey } from './work.ts'

/** `recovered` 表示放行它的那次办结是补读到的原话，不能按实时判断的等级发出。 */
export type TaskTicket = WorkKey & { item: string; anchor: Ref; proof?: string; completion?: Ref
  releasedAt?: number; recovered?: boolean }

// 只存任务、原话和核对时的依赖版本。来源检查仍然由账本做。
function progress(store: Store, owner: string, id: string) {
  const privateItem = store.rawDb.prepare(`SELECT read_id,revision,phase FROM responsibility_loops
    WHERE owner=? AND id=?`).get(owner, id)
  if (privateItem) return privateItem
  const root = store.rawDb.prepare(`SELECT c.scope,c.version,c.root FROM chat_signals c
    JOIN reading_items i ON i.scope=c.scope AND i.version=c.version AND i.event=c.root
    WHERE i.owner=? AND i.rules IS NULL AND c.item=? AND c.anchor=c.root`).get(owner, id)
  if (!root) return
  const scope = String(root.scope), version = String(root.version)
  const lane = store.context.services.readingLane?.(owner, scope, version)
  if (!lane) return
  const signals = store.chats.signals(scope, version, id)
  const resolution = signals.findLast(s => s.signal.kind === 'resolution')
  if (!resolution || !store.archive.forAccount(resolution.signal.anchor, lane.scope)) return
  return { scope, version, event: resolution.signal.anchor, signals }
}

function proof(store: Store, owner: string, parents: string[]) {
  if (!parents.length) return
  return fingerprint(parents.map(id => [id, progress(store, owner, id)]))
}

export function taskCurrent(store: Store, owner: string, ticket: Pick<TaskTicket, 'item' | 'proof'>) {
  const parents = new TaskLines(store.rawDb, owner).barriers(ticket.item)
  return proof(store, owner, parents) === ticket.proof
}

export async function taskPermit<T extends Pick<TaskTicket, 'item' | 'completion'>>(store: Store, owner: string, task: T, now: number) {
  const parents = new TaskLines(store.rawDb, owner).barriers(task.item)
  const ticket = { ...task, proof: proof(store, owner, parents) }
  const completed = new Set<string>()
  const current = () => taskCurrent(store, owner, ticket)
  // 这条后件是在最后一个前件办结时才答得上的。办结在聊天之外（合并的改动、日程、本人自己改的那笔）
  // 同样有时刻，取账本这件事的最后一次状态变化。有一个说不出时刻，就当放行时刻未知。
  const finished: number[] = []
  // 拟稿只在实时通道里做。只要有一个前件是补读到的原话关掉的（哪怕在别处会话里），
  // 或者那条原话的通道说不清，这条后件就只能交本人过目。聊天之外的办结不受影响。
  let recovered = false
  if (parents.length) {
    const ledger = store.context.services.taskLedger?.()
    if (!ledger) return
    // 聚合前件要全部办结。静音、忽略、已到期或暂时查不到，都不是办结凭据。
    for (const id of parents) {
      const { detail } = await ledger.read(owner, new Date(now), id, 0)
      const verified = progress(store, owner, id)
      if (!detail || detail.state !== 'done' || !verified) return
      if (detail.resolution.kind === 'reply') {
        completed.add(detail.resolution.ref)
        const lane = 'scope' in verified
          ? new ReadingWork(store.rawDb).get({ scope: String(verified.scope), version: String(verified.version) },
            detail.resolution.ref)?.lane : undefined
        if (lane !== 'live') recovered = true
      }
      finished.push(Date.parse(detail.history.at(-1)?.occurredAt ?? ''))
    }
    if (ticket.completion && !completed.has(ticket.completion)) return
    const target = (await ledger.read(owner, new Date(now), task.item, 0)).detail
    if (!target || target.state === 'done' || target.state === 'snoozed' || target.state === 'ignored' || !current()) return
  }
  if (ticket.completion && !parents.length) return
  const releasedAt = finished.length && finished.every(value => Number.isSafeInteger(value)) ? Math.max(...finished) : undefined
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

// 只有进展落地、本人改线或恢复服务时，才把待处理原件放回同一个阅读队列。
export function resumeTasks(store: Store, owner: string) {
  const holds = store.rawDb.prepare(`SELECT r.scope,r.version,r.event,c.item FROM reading_items r
    JOIN chat_signals c ON c.scope=r.scope AND c.version=r.version AND c.anchor=r.event
    WHERE r.owner=? AND r.deep_wait='prerequisite' AND r.rules IS NULL AND r.deep_at IS NULL AND r.resolved_at IS NULL`).all(owner)
  const links = new TaskLines(store.rawDb, owner)
  let changed = false
  for (const row of holds) {
    const ready = links.barriers(String(row.item)).every(id => {
      const verified = progress(store, owner, id)
      return !!verified && (!('phase' in verified) || verified.phase === 'done')
    })
    if (!ready) continue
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
    store.outbound.discardDraft(owner, intent.idempotencyKey, now, 'prerequisite_changed')
    if (intent.sourceReply?.followUp) {
      store.rawDb.prepare(`UPDATE reading_items SET draft=NULL,notified_at=NULL
        WHERE scope=? AND version=? AND event=? AND draft=?`).run(task.scope, task.version, task.anchor, intent.idempotencyKey)
    } else {
      store.rawDb.prepare(`UPDATE reading_items SET draft=NULL,notified_at=NULL,deep_at=NULL,deep_wait='prerequisite'
        WHERE scope=? AND version=? AND event=? AND draft=? AND rules IS NULL`)
        .run(task.scope, task.version, task.anchor, intent.idempotencyKey)
    }
  }
}
