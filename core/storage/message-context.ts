import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import type { SourceHooks } from '../connectors/source-hooks.ts'
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { formatRef, parseRef, plainText, publicChangeSchema, type Block, type Change, type MessageContent, type Ref } from '../domain.ts'

import { contextMigration } from './migrations/index.ts'

export interface PlatformMessageContextHook {
  resolveWithdrawal?(row: Change, ref: ReturnType<typeof parseRef>): Ref | undefined
  enrichArchivedEvent?(item: Change, data: Record<string, unknown>, id: ReturnType<typeof parseRef>): Change
}

export { contextMigration }
export interface ContextGrant { connector: string, sessionOwner: Ref }
export type MayRead = (event: Change) => boolean

// Every public transcript query uses alias e for the event and alias a for its resolved stream.
export const availableMessageSQL = `NOT EXISTS(SELECT 1 FROM message_withdrawals m JOIN stream_alias s ON s.alias=m.stream
  WHERE m.target=e.id AND s.canonical=a.canonical)`
// An edit withdraws the revision it replaces. The message as it reads now is the newest edit's content in its
// original place, until it is recalled.
export const latestEditSQL = `SELECT x.data FROM events x WHERE x.stream=e.stream AND x.kind='message.edited'
  AND x.data->>'target'=e.id AND json_type(x.data,'$.content')='object' ORDER BY x.occurred_at DESC, x.rowid DESC LIMIT 1`
export const currentMessageSQL = `(${availableMessageSQL} OR (EXISTS(${latestEditSQL}) AND NOT EXISTS(SELECT 1 FROM events x
  WHERE x.stream=e.stream AND x.kind='message.recalled' AND x.data->>'target'=e.id)))`

/** What a message says. A mention counts by whom it names: its label depends on the names known at delivery. */
function saying(content: MessageContent): string {
  const unlabelled = (block: Block): Block => block.type === 'text'
    ? { ...block, spans: block.spans.map(span => span.type === 'mention' ? { ...span, label: span.ref } : span) }
    : block.type === 'card' ? { ...block, body: block.body.map(unlabelled) } : block
  return JSON.stringify(content.blocks.map(unlabelled))
}

function resentRevision(at: string, text: string) {
  return Date.parse(at) + '.' + createHash('sha256').update(text).digest('hex').slice(0, 12)
}

/** Only the archive's own replacement can use the creation ID as its source witness. */
export function isResentEdit(row: Change) {
  return row.kind === 'message.edited' && !!row.content && !!row.target && row.id === `${row.target}@${row.rev}` &&
    row.rev === resentRevision(row.occurredAt, saying(row.content))
}

/** Content of the newest edit returned by latestEditSQL, if any. */
export function editedContent(data: unknown) {
  return typeof data === 'string' ? publicChangeSchema.safeParse(JSON.parse(data)).data?.content : undefined
}

export function withdrawal(row: Change, hooks?: SourceHooks): Ref | undefined {
  if (row.kind !== 'message.recalled' && row.kind !== 'message.edited') return
  if (row.target) return row.target
  const ref = parseRef(row.id)
  const hook = hooks?.messageContext.get(ref.platform)
  const resolved = hook?.resolveWithdrawal?.(row, ref)
  if (resolved) return resolved
  return row.id
}

function archivedEvent(raw: string, hooks?: SourceHooks): Change {
  const data = JSON.parse(raw) as Record<string, unknown>
  let item = publicChangeSchema.parse(data)
  const id = parseRef(item.id)
  const hook = hooks?.messageContext.get(id.platform)
  if (hook?.enrichArchivedEvent) {
    item = hook.enrichArchivedEvent(item, data, id)
  }
  return item
}

function visibleText(block: Block): string {
  if (block.type === 'quote') return '〔引用消息〕'
  if (block.type === 'card') return [block.title,...block.body.map(visibleText),
    ...block.fields.map(f=>f.label+' '+f.value),...block.links.map(l=>l.label)].filter(Boolean).join('\n')
  if (block.type === 'image') return block.alt || '〔图片〕'
  return plainText({blocks:[block]})
}

