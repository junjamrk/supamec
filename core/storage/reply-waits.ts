import type { DatabaseSync } from 'node:sqlite'
import { businessEpoch,type ChatActionScope } from './snoozes.ts'
import { availableMessageSQL, type ContextGrant } from './message-context.ts'
import { parseRef,publicChangeSchema, messageRefSchema,participantRefSchema,streamSchema,type Ref,type Change } from '../domain.ts'

// On an older archive the leading quote is usable only with the transport's actual parent.
// The caller verifies this candidate against a fresh direct-parent ID from the source.
const parentSQL = `coalesce(json_extract(data,'$.replyTo'), CASE
  WHEN json_extract(data,'$.raw.parent_id') IS NOT NULL AND CAST(json_extract(data,'$.raw.parent_id') AS TEXT) NOT IN ('','0')
  AND json_extract(data,'$.content.blocks[0].type')='quote' THEN json_extract(data,'$.content.blocks[0].ref') END)`
export const replyTablesSql=`CREATE TABLE reply_waits(owner TEXT NOT NULL,request_id TEXT NOT NULL,obligation TEXT NOT NULL,
    binding TEXT NOT NULL,grant_version TEXT NOT NULL,connector TEXT NOT NULL,session_owner TEXT NOT NULL,
    stream TEXT NOT NULL,root TEXT NOT NULL,intermediate TEXT,anchor TEXT NOT NULL,peer TEXT NOT NULL,
    head_position INTEGER NOT NULL,matched TEXT,matched_at INTEGER,PRIMARY KEY(owner,request_id),
    FOREIGN KEY(owner,request_id) REFERENCES obligation_actions(owner,request_id));
  CREATE TABLE reply_wait_checks(owner TEXT NOT NULL,request_id TEXT NOT NULL,seq INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,confirmed INTEGER NOT NULL,event TEXT REFERENCES events(id),
    CHECK((confirmed=1 AND event IS NOT NULL) OR (confirmed=0 AND event IS NULL)),FOREIGN KEY(owner,request_id) REFERENCES reply_waits(owner,request_id));
  CREATE INDEX reply_wait_checks_request ON reply_wait_checks(owner,request_id,at);
  CREATE INDEX reply_wait_parent ON reply_waits(connector,session_owner,stream,anchor,peer);`
export const replyWaitMigration={id:'019-reply-waits',dependsOn:['018-obligation-actions','012-message-context'],sql:`
  CREATE INDEX event_direct_replies ON events(${parentSQL},occurred_at,id) WHERE kind='message.created';
  ${replyTablesSql}`}

export interface ReplyBinding extends ContextGrant {
  binding:string,grantVersion:string,stream:Ref,root:Ref,intermediate:Ref|null,anchor:Ref,peer:Ref
}

export type ReplyWaitStatus = 'waiting' | 'verified' | 'answered_unverified'

export interface ReplyWaitOutcome {
  owner: string
  requestId: string
  obligation: string
  status: ReplyWaitStatus
  event: Ref | null
  reason: string
  updatedAt: number
}

/**
 * Classifies whether a reply message contains only image/screenshot content with no substantive text.
 * Image/screenshot-only replies on reply waits MUST NOT falsely auto-close obligations as `done`,
 * and instead record/surface as `answered_unverified`.
 */
export function isImageOnlyReply(event: Change): boolean {
  const blocks = event.content?.blocks ?? []
  let hasImage = false
  let hasSubstantiveText = false
  for (const block of blocks) {
    if (block.type === 'quote' || block.type === 'system') continue
    if (block.type === 'image') {
      hasImage = true
      continue
    }
    if (block.type === 'file' || block.type === 'card') {
      hasSubstantiveText = true
      continue
    }
    if (block.type === 'text') {
      const txt = block.spans.map(s => s.type === 'text' ? s.text : s.label).join('').trim()
      if (txt && !/^(?:\[图片\]|〔图片〕|\[截图\]|〔截图〕)$/u.test(txt)) {
        hasSubstantiveText = true
      }
    }
  }
  if (!hasImage && !hasSubstantiveText && event.raw && typeof event.raw === 'object' && !Array.isArray(event.raw)) {
    const msgType = String((event.raw as Record<string, unknown>).msg_type_name ?? '').toUpperCase()
    if (msgType === 'IMAGE') hasImage = true
  }
  return hasImage && !hasSubstantiveText
}

