import { isDeepStrictEqual } from 'node:util'
import { TaskLines } from '../storage/task-lines.ts'
import { chatEpisodeId } from '../perception/ingest/disentangler.ts'
import type { Ref } from '../domain.ts'
import type { Clock } from '../ports.ts'
import type { Store } from '../storage/store.ts'
import type { SavedChatSignal } from '../storage/chat-intake.ts'
import { readingEvidence, readingLine } from '../reading/artifacts.ts'
import { applyCalendarReceipt, calendarSourceRef } from './chat-calendar-receipt.ts'
import { sameProject, type ChatLane as Lane, type ChatAccess as Access, type CrossEvent, type CrossRoomChats } from './chat-cross-room.ts'
import { transition, type ChatItem, type ChatLine } from './chat-intake.ts'
import type { ChatReplies } from './chat-replies.ts'

interface ProjectionSources {
  store: Store
  clock: Clock
  cross: CrossRoomChats
  replies: ChatReplies
  versions: ReadonlyMap<string,string>
  lanes(): Lane[]
  readingLane(owner:string,scope:string,version:string): Lane | undefined
  access(l:Lane): Promise<Access | null>
  available(l:Lane,version:string,from:string): boolean
  lines(l:Lane,ids:Ref[],access:Access): Promise<Map<Ref,ChatLine>>
}

function unique<T>(values:Iterable<T>){return [...new Set(values)]}

// 同一组原始信号供台账、唤醒和提醒使用。缓存只用于筛选，打断前再核实来源。
export class ChatViews {
  private readonly source: ProjectionSources
  constructor(source: ProjectionSources) { this.source=source }

  isLinked(l:Lane,version:string,anchor:Ref) {
    return this.source.store.links.local(l.key,version,anchor).some(edge=>
      edge.version===version && this.source.lanes().some(o=>sameProject(l,o) && o.key===edge.scope))
  }
  openAt(l:Lane,version:string,line:ChatLine) {
    const { owner, stream, sessionOwner:accountId }=l.scope
    const links=new TaskLines(this.source.store.rawDb,owner)
    const pending = (target: Lane, v: string, anchor?: Ref) => [...this.cachedItems(target, v)]
      .some(([id,item]) => (!anchor || item.anchor===anchor && !links.isDetached(id)) &&
        item.data.state!=='done' && !this.isLinked(target,v,item.anchor))
    if(pending(l,version))return 'open'
    const episode=(eventId: Ref)=>chatEpisodeId(owner,{accountId,stream,eventId})
    const ids=[line.id,...(line.replyTo?[line.replyTo]:[]),...(line.thread?[line.thread]:[])].filter(id=>{
      const root=this.source.store.chats.atAnchor(l.key,version,id)
      return !root || !links.isDetached(root.signal.item)
    })
    const frames=links.frameIds(ids.map(episode))
    if(!frames.length)return
    const peers=this.source.store.rawDb.prepare(`SELECT i.event,i.scope,i.version,p.episode_id
      FROM situation_episodes p JOIN reading_items i ON i.owner=p.owner AND i.stream=p.stream_id
      AND i.event=json_extract(p.event_refs_json,'$[0]') AND i.rules IS NULL
      WHERE p.owner=? AND p.situation_id IN (SELECT value FROM json_each(?))
      AND EXISTS(SELECT 1 FROM chat_signals s WHERE s.scope=i.scope AND s.version=i.version AND s.root=i.event)`)
      .all(owner,JSON.stringify(frames))
    for(const peer of peers) {
      const v=String(peer.version),target=this.source.readingLane(owner,String(peer.scope),v)
      const eventId=String(peer.event) as Ref
      if(target && chatEpisodeId(owner,{accountId:target.scope.sessionOwner,stream:target.scope.stream,eventId})===peer.episode_id &&
        pending(target,v,eventId))return 'clue'
    }
    if(links.frameRecords(frames).some(r=>r.phase==='pending_me'||r.phase==='waiting_other'))return 'clue'
  }