export class MessageArchive {
  private db: DatabaseSync
  private readonly hooks?: SourceHooks
  constructor(db: DatabaseSync, hooks?: SourceHooks) { this.db = db; this.hooks = hooks }
  label(grant: ContextGrant,ref: Ref,label: string) {
    this.db.prepare('INSERT INTO account_labels VALUES(?,?,?,?) ON CONFLICT(connector,session_owner,ref) DO UPDATE SET label=excluded.label')
      .run(grant.connector,grant.sessionOwner,ref,label)
  }
  /** The newest receipt. Receipts are only added, so this tells whether any message arrived. */
  lastReceipt(): number {
    return Number(this.db.prepare('SELECT coalesce(max(rowid), 0) AS id FROM message_receipts').get()?.id)
  }

  /** Streams that received messages after one receipt, up to another, with the time of the earliest of them. */
  receivedSince(after: number, upTo: number): Array<{ stream: Ref, first: string }> {
    return this.db.prepare(`SELECT e.stream, min(e.occurred_at) AS first FROM message_receipts r
      JOIN events e ON e.id=r.event WHERE r.rowid>? AND r.rowid<=? GROUP BY e.stream`).all(after, upTo)
      .map(row => ({ stream: String(row.stream) as Ref, first: String(row.first) }))
  }

