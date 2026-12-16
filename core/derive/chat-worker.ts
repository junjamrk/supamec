import { createDeterministicTriageModel, isOfflineOrTokenFailure } from './chat-intake-offline.ts'
export { createDeterministicTriageModel } from './chat-intake-offline.ts'
import { PerceptionJudge, ambientRequest, type Judgment } from '../perception/judge.ts'
import type { ObservedAmbientMessage } from '../proactivity/ambient-engagement.ts'
import { alternateInternalRef } from '../legacy-ref-migration.ts'
import { applyCalendarReceipt, calendarSourceRef } from './chat-calendar-receipt.ts'
import type { SourceSnapshot,Watch } from '../watch/decide.ts'
import { matchesSourceMessage } from '../connectors/verified-message.ts'
import { type Change,type Ref } from '../domain.ts'
import { businessEpoch,type OwnerAction } from '../storage/snoozes.ts'
import { CrossRoomChats,sameProject,type ChatLane,type ChatAccess,type CrossEvent } from './chat-cross-room.ts'
import { ChatReplies } from './chat-replies.ts'
import { CorrectionError } from '../knowledge/correction.ts'
import { withdrawal } from '../storage/message-context.ts'
import type { Clock,ModelPort,UserSessionConnector } from '../ports.ts'
import type { Store } from '../storage/store.ts'
import type { ReplyBinding } from '../storage/reply-waits.ts'
import type { SavedChatSignal } from '../storage/chat-intake.ts'
import { accepted,chatEntity,chatPromptVersion,digest,intakeEligibility,line,loadIntakeMemoryContext,requestOf,transition,type ChatItem,type ChatLine,type ChatScope } from './chat-intake.ts'
import { CHAT_FALLBACK_TITLE,degradeChatTitle,validateVerdict } from '../contract/validate.ts'
import { ModelFailure } from '../model/structured.ts'
import { ruleItem } from '../rules/facts.ts'

export interface ChatBatchErrorEvent {
  scope: string
  version: string
  events: Ref[]
  attempts: number
  dead: boolean
  error: string
}
export interface ChatIntakeConfig {
  scopes: ChatScope[]
  model?: ModelPort
  triageModel?: ModelPort
  deterministicFallback?: boolean
  workBrainDir?: string
  maxBatchRetries?: number
  onBatchError?: (event: ChatBatchErrorEvent) => void
}

