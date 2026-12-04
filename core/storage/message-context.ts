import { forwardedMessage } from '../connectors/feishu/normalize.ts'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { formatRef, parseRef, plainText, publicChangeSchema, type Block, type Change, type Ref } from '../domain.ts'

export const contextMigration = {id:'012-message-context',dependsOn:['009-watch'],sql:`
  CREATE TABLE message_receipts(event TEXT NOT NULL REFERENCES events(id),connector TEXT NOT NULL,session_owner TEXT NOT NULL,own INTEGER NOT NULL CHECK(own IN (0,1)),
    PRIMARY KEY(event,connector,session_owner));
  CREATE TABLE account_checkpoints(connector TEXT NOT NULL,session_owner TEXT NOT NULL,storage_key TEXT NOT NULL UNIQUE,
    PRIMARY KEY(connector,session_owner));
  CREATE TABLE account_labels(connector TEXT NOT NULL,session_owner TEXT NOT NULL,ref TEXT NOT NULL,label TEXT NOT NULL,
    PRIMARY KEY(connector,session_owner,ref));
  CREATE TABLE message_withdrawals(target TEXT NOT NULL,stream TEXT NOT NULL,PRIMARY KEY(target,stream));
  INSERT OR IGNORE INTO message_withdrawals SELECT COALESCE(json_extract(data,'$.target'),
    CASE WHEN kind='message.recalled' AND id LIKE 'ref:feishu/%' AND substr(id,-11)='%23recalled'
      THEN substr(id,1,length(id)-11) ELSE id END),stream FROM events WHERE kind IN ('message.recalled','message.edited');
  CREATE TABLE decision_evidence(ref TEXT NOT NULL,decision INTEGER NOT NULL REFERENCES decisions(id),PRIMARY KEY(ref,decision));
  INSERT OR IGNORE INTO decision_evidence SELECT j.value,d.id FROM decisions d,json_each(d.data,'$.evidenceRefs') j;
  CREATE TRIGGER index_decision_evidence AFTER INSERT ON decisions BEGIN
    INSERT OR IGNORE INTO decision_evidence SELECT value,NEW.id FROM json_each(NEW.data,'$.evidenceRefs'); END;` }
export interface ContextGrant { connector: string, sessionOwner: Ref }
export type MayRead = (event: Change) => boolean

// Every public transcript query uses alias e for the event and alias a for its resolved stream.
export const availableMessageSQL = `NOT EXISTS(SELECT 1 FROM message_withdrawals m JOIN stream_alias s ON s.alias=m.stream
  WHERE m.target=e.id AND s.canonical=a.canonical)`

export function withdrawal(row: Change): Ref | undefined {
  if (row.kind !== 'message.recalled' && row.kind !== 'message.edited') return
  if (row.target) return row.target
  const ref = parseRef(row.id)
  if (ref.platform === 'feishu' && ref.kind === 'message' && row.kind === 'message.recalled' && ref.nativeId.endsWith('#recalled')) {
    return formatRef({...ref,nativeId:ref.nativeId.slice(0,-9)})
  }
  return row.id
}

function archivedEvent(raw:string):Change {
  const data=JSON.parse(raw),item=publicChangeSchema.parse(data)
  if(!item.forwardedFrom && String(data.raw?.msg_type_name).toUpperCase()==='MERGE_FORWARD' && item.kind==='message.created') {
    const parts=parseRef(item.id)
    if(parts.platform==='feishu')item.forwardedFrom=forwardedMessage(data.raw,parts.tenant)
  }
  if(item.replyTo || item.kind!=='message.created' || !data.raw?.parent_id)return item
  const id=parseRef(item.id),parent=String(data.raw.parent_id)
  const first=item.content?.blocks[0]
  if(id.platform==='feishu' && parent!=='0' && parent!==id.nativeId && first?.type==='quote' &&
      first.ref===formatRef({...id,kind:'message',nativeId:parent}))return {...item,replyTo:first.ref}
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
  constructor(db: DatabaseSync) { this.db = db }
  label(grant: ContextGrant,ref: Ref,label: string) {
    this.db.prepare('INSERT INTO account_labels VALUES(?,?,?,?) ON CONFLICT(connector,session_owner,ref) DO UPDATE SET label=excluded.label')
      .run(grant.connector,grant.sessionOwner,ref,label)
  }
  accountName(grant: ContextGrant, ref: Ref) {
    const row=this.db.prepare('SELECT label FROM account_labels WHERE connector=? AND session_owner=? AND ref=?').get(grant.connector,grant.sessionOwner,ref)
    return String(row?.label || parseRef(ref).nativeId)
  }
  // Called with the event insert inside its transaction. A legacy row gains an account receipt only on matching redelivery.
  record(source: string, owner: Ref | undefined, row: Change, canonical: Ref, inserted: boolean) {
    const target = withdrawal(row)
    if (target) this.db.prepare('INSERT OR IGNORE INTO message_withdrawals VALUES(?,?)').run(target,row.stream)
    if (!owner || row.kind !== 'message.created') return false
    if (!inserted) {
      if (this.received(row.id,{connector:source,sessionOwner:owner})) return false
      const existing = this.event(row.id)
      if (!existing || existing.stream !== canonical) return false
      const semantic = (item:Change) => ({...publicChangeSchema.parse(item),cursor:undefined,isSelf:undefined,stream:canonical})
      if (!isDeepStrictEqual(semantic(existing),semantic(row))) return false
    }
    const canEnroll=inserted || !!this.db.prepare('SELECT 1 FROM message_receipts WHERE event=? LIMIT 1').get(row.id)
    const added=this.db.prepare('INSERT OR IGNORE INTO message_receipts VALUES(?,?,?,?)').run(row.id,source,owner,Number(row.isSelf)).changes
    return !!added && canEnroll
  }
  received(ref: Ref, grant: ContextGrant) {
    return !!this.db.prepare('SELECT 1 FROM message_receipts WHERE event=? AND connector=? AND session_owner=?')
      .get(ref,grant.connector,grant.sessionOwner)
  }
  withdrawn(ref:Ref,stream:Ref) {
    return !!this.db.prepare('SELECT 1 FROM message_withdrawals m JOIN stream_alias a ON a.alias=m.stream WHERE m.target=? AND a.canonical=?').get(ref,stream)
  }
  event(ref: Ref): Change | null {
    const row = this.db.prepare(`SELECT e.data,a.canonical FROM events e JOIN stream_alias a ON a.alias=e.stream
      WHERE e.id=? AND e.kind='message.created' AND ${availableMessageSQL}`).get(ref)
    return row ? {...archivedEvent(String(row.data)),stream:row.canonical as Ref} : null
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
    return this.db.prepare(`SELECT id FROM obligations WHERE EXISTS(SELECT 1 FROM json_each(data,'$.evidence')
      WHERE json_extract(value,'$.ref')=? AND json_extract(value,'$.kind')='event')
      AND EXISTS(SELECT 1 FROM json_each(data,'$.streams') WHERE value=?) ORDER BY id`).all(event,stream)
      .map(row=>String(row.id)).filter(allowed)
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