  project(l:Lane,saved:SavedChatSignal[],visible:Map<Ref,ChatLine>,cross:CrossEvent[]=[]) {
    const items=new Map<string,ChatItem>()
    const foreign=new Map(cross.map(e=>[e.signal.anchor,e]))
    const ordered=[...saved,...cross.map(e=>({signal:e.signal,root:e.bridge.forwardedFrom!,proofs:[]}))]
      .sort((a,b)=>a.signal.at.localeCompare(b.signal.at) || Number(b.root===b.signal.anchor)-Number(a.root===a.signal.anchor) ||
        (a.signal.position ?? 0)-(b.signal.position ?? 0) || a.signal.anchor.localeCompare(b.signal.anchor))
    for(const {signal,root,proofs} of ordered){
      const other=foreign.get(signal.anchor)
      if(other){
        const old=items.get(signal.item)
        if(!old || old.anchor!==root)continue
        const next=transition(other.lane.scope,signal,other.line,old)
        if(next){
          next.data.streams=unique([...old.data.streams,other.lane.scope.stream])
          next.data.evidence.push({kind:'event',ref:other.bridge.id})
          items.set(signal.item,next)
        }
        continue
      }
      const src=visible.get(signal.anchor),old=items.get(signal.item)
      if(!src || !proofs.every(p=>visible.has(p)) || root!==signal.anchor && !old)continue
      const next=transition(l.scope,signal,src,old)
      if(next){if(old)next.data.streams=old.data.streams;items.set(signal.item,next)}
    }
    return items
  }
  async projected(l:Lane,access:Access,item?:string,asOf?:string) {
    const saved=this.source.store.chats.signals(l.key,access.version,item,asOf)
    const visible=await this.source.lines(l,saved.flatMap(s=>[s.root,s.signal.anchor,...s.proofs]),access)
    const base=this.project(l,saved,visible)
    if(asOf){
      for(const [id,item] of base)if(this.isLinked(l,access.version,item.anchor))base.delete(id)
      return base
    }
    const cross:CrossEvent[]=[]
    for(const item of base.values())cross.push(...(await this.source.cross.evidence(l,access.version,item,false,false)).events)
    const result=cross.length?this.project(l,saved,visible,cross):base
    for(const [id,item] of result)if(this.isLinked(l,access.version,item.anchor))result.delete(id)
    return result
  }
  cachedItems(l:Lane,version:string,id?:string) {
    const saved=this.source.store.chats.signals(l.key,version,id)
    const refs=unique(saved.flatMap(s=>[s.root,s.signal.anchor,...s.proofs]))
    const visible=new Map<Ref,ChatLine>()
    for(const id of refs){
      const row=readingEvidence(this.source.store,l,id)
      const parsed=row && readingLine(l,row)
      if(parsed)visible.set(parsed.id,parsed)
    }
    return this.project(l,saved,visible)
  }