export function classifyReplyEvent(event: Change): 'text' | 'answered_unverified' {
  return isImageOnlyReply(event) ? 'answered_unverified' : 'text'
}

export class ReplyWaits {
  private db:DatabaseSync
  constructor(db:DatabaseSync){this.db=db}
  private ensureOutcomesTable() {
    this.db.exec(`CREATE TABLE IF NOT EXISTS reply_wait_outcomes (
      owner TEXT NOT NULL,
      request_id TEXT NOT NULL,
      obligation TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('waiting','verified','answered_unverified')),
      event TEXT,
      reason TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (owner, request_id)
    );
    CREATE INDEX IF NOT EXISTS reply_wait_outcomes_ob ON reply_wait_outcomes(owner, obligation, updated_at DESC);`)
  }
  roots(entity:string,stream:string) {
    return this.db.prepare(`SELECT DISTINCT e.id,e.occurred_at FROM signals s JOIN signal_events se ON se.signal_id=s.id
      JOIN events e ON e.id=se.event JOIN stream_alias a ON a.alias=e.stream WHERE s.entity_key=? AND a.canonical=?
      AND ${availableMessageSQL} ORDER BY e.occurred_at DESC,e.id DESC LIMIT 24`).all(entity,stream).map(r=>messageRefSchema.parse(r.id))
  }
  children(parent:Ref,stream:Ref,grant:ContextGrant,own:boolean,peer?:string,after?:number,exact?:Ref):Change[] {
    const expr=parentSQL.replaceAll('json_extract(data,','json_extract(e.data,')
    const rows=this.db.prepare(`SELECT e.data,a.canonical,r.own FROM events e JOIN stream_alias a ON a.alias=e.stream
      JOIN message_receipts r ON r.event=e.id WHERE e.kind='message.created' AND ${expr}=? AND a.canonical=?
      AND r.connector=? AND r.session_owner=? AND r.own=? AND ${availableMessageSQL}
      AND (? IS NULL OR json_extract(e.data,'$.author')=?) AND e.occurred_at>? AND (? IS NULL OR e.id=?)
      ORDER BY e.occurred_at DESC,e.id DESC LIMIT ?`)
      .all(parent,stream,grant.connector,grant.sessionOwner,Number(own),peer ?? null,peer ?? null,after===undefined?'':new Date(after).toISOString(),exact ?? null,exact ?? null,peer ? -1 : 24)
    return rows.map(r=>({...publicChangeSchema.parse(JSON.parse(String(r.data))),stream:streamSchema.parse(r.canonical),isSelf:Boolean(r.own),replyTo:parent}))
  }
  save(owner:string,obligation:string,requestId:string,b:ReplyBinding,head:number) {
    this.db.prepare(`INSERT INTO reply_waits(owner,request_id,obligation,binding,grant_version,connector,session_owner,stream,root,intermediate,anchor,peer,head_position)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(owner,requestId,obligation,b.binding,b.grantVersion,b.connector,b.sessionOwner,b.stream,b.root,b.intermediate,b.anchor,b.peer,head)
  }
  private decodeBinding(r:Record<string,unknown>):ReplyBinding {
    return {binding:String(r.binding),grantVersion:String(r.grant_version),connector:String(r.connector),
      sessionOwner:participantRefSchema.parse(r.session_owner),stream:streamSchema.parse(r.stream),root:messageRefSchema.parse(r.root),
      intermediate:r.intermediate===null?null:messageRefSchema.parse(r.intermediate),anchor:messageRefSchema.parse(r.anchor),peer:participantRefSchema.parse(r.peer)}
  }
  proof(owner:string,obligation:string,seq:number) {
    const r=this.db.prepare(`SELECT w.*,c.event FROM reply_wait_checks c JOIN reply_waits w USING(owner,request_id)
      WHERE c.seq=? AND c.confirmed=1 AND w.owner=? AND w.obligation=?`).get(seq,owner,obligation)
    if(r)return {binding:this.decodeBinding(r),event:messageRefSchema.parse(r.event)}
  }
  rawAnswers(bound:ReplyBinding,head:number,started:number,at:number):Change[] {
    return this.children(bound.anchor,bound.stream,bound,false,bound.peer,Math.floor(started/1000)*1000-1)
      .flatMap(event=>{
        if(event.authorKind!=='human' || !event.cursor || Date.parse(event.occurredAt)>at)return []
        const cursor:unknown=JSON.parse(event.cursor)
        if(!Array.isArray(cursor) || cursor[0]!==parseRef(bound.stream).nativeId || cursor[2]!==event.id)return []
        const position=Number(cursor[1])
        return Number.isSafeInteger(position) && position>head?[{event,position}]:[]
      }).sort((a,b)=>a.position-b.position).map(r=>r.event)
  }
  evaluateAnswers(bound:ReplyBinding,head:number,started:number,at:number):{status:ReplyWaitStatus,verified:Change[],unverified:Change[]} {
    const all=this.rawAnswers(bound,head,started,at)
    const verified:Change[]=[]
    const unverified:Change[]=[]
    for(const event of all) {
      if(isImageOnlyReply(event)) unverified.push(event)
      else verified.push(event)
    }
    const status:ReplyWaitStatus=verified.length>0?'verified':unverified.length>0?'answered_unverified':'waiting'
    return {status,verified,unverified}
  }
  answers(bound:ReplyBinding,head:number,started:number,at:number) {
    return this.evaluateAnswers(bound,head,started,at).verified
  }
  unverifiedAnswers(bound:ReplyBinding,head:number,started:number,at:number) {
    return this.evaluateAnswers(bound,head,started,at).unverified
  }
  recordOutcome(owner:string,obligation:string,requestId:string,status:ReplyWaitStatus,event:Ref|null,reason:string,at:number):ReplyWaitOutcome {
    this.ensureOutcomesTable()
    this.db.prepare(`INSERT INTO reply_wait_outcomes(owner,request_id,obligation,status,event,reason,updated_at)
      VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(owner,request_id) DO UPDATE SET
        status=excluded.status, event=excluded.event, reason=excluded.reason, updated_at=excluded.updated_at`)
      .run(owner,requestId,obligation,status,event,reason,at)
    return {owner,requestId,obligation,status,event,reason,updatedAt:at}
  }
  getOutcome(owner:string,obligation:string,requestId?:string):ReplyWaitOutcome|null {
    this.ensureOutcomesTable()
    const row=requestId
      ? this.db.prepare('SELECT * FROM reply_wait_outcomes WHERE owner=? AND request_id=?').get(owner,requestId)
      : this.db.prepare('SELECT * FROM reply_wait_outcomes WHERE owner=? AND obligation=? ORDER BY updated_at DESC LIMIT 1').get(owner,obligation)
    if(!row)return null
    return {
      owner:String(row.owner),
      requestId:String(row.request_id),
      obligation:String(row.obligation),
      status:String(row.status) as ReplyWaitStatus,
      event:row.event==null?null:messageRefSchema.parse(String(row.event)),
      reason:String(row.reason),
      updatedAt:Number(row.updated_at),
    }
  }
  listUnverifiedByOwner(owner:string):Map<string,ReplyWaitOutcome> {
    this.ensureOutcomesTable()
    const rows=this.db.prepare(`SELECT * FROM reply_wait_outcomes WHERE owner=? AND status='answered_unverified' ORDER BY updated_at DESC`).all(owner)
    const map=new Map<string,ReplyWaitOutcome>()
    for(const row of rows) {
      const ob=String(row.obligation)
      if(map.has(ob))continue
      map.set(ob,{
        owner:String(row.owner),
        requestId:String(row.request_id),
        obligation:ob,
        status:'answered_unverified',
        event:row.event==null?null:messageRefSchema.parse(String(row.event)),
        reason:String(row.reason),
        updatedAt:Number(row.updated_at),
      })
    }
    return map
  }
  chatAffected(scope:string,version:string,ref:Ref,peer?:Ref) {
    const condition=peer?'w.anchor=? AND w.peer=?':'(w.root=? OR w.intermediate=? OR w.anchor=? OR w.matched=?)'
    return this.db.prepare('SELECT w.obligation FROM reply_waits w JOIN obligation_actions a USING(owner,request_id) WHERE a.chat_scope=? AND a.chat_version=? AND '+
      condition+' AND a.seq=(SELECT max(n.seq) FROM obligation_actions n WHERE n.obligation=w.obligation AND n.chat_scope IS a.chat_scope AND n.chat_version IS a.chat_version AND n.chat_root IS a.chat_root)')
      .all(scope,version,...(peer?[ref,peer]:[ref,ref,ref,ref])).map(r=>String(r.obligation))
  }
  current(owner:string,obligation:string,chat?:ChatActionScope & {epoch:string}) {
    const r=this.db.prepare(`SELECT w.*,a.accepted_at,a.epoch,a.chat_scope,a.chat_version,a.chat_root,o.data FROM reply_waits w JOIN obligation_actions a USING(owner,request_id)
      LEFT JOIN personal_obligations o ON o.id=w.obligation AND o.owner=w.owner AND o.phase=a.phase
      WHERE w.owner=? AND w.obligation=? AND a.chat_scope IS ? AND a.chat_version IS ? AND a.chat_root IS ? AND a.seq=(SELECT max(n.seq) FROM obligation_actions n WHERE n.obligation=w.obligation AND n.chat_scope IS a.chat_scope AND n.chat_version IS a.chat_version AND n.chat_root IS a.chat_root)`).get(owner,obligation,chat?.scope ?? null,chat?.version ?? null,chat?.root ?? null)
    if(!r)return
    const epoch=chat?.epoch ?? (r.data && businessEpoch(JSON.parse(String(r.data))))
    if(epoch!==r.epoch)return
    const binding=this.decodeBinding(r)
    return {binding,head:Number(r.head_position),requestId:String(r.request_id),at:Number(r.accepted_at),matched:r.matched===null?null:String(r.matched)}
  }
  confirm(owner:string,id:string,requestId:string,event:string|null,at:number) {
    const changed=this.db.prepare(`UPDATE reply_waits SET matched=?,matched_at=? WHERE owner=? AND obligation=? AND request_id=? AND matched IS NOT ?
      AND request_id=(SELECT n.request_id FROM obligation_actions n JOIN obligation_actions a ON a.owner=reply_waits.owner AND a.request_id=reply_waits.request_id
        WHERE n.obligation=? AND n.chat_scope IS a.chat_scope AND n.chat_version IS a.chat_version AND n.chat_root IS a.chat_root ORDER BY n.seq DESC LIMIT 1)`)
      .run(event,event===null?null:at,owner,id,requestId,event,id).changes
    if(changed)this.db.prepare('INSERT INTO reply_wait_checks(owner,request_id,at,confirmed,event) VALUES(?,?,?,?,?)')
      .run(owner,requestId,at,Number(event!==null),event)
  }
  watchesForReply(source:string,member:string,row:Change) {
    if(!row.replyTo || row.isSelf || row.authorKind!=='human' || row.kind!=='message.created')return []
    return this.db.prepare(`SELECT o.id,o.owner,o.project,o.entity FROM reply_waits w JOIN personal_obligations o ON o.id=w.obligation
      WHERE w.connector=? AND w.session_owner=? AND w.stream=? AND w.anchor=? AND w.peer=?
      AND o.phase IN ('pending_me','waiting_other') AND w.request_id=(
        SELECT request_id FROM obligation_actions WHERE obligation=w.obligation ORDER BY seq DESC LIMIT 1)`)
      .all(source,member,row.stream,row.replyTo,row.author)
  }
}
