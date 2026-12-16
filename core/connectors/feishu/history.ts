import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { Change } from '../../domain.ts'
import { unverifiedLocalGap, type Page } from '../../ports.ts'
import { feishuId, normalizeFeishuRow, type FeishuContext } from './normalize.ts'

export interface PositionedHistory {
  history(chat: string, range: { start?: number, count: number }): Promise<unknown[]>
  messages?(chat:string, range:{limit:number}):Promise<unknown[]>
}
interface Window {
  room:string, from:string, to:string, head:number, start:number, grant:string,
  local:Map<string,string|null>, incompleteLocal:boolean,
  verifiedUpTo:number, sawGap:boolean, verifiedIds:Set<string>
}
interface StreamCursor {
  grant: string
  lastPosition: number
  from: string
  to: string
  verifiedIds: Set<string>
}
const MAX_TRACKED_VERIFIED_IDS = 1000
const localReadGap = 'Local SDK comparison incomplete'
const row = (item: unknown): Record<string, unknown> =>
  typeof item === 'object' && item !== null ? item as Record<string, unknown> : {}
const position = (item: unknown): number => {
  const value = row(item).position
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

export interface PositionHistoryPersistence {
  db?: DatabaseSync
  connectorId?: string
  nowMs?: () => number
}

/** The SDK promises position order, not time order. Confirm the remote head once, then scan
 * incrementally from `Math.max(1, lastPosition - overlapCount)` when advancing forward. */
export class PositionHistory {
  private pages = new Map<string, Window>()
  private cursors = new Map<string, StreamCursor>()
  private source: PositionedHistory
  private context: FeishuContext
  private size: number
  private overlapCount: number
  private db?: DatabaseSync
  private connectorId: string
  private nowMs: () => number
  constructor(
    source: PositionedHistory,
    context: FeishuContext,
    size = 100,
    overlapCount = 5,
    persistence?: PositionHistoryPersistence,
  ) {
    if (!Number.isSafeInteger(size) || size < 1 || size > 100) throw Error('Invalid history page size')
    if (!Number.isSafeInteger(overlapCount) || overlapCount < 0) throw Error('Invalid history overlap count')
    this.source = source
    this.context = context
    this.size = size
    this.overlapCount = overlapCount
    this.db = persistence?.db
    this.connectorId = persistence?.connectorId ?? `feishu:${context.tenant}:${context.ownerId}`
    this.nowMs = persistence?.nowMs ?? (() => Date.now())
    if (this.db) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS sync_cursors_v2 (
          connector_id TEXT NOT NULL,
          stream_key TEXT NOT NULL,
          cursor_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (connector_id, stream_key)
        ) STRICT;
      `)
      this.hydratePersistedCursors()
    }
  }
  private hydratePersistedCursors(): void {
    if (!this.db) return
    const rows = this.db.prepare('SELECT stream_key, cursor_json FROM sync_cursors_v2 WHERE connector_id = ?')
      .all(this.connectorId)
    for (const rowItem of rows) {
      try {
        const parsed = JSON.parse(String(rowItem.cursor_json)) as {
          grant?: string
          lastPosition?: number
          from?: string
          to?: string
          verifiedIds?: string[]
        }
        if (
          typeof parsed.grant === 'string'
          && typeof parsed.lastPosition === 'number'
          && typeof parsed.from === 'string'
          && typeof parsed.to === 'string'
        ) {
          this.cursors.set(String(rowItem.stream_key), {
            grant: parsed.grant,
            lastPosition: parsed.lastPosition,
            from: parsed.from,
            to: parsed.to,
            verifiedIds: new Set(Array.isArray(parsed.verifiedIds) ? parsed.verifiedIds : []),
          })
        }
      } catch {
        // Ignore malformed cursor JSON
      }
    }
  }
  private persistCursor(room: string, cursor: StreamCursor): void {
    if (!this.db) return
    this.db.prepare(`
      INSERT OR REPLACE INTO sync_cursors_v2(connector_id, stream_key, cursor_json, updated_at)
      VALUES (?, ?, ?, ?)
    `).run(
      this.connectorId,
      room,
      JSON.stringify({
        grant: cursor.grant,
        lastPosition: cursor.lastPosition,
        from: cursor.from,
        to: cursor.to,
        verifiedIds: [...cursor.verifiedIds],
      }),
      this.nowMs(),
    )
  }
  clear() {
    this.pages.clear()
    this.cursors.clear()
    if (this.db) {
      this.db.prepare('DELETE FROM sync_cursors_v2 WHERE connector_id = ?').run(this.connectorId)
    }
  }
  lastPosition(room: string): number | undefined { return this.cursors.get(room)?.lastPosition }
  private continuation(window: Window) {
    if (this.pages.size >= 256) this.pages.delete(this.pages.keys().next().value!)
    const id = randomUUID()
    this.pages.set(id, window)
    return id
  }
  private async localCandidates(room:string,from:string,to:string) {
    const local=new Map<string,string|null>()
    if (!this.source.messages) return {local,incompleteLocal:false}
    // The SDK local mirror also contains rows with position zero. Compare IDs, never their content.
    // A bounded sample can identify discrepancies; it cannot certify coverage of an unbounded mirror.
    const limit=500
    try {
      const rows=await this.source.messages(room,{limit})
      let incompleteLocal=rows.length>=limit
      for (const item of rows) {
        const record=row(item),id=feishuId(record.msg_id)
        if (record.chat_id!==room || !id) {incompleteLocal=true;continue}
        const seconds=feishuId(record.create_time)
        const at=seconds && /^\d{1,10}$/u.test(seconds) ? new Date(Number(seconds)*1000).toISOString() : null
        if (at===null || at>=from && at<=to) local.set(id,at)
      }
      return {local,incompleteLocal}
    } catch {return {local,incompleteLocal:true}}
  }
  async read(room: string, from: string, to: string, grant: string, token?: string): Promise<Page<Change>> {
    const gap = { from, to, reason: 'Feishu history could not be verified' }
    let window: Window
    if (token !== undefined) {
      const known = this.pages.get(token)
      if (!known || known.room !== room || known.from !== from || known.to !== to || known.grant !== grant) {
        throw Error('Invalid history continuation')
      }
      window = known
    } else {
      let tail:unknown[]
      try { tail = await this.source.history(room, {count:1}) } catch { return {items:[],gaps:[gap]} }
      const head = tail.length ? position(tail[0]) : 0
      if (tail.length>1 || (tail.length===1 && (row(tail[0]).chat_id!==room || !head))) return {items:[],gaps:[gap]}
      const saved = this.cursors.get(room)
      const canIncremental = saved !== undefined && saved.grant === grant && from >= saved.from && to > saved.to &&
        head >= saved.lastPosition && saved.lastPosition > 0
      const start = canIncremental ? Math.max(1, saved.lastPosition - this.overlapCount) : 1
      const candidates = await this.localCandidates(room,from,to)
      if (canIncremental && saved) {
        for (const id of saved.verifiedIds) candidates.local.delete(id)
      }
      const verifiedIds = saved && saved.grant === grant ? new Set(saved.verifiedIds) : new Set<string>()
      window = {room,grant,from,to,start,head,...candidates,verifiedUpTo:start-1,sawGap:false,verifiedIds}
    }
    const count = Math.min(this.size, window.head - window.start + 1)
    const local=new Map(window.local)
    const verifiedIds = new Set(window.verifiedIds)
    const found = new Map<number, Change | null>()
    const positions = new Map<string, number>()
    let incomplete = false
    try {
      const batch = count>0 ? await this.source.history(room, { start:window.start, count }) : []
      for (const entry of batch) {
        const pos = position(entry)
        if (row(entry).chat_id !== room || pos < window.start || pos >= window.start + count) {
          incomplete = true
          continue
        }
        try {
          const change = normalizeFeishuRow(entry,this.context)
          const prior = found.get(pos)
          const earlierPosition=positions.get(change.id)
          if (earlierPosition!==undefined && earlierPosition!==pos) {
            found.set(earlierPosition,null)
            found.set(pos,null)
            continue
          }
          positions.set(change.id,pos)
          if (prior===undefined) found.set(pos,change)
          else if (!prior || prior.id!==change.id || prior.author!==change.author || prior.occurredAt!==change.occurredAt ||
              prior.thread!==change.thread || !isDeepStrictEqual(prior.content,change.content)) found.set(pos,null)
        } catch { found.set(pos,null) }
      }
    } catch { incomplete = true }
    const items: Change[] = []
    let verifiedUpTo = window.verifiedUpTo
    let sawGap = window.sawGap || incomplete
    for (let pos=window.start;pos<window.start+count;pos++) {
      const change=found.get(pos)
      if (!change) {
        incomplete=true
        sawGap=true
      } else {
        if (!sawGap) verifiedUpTo=pos
        const id=feishuId(row(change.raw).msg_id)
        if (id) {
          local.delete(id)
          verifiedIds.delete(id)
          verifiedIds.add(id)
        }
        if (change.occurredAt>=from && change.occurredAt<=to) items.push(change)
      }
    }
    while (verifiedIds.size > MAX_TRACKED_VERIFIED_IDS) {
      verifiedIds.delete(verifiedIds.values().next().value!)
    }
    // An absent slot might be inaccessible or withdrawn. No available row establishes which.
    const gaps = incomplete ? [gap] : []
    const start = window.start + count
    const next = start <= window.head ? this.continuation({ ...window, local, start, verifiedUpTo, sawGap, verifiedIds }) : undefined
    if (!next) {
      if (window.incompleteLocal) gaps.push({from,to,reason:localReadGap})
      for (const at of new Set(local.values())) gaps.push({from:at ?? from,to:at ?? to,reason:unverifiedLocalGap})
      const cursor: StreamCursor = { grant, lastPosition: verifiedUpTo, from, to, verifiedIds }
      this.cursors.set(room, cursor)
      this.persistCursor(room, cursor)
    }
    return {items,gaps,next}
  }
}
