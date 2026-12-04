import type { DatabaseSync } from 'node:sqlite'
import { availableMessageSQL } from './message-context.ts'
import type { Ref } from '../domain.ts'
import type { ChatSignal } from '../derive/chat-intake.ts'

export const chatMigration={id:'020-chat-intake',dependsOn:['012-message-context'],sql:
  'CREATE TABLE chat_work(scope TEXT NOT NULL, version TEXT NOT NULL, event TEXT NOT NULL REFERENCES events(id),'+
  ' received INTEGER NOT NULL, occurred TEXT NOT NULL, pos INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(scope,version,event));'+
  'CREATE TABLE chat_scans(scope TEXT NOT NULL,version TEXT NOT NULL,PRIMARY KEY(scope,version));'+
  'CREATE INDEX chat_work_pending ON chat_work(scope,done,version,retry_at,received);'+
  'CREATE TABLE chat_signals(scope TEXT NOT NULL,version TEXT NOT NULL,item TEXT NOT NULL,anchor TEXT NOT NULL REFERENCES events(id),'+
  ' root TEXT NOT NULL REFERENCES events(id),data TEXT NOT NULL,PRIMARY KEY(scope,version,anchor));'+
  'CREATE INDEX chat_signal_item ON chat_signals(scope,version,item);'}
export type SavedChatSignal={signal:ChatSignal,root:Ref,proofs:Ref[]}
export class ChatQueue {
  private db:DatabaseSync
  constructor(db:DatabaseSync){this.db=db}
  seed(scope:string,version:string,source:string,member:Ref,stream:Ref,now:number,from:number) {
    const inserted=this.db.prepare('INSERT OR IGNORE INTO chat_scans VALUES(?,?)').run(scope,version)
    if(!inserted.changes)return
    this.db.prepare(`INSERT OR IGNORE INTO chat_work(scope,version,event,received,occurred,pos)
      SELECT ?,?,e.id,?,e.occurred_at,CASE WHEN json_valid(json_extract(e.data,'$.cursor')) THEN
        coalesce(CAST(json_extract(json_extract(e.data,'$.cursor'),'$[1]') AS INTEGER),0) ELSE 0 END FROM events e JOIN stream_alias a ON a.alias=e.stream
      JOIN message_receipts r ON r.event=e.id
      WHERE e.kind='message.created' AND a.canonical=? AND r.connector=? AND r.session_owner=?
      AND e.occurred_at BETWEEN ? AND ? AND json_extract(e.data,'$.authorKind')='human'
      AND EXISTS(SELECT 1 FROM json_each(e.data,'$.content.blocks') b WHERE json_extract(b.value,'$.type')='text')
      AND NOT EXISTS(SELECT 1 FROM json_each(e.data,'$.content.blocks') b WHERE json_extract(b.value,'$.type')='card')
      AND ${availableMessageSQL}`).run(scope,version,now,stream,source,member,new Date(from).toISOString(),new Date(now).toISOString())
  }
  put(scope:string,version:string,event:Ref,received:number,occurred:string,pos:number) {
    this.db.prepare('INSERT OR IGNORE INTO chat_work(scope,version,event,received,occurred,pos) VALUES(?,?,?,?,?,?)')
      .run(scope,version,event,received,occurred,pos)
  }
  next(scope:string,now:number) {
    const row=this.db.prepare(
      'SELECT version,count(*) AS n,min(received) AS first,max(received) AS last FROM chat_work '+
      'WHERE scope=? AND done=0 AND retry_at<=? GROUP BY version ORDER BY min(received),version LIMIT 1').get(scope,now)
    if(row)return {version:String(row.version),due:Number(row.n)>=40?Number(row.first):Number(row.last)+120_000}
    const next=this.db.prepare('SELECT min(retry_at) AS at FROM chat_work WHERE scope=? AND done=0').get(scope)
    if(next?.at!=null)return {version:null,due:Number(next.at)}
  }
  batch(scope:string,version:string,now:number) {
    return this.db.prepare('SELECT event FROM chat_work WHERE scope=? AND version=? AND done=0 AND retry_at<=? ORDER BY occurred,pos,event LIMIT 40')
      .all(scope,version,now).map(r=>String(r.event) as Ref)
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
  needsRetry(scope:string,version:string) {
    return !!this.db.prepare('SELECT 1 FROM chat_work WHERE scope=? AND version=? AND done=0 AND retry_at>0 LIMIT 1').get(scope,version)
  }
  signals(scope:string,version:string,item?:string,asOf?:string):SavedChatSignal[] {
    return this.db.prepare('SELECT data FROM chat_signals WHERE scope=? AND version=? AND (? IS NULL OR item=?) AND (? IS NULL OR json_extract(data,\'$.signal.at\')<=?) ORDER BY json_extract(data,\'$.signal.at\'),json_extract(data,\'$.signal.position\'),anchor')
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
