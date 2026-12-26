import type { DatabaseSync } from 'node:sqlite'
import { availableMessageSQL } from './message-context.ts'
import type { SourceReceipt } from '../connectors/inbox-types.ts'
import type { Ref } from '../domain.ts'
import type { ChatSignal } from '../derive/chat-intake.ts'

import { chatMigration } from './migrations/index.ts'

export { chatMigration }
const classifiableSQL=`e.kind='message.created' AND json_extract(e.data,'$.authorKind')='human'
  AND EXISTS(SELECT 1 FROM json_each(e.data,'$.content.blocks') b JOIN json_each(b.value,'$.spans') span
    WHERE json_extract(b.value,'$.type')='text' AND trim(coalesce(json_extract(span.value,'$.text'),json_extract(span.value,'$.label'),''))!='')
  AND NOT EXISTS(SELECT 1 FROM json_each(e.data,'$.content.blocks') b WHERE json_extract(b.value,'$.type')='card')`
/** Messages that arrived live and that nobody has taken from the inbox. `failed`: taking them went wrong every time. */
export const liveArrivalsSQL=`SELECT status,failure_count,payload_json->>'$.receipt.connector' AS connector,payload_json->>'$.receipt.member' AS member,
  payload_json->>'$.receipt.version' AS version,payload_json->>'$.receipt.event' AS event,
  payload_json->>'$.receipt.stream' AS stream,payload_json->'$.receipt' AS receipt,received_at_ms AS received
  FROM inbox_entries WHERE owner=? AND status IN ('queued','leased','failed') AND payload_json->>'$.receipt.live'=1`
/** A recovered lease can still point to a message that was handled before the crash. */
export const unplacedLiveSQL=`SELECT a.* FROM (${liveArrivalsSQL}) a WHERE NOT EXISTS
  (SELECT 1 FROM reading_items i WHERE i.scope=? AND i.version=a.version AND i.event=a.event)`
export type SavedChatSignal={signal:ChatSignal,root:Ref,proofs:Ref[]}
export interface ChatBatching { idleMs: number; size: number }

