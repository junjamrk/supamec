import { isDeepStrictEqual } from 'node:util'
import { createBatchReader } from './chat-reading.ts'
import { permits, ReadingDepth, type DepthLevel } from '../reading/depth.ts'
import { keyFor } from '../reading/policy.ts'
import { confirmReading, readable, readingEvidence, readingLine, replaceRevision, seedArtifacts } from '../reading/artifacts.ts'
import { ReadingWork, workOrder, type WorkBatch } from '../reading/work.ts'
import type { AmbientVerdict, ObservedAmbientMessage } from '../proactivity/ambient-engagement.ts'
import { alternateInternalRef } from '../legacy-ref-migration.ts'
import { applyCalendarReceipt, calendarSourceRef } from './chat-calendar-receipt.ts'
import type { SourceSnapshot,Watch } from '../watch/decide.ts'
import { matchesSourceMessage } from '../connectors/verified-message.ts'
import type { SourceTriage } from '../connectors/source-adapter.ts'
import { type Change,type Ref } from '../domain.ts'
import { businessEpoch,type OwnerAction } from '../storage/snoozes.ts'
import { CrossRoomChats,sameProject,type ChatLane,type ChatAccess,type CrossEvent } from './chat-cross-room.ts'
import { ChatReplies } from './chat-replies.ts'
import { CorrectionError } from '../knowledge/correction.ts'
import { withdrawal } from '../storage/message-context.ts'
import type { Clock,ModelPort,UserSessionConnector } from '../ports.ts'
import type { Store } from '../storage/store.ts'
import type { ReplyBinding } from '../storage/reply-waits.ts'
import type { ChatBatching, SavedChatSignal } from '../storage/chat-intake.ts'
import { chatEntity,chatPromptVersion,digest,transition,type ChatItem,type ChatLine,type ChatScope } from './chat-intake.ts'

export interface ChatBatchErrorEvent {
  scope: string
  version: string
  events: Ref[]
  error: string
}
export interface ChatIntakeConfig {
  /** The chat triaged in this conversation, or undefined when no installed source manages its account. */
  scopeFor: (connector: string, sessionOwner: Ref, stream: Ref) => ChatScope | undefined
  model?: ModelPort
  digestMs?: number
  changed?: () => void
  idleFlushMs?: number
  /** ...or as soon as this many messages wait (default 40). */
  maxBatchSize?: number
  onBatchError?: (event: ChatBatchErrorEvent) => void
  /** Called once when a source's triage starts being refused, not per message or batch. */
  onRefused?: (connector: string, reason: SourceTriage['reason']) => void
}