  accountName(grant: ContextGrant, ref: Ref) {
    const row=this.db.prepare('SELECT label FROM account_labels WHERE connector=? AND session_owner=? AND ref=?').get(grant.connector,grant.sessionOwner,ref)
    return String(row?.label || parseRef(ref).nativeId)
  }
  /** A message sent again under its id with different content, from a source that reports no edit of its own, is an
   * edit. The source gives no edit time, so it is dated when Core saw it. */
  resentEdit(row: Change, at: string): Change | undefined {
    if (row.kind !== 'message.created' || !row.content) return
    const stored = this.db.prepare(`SELECT e.stream, e.kind, e.data, (${latestEditSQL}) AS edit FROM events e WHERE e.id=?`).get(row.id)
    if (!stored || stored.kind !== 'message.created' || stored.stream !== row.stream) return
    const current = editedContent(stored.edit) ?? editedContent(stored.data)
    const text = saying(row.content)
    if (!current || text === saying(current)) return
    const rev = resentRevision(at, text)
    return { ...row, id: `${row.id}@${rev}`, kind: 'message.edited', target: row.id, rev, occurredAt: at }
  }
  // Called with the event insert inside its transaction. A legacy row gains an account receipt only on matching redelivery.
  record(source: string, owner: Ref | undefined, row: Change, canonical: Ref, inserted: boolean) {
    const target = withdrawal(row, this.hooks)
    if (target) this.db.prepare('INSERT OR IGNORE INTO message_withdrawals VALUES(?,?)').run(target,row.stream)
    if (!owner || (row.kind !== 'message.created' && row.kind !== 'source.observed')) return false
    if (!inserted) {
      if (row.kind === 'source.observed' && parseRef(row.id).platform === 'source') {
        const original = this.event(row.id, row.kind)
        if (!original || original.stream !== canonical || original.author !== row.author ||
            original.rev !== row.rev || original.occurredAt !== row.occurredAt ||
            !isDeepStrictEqual(original.content,row.content)) throw new Error('Conflicting immutable observation')
      }
      if (this.received(row.id,{connector:source,sessionOwner:owner})) return false
      const existing = this.event(row.id, row.kind)
      if (!existing || existing.stream !== canonical) return false
      const semantic = (item:Change) => ({...publicChangeSchema.parse(item),cursor:undefined,isSelf:undefined,stream:canonical})
      if (!isDeepStrictEqual(semantic(existing),semantic(row))) return false
    }
    const canEnroll=inserted || !!this.db.prepare('SELECT 1 FROM message_receipts WHERE event=? LIMIT 1').get(row.id)
    const added=this.db.prepare('INSERT OR IGNORE INTO message_receipts VALUES(?,?,?,?)').run(row.id,source,owner,Number(row.isSelf)).changes
    return !!added && canEnroll
  }
  queueProjection(source: string, member: Ref, version: string, row: Change, at: number, live = false): void {
    this.db.prepare(`INSERT OR IGNORE INTO pending_inbound_projections(source, member, grant_version, stream, event, received_at, live)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(source, member, version, row.stream, row.id, at, Number(live))
  }
  pendingProjections(stream: Ref, source: string, member: Ref, version: string) {
    return this.db.prepare(`SELECT event,received_at,live FROM pending_inbound_projections
      WHERE stream=? AND source=? AND member=? AND grant_version=? ORDER BY received_at, rowid`)
      .all(stream, source, member, version).map(row => ({ id: row.event as Ref, at: Number(row.received_at), live: row.live === 1 }))
  }
  finishProjection(source: string, member: Ref, event: Ref): void {
    this.db.prepare('DELETE FROM pending_inbound_projections WHERE source=? AND member=? AND event=?').run(source, member, event)
  }
  hasPendingProjectionForEvent(event: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM pending_inbound_projections WHERE event=? LIMIT 1').get(event)
  }
  received(ref: Ref, grant: ContextGrant) {
    return !!this.db.prepare('SELECT 1 FROM message_receipts WHERE event=? AND connector=? AND session_owner=?')
      .get(ref,grant.connector,grant.sessionOwner)
  }
  withdrawn(ref:Ref,stream:Ref) {
    return !!this.db.prepare('SELECT 1 FROM message_withdrawals m JOIN stream_alias a ON a.alias=m.stream WHERE m.target=? AND a.canonical=?').get(ref,stream)
  }
  // A recall hides the body, but cannot undo a read that already contributed to this draft.
  citedStreams(events: ReadonlySet<string>): Ref[] {
    if (!events.size) return []
    return this.db.prepare(`SELECT DISTINCT coalesce(a.canonical, e.stream) AS stream
      FROM events e LEFT JOIN stream_alias a ON a.alias=e.stream
      WHERE e.kind='message.created' AND e.id IN (SELECT value FROM json_each(?))
      ORDER BY stream`).all(JSON.stringify([...events])).map(row => row.stream as Ref)
  }
  event(ref: Ref, kind: 'message.created' | 'source.observed' = 'message.created'): Change | null {
    const row = this.db.prepare(`SELECT e.data,a.canonical FROM events e JOIN stream_alias a ON a.alias=e.stream
      WHERE e.id=? AND e.kind=? AND ${availableMessageSQL}`).get(ref,kind)
    return row ? {...archivedEvent(String(row.data), this.hooks),stream:row.canonical as Ref} : null
  }
  forProjection(ref: Ref, grant: ContextGrant): Change | null {
    const row = this.db.prepare(`SELECT e.data, a.canonical, r.own FROM events e
      JOIN stream_alias a ON a.alias=e.stream JOIN message_receipts r ON r.event=e.id
      WHERE e.id=? AND r.connector=? AND r.session_owner=?
      AND e.kind IN ('message.created','source.observed') AND ${availableMessageSQL}`)
      .get(ref, grant.connector, grant.sessionOwner)
    return row ? { ...archivedEvent(String(row.data), this.hooks), stream:row.canonical as Ref, isSelf:Boolean(row.own) } : null
  }
  /** The message as this account reads it now (see currentMessageSQL), or null. */
  current(ref: Ref, grant: ContextGrant): Change | null {
    const row = this.db.prepare(`SELECT e.data, a.canonical, r.own, (${latestEditSQL}) AS edit FROM events e
      JOIN stream_alias a ON a.alias=e.stream JOIN message_receipts r ON r.event=e.id AND r.connector=? AND r.session_owner=?
      WHERE e.id=? AND e.kind='message.created' AND ${currentMessageSQL}`).get(grant.connector, grant.sessionOwner, ref)
    if (!row) return null
    const content = editedContent(row.edit)
    return { ...archivedEvent(String(row.data), this.hooks), ...(content && { content }),
      stream: row.canonical as Ref, isSelf: Boolean(row.own) }
  }
  forAccount(ref:Ref, grant:ContextGrant, legacy=false):Change | null {
    const event=this.event(ref)
    if (!event) return null
    const receipt=this.db.prepare('SELECT own FROM message_receipts WHERE event=? AND connector=? AND session_owner=?')
      .get(ref,grant.connector,grant.sessionOwner)
    return receipt?{...event,isSelf:Boolean(receipt.own)}:legacy?event:null
  }
  related(event: Ref, owner: string) {
    return this.db.prepare(`SELECT d.id FROM decision_evidence e JOIN decisions d ON d.id=e.decision JOIN watches w ON w.id=d.watch_id
      WHERE e.ref=? AND w.owner=? ORDER BY d.id DESC`).all(event,owner).map(r=>Number(r.id))
  }
  obligations(event: Ref, stream: Ref, allowed: (id: string) => boolean) {
    return UnifiedLoopLedger.obligationsForMessage(this.db, event, stream).filter(allowed)
  }
  window(stream: Ref, ref: Ref, grant: ContextGrant, mayRead: MayRead, radius: number, legacyAnchor = false) {
    const anchor=this.forAccount(ref,grant,legacyAnchor)
    if (!anchor || anchor.stream!==stream || !mayRead(anchor)) return null
    const output = (item: Change) => {
      return {id:item.id,stream,author:item.author,name:this.accountName(grant,item.author),
        own:item.isSelf,role:item.authorKind,at:Date.parse(item.occurredAt),text:item.content?.blocks.map(visibleText).join('\n') ?? ''}
    }
    const aliases=this.db.prepare('SELECT alias FROM stream_alias WHERE canonical=?').all(stream).map(row=>String(row.alias))
    const side = (before:boolean) => {
      const dir=before?'DESC':'ASC', op=before?'<':'>'
      // Seek on the existing (stream,kind,time,id) index separately for each historical alias.
      const query=this.db.prepare(`SELECT e.data,r.own FROM events e JOIN stream_alias a ON a.alias=e.stream
        JOIN message_receipts r ON r.event=e.id AND r.connector=? AND r.session_owner=?
        WHERE e.stream=? AND e.kind='message.created' AND (e.occurred_at,e.id) ${op} (?,?)
        AND ${availableMessageSQL} ORDER BY e.occurred_at ${dir},e.id ${dir} LIMIT 32`)
      const visible=aliases.flatMap(alias=>{
        const nearest:Change[]=[]
        let time=anchor.occurredAt, cursor=ref
        while (nearest.length<=radius) {
          const rows=query.all(grant.connector,grant.sessionOwner,alias,time,cursor)
          for (const record of rows) {
            const item={...publicChangeSchema.parse(JSON.parse(String(record.data))),stream,isSelf:Boolean(record.own)}
            time=item.occurredAt; cursor=item.id
            if (mayRead(item)) nearest.push(item)
            if (nearest.length>radius) break
          }
          if (rows.length<32) break
        }
        return nearest
      }).sort((x,y)=>{
        const [a,b]=before?[y,x]:[x,y]
        if (a.occurredAt!==b.occurredAt) return a.occurredAt<b.occurredAt?-1:1
        return Buffer.compare(Buffer.from(a.id),Buffer.from(b.id))
      })
      const items=visible.slice(0,radius)
      const next=visible.length>radius?visible[Math.max(0,radius-1)]!.id:null
      return {items:before?items.reverse():items,next}
    }
    const older=side(true), newer=side(false)
    const items=[...older.items,anchor,...newer.items]
    const first=items[0]!, last=items.at(-1)!
    const gaps=this.db.prepare(`SELECT DISTINCT max(g.occurred_at,?) AS "from",min(g.until_at,?) AS "to" FROM gaps g JOIN stream_alias a ON a.alias=g.stream
      WHERE g.connector=(SELECT storage_key FROM account_checkpoints WHERE connector=? AND session_owner=?)
      AND a.canonical=? AND g.occurred_at<=? AND g.until_at>=? ORDER BY g.occurred_at`)
      .all(first.occurredAt,last.occurredAt,grant.connector,grant.sessionOwner,stream,last.occurredAt,first.occurredAt)
      .map(row=>({from:String(row.from),to:String(row.to)}))
    return {stream,title:this.accountName(grant,stream),event:ref,items:items.map(output),gaps,
      before:older.next,after:newer.next}
  }
}