  // 每分钟只回读临期或刚提醒过的卡片。无关群消息和其他会话不必投影。
  alertCandidates(owner:string,now:number,until:number) {
    const result:ReturnType<ChatViews['present']>[]=[]
    const due=this.source.store.rawDb.prepare(`SELECT DISTINCT c.scope,c.version,c.item FROM chat_signals c
      JOIN reading_items r ON r.scope=c.scope AND r.version=c.version AND r.event=c.root
      WHERE r.owner=? AND (c.data->>'$.signal.dueAt' BETWEEN ? AND ? OR c.item IN
        (SELECT payload_json->>'ref' FROM attention_ledger WHERE owner=? AND kind='interrupt' AND created_at>=?
          AND payload_json->>'$.alert.source'='chat'))`).all(owner,new Date(now).toISOString(),new Date(until).toISOString(),owner,now-86_400_000)
    for(const row of due){
      const l=this.source.lanes().find(l=>l.key===row.scope && l.scope.owner===owner)
      const version=String(row.version),id=String(row.item)
      if(!l || this.source.versions.get(l.key)!==version)continue
      const item=this.cachedItems(l,version,id).get(id)
      if(item && !this.isLinked(l,version,item.anchor))result.push(this.present(l,{version,kind:'group'},item))
    }
    return result
  }
  /** Pure-read materialized projection from local SQLite archive (zero live connector calls). */
  readCached(owner:string) {
    const rows:ReturnType<ChatViews['present']>[]=[]
    for(const l of this.source.lanes().filter(l=>l.scope.owner===owner)){
      const version=this.source.versions.get(l.key)
      if(!version)continue
      const items=this.cachedItems(l,version)
      const access:Access={version,kind:'group'}
      for(const item of items.values()){
        if(this.isLinked(l,version,item.anchor))continue
        rows.push(this.present(l,access,item))
      }
    }
    return rows
  }
  // 本地提醒只读。逐条核对有关的原话和进展，不要求来源支持外发前的完整历史区间证明。
  async alertItem(owner:string,id:string) {
    for (const lane of this.source.lanes().filter(l=>l.scope.owner===owner && this.source.store.chats.hasItem(l.key,id))) {
      const {key,scope}=lane
      const access=await this.source.access(lane)
      if (!access || this.source.store.chats.hasUnclassified(key,access.version)) continue
      const {version}=access
      const saved=this.source.store.chats.signals(key,version,id)
      const ids=unique(saved.flatMap(s=>[s.root,s.signal.anchor,...s.proofs]))
      const visible=await this.source.lines(lane,ids,access)
      if (ids.some(ref=>!visible.has(ref))) return
      const original=this.project(lane,saved,visible).get(id)
      if (!original || this.isLinked(lane,version,original.anchor)) return
      const extra=await this.source.cross.evidence(lane,version,original,false,false)
      const item=this.project(lane,saved,visible,extra.events).get(id)
      if (!item || !extra.complete) return
      const current=()=>this.source.available(lane,version,item.data.pendingSince) && extra.current() &&
        !this.source.store.chats.hasUnclassified(key,version) && isDeepStrictEqual(saved,this.source.store.chats.signals(key,version,id)) &&
        ids.every(ref=>readingEvidence(this.source.store,lane,ref)) && !this.isLinked(lane,version,item.anchor)
      return {scope,anchor:item.anchor,current,value:()=>this.present(lane,access,item)}
    }
    return undefined
  }
  present(l:Lane,access:Access,item:ChatItem) {
    const source = calendarSourceRef(item.data,l.key,access.version)
    const fulfilled = item.data.category==='life' ? item.data : applyCalendarReceipt(this.source.store.outbound,l.scope.owner,l.scope.project,source,item.data)
    const data=item.data.category==='life'?item.data:this.source.store.personal.snoozes.project(fulfilled,this.source.clock.now().getTime(),{scope:l.key,version:access.version,root:item.anchor})
    const waitingFor=data.state==='snoozed' && 'condition' in data.until && data.until.condition==='reply' ? this.source.replies.peerLabel(l,item) : undefined
    const sourceNames=data.streams.length>1?Object.fromEntries(data.evidence.flatMap(e=>{
      const row=this.source.store.archive.forAccount(e.ref as Ref,l.scope)
      return row && data.streams.includes(row.stream)?[[e.ref,this.source.store.archive.accountName(l.scope,row.stream)]]:[]
    })):undefined
    const counterparty={ref:item.peer as string,name:this.source.replies.peerLabel(l,item)}
    const rooms=Object.fromEntries(data.streams.map(s=>[s,this.source.store.archive.accountName(l.scope,s)]))
    return {...data,progress:item.progress,sourceNames,waitingFor,deadlineBasis:item.deadlineBasis,confidence:item.confidence,urgency:item.urgency,tier:item.tier,owner:l.scope.owner,project:l.scope.project,counterparty,rooms,sourceTitle:{zh:'会话原文',en:'Conversation'}}
  }
}