type Lane=ChatLane
type Access=ChatAccess
export const chatAgreement='chat-request-deadline'
function watchId(l:Lane,version:string,item:string){return 'chat/'+digest([l.key,version,item,chatAgreement])}
const retryMs=120_000
function unique<T>(values:Iterable<T>){return [...new Set(values)]}
export class ChatWorker {
  private readonly judge: PerceptionJudge
  private store:Store
  private clock:Clock
  private model:ModelPort
  private readonly recoverModel:(error:unknown)=>ModelPort|undefined
  private workBrainDir?:string
  private lanes:Lane[]
  private versions=new Map<string,string>()
  private cross:CrossRoomChats
  private deliveryGuards=new Map<string,()=>boolean>()
  private maxBatchRetries:number
  private onBatchError?:(event:ChatBatchErrorEvent)=>void
  private replies:ChatReplies
  private cancel?:()=>void
  private running?:Promise<void>
  private stopped=true
  private available:(l:Lane,version:string,from:string)=>boolean
  constructor(store:Store,clock:Clock,config:ChatIntakeConfig,connectors:Record<string,UserSessionConnector>,
    available:(l:Lane,version:string,from:string)=>boolean, judge = new PerceptionJudge(store.rawDb)) {
    this.judge = judge
    this.available=available
    this.replies=new ChatReplies(store)
    this.store=store;this.clock=clock;this.model=config.triageModel ?? config.model ?? createDeterministicTriageModel()
    this.recoverModel=error=>config.deterministicFallback!==false && isOfflineOrTokenFailure(error) ? createDeterministicTriageModel() : undefined
    this.workBrainDir=config.workBrainDir
    this.maxBatchRetries=Math.max(1,Math.floor(config.maxBatchRetries ?? 3))
    this.onBatchError=config.onBatchError
    this.lanes=config.scopes.map(scope=>{
      const client=connectors[scope.connector]
      if(!client?.confirmMessages || !client.conversation)throw Error('Chat intake requires verifiable account history')
      const key=digest([scope.owner,scope.project,scope.connector,scope.sessionOwner,scope.stream,scope.aliases,scope.sensitivity])
      return {key,scope,client}
    })
    this.cross=new CrossRoomChats(store,this.lanes,{
      access:l=>this.access(l),base:async(l,a,id,at)=>(await this.projected(l,a,id,at)).get(id),
      interval:(l,a,row,full)=>this.interval(l,a,row,full),available:(l,v,at)=>this.available(l,v,at),
    },this.model,this.judge)
    const rooms=this.lanes.map(l=>JSON.stringify([l.scope.connector,l.scope.sessionOwner,l.scope.stream]))
    if(new Set(rooms).size!==rooms.length)throw Error('Duplicate chat intake scope')
  }
  registered(source:string,owner:Ref,stream:Ref,version:string) {
    const l=this.lanes.find(l=>l.scope.connector===source && l.scope.sessionOwner===owner && l.scope.stream===stream)
    if(!l)return
    const now=this.clock.now().getTime()
    this.versions.set(l.key,version)
    this.store.transaction(()=>{
      this.store.chats.seed(l.key,version,source,owner,stream,now,now-(l.client.initialHistoryMs ?? 14*86_400_000))
      if(l.scope.reminders)for(const saved of this.store.chats.roots(l.key,version))this.enroll(l,version,saved,false)
    })
    this.arm()
  }
  private enroll(l:Lane,version:string,saved:SavedChatSignal,changed:boolean) {
    const {signal,root}=saved
    if(!l.scope.reminders || l.scope.observeOnly || signal.kind==='life' || signal.tier==='L3')return
    const id=watchId(l,version,signal.item),at=this.clock.now().getTime()
    if(!this.store.personal.watch(id)) {
      if(root!==signal.anchor || !['request','commitment','waiting'].includes(signal.kind))return
      this.store.personal.create({id,owner:l.scope.owner,project:l.scope.project,entity:chatEntity(signal.item),goalRef:root,
        subject:chatAgreement,chatBinding:{scope:l.key,version,item:signal.item},predicate:{kind:'elapsed',anchor:'start'},requires:{pending:true}},at)
    } else if(changed)this.store.personal.signal(id,'chat-signal/'+signal.id,at)
  }
  ready(source:string,owner:Ref,version:string) {
    for(const l of this.lanes.filter(l=>l.scope.reminders && l.scope.connector===source && l.scope.sessionOwner===owner))
      this.resumeChecks(l,version)
  }
  private resumeChecks(l:Lane,version:string) {
    if(!l.scope.reminders || this.store.chats.hasUnclassified(l.key,version))return
    const at=this.clock.now().getTime()
    for(const {signal} of this.store.chats.roots(l.key,version)) {
      const id=watchId(l,version,signal.item),last=this.store.personal.watches.decisionAt(id,at)
      if(last?.choice==='verify')this.store.personal.signal(id,'chat-ready/'+last.id,at)
    }
  }
  withdrawn(source:string,owner:Ref,stream:Ref,version:string,target:Ref,event:Ref) {
    const l=this.lanes.find(l=>l.scope.connector===source && l.scope.sessionOwner===owner && l.scope.stream===stream)
    if(!l)return
    this.store.chats.finish(l.key,version,[target])
    for(const root of this.store.links.origins(target))this.signalOrigin(l,root,version,'cross-withdrawal/'+event,this.clock.now().getTime())
    if(l.scope.reminders)for(const item of unique([...this.store.chats.affected(l.key,version,target),...this.store.replies.chatAffected(l.key,version,target)])) {
      const id=watchId(l,version,item)
      if(this.store.personal.watch(id))this.store.personal.signal(id,'chat-withdrawal/'+event,this.clock.now().getTime())
    }
  }
  private isLinked(l:Lane,version:string,anchor:Ref) {
    return this.store.links.local(l.key,version,anchor).some(edge=>
      edge.version===version && this.lanes.some(o=>sameProject(l,o) && o.key===edge.scope))
  }
  private signalOrigin(l:Lane,root:Ref,version:string,reason:string,at:number) {
    for(const other of this.lanes.filter(other=>sameProject(l,other))){
      const saved=this.store.chats.atAnchor(other.key,version,root)
      if(saved?.root===root && other.scope.reminders) {
        const id=watchId(other,version,saved.signal.item)
        if(this.store.personal.watch(id))this.store.personal.signal(id,reason,at)
      }
    }
  }
  private binding(watch:Watch) {
    const b=watch.chatBinding
    const l=b && this.lanes.find(l=>l.scope.reminders && l.key===b.scope && l.scope.owner===watch.owner && l.scope.project===watch.project)
    if (!l || !b || watch.id !== watchId(l,b.version,b.item) || watch.subject !== chatAgreement) return null
    const entity = chatEntity(b.item)
    return watch.entity === entity || watch.entity === alternateInternalRef(entity) ? {l,b} : null
  }
  async evidenceGrant(watch:Watch,refs:readonly string[]) {
    try {
      const bound=this.binding(watch)
      if(!bound)return null
      const {l,b}=bound,access=await this.access(l)
      if(!access || access.version!==b.version)return null
      const item=(await this.projected(l,access,b.item)).get(b.item)
      const history=new Set(item?.data.evidence.map(e=>e.ref))
      if(item?.anchor!==watch.goalRef || !refs.every(r=>history.has(r)))return null
      if(refs.length===1){
        const event=this.store.archive.forAccount(refs[0] as Ref,l.scope)
        if(event && event.stream!==l.scope.stream)return this.lanes.find(o=>sameProject(l,o) && o.scope.stream===event.stream)?.scope ?? null
      }
      return l.scope
    } catch { return null }
  }
  async observation(watch:Watch,verifyInterval=false):Promise<SourceSnapshot|null> {
    const bound=this.binding(watch)
    if(!bound)return null
    const {l,b}=bound,access=await this.access(l)
    if(access?.version===b.version && this.isLinked(l,access.version,watch.goalRef as Ref)) {
      const origin=this.store.chats.atAnchor(l.key,access.version,watch.goalRef as Ref)
      const at=this.clock.now().getTime()
      if(origin?.signal.item===b.item && (await this.lines(l,[origin.root],access)).has(origin.root))
        return {owner:watch.owner,project:watch.project,entity:watch.entity,entityLabel:origin.signal.summary,ref:origin.root,sourceMessages:[origin.root],
          checkedAt:at,recordedAt:at,observedAt:at,freshUntil:at+retryMs,closed:true,measures:{merged:true,pending:false}}
      return null
    }
    const checked=access?.version===b.version && await this.checkedItem(l,access,b.item,verifyInterval)
    if(!checked || checked.item.anchor!==watch.goalRef)return null
    const {item}=checked
    if(verifyInterval)this.deliveryGuards.set(watch.id,checked.current)
    const messages=item.data.evidence.map(e=>e.ref),last=messages.at(-1)!,at=this.clock.now().getTime()
    return {owner:watch.owner,project:watch.project,entity:watch.entity,entityLabel:item.data.conclusion,ref:last,sourceMessages:messages,
      checkedAt:at,recordedAt:at,observedAt:at,freshUntil:at+retryMs,
      closed:item.data.state==='done',measures:{start:Date.parse(item.data.pendingSince),pending:item.data.state!=='done',
        ...(item.data.dueAt && {promiseDue:Date.parse(item.data.dueAt),estimated:item.deadlineBasis==='next_day_end'}),content:digest(item.data.history)}}
  }
  private async checkedItem(l:Lane,access:Access,id:string,verifyInterval:boolean) {
    if(this.store.chats.hasUnclassified(l.key,access.version))return null
    const saved=this.store.chats.signals(l.key,access.version,id)
    const refs=unique(saved.flatMap(s=>[s.root,s.signal.anchor,...s.proofs]))
    const visible=await this.lines(l,refs,access)
    if(refs.some(r=>!visible.has(r) && !this.store.archive.withdrawn(r,l.scope.stream)))return null
    const item=this.project(l,saved,visible).get(id),root=item && visible.get(item.anchor)
    if(!item || !root?.position || item.data.category==='life')return null
    const origin=this.store.archive.forAccount(item.anchor,l.scope)
    const head=origin && await this.interval(l,access,origin,verifyInterval)
    if(head==null)return null
    const extra=await this.cross.evidence(l,access.version,item,true,verifyInterval)
    if(!extra.complete)return null
    const merged=this.project(l,saved,visible,extra.events).get(id)
    if(!merged || this.isLinked(l,access.version,merged.anchor))return null
    const current=()=>this.available(l,access.version,root.at) && !this.store.chats.hasUnclassified(l.key,access.version) &&
      refs.every(r=>visible.has(r)===!!this.store.archive.forAccount(r,l.scope)) &&
      digest(saved)===digest(this.store.chats.signals(l.key,access.version,id))
    const stillCurrent=()=>current() && extra.current()
    if(!stillCurrent() || await this.replies.reconcile(l,access,merged,this.clock.now().getTime(),stillCurrent)===false || !stillCurrent())return null
    const source = calendarSourceRef(merged.data,l.key,access.version)
    merged.data = applyCalendarReceipt(this.store.outbound,l.scope.owner,l.scope.project,source,merged.data)
    return {item:merged,head,current:stillCurrent}
  }
  private async interval(l:Lane,access:Access,origin:Change,verifyInterval:boolean) {
    const cursor:unknown=JSON.parse(origin.cursor ?? 'null')
    const position=Array.isArray(cursor) && cursor[2]===origin.id?Number(cursor[1]):0
    if(!position)return null
    const head=await l.client.historyHead?.(l.scope.stream,l.scope.sessionOwner,access.version)
    if(head==null || !this.available(l,access.version,origin.occurredAt) || this.store.chats.hasUnclassified(l.key,access.version) ||
      !this.store.chats.covered(l.key,access.version,l.scope.connector,l.scope.sessionOwner,l.scope.stream,position,head))return null
    // A remote edit can keep both its message ID and ordinal. Reconcile the whole relevant interval before sending.
    if(verifyInterval) {
      const checked=await l.client.verifyHistoryWindow?.(l.scope.stream,l.scope.sessionOwner,access.version,position,head,row=>{
        const target=withdrawal(row, this.store.context.sourceHooks)
        if(target)return this.store.archive.withdrawn(target,l.scope.stream) && this.store.archive.received(target,l.scope)
        const prior=this.store.archive.forAccount(row.id,l.scope)
        return !!prior && prior.cursor===row.cursor && prior.replyTo===row.replyTo && prior.thread===row.thread && matchesSourceMessage(prior,row)
      })
      if(!checked || this.store.chats.hasUnclassified(l.key,access.version) || !this.available(l,access.version,origin.occurredAt))return null
    }
    return head
  }
  locallyCurrent(watch:Watch,prior:SourceSnapshot) {
    const bound=this.binding(watch)
    if(!bound || typeof prior.measures.start!=='number')return false
    const {l,b}=bound
    const guard=this.deliveryGuards.get(watch.id)
    this.deliveryGuards.delete(watch.id)
    return this.available(l,b.version,new Date(prior.measures.start).toISOString()) && !this.store.chats.hasUnclassified(l.key,b.version) &&
      !!guard && guard() && prior.sourceMessages?.every(ref=>!!this.store.archive.forAccount(ref as Ref,l.scope))===true
  }
  async canDeliver(watch:Watch,previous:SourceSnapshot) {
    const current=await this.observation(watch,true)
    return !!current && !current.closed && current.ref===previous.ref && current.measures.content===previous.measures.content
  }
  ingest(source:string,owner:Ref,row:Change,received:number,version:string) {
    const at=Date.parse(row.occurredAt)
    if(at>received)return
    const l=this.lanes.find(l=>l.scope.connector===source && l.scope.sessionOwner===owner && l.scope.stream===row.stream)
    if(l){
      const root=row.forwardedFrom ?? (row.replyTo && this.store.archive.forAccount(row.replyTo,l.scope)?.forwardedFrom)
      const roots=root?[root]:row.replyTo?this.store.links.origins(row.replyTo):[]
      for(const original of roots)this.signalOrigin(l,original,version,'cross-message/'+row.id,received)
      this.store.funnel.bumpContextRev(l.scope.owner,l.scope.stream,row.id,received)
      const threadRefs=unique([...(row.replyTo?[row.replyTo]:[]),...(row.thread?[row.thread]:[])])
      for(const ref of threadRefs){
        for(const itemId of this.store.chats.affected(l.key,version,ref)){
          this.store.funnel.bumpContextRev(l.scope.owner,chatEntity(itemId),row.id,received)
        }
      }
      const entry=line(row)
      if(!entry)return
      this.store.chats.put(l.key,version,row.id,received,row.occurredAt,entry.position ?? 0)
      if(l.scope.reminders && row.replyTo && !row.isSelf)for(const id of this.store.replies.chatAffected(l.key,version,row.replyTo,row.author)){
        const watch=watchId(l,version,id)
        if(this.store.personal.watch(watch))this.store.personal.signal(watch,'chat-reply/'+row.id,received)
      }
      this.arm()
    }
  }
  private async access(l:Lane):Promise<Access|null> {
    const member=await l.client.me()
    if(member.owner!==l.scope.sessionOwner || (await l.client.probe(l.scope.stream)).history==='none')return null
    const room=await l.client.conversation!(l.scope.stream),again=await l.client.me()
    if(!room || room.ref!==l.scope.stream || !['dm','group','topic'].includes(room.kind) ||
      again.owner!==member.owner || again.grantVersion!==member.grantVersion)return null
    return {version:member.grantVersion,kind:room.kind}
  }
  private async verifiedRows(l:Lane,ids:Ref[],access:Access) {
    const rows=unique(ids).flatMap(id=>{
      const row=this.store.archive.forAccount(id,l.scope)
      return row?.stream===l.scope.stream?[row]:[]
    })
    const visible=rows.length ? await l.client.confirmMessages!(l.scope.sessionOwner,rows) : new Set<Ref>()
    const current=await this.access(l)
    if(current?.version!==access.version || current.kind!==access.kind)throw Error('Conversation authorization changed')
    return rows.filter(row=>visible.has(row.id) && this.store.archive.forAccount(row.id,l.scope))
  }
  private async lines(l:Lane,ids:Ref[],access:Access) {
    const result=new Map<Ref,ChatLine>()
    for(const row of await this.verifiedRows(l,ids,access)) {
      const item=line(row)
      if(item)result.set(item.id,item)
    }
    return result
  }
  private project(l:Lane,saved:SavedChatSignal[],visible:Map<Ref,ChatLine>,cross:CrossEvent[]=[]) {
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
  private async projected(l:Lane,access:Access,item?:string,asOf?:string) {
    const saved=this.store.chats.signals(l.key,access.version,item,asOf)
    const visible=await this.lines(l,saved.flatMap(s=>[s.root,s.signal.anchor,...s.proofs]),access)
    const base=this.project(l,saved,visible)
    if(asOf){
      for(const [id,item] of base)if(this.isLinked(l,access.version,item.anchor))base.delete(id)
      return base
    }
    const cross:CrossEvent[]=[]
    for(const item of base.values())cross.push(...(await this.cross.evidence(l,access.version,item,false,false)).events)
    const result=cross.length?this.project(l,saved,visible,cross):base
    for(const [id,item] of result)if(this.isLinked(l,access.version,item.anchor))result.delete(id)
    return result
  }
  /** Pure-read materialized projection from local SQLite archive (zero live connector calls). */
  readCached(owner:string) {
    const rows:ReturnType<ChatWorker['present']>[]=[]
    for(const l of this.lanes.filter(l=>l.scope.owner===owner)){
      const version=this.versions.get(l.key)
      if(!version)continue
      const saved=this.store.chats.signals(l.key,version)
      if(!saved.length)continue
      const refs=unique(saved.flatMap(s=>[s.root,s.signal.anchor,...s.proofs]))
      const visible=new Map<Ref,ChatLine>()
      for(const id of refs){
        const row=this.store.archive.forAccount(id,l.scope)
        const parsed=row && line(row)
        if(parsed)visible.set(parsed.id,parsed)
      }
      const items=this.project(l,saved,visible)
      const access:Access={version,kind:'group'}
      for(const item of items.values()){
        if(this.isLinked(l,version,item.anchor))continue
        rows.push(this.present(l,access,item))
      }
    }
    return rows
  }
  async read(owner:string,id?:string) {
    const rows:ReturnType<ChatWorker['present']>[]=[],sources=this.lanes.filter(l=>l.scope.owner===owner)
    let incomplete=false
    for(const l of sources) {
      try {
        const access=await this.access(l)
        if(!access){incomplete=true;continue}
        incomplete ||= this.store.chats.needsRetry(l.key,access.version)
        for(const item of (await this.projected(l,access,id)).values()){
          if(item.data.state!=='done' && this.store.replies.current(owner,item.data.id,{scope:l.key,version:access.version,root:item.anchor,epoch:businessEpoch(item.data)})) {
            const checked=await this.checkedItem(l,access,item.data.id,true)
            if(!checked){incomplete=true;continue}
            rows.push(this.present(l,access,checked.item))
          } else rows.push(this.present(l,access,item))
        }
      } catch {incomplete=true}
    }
    return {rows,incomplete}
  }
  /** Every request item recorded in this owner's lanes for the project, readable or not. */
  knownItems(owner:string,project:string) {
    return this.store.chats.items(this.lanes.filter(l=>l.scope.owner===owner && l.scope.project===project).map(l=>l.key))
  }
  async calendarReservation(owner:string,id:string) {
    for (const lane of this.lanes.filter(l => l.scope.owner===owner && this.store.chats.hasItem(l.key,id))) {
      const access = await this.access(lane)
      if (!access) continue
      const checked = await this.checkedItem(lane,access,id,true)
      if (checked?.current()) return { ...this.present(lane,access,checked.item),
        calendarSourceRef:calendarSourceRef(checked.item.data,lane.key,access.version) }
    }
    return undefined
  }
  async targets(owner:string,id:string) {
    for(const l of this.lanes.filter(l=>l.scope.owner===owner && this.store.chats.hasItem(l.key,id))) {
      try {
        const access=await this.access(l),checked=access && await this.checkedItem(l,access,id,true)
        if(!access || !checked)return []
        const offers=await this.replies.targets(l,access,checked.item,this.clock.now().getTime())
        return checked.current()?offers.filter(o=>o.current()):[]
      } catch {return []}
    }
    return []
  }
  async replyEvidence(watch:Watch,seq:number,mayRead:(e:Change)=>boolean) {
    const bound=this.binding(watch)
    if(!bound)return null
    try {
      const {l,b}=bound,access=await this.access(l)
      if(!access || access.version!==b.version)return null
      const item=(await this.projected(l,access,b.item)).get(b.item)
      return item?.anchor===watch.goalRef?await this.replies.evidence(l,access,item,seq,mayRead):null
    } catch {return null}
  }
  async act(owner:string,id:string,input:OwnerAction) {
    try {return await this.applyAction(owner,id,input)}
    catch(error){
      if(error instanceof CorrectionError)throw error
      throw new CorrectionError(503,'Chat verification temporarily unavailable')
    }
  }
  private async applyAction(owner:string,id:string,input:OwnerAction) {
    for(const l of this.lanes.filter(l=>l.scope.owner===owner && this.store.chats.hasItem(l.key,id))) {
      const access=await this.access(l)
      if(!access || !this.store.chats.signals(l.key,access.version,id).length)continue
      const checked=await this.checkedItem(l,access,id,true)
      if(!checked)throw new CorrectionError(409,'Chat history changed')
      const {item}=checked
      const scope={scope:l.key,version:access.version,root:item.anchor}
      let binding:ReplyBinding|undefined,recipientCurrent:(()=>boolean)|undefined
      if(input.action==='snooze' && 'token' in input.until && !this.store.personal.snoozes.replay(owner,id,input,scope)) {
        const token=input.until.token
        if(await l.client.historyHead?.(l.scope.stream,l.scope.sessionOwner,access.version)!==checked.head)
          throw new CorrectionError(409,'Chat history changed')
        const target=(await this.replies.targets(l,access,item,this.clock.now().getTime())).find(t=>t.token===token)
        if(!target)throw new CorrectionError(409,'Reply target no longer available')
        binding=target.binding
        recipientCurrent=target.current
      }
      return this.store.transaction(()=>{
        if(!checked.current() || (recipientCurrent && !recipientCurrent()))throw new CorrectionError(409,'Chat history changed')
        const at=this.clock.now().getTime(),w=watchId(l,access.version,id)
        if(this.store.personal.snoozes.apply(owner,item.data,input,at,scope)) {
          if(binding)this.store.replies.save(owner,id,input.requestId,binding,checked.head)
          if(this.store.personal.watch(w))this.store.personal.signal(w,'owner-action/'+input.requestId,at)
        }
        return this.present(l,access,item)
      })
    }
    throw new CorrectionError(404,'Not found')
  }
  private present(l:Lane,access:Access,item:ChatItem) {
    const source = calendarSourceRef(item.data,l.key,access.version)
    const fulfilled = item.data.category==='life' ? item.data : applyCalendarReceipt(this.store.outbound,l.scope.owner,l.scope.project,source,item.data)
    const data=item.data.category==='life'?item.data:this.store.personal.snoozes.project(fulfilled,this.clock.now().getTime(),{scope:l.key,version:access.version,root:item.anchor})
    const waitingFor=data.state==='snoozed' && 'condition' in data.until && data.until.condition==='reply' ? this.replies.peerLabel(l,item) : undefined
    const sourceNames=data.streams.length>1?Object.fromEntries(data.evidence.flatMap(e=>{
      const row=this.store.archive.forAccount(e.ref as Ref,l.scope)
      return row && data.streams.includes(row.stream)?[[e.ref,this.store.archive.accountName(l.scope,row.stream)]]:[]
    })):undefined
    const counterparty={ref:item.peer as string,name:this.replies.peerLabel(l,item)}
    const rooms=Object.fromEntries(data.streams.map(s=>[s,this.store.archive.accountName(l.scope,s)]))
    return {...data,sourceNames,waitingFor,deadlineBasis:item.deadlineBasis,confidence:item.confidence,urgency:item.urgency,tier:item.tier,owner:l.scope.owner,project:l.scope.project,counterparty,rooms,sourceTitle:{zh:'会话原文',en:'Conversation'}}
  }
  async messageGrant(owner:string,event:Change) {
    for(const l of this.lanes.filter(l=>l.scope.owner===owner && l.scope.stream===event.stream)){
      const access=await this.access(l)
      if(!access || !this.store.archive.forAccount(event.id,l.scope))continue
      const known=this.store.chats.atAnchor(l.key,access.version,event.id) || this.store.links.local(l.key,access.version,event.id).length ||
        (event.forwardedFrom && this.store.links.forBridge(l.key,access.version,event.id))
      if(known && (await l.client.confirmMessages!(l.scope.sessionOwner,[event])).has(event.id) &&
        (await this.access(l))?.version===access.version)return l.scope
    }
    return null
  }
  async related(owner:string,event:Ref,stream:Ref) {
    const ids=new Set<string>()
    const roots=this.store.links.origins(event)
    for(const lane of this.lanes.filter(l=>l.scope.owner===owner && [event,...roots].some(r=>this.store.chats.hasAnchor(l.key,r)))) {
      try {
        const grant=await this.access(lane)
        if(!grant)continue
        const direct=this.store.chats.atAnchor(lane.key,grant.version,event)
        const candidates=unique([...(direct?[direct.signal.item]:[]),...roots.flatMap(r=>{
          const s=this.store.chats.atAnchor(lane.key,grant.version,r)
          return s && s.root===r?[s.signal.item]:[]
        })])
        for(const id of candidates){
          const item=(await this.projected(lane,grant,id)).get(id)
          if(item?.data.streams.includes(stream) && item.data.evidence.some(e=>e.ref===event))ids.add(id)
        }
      } catch { /* An unavailable room cannot authorize an association. */ }
    }
    return [...ids]
  }
  async original(owner:string,id:string,event:Ref) {
    for(const l of this.lanes.filter(l=>l.scope.owner===owner)){
      try {
        if(!this.store.chats.hasItem(l.key,id))continue
        const access=await this.access(l)
        if(!access)continue
        const item=(await this.projected(l,access,id)).get(id)
        if(!item?.data.evidence.some(e=>e.ref===event))continue
        const cited=this.store.archive.forAccount(event,l.scope)
        if(!cited || !item.data.streams.includes(cited.stream))continue
        const w=this.store.archive.window(cited.stream,event,l.scope,()=>true,0)
        if(w)return {...w,focus:event,before:null,after:null,gaps:[],owner,checkedAt:this.clock.now().getTime(),
          related:{decisions:[],watches:[],knowledge:[],obligations:[id]}}
      } catch { /* Source access can change between opening the ledger and clicking. */ }
    }
    return null
  }
  private async history(l:Lane,access:Access,fresh:ChatLine[],batch:Map<Ref,ChatLine>) {
    const first=fresh[0]!
    const contextIds=this.store.chats.preceding(l.key,access.version,first.at,first.position ?? 0,first.id)
    const parents=fresh.flatMap(m=>m.replyTo?[m.replyTo]:[])
    const threads=fresh.flatMap(m=>{
      const root=m.thread && this.store.chats.ownThread(l.key,access.version,m.thread,m.at)
      return root?[root]:[]
    })
    const past=await this.lines(l,unique([...contextIds,...parents,...threads]),access)
    const all=new Map([...past,...batch])
    return {contextIds,past,all}
  }

  /** A room observation with a configured intake lane uses the same account proof and model as intake. */
  async judgeAmbient(batch: readonly ObservedAmbientMessage[]) {
    const first = batch[0]
    if (!first) return null
    const grant = first.grant
    const matches = this.lanes.filter(({scope}) => scope.owner === first.owner && scope.stream === first.stream &&
      (!grant || (scope.connector === grant.connector && scope.sessionOwner === grant.member)))
    if (!matches.length) return undefined
    const lane = matches[0]!
    const access = await this.access(lane)
    if (!grant || !access || grant.version !== access.version || this.stopped) return null
    const ids = batch.map(m => m.eventId as Ref)
    const verified = await this.verifiedRows(lane,ids,access)
    const rows = new Map(verified.flatMap(row => { const entry = line(row); return entry ? [[entry.id,entry] as const] : [] }))
    const ambientOnly = batch.filter(m => !rows.has(m.eventId as Ref) && verified.some(row => row.id === m.eventId))
    let other = null
    if (ambientOnly.length) {
      const decision = await this.judge.evaluate(lane.key,access.version,ambientOnly.map(m=>m.eventId),this.model,
        missing=>({...ambientRequest(ambientOnly.filter(m=>missing.includes(m.eventId))),sensitivity:lane.scope.sensitivity}))
      const visible = await this.verifiedRows(lane,ambientOnly.map(m=>m.eventId as Ref),access)
      if (!this.stopped && visible.length === ambientOnly.length) other = decision.ambient
    }
    const fresh = [...rows.values()]
    if (!fresh.length) return other
    const {contextIds,past,all} = await this.history(lane, access, fresh, rows)
    const memory = loadIntakeMemoryContext(this.store,lane.scope,fresh,{workBrainDir:this.workBrainDir})
    const open = [...(await this.projected(lane,access,undefined,fresh[0]!.at)).values()].filter(i => i.data.state !== 'done')
    const context = contextIds.flatMap(id => past.has(id) ? [past.get(id)!] : [])
    const forwards = new Map<string,Judgment>()
    for (const line of fresh) await this.cross.classify(lane,access,line,forwards)
    const evidence = [...all.keys(),...open.flatMap(i=>i.data.evidence.map(e=>e.ref as Ref))]
    const decision = await this.judge.evaluate(lane.key,access.version,[...rows.keys()],this.model,missing =>
      this.chatRequest(lane,access,requestOf(lane.scope,access.kind,fresh.filter(m=>missing.includes(m.id)),context,open,all,memory)),
      evidence,this.recoverModel,forwards)
    const proofs = unique([...decision.proofs as Ref[],...evidence])
    const current = await this.lines(lane,proofs,access)
    if (this.stopped || proofs.some(id => !current.has(id))) return null
    return decision.ambient?.engage ? decision.ambient : other ?? decision.ambient
  }

  private chatRequest(l:Lane,a:Access,req:ReturnType<typeof requestOf>) {
    const context = JSON.parse(req.context) as {new:ChatLine[],messages?:unknown[]}
    const observed = this.store.rawDb.prepare(`SELECT sor_evidence_json FROM ambient_observations WHERE owner=? AND stream=? AND event_id=? AND json_extract(grant_json,'$.connector')=? AND json_extract(grant_json,'$.member')=? AND json_extract(grant_json,'$.version')=?`)
    context.messages = context.new.map(m => {
      const row=observed.get(l.scope.owner,l.scope.stream,m.id,l.scope.connector,l.scope.sessionOwner,a.version)
      return {eventId:m.id,sorEvidenceRefs:row ? JSON.parse(String(row.sor_evidence_json)) : []}
    })
    return {...req,context:JSON.stringify(context)}
  }

  private async process(l:Lane,version:string,ids:Ref[]) {
    const access=await this.access(l)
    if(!access || access.version!==version)throw Error('Chat scope unavailable')
    const batch=await this.lines(l,ids,access)
    const fresh=[...batch.values()]
    if(!fresh.length)throw Error('Chat batch unavailable')
    const {contextIds,past,all}=await this.history(l,access,fresh,batch)
    const linkedAnchors=new Set<Ref>()
    const forwards=new Map<string,Judgment>()
    for(const m of fresh) {
      const row=await this.cross.classify(l,access,m,forwards)
      if(!row)continue
      if(this.stopped)throw Error('Chat intake stopped')
      linkedAnchors.add(m.id)
      this.store.transaction(()=>{
        if(this.store.links.record(row)){
          const at=this.clock.now().getTime()
          this.signalOrigin(l,row.root,row.version,'cross-signal/'+row.signal.id,at)
          const duplicate=this.store.chats.atAnchor(l.key,access.version,row.signal.anchor)
          if(duplicate?.root===row.signal.anchor){
            const previous=watchId(l,access.version,duplicate.signal.item)
            if(this.store.personal.watch(previous))this.store.personal.signal(previous,'merged/'+row.signal.id,at)
          }
        }
      })
    }
    const memoryCtx=loadIntakeMemoryContext(this.store,l.scope,fresh,{workBrainDir:this.workBrainDir})
    const effectiveScope:ChatScope=memoryCtx.ownerAliases.length
      ? {...l.scope,aliases:unique([...l.scope.aliases,...memoryCtx.ownerAliases])}
      : l.scope
    const selected:ChatLine[]=[]
    const mutedLines:ChatLine[]=[]
    for(const m of fresh){
      if(linkedAnchors.has(m.id))continue
      if(this.store.funnel.isMuted(effectiveScope.owner,{stream:effectiveScope.stream,sender:m.author})){
        mutedLines.push(m)
        continue
      }
      const elig=intakeEligibility(m,effectiveScope,access.kind,all,memoryCtx)
      if(elig==='direct' || elig==='broadcast' || (effectiveScope.wideIntake===true && (elig==='ambient_mention' || elig==='unaddressed'))){
        selected.push(m)
      }
    }
    if(mutedLines.length){
      const nowMs=this.clock.now().getTime()
      for(const m of mutedLines){
        this.store.funnel.recordObserve({
          owner:effectiveScope.owner,project:effectiveScope.project,stream:effectiveScope.stream,anchor:m.id,kind:'muted',
          tier:'L0',confidence:'high',urgency:'fyi',wouldNotify:false,sensitivity:effectiveScope.sensitivity,
          sensitivityBlocked:false,passthrough:false,summary:'',quote:m.text.slice(0,120),
          reason:'已命中快速静音规则',dueAt:null,entityKey:null,model:'',promptVersion:chatPromptVersion,
          occurredAt:m.at,recordedAt:nowMs,
        })
      }
    }
    if(selected.length) {
      const open=[...(await this.projected(l,access,undefined,selected[0]!.at)).values()].filter(i=>i.data.state!=='done')
      const context=contextIds.flatMap(id=>past.has(id)?[past.get(id)!]:[])
      // Additional verified parents and thread membership authorize inclusion. Only the ten context lines reach the model.
      let output:Judgment
      try {
        output=await this.judge.evaluate(l.key,version,selected.map(m => m.id),this.model,missing => {
          const lines = selected.filter(m => missing.includes(m.id))
          return this.chatRequest(l,access,requestOf(effectiveScope,access.kind,lines,context,open,all,memoryCtx))
        }, [...all.keys(),...open.flatMap(i=>i.data.evidence.map(e=>e.ref as Ref))],this.recoverModel,forwards)
      } catch(error) {
        if(error instanceof ModelFailure && error.kind==='route'){
          const nowMs=this.clock.now().getTime()
          for(const m of selected){
            this.store.funnel.recordObserve({
              owner:effectiveScope.owner,project:effectiveScope.project,stream:effectiveScope.stream,anchor:m.id,kind:'sensitivity_blocked',
              tier:'L0',confidence:'low',urgency:'fyi',wouldNotify:false,sensitivity:effectiveScope.sensitivity,
              sensitivityBlocked:true,passthrough:false,summary:'',quote:'',
              reason:`敏感度 ${effectiveScope.sensitivity} 被模型路由策略拦截（需 firstParty 模型）`,
              dueAt:null,entityKey:null,model:this.model.model,promptVersion:chatPromptVersion,
              occurredAt:m.at,recordedAt:nowMs,
            })
          }
        }
        throw error
      }
      const used=unique([...output.proofs as Ref[],...all.keys(),...open.flatMap(i=>i.data.evidence.map(e=>e.ref as Ref))])
      const current=await this.lines(l,used,access)
      if(this.stopped || used.some(id=>!current.has(id)))throw Error('Chat evidence changed')
      const signals=accepted(effectiveScope,version,this.model.model,access.kind,selected,[...past.values()],open,output.items,undefined,memoryCtx,this.store.context.packRegistry.allUrgentCategories())
      const roots=new Map(open.map(i=>[i.data.id,i.anchor]))
      const savedAnchors=new Set<Ref>()
      const nowMs=this.clock.now().getTime()
      this.store.transaction(()=>{
        for(const s of signals) {
          s.model=output.models[s.anchor] ?? this.model.model
          const source=current.get(s.anchor)!,root=roots.get(s.item) ?? s.anchor
          const verdictCtx={allowedActionProtocols:this.store.context.packRegistry.mergedPolicyDefaults().allowedActionProtocols,now:new Date(nowMs),allowedEvents:new Set<string>([s.anchor]),entities:new Map()}
          const validated=validateVerdict({conclusion:s.summary,evidence:{events:[s.anchor],entities:[]}},verdictCtx)
          if(!validated.ok){
            const degraded=degradeChatTitle(source.text,s.anchor)
            const recheck=validateVerdict(degraded.verdict,verdictCtx)
            s.summary=recheck.ok?degraded.verdict.conclusion:CHAT_FALLBACK_TITLE
            if(validated.violations.some(v=>v.code==='ungrounded_state')){
              s.confidence='low'
              if(s.kind!=='resolution')s.tier='L3'
            }
          }
          const elig=intakeEligibility(source,effectiveScope,access.kind,current,memoryCtx)
          const tier=s.tier ?? (s.kind==='resolution'?'L0':'L2')
          const confidence=s.confidence ?? 'high'
          const urgency=s.urgency ?? 'soon'
          this.store.funnel.recordObserve({
            owner:l.scope.owner,project:l.scope.project,stream:l.scope.stream,anchor:s.anchor,kind:s.kind,
            tier,confidence,urgency,wouldNotify:tier==='L1' && !l.scope.observeOnly,
            sensitivity:l.scope.sensitivity,sensitivityBlocked:false,
            passthrough:!!source.replyTo && roots.has(source.replyTo),
            summary:s.summary,quote:s.quote,reason:s.reason ?? '',dueAt:s.dueAt,
            entityKey:chatEntity(s.item),model:s.model,promptVersion:s.promptVersion,
            occurredAt:s.at,recordedAt:nowMs,
          })
          const proofs:Ref[]=[]
          if(source.replyTo && current.has(source.replyTo))proofs.push(source.replyTo)
          if(source.thread && access.kind!=='dm' && !source.own && !source.mentions.includes(l.scope.sessionOwner)){
            const own=[...current.values()].find(p=>p.own && (p.id===source.thread || p.thread===source.thread) && p.at<=source.at)
            if(own)proofs.push(own.id)
          }
          const saved={signal:s,root,proofs}
          const isExtraForAnchor=savedAnchors.has(s.anchor) || (!!this.store.chats.atAnchor(l.key,version,s.anchor) && root===s.anchor)
          if(tier==='L3' || isExtraForAnchor){
            if(isExtraForAnchor){
              this.store.funnel.saveExtraChatSignal(l.key,version,s.id,s.item,s.anchor,root,saved)
            }
            if(s.kind!=='resolution'){
              const sourceKind=elig==='broadcast'?'broadcast':(elig==='ambient_mention' || elig==='unaddressed')?'ambient_mention':'chat_low_conf'
              this.store.funnel.upsertCandidate({
                owner:l.scope.owner,project:l.scope.project,tier:tier==='L0'?'L3':tier,sourceKind,
                stream:l.scope.stream,anchor:s.anchor,entityKey:chatEntity(s.item),sender:source.author,
                template:null,title:s.summary,quote:s.quote,
                reason:s.reason ?? (sourceKind==='broadcast'?'@所有人 行动项（默认归入 L3 待核）':'低置信度或同条拆分事项'),
                confidence,urgency,dueAt:s.dueAt,evidence:[{kind:'event',ref:s.anchor}],
                occurredAt:s.at,updatedAt:nowMs,
              })
            }
            continue
          }
          savedAnchors.add(s.anchor)
          if(l.scope.observeOnly)continue
          const newRoot=root===s.anchor && !this.store.chats.atAnchor(l.key,version,root)
          this.store.chats.save(l.key,version,saved)
          if(s.kind==='resolution'){
            this.store.funnel.markCandidateDoneByEntity(l.scope.owner,chatEntity(s.item),nowMs)
          }
          if(newRoot) {
            // Owner rules see a new request in the transaction that records it, before its Watch exists.
            const created=transition(l.scope,s,source)
            if(created && created.data.state!=='done')this.store.personal.rules.apply(l.scope.owner,
              ruleItem({...created.data,project:l.scope.project,counterparty:{ref:s.peer,name:''}}),nowMs)
          }
          if(newRoot)for(const id of this.store.links.forwards(root)){
            const bridge=this.store.archive.forAccount(id,l.scope)
            const other=bridge && this.lanes.find(o=>sameProject(l,o) && o.scope.stream===bridge.stream)
            if(other)this.store.links.recheckReplies(id,other.key,version)
          }
          this.enroll(l,version,saved,true);roots.set(s.item,root)
        }
        this.store.funnel.clearBatchFailure(l.key,version,ids)
        this.finish(l,version,ids,batch)
      })
    } else this.store.transaction(()=>{
      this.store.funnel.clearBatchFailure(l.key,version,ids)
      this.finish(l,version,ids,batch)
    })
  }
  private finish(l:Lane,version:string,ids:Ref[],batch:Map<Ref,ChatLine>){
    this.store.chats.finish(l.key,version,[...batch.keys()])
    this.store.chats.finish(l.key,version,ids.filter(id=>!batch.has(id)),this.clock.now().getTime()+retryMs)
    this.resumeChecks(l,version)
  }
  start(){this.stopped=false;this.arm()}
  async stop(){this.stopped=true;this.cancel?.();await this.running}
  private arm() {
    if(this.stopped || this.running)return
    this.cancel?.()
    const now=this.clock.now().getTime()
    const jobs=this.lanes.flatMap(l=>{
      const version=this.versions.get(l.key),j=version && this.store.chats.next(l.key,version,now)
      return j?[{l,...j}]:[]
    })
    const next=jobs.sort((a,b)=>a.due-b.due)[0]
    if(!next)return
    this.cancel=this.clock.schedule(Math.max(0,next.due-now),async()=>{
      if(this.stopped)return
      if(!next.version){this.arm();return}
      const version=next.version,ids=this.store.chats.batch(next.l.key,version,this.clock.now().getTime())
      this.running=this.process(next.l,version,ids).catch(error=>{
        const nowAt=this.clock.now().getTime()
        const message=error instanceof Error?error.message:String(error)
        const isTransientScope=message==='Chat scope unavailable' || message==='Chat batch unavailable' || message==='Chat evidence changed' || message==='Chat intake stopped'
        if(isTransientScope){
          this.store.chats.finish(next.l.key,version,ids,nowAt+retryMs)
          return
        }
        const status=this.store.funnel.recordBatchFailure(next.l.key,version,ids,message,nowAt,this.maxBatchRetries)
        if(status.dead){
          this.store.chats.finish(next.l.key,version,ids)
          this.resumeChecks(next.l,version)
        } else {
          this.store.chats.finish(next.l.key,version,ids,nowAt+retryMs*status.attempts)
        }
        this.onBatchError?.({scope:next.l.key,version,events:ids,attempts:status.attempts,dead:status.dead,error:message})
      })
      try{await this.running}finally{this.running=undefined;this.arm()}
    })
  }
}