type Lane=ChatLane
type Access=ChatAccess
export const chatAgreement='chat-request-deadline'
function watchId(l:Lane,version:string,item:string){return 'chat/'+digest([l.key,version,item,chatAgreement])}
export function laneKey(scope:ChatScope){
  return digest([scope.owner,scope.project,scope.connector,scope.sessionOwner,scope.stream,scope.aliases,scope.sensitivity])
}
function unique<T>(values:Iterable<T>){return [...new Set(values)]}
export class ChatWorker {
  private readonly readBatch: ReturnType<typeof createBatchReader>
  private readonly work:ReadingWork
  private readonly depth:ReadingDepth
  private readonly digestMs:number
  private readonly changed?:()=>void
  private readonly signal=new AbortController()
  private store:Store
  private clock:Clock
  private readonly model?:ModelPort
  private readonly scopeFor:ChatIntakeConfig['scopeFor']
  private readonly connectors:Record<string,UserSessionConnector>
  private rooms=new Map<string,Lane>()
  private connected:(l:Lane)=>boolean
  private versions=new Map<string,string>()
  private readonly readyGrants=new Set<string>()
  private cross:CrossRoomChats
  private deliveryGuards=new Map<string,()=>boolean>()
  private readonly batching:ChatBatching
  private onBatchError?:(event:ChatBatchErrorEvent)=>void
  private readonly onRefused?:ChatIntakeConfig['onRefused']
  // Sensitivity belongs to the lane and the model to this worker. More messages cannot change either.
  // The durable queue survives a restart with a different model. The refusal does not.
  private readonly refused=new Set<string>()
  private replies:ChatReplies
  private readonly slots:Record<WorkBatch['lane'],{cancel?:()=>void;running?:Promise<void>}>={live:{},history:{}}
  private stopped=true
  private available:(l:Lane,version:string,from:string)=>boolean
  constructor(store:Store,clock:Clock,config:ChatIntakeConfig,connectors:Record<string,UserSessionConnector>,
    available:(l:Lane,version:string,from:string)=>boolean) {
    this.work=new ReadingWork(store.rawDb)
    this.depth=new ReadingDepth(store.rawDb)
    this.changed=config.changed
    this.digestMs=config.digestMs??15*60_000
    this.available=available
    this.replies=new ChatReplies(store)
    this.store=store;this.clock=clock;this.model=config.model
    this.onBatchError=config.onBatchError
    this.onRefused=config.onRefused
    this.batching={idleMs:config.idleFlushMs ?? 4_000,size:Math.max(1,Math.min(config.maxBatchSize ?? 40,56))}
    this.scopeFor=config.scopeFor
    this.connectors=connectors
    this.connected=l=>readable(connectors[l.scope.connector])
    this.cross=new CrossRoomChats(store,()=>this.lanes,{
      access:l=>this.access(l),base:async(l,a,id,at)=>(await this.projected(l,a,id,at)).get(id),
      interval:(l,a,row,full)=>this.interval(l,a,row,full),available:(l,v,at)=>this.available(l,v,at),
    })
    this.readBatch = createBatchReader({
      store, clock, work: this.work, cross: this.cross, model: this.model, signal: this.signal.signal,
      sources: {
        lanes: () => this.lanes,
        scope: (l, version) => {
          const scoped = this.scope(l.scope.connector, l.scope.sessionOwner, l.scope.stream)
          return !this.stopped && this.versions.get(l.key) === version && scoped && laneKey(scoped) === l.key ? scoped : undefined
        },
        current: (l, version) => this.current(l, version),
        readingLane: (owner, scope, version) => this.readingLane(owner, scope, version),
        access: l => this.access(l),
        verifiedRows: (l, ids, access) => this.verifiedRows(l, ids, access),
        lines: (l, ids, access) => this.lines(l, ids, access),
        projected: (l, access, at) => this.projected(l, access, undefined, at),
      },
      hooks: {
        permitsReading: (l, job) => this.permitsReading(l, job),
        intervalMs: (l, job) => this.intervalMs(l, job),
        assess: (l, at) => this.depth.assess(l.scope.owner, l.scope.session ?? l.scope.stream, this.digestMs, at),
        refuse: (l, lines, sensitivity) => this.refuse(l, lines, sensitivity),
        resumeChecks: (l, version) => this.resumeChecks(l, version),
        enroll: (l, version, saved) => this.enroll(l, version, saved, true),
        linked: (l, version, row, now) => {
          this.signalOrigin(l, row.root, row.version, 'cross-signal/' + row.signal.id, now)
          const duplicate = this.store.chats.atAnchor(l.key, version, row.signal.anchor)
          if (duplicate?.root !== row.signal.anchor) return
          const previous = watchId(l, version, duplicate.signal.item)
          if (this.store.personal.watch(previous)) this.store.personal.signal(previous, 'merged/' + row.signal.id, now)
        },
        changed: config.changed,
      },
    })
  }
  /** The chat-triage scope of a conversation, if an installed source manages its account. */
  scope(connector:string,sessionOwner:Ref,stream:Ref) { return this.scopeFor(connector,sessionOwner,stream) }
  /** Lanes of conversations whose account an installed source still manages. Uninstalling drops them. */
  private get lanes():Lane[] {
    return [...this.rooms.values()].filter(l=>{
      const scope=this.scopeFor(l.scope.connector,l.scope.sessionOwner,l.scope.stream)
      return scope!==undefined && laneKey(scope)===l.key
    })
  }
  /** The conversation's lane, made when its account's installed source first registers or delivers it. */
  private lane(source:string,owner:Ref,stream:Ref):Lane|undefined {
    const scope=this.scopeFor(source,owner,stream)
    if(!scope)return
    const room=JSON.stringify([source,owner,stream]),key=laneKey(scope),known=this.rooms.get(room)
    if(known?.key===key){known.scope=scope;return known}
    const connectors=this.connectors
    // A source installed from the market mounts its connector after start-up, so a lane reads the live one.
    const lane:Lane={key,scope,get client(){
      const client=connectors[scope.connector]
      if(!client)throw Error('Reading requires a mounted source')
      return client
    }}
    this.rooms.set(room,lane)
    return lane
  }
  registered(source:string,owner:Ref,stream:Ref,version:string) {
    const l=this.lane(source,owner,stream)
    if(!l)return
    const now=this.clock.now().getTime()
    const restored=this.versions.get(l.key)!==version
    this.versions.set(l.key,version)
    this.store.transaction(()=>{
      if(!l.client.projectPerception)this.store.chats.seed(l.key,version,source,owner,stream,now,0)
      seedArtifacts(this.store,l,version,now)
      this.work.register(l,version)
      if(restored)this.work.wake(l.scope.owner,['permission','privacy','no_reading_source'],l.scope.session??l.scope.stream)
      // Outgoing messages have no inbound request to wait for. Their own reading remains independently pending.
      this.store.rawDb.prepare(`UPDATE chat_work SET done=1 WHERE scope=? AND version=? AND done=0
        AND EXISTS (SELECT 1 FROM events WHERE id=chat_work.event AND json_extract(data,'$.isSelf')=1)`).run(l.key,version)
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
    const lanes=this.lanes.filter(l=>l.scope.connector===source && l.scope.sessionOwner===owner)
    // SourceRunner calls ready only on connect. Registration already woke the initial grant.
    for(const workspace of unique(lanes.map(l=>l.scope.owner))){
      const key=JSON.stringify([workspace,source,owner,version])
      if(this.readyGrants.has(key) && this.work.grantRestored(workspace,source,owner,version))this.arm()
      this.readyGrants.add(key)
    }
    for(const l of lanes)if(l.scope.reminders)this.resumeChecks(l,version)
  }
  private resumeChecks(l:Lane,version:string) {
    if(!l.scope.reminders || this.store.chats.hasUnclassified(l.key,version))return
    const at=this.clock.now().getTime()
    for(const {signal} of this.store.chats.roots(l.key,version)) {
      const id=watchId(l,version,signal.item),last=this.store.personal.watches.decisionAt(id,at)
      if(last?.choice==='verify')this.store.personal.signal(id,'chat-ready/'+last.id,at)
    }
  }
  /** Why triage is refused for this source's conversations, while any of them is. */
  refusal(connector:string):SourceTriage['reason']|undefined {
    return [...this.rooms.values()].some(l=>l.scope.connector===connector && this.refused.has(l.key) && this.connected(l))?'model_not_first_party':undefined
  }
  private refuse(l:Lane,lines:ChatLine[],sensitivity:ChatScope['sensitivity']) {
    const nowMs=this.clock.now().getTime()
    for(const m of lines){
      this.store.funnel.recordObserve({
        owner:l.scope.owner,project:l.scope.project,stream:l.scope.stream,anchor:m.id,kind:'sensitivity_blocked',
        tier:'L0',confidence:'low',urgency:'fyi',wouldNotify:false,sensitivity,
        sensitivityBlocked:true,passthrough:false,summary:'',quote:'',
        reason:`敏感度 ${sensitivity} 被模型路由策略拦截（需 firstParty 模型）`,
        dueAt:null,entityKey:null,model:this.model?.model??'',promptVersion:chatPromptVersion,
        occurredAt:m.at,recordedAt:nowMs,
      })
    }
    const first=!this.refusal(l.scope.connector)
    this.refused.add(l.key)
    if(first)this.onRefused?.(l.scope.connector,'model_not_first_party')
  }
  withdrawn(source:string,owner:Ref,stream:Ref,version:string,target:Ref,event:Ref,live=false) {
    const l=this.lane(source,owner,stream)
    if(!l)return
    this.work.exclude({scope:l.key,version},target,'withdrawn')
    const revision=replaceRevision(this.store,this.work,l,version,target,event)
    if(revision)this.ingest(source,owner,revision,this.clock.now().getTime(),version,live)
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
          checkedAt:at,recordedAt:at,observedAt:at,freshUntil:at+120_000,closed:true,measures:{merged:true,pending:false}}
      return null
    }
    const checked=access?.version===b.version && await this.checkedItem(l,access,b.item,verifyInterval)
    if(!checked || checked.item.anchor!==watch.goalRef)return null
    const {item}=checked
    if(verifyInterval)this.deliveryGuards.set(watch.id,checked.current)
    const messages=item.data.evidence.map(e=>e.ref),last=messages.at(-1)!,at=this.clock.now().getTime()
    return {owner:watch.owner,project:watch.project,entity:watch.entity,entityLabel:item.data.conclusion,ref:last,sourceMessages:messages,
      checkedAt:at,recordedAt:at,observedAt:at,freshUntil:at+120_000,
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
  ingest(source:string,owner:Ref,row:Change,received:number,version:string,live=true) {
    const at=Date.parse(row.occurredAt)
    const l=this.lane(source,owner,row.stream)
    if(l){
      const entry=readingLine(l,row)
      if(!entry && l.client.projectPerception)return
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
      if(!entry)return
      this.store.chats.put(l.key,version,row.id,received,row.occurredAt,entry.position ?? 0)
      if(row.isSelf)this.store.chats.finish(l.key,version,[row.id])
      this.work.put(l,version,row.id,String(row.rev??''),row.occurredAt,received,live,
        !row.isSelf && (!!l.scope.direct || entry.mentions.includes(owner)))
      if(l.scope.reminders && row.replyTo && !row.isSelf)for(const id of this.store.replies.chatAffected(l.key,version,row.replyTo,row.author)){
        const watch=watchId(l,version,id)
        if(this.store.personal.watch(watch))this.store.personal.signal(watch,'chat-reply/'+row.id,received)
      }
      this.arm()
    }
  }
  private async access(l:Lane):Promise<Access|null> {
    if(!this.connected(l))return null
    const member=await l.client.me()
    if(member.owner!==l.scope.sessionOwner || (await l.client.probe(l.scope.stream)).history==='none')return null
    const room=l.client.conversation ? await l.client.conversation(l.scope.stream)
      : l.client.projectPerception ? {ref:l.scope.stream,kind:'group'} : undefined
    const again=await l.client.me()
    if(!room || room.ref!==l.scope.stream || !['dm','group','topic'].includes(room.kind) ||
      again.owner!==member.owner || again.grantVersion!==member.grantVersion)return null
    return {version:member.grantVersion,kind:room.kind}
  }
  private async verifiedRows(l:Lane,ids:Ref[],access:Access) {
    const client=l.client
    const initial=this.scope(l.scope.connector,l.scope.sessionOwner,l.scope.stream)
    if(!initial || laneKey(initial)!==l.key)throw Error('Conversation authorization changed')
    const muted=!!initial.muted
    const rows=unique(ids).flatMap(id=>{
      const row=readingEvidence(this.store,l,id)
      return row?.stream===l.scope.stream?[row]:[]
    })
    const recheck=async()=>{
      if(client!==this.connectors[l.scope.connector])throw Error('Conversation authorization changed')
      const current=await this.access(l)
      const scope=this.scope(l.scope.connector,l.scope.sessionOwner,l.scope.stream)
      if(current?.version!==access.version || current.kind!==access.kind ||
        !scope || laneKey(scope)!==l.key || muted!==!!scope.muted || client!==this.connectors[l.scope.connector])throw Error('Conversation authorization changed')
    }
    const visible=await confirmReading(l,rows,recheck,target=>this.store.archive.current(target,l.scope))
    await recheck()
    return rows.filter(row=>visible.has(row.id) && isDeepStrictEqual(row,readingEvidence(this.store,l,row.id)))
  }
  private async lines(l:Lane,ids:Ref[],access:Access) {
    const result=new Map<Ref,ChatLine>()
    for(const row of await this.verifiedRows(l,ids,access)) {
      const item=readingLine(l,row)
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
        const row=readingEvidence(this.store,l,id)
        const parsed=row && readingLine(l,row)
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
          if(l.scope.session)this.store.context.services.readingModels?.quality.feedback(
            l.scope.connector,l.scope.session,item.anchor,input.action==='undo'?null:true,
          )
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
      if(!access || !l.client.confirmMessages || !this.store.archive.forAccount(event.id,l.scope))continue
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
  readingLane(owner:string,scope:string,version:string) {
    for(const l of this.rooms.values()) {
      if(l.scope.owner===owner && l.key===scope && this.current(l,version))return l
    }
  }

  private current(l:Lane,version:string) {
    const s=this.scope(l.scope.connector,l.scope.sessionOwner,l.scope.stream)
    return !!s && !this.stopped && this.connected(l) && laneKey(s)===l.key &&
      this.versions.get(l.key)===version && !s.muted
  }

  projectedInbound(owner:string) {
    if(!this.work.db.prepare("SELECT 1 FROM reading_items WHERE owner=? AND graph_wait='projection'").get(owner))return
    this.work.wake(owner,['projection'])
    this.arm()
  }

  async judgeAmbient(batch:readonly ObservedAmbientMessage[]):Promise<AmbientVerdict|null|undefined> {
    const first=batch[0]
    if(!first)return null
    const grant=first.grant
    const l=this.lanes.find(({scope})=>scope.owner===first.owner && scope.stream===first.stream &&
      (!grant || (scope.connector===grant.connector && scope.sessionOwner===grant.member)))
    if(!l)return
    const access=await this.access(l)
    if(!grant || !access || grant.version!==access.version || !this.current(l,grant.version))return null
    const ids=batch.map(m=>m.eventId as Ref)
    const rows=await this.verifiedRows(l,ids,access)
    if(rows.length!==ids.length)return null
    const key={scope:l.key,version:grant.version}
    if(this.slots.live.running)await this.slots.live.running
    if(!this.current(l,grant.version))return null
    if(!this.slots.live.running && ids.some(id=>!this.work.get(key,id)?.judgment)) {
      const now=this.clock.now().getTime()
      const job=this.work.next(key,this.batching,now,!!this.model).find(row=>
        row.lane==='live' && row.stage==='judge' && row.due<=now && row.ids.some(id=>ids.includes(id)))
      if(job)await this.run(l,job)
    }
    if(!this.current(l,grant.version) || (await this.verifiedRows(l,ids,access)).length!==ids.length)return null
    const work=ids.map(id=>this.work.get(key,id))
    if(work.some(row=>!row?.judgment))return null
    const trigger=work.find(row=>row?.judgment?.should_speak && row.direct && row.lane==='live')
    return {engage:!!trigger,reason:'conversation',triggerEventId:trigger?.event??null,sorEvidenceRefs:trigger?[trigger.event]:[]}
  }

  start(){
    this.stopped=false
    for(const owner of unique(this.lanes.map(l=>l.scope.owner))) {
      this.work.wake(owner,['projection','permission','no_reading_source','privacy','paused','limit'])
    }
    this.arm()
  }

  readingDepth(owner:string,session:string) {
    return this.depth.state(owner,session,this.digestMs)
  }

  pinReadingDepth(owner:string,session:string,level:DepthLevel|null) {
    const at=this.clock.now().getTime()
    const state=this.store.transaction(()=>{
      const next=this.depth.pin(owner,session,level,this.digestMs,at)
      this.work.wake(owner,['depth'],session)
      if(!next.pinned || permits(next.level,'digest')){
        const cadence=this.effectiveInterval(next.intervalMs,'live')
        this.store.rawDb.prepare(`UPDATE reading_items SET next_digest=MIN(next_digest,judged_at+?)
          WHERE owner=? AND session=? AND lane='live' AND rules IS NULL AND digest_at IS NULL AND judged_at IS NOT NULL`)
          .run(cadence,owner,session)
      }
      return next
    })
    this.arm()
    if(!state.pinned || state.level!=='rules'){
      void this.store.context.services.onDepthChange?.(owner,session).catch(()=>console.warn('Conversation reading remains pending'))
    }
    this.changed?.()
    return state
  }

  private permitsReading(l:Lane,job:Pick<WorkBatch,'stage'>) {
    const plan=this.readingDepth(l.scope.owner,l.scope.session??l.scope.stream)
    // Automatic pacing never withholds a direct question or an owner task.
    return !plan.pinned || permits(plan.level,job.stage)
  }

  private intervalMs(l:Lane,job:WorkBatch) {
    const cadence=this.readingDepth(l.scope.owner,l.scope.session??l.scope.stream).intervalMs
    return this.effectiveInterval(cadence,job.lane)
  }

  private effectiveInterval(cadence:number,lane:WorkBatch['lane']) {
    const {readingModels,usage}=this.store.context.services
    const pool=readingModels?.pool()
    if(!pool || !usage)return cadence
    const state=usage.limits.state(keyFor(pool.sourceKind,lane,pool.program))
    const factor=state.mode==='slow'?usage.limits.configuration().settings.slowFactor:1
    return Math.min(86_400_000,cadence*factor)
  }

  resume(owner:string,trigger:'source'|'limits'='source') {
    const inflight=Object.values(this.slots).flatMap(slot=>slot.running?[slot.running]:[])
    if(inflight.length){
      void Promise.all(inflight).then(()=>{if(!this.stopped)this.wake(owner,trigger)})
      return
    }
    this.wake(owner,trigger)
  }

  private wake(owner:string,trigger:'source'|'limits') {
    if(trigger==='source'){
      this.refused.clear()
      this.work.wake(owner,['no_reading_source','provider_error','invalid_response','deadline','permission','unsupported','privacy'])
    }
    this.work.wake(owner,['paused','limit'])
    this.arm()
  }

  async stop(){
    this.stopped=true
    this.signal.abort()
    for(const slot of Object.values(this.slots))slot.cancel?.()
    await Promise.all(Object.values(this.slots).map(slot=>slot.running))
  }

  private arm() {
    if(this.stopped || (this.slots.live.running && this.slots.history.running))return
    const now=this.clock.now().getTime()
    const jobs=this.lanes.flatMap(l=>{
      const version=this.versions.get(l.key)
      return !version || this.refused.has(l.key) ? [] :
        this.work.next({scope:l.key,version},this.batching,now,!!this.model).map(job=>({l,job}))
    })
    // A slow archive request must never hold the live slot. Each lane is single-flight.
    for(const lane of ['live','history'] as const){
      const slot=this.slots[lane]
      if(slot.running)continue
      slot.cancel?.()
      const next=jobs.filter(item=>item.job.lane===lane)
        .sort((a,b)=>a.job.due>now || b.job.due>now ? a.job.due-b.job.due : workOrder(a.job,b.job))[0]
      if(next)slot.cancel=this.clock.schedule(Math.max(0,next.job.due-now),()=>this.run(next.l,next.job))
    }
  }

  private async run(l:Lane,job:WorkBatch) {
    const slot=this.slots[job.lane]
    if(this.stopped || slot.running)return
    slot.cancel?.()
    slot.running=this.readBatch(l,job).catch(()=>{
      this.work.wait(job,'permission')
      this.onBatchError?.({scope:l.key,version:job.version,events:job.ids,error:'reading_pending'})
    })
    try{await slot.running}finally{slot.running=undefined;this.arm()}
  }
}