export class ChatQueue {
  private db:DatabaseSync
  constructor(db:DatabaseSync){this.db=db}
  seed(scope:string,version:string,source:string,member:Ref,stream:Ref,now:number,from:number) {
    // Re-enabling intake can expose new account receipts even when this lane was seeded previously.
    this.db.prepare('INSERT OR IGNORE INTO chat_scans VALUES(?,?)').run(scope,version)
    this.db.prepare(`INSERT OR IGNORE INTO chat_work(scope,version,event,received,occurred,pos)
      SELECT ?,?,e.id,?,e.occurred_at,CASE WHEN json_valid(json_extract(e.data,'$.cursor')) THEN
        coalesce(CAST(json_extract(json_extract(e.data,'$.cursor'),'$[1]') AS INTEGER),0) ELSE 0 END FROM events e JOIN stream_alias a ON a.alias=e.stream
      JOIN message_receipts r ON r.event=e.id
      WHERE a.canonical=? AND r.connector=? AND r.session_owner=? AND e.occurred_at BETWEEN ? AND ?
      AND ${classifiableSQL}
      AND ${availableMessageSQL}`).run(scope,version,now,stream,source,member,new Date(from).toISOString(),new Date(now).toISOString())
  }
  put(scope:string,version:string,event:Ref,received:number,occurred:string,pos:number) {
    this.db.prepare('INSERT OR IGNORE INTO chat_work(scope,version,event,received,occurred,pos) VALUES(?,?,?,?,?,?)')
      .run(scope,version,event,received,occurred,pos)
  }
  /** What arrived live in this conversation and has no place in the reading queue yet. */
  liveArrivals(owner:string,connector:string,member:Ref,version:string,stream:Ref,scope:string) {
    return this.db.prepare(`SELECT receipt,received FROM (${unplacedLiveSQL}) a WHERE connector=? AND member=? AND stream=?
      AND NOT EXISTS (SELECT 1 FROM reading_items i WHERE i.scope=? AND i.version=? AND i.event=a.event)`)
      .all(owner,scope,connector,member,stream,scope,version)
      .map(row=>({receipt:JSON.parse(String(row.receipt)) as SourceReceipt,received:Number(row.received)}))
  }
  /** Whether Core stored this message as arriving live: it is in the live lane, or still in the inbox on its way there. */
  arrivedLive(owner:string,connector:string,member:Ref,version:string,event:Ref) {
    return !!this.db.prepare(`SELECT 1 FROM reading_items WHERE owner=? AND event=? AND source=? AND member=? AND version=? AND lane='live'
      UNION ALL SELECT 1 FROM (${liveArrivalsSQL}) WHERE event=? AND connector=? AND member=? AND version=? LIMIT 1`)
      .get(owner,event,connector,member,version,owner,event,connector,member,version)
  }
  /** A batch is due once `size` messages wait, or `idleMs` after the last one. */
  next(scope:string,version:string,now:number,{idleMs,size}:ChatBatching) {
    const row=this.db.prepare(
      'SELECT version,count(*) AS n,min(received) AS first,max(received) AS last FROM chat_work '+
      'WHERE scope=? AND version=? AND done=0 AND retry_at<=? GROUP BY version').get(scope,version,now)
    if(row)return {version:String(row.version),due:Number(row.n)>=size?Number(row.first):Number(row.last)+idleMs}
    const next=this.db.prepare('SELECT min(retry_at) AS at FROM chat_work WHERE scope=? AND version=? AND done=0').get(scope,version)
    if(next?.at!=null)return {version:null,due:Number(next.at)}
  }
  batch(scope:string,version:string,now:number,size:number) {
    return this.db.prepare('SELECT event FROM chat_work WHERE scope=? AND version=? AND done=0 AND retry_at<=? ORDER BY occurred,pos,event LIMIT ?')
      .all(scope,version,now,size).map(r=>String(r.event) as Ref)
  }
  preceding(scope:string,version:string,at:string,position:number,first:Ref) {
    return this.db.prepare('SELECT event FROM chat_work WHERE scope=? AND version=? AND (occurred,pos,event)<(?,?,?) ORDER BY occurred DESC,pos DESC,event DESC LIMIT 10')
      .all(scope,version,at,position,first).reverse().map(r=>String(r.event) as Ref)
  }
  ownThread(scope:string,version:string,thread:Ref,at:string) {
    const row=this.db.prepare("SELECT w.event FROM chat_work w JOIN events e ON e.id=w.event WHERE w.scope=? AND w.version=? AND w.occurred<=? "+
      "AND json_extract(e.data,'$.isSelf')=1 AND (w.event=? OR json_extract(e.data,'$.thread')=?) ORDER BY w.occurred,w.event LIMIT 1")
      .get(scope,version,at,thread,thread)
    return row?.event as Ref|undefined
  }
  hasUnclassified(scope:string,version:string) {
    return !!this.db.prepare(`SELECT 1 FROM chat_work w JOIN events e ON w.event=e.id JOIN stream_alias a ON a.alias=e.stream WHERE w.scope=? AND w.version=?
      AND w.done=0 AND ${availableMessageSQL} LIMIT 1`).get(scope,version)
  }
  covered(scope:string,version:string,connector:string,owner:Ref,stream:Ref,first:number,head:number) {
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(head) || first<1 || head<first) return false
    const row=this.db.prepare(`WITH positions AS (
      SELECT CASE WHEN json_valid(json_extract(e.data,'$.cursor')) THEN CAST(json_extract(json_extract(e.data,'$.cursor'),'$[1]') AS INTEGER) END AS pos,
        CASE WHEN ${classifiableSQL} AND ${availableMessageSQL} THEN EXISTS (
          SELECT 1 FROM chat_work w WHERE w.scope=? AND w.version=? AND w.event=e.id AND w.done=1) ELSE 1 END AS processed
      FROM message_receipts r JOIN events e ON e.id=r.event JOIN stream_alias a ON a.alias=e.stream
      WHERE r.connector=? AND r.session_owner=? AND a.canonical=?)
      SELECT count(*) AS n,count(DISTINCT pos) AS unique_n,min(processed) AS processed FROM positions WHERE pos BETWEEN ? AND ?`)
      .get(scope,version,connector,owner,stream,first,head)
    return row?.n===head-first+1 && row.unique_n===row.n && row.processed===1
  }
  needsRetry(scope:string,version:string) {
    return !!this.db.prepare('SELECT 1 FROM chat_work WHERE scope=? AND version=? AND done=0 AND retry_at>0 LIMIT 1').get(scope,version)
  }
  items(scopes:readonly string[]) {
    if(!scopes.length)return []
    return this.db.prepare('SELECT DISTINCT item FROM chat_signals WHERE scope IN ('+scopes.map(()=>'?').join(',')+')')
      .all(...scopes).map(row=>String(row.item))
  }
  hasItem(scope:string,item:string) {
    return !!this.db.prepare('SELECT 1 FROM chat_signals WHERE scope=? AND item=? LIMIT 1').get(scope,item)
  }
  /** 本人名下记着这件事的会话。来源被移除时阅读记录一并删掉，这里就查不到了。 */
  scopesOf(owner:string,item:string) {
    return this.db.prepare(`SELECT DISTINCT c.scope FROM chat_signals c JOIN reading_items i
      ON i.scope=c.scope AND i.version=c.version AND i.event=c.root WHERE i.owner=? AND c.item=?`)
      .all(owner,item).map(row=>String(row.scope))
  }
  roots(scope:string,version:string) {
    return this.db.prepare('SELECT data FROM chat_signals WHERE scope=? AND version=? AND root=anchor')
      .all(scope,version).map(row=>JSON.parse(String(row.data)) as SavedChatSignal)
  }
  atAnchor(scope:string,version:string,anchor:Ref):SavedChatSignal|undefined {
    const row=this.db.prepare('SELECT data FROM chat_signals WHERE scope=? AND version=? AND anchor=?').get(scope,version,anchor)
    return row && JSON.parse(String(row.data))
  }
  affected(scope:string,version:string,ref:Ref) {
    return this.db.prepare("SELECT DISTINCT item FROM chat_signals WHERE scope=? AND version=? AND (root=? OR anchor=? OR EXISTS "+
      "(SELECT 1 FROM json_each(data,'$.proofs') WHERE value=?))").all(scope,version,ref,ref,ref).map(row=>String(row.item))
  }
  signals(scope:string,version:string,item?:string,asOf?:string):SavedChatSignal[] {
    return this.db.prepare(`SELECT data FROM chat_signals s WHERE scope=? AND version=? AND (? IS NULL OR item=?)
      AND (? IS NULL OR json_extract(data,'$.signal.at')<=?)
      AND (json_extract(data,'$.signal.progress') IS NULL OR NOT EXISTS (
        SELECT 1 FROM obligation_actions a WHERE a.obligation=s.item AND a.chat_scope=s.scope AND a.chat_version=s.version
          AND a.chat_root=s.root AND a.payload->>'action'='undo_progress' AND a.payload->>'event'=s.anchor))
      ORDER BY json_extract(data,'$.signal.at'),json_extract(data,'$.signal.position'),anchor`)
      .all(scope,version,item ?? null,item ?? null,asOf ?? null,asOf ?? null).map(r=>JSON.parse(String(r.data)) as SavedChatSignal)
  }
  save(scope:string,version:string,item:SavedChatSignal) {
    this.db.prepare('INSERT OR IGNORE INTO chat_signals(scope,version,item,anchor,root,data) VALUES(?,?,?,?,?,?)')
      .run(scope,version,item.signal.item,item.signal.anchor,item.root,JSON.stringify(item))
  }
  finish(scope:string,version:string,refs:readonly Ref[],retryAt?:number) {
    const stmt=this.db.prepare('UPDATE chat_work SET done=?,retry_at=? WHERE scope=? AND version=? AND event=?')
    for(const ref of refs)stmt.run(retryAt===undefined?1:0,retryAt ?? 0,scope,version,ref)
  }
}
