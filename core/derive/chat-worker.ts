import { cancelBlocked, resumeTasks } from '../reading/task-gate.ts'
import { wakeReason, type WakeReason } from '../reading/wake.ts'
import type { SourceReceipt } from '../contracts/plan-to-nine.ts'
import { ChatViews } from './chat-views.ts'
import { recordSentReply } from './chat-sent-reply.ts'
import { isDeepStrictEqual } from 'node:util'
import { createBatchReader } from './chat-reading.ts'
import { permits, ReadingDepth, type DepthLevel } from '../reading/depth.ts'
import { keyFor } from '../reading/policy.ts'
import { confirmReading, readable, readingEvidence, readingLine, replaceRevision, seedArtifacts } from '../reading/artifacts.ts'
import { ReadingWork, retryableWaits, workOrder, type WorkBatch } from '../reading/work.ts'
import type { AmbientVerdict, ObservedAmbientMessage } from '../proactivity/ambient-engagement.ts'
import { alternateInternalRef } from '../legacy-ref-migration.ts'
import { applyCalendarReceipt, calendarSourceRef } from './chat-calendar-receipt.ts'
import type { SourceSnapshot,Watch } from '../watch/decide.ts'
import { matchesSourceMessage } from '../connectors/verified-message.ts'
import type { SourceTriage } from '../connectors/source-adapter.ts'
import { type Change,type Ref } from '../domain.ts'
import { businessEpoch,type OwnerAction } from '../storage/snoozes.ts'
import { ChatLanes } from './chat-lanes.ts'
import { CrossRoomChats,sameProject,type ChatLane,type ChatAccess } from './chat-cross-room.ts'
import { ChatReplies } from './chat-replies.ts'
import { CorrectionError } from '../knowledge/correction.ts'
import { withdrawal } from '../storage/message-context.ts'
import type { Clock,ModelPort,UserSessionConnector } from '../ports.ts'
import type { Store } from '../storage/store.ts'
import type { ReplyBinding } from '../storage/reply-waits.ts'
import type { ChatBatching, SavedChatSignal } from '../storage/chat-intake.ts'
import { chatEntity,chatPromptVersion,digest,type ChatLine,type ChatScope } from './chat-intake.ts'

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
function unique<T>(values:Iterable<T>){return [...new Set(values)]}
export class ChatWorker {
  private following = false
  /** Ask about what is overdue. Started by a due timer, with a note for any that are late. */
  async followUp(owner: string, late: ReadonlyMap<string, string> = new Map()): Promise<ReadonlySet<string>> {
    if (this.stopped || this.following) return new Set()
    this.following = true
    try { this.resumeTasks(owner); return await this.readBatch.followUp(owner, late) } finally { this.following = false }
  }
  resumeTasks(owner:string) {
    if(!this.stopped && resumeTasks(this.store,owner))this.arm()
  }
  private readonly readBatch: ReturnType<typeof createBatchReader>
  private readonly work:ReadingWork
  private readonly depth:ReadingDepth
  private readonly digestMs:number
  private readonly customWindow:boolean
  private readonly changed?:()=>void
  private readonly signal=new AbortController()
  private store:Store
  private clock:Clock
  private readonly model?:ModelPort
  private readonly connectors:Record<string,UserSessionConnector>
  private readonly rooms:ChatLanes
  private connected:(l:Lane)=>boolean
  private versions=new Map<string,string>()
  private readonly readyGrants=new Set<string>()
  private readonly views: ChatViews
  private cross:CrossRoomChats
  private deliveryGuards=new Map<string,()=>boolean>()
  private readonly batching:ChatBatching
  private onBatchError?:(event:ChatBatchErrorEvent)=>void
  private readonly onRefused?:ChatIntakeConfig['onRefused']
  // More messages cannot change a refusal. Another model or another privacy level can.
  // The durable queue survives a restart with a different model. The refusal does not.
  private readonly refused=new Set<string>()
  private replies:ChatReplies
  private readonly slots:Record<WorkBatch['lane'],{cancel?:()=>void;running?:Promise<void>}>={live:{},history:{}}
  private cancelRetry?:()=>void
  private stopped=true
  private available:(l:Lane,version:string,from:string)=>boolean
  constructor(store:Store,clock:Clock,config:ChatIntakeConfig,connectors:Record<string,UserSessionConnector>,
    available:(l:Lane,version:string,from:string)=>boolean) {
    this.work=new ReadingWork(store.rawDb,()=>clock.now().getTime())
    this.depth=new ReadingDepth(store.rawDb)
    this.changed=config.changed
    this.digestMs=config.digestMs??15*60_000
    this.customWindow=config.digestMs!==undefined
    this.available=available
    this.replies=new ChatReplies(store)
    this.store=store;this.clock=clock;this.model=config.model
    this.onBatchError=config.onBatchError
    this.onRefused=config.onRefused
    this.batching={idleMs:config.idleFlushMs ?? 4_000,size:Math.max(1,Math.min(config.maxBatchSize ?? 40,56))}
    this.connectors=connectors
    this.rooms=new ChatLanes(config.scopeFor,connectors,l=>{
      this.refused.delete(l.key)
      this.work.wake(l.scope.owner,['privacy','permission'],l.scope.session??l.scope.stream)
    })
    this.connected=l=>readable(connectors[l.scope.connector])
    this.cross=new CrossRoomChats(store,()=>this.lanes,{
      access:l=>this.access(l),base:async(l,a,id,at)=>(await this.views.projected(l,a,id,at)).get(id),
      interval:(l,a,row,full)=>this.interval(l,a,row,full),available:(l,v,at)=>this.available(l,v,at),
    })
    this.views=new ChatViews({
      store,clock,cross:this.cross,replies:this.replies,versions:this.versions,
      lanes:()=>this.lanes,readingLane:(owner,scope,version)=>this.readingLane(owner,scope,version),
      access:l=>this.access(l),lines:(l,ids,access)=>this.lines(l,ids,access),available,
    })
    this.readBatch = createBatchReader({
      store, clock, work: this.work, cross: this.cross, model: this.model, signal: this.signal.signal,
      sources: {
        lanes: () => this.lanes,
        scope: (l, version) => {
          return !this.stopped && this.versions.get(l.key) === version ? this.rooms.live(l) : undefined
        },
        current: (l, version) => this.current(l, version),
        readingLane: (owner, scope, version) => this.readingLane(owner, scope, version),
        access: l => this.access(l),
        verifiedRows: (l, ids, access) => this.verifiedRows(l, ids, access),
        lines: (l, ids, access) => this.lines(l, ids, access),
        projected: (l, access, at) => this.views.projected(l, access, undefined, at),
      },
      hooks: {
        permitsReading: (l, job) => this.permitsReading(l, job),
        intervalMs: (l, job) => this.intervalMs(l, job),
        assess: (l, at) => this.depth.assess(l.scope.owner, l.scope.session ?? l.scope.stream, this.digestMs, at),
        refuse: (l, lines, sensitivity) => this.refuse(l, lines, sensitivity),
        resumeChecks: (l, version) => this.resumeChecks(l, version),
        enroll: (l, version, saved) => this.enroll(l, version, saved, true),
        recorded: (l, version, item) => this.views.recordMatter(l, version, item),
        linked: (l, version, row, now) => {
          const origin = this.readingLane(l.scope.owner, row.scope, row.version)
          if (origin) this.views.recordMatter(origin, row.version, row.signal.item)
          this.signalOrigin(l, row.root, row.version, 'cross-signal/' + row.signal.id, now)
          const duplicate = this.store.chats.atAnchor(l.key, version, row.signal.anchor)
          if (duplicate?.root !== row.signal.anchor) return
          this.views.recordMatter(l, version, duplicate.signal.item)
          const previous = watchId(l, version, duplicate.signal.item)
          if (this.store.personal.watch(previous)) this.store.personal.signal(previous, 'merged/' + row.signal.id, now)
        },
        changed: config.changed,
      },
    })
  }
  /** The chat-triage scope of a conversation, if an installed source manages its account. */
  scope(connector:string,sessionOwner:Ref,stream:Ref) { return this.rooms.scopeFor(connector,sessionOwner,stream) }
  private get lanes():Lane[] { return this.rooms.all() }
  registered(source:string,owner:Ref,stream:Ref,version:string) {
    const l=this.rooms.open(source,owner,stream)
    if(!l)return
    const now=this.clock.now().getTime()
    const restored=this.versions.get(l.key)!==version
    this.versions.set(l.key,version)
    this.store.transaction(()=>{
      if(!l.client.projectPerception)this.store.chats.seed(l.key,version,source,owner,stream,now,0)
      seedArtifacts(this.store,l,version,now)
      this.takeLiveArrivals(l,version)
      this.work.register(l,version)
      if(restored)this.work.wake(l.scope.owner,['permission','privacy','no_reading_source'],l.scope.session??l.scope.stream)
      // 一次失败的调用不能让这条消息永远停在这里。来源每次挂上时重排一轮，且只重排一轮。
      this.work.wake(l.scope.owner,retryableWaits,l.scope.session??l.scope.stream)
      // Outgoing messages have no inbound request to wait for. Their own reading remains independently pending.
      this.store.rawDb.prepare(`UPDATE chat_work SET done=1 WHERE scope=? AND version=? AND done=0
        AND EXISTS (SELECT 1 FROM events WHERE id=chat_work.event AND json_extract(data,'$.isSelf')=1)`).run(l.key,version)
      if(l.scope.reminders)for(const saved of this.store.chats.roots(l.key,version))this.enroll(l,version,saved,false)
    })
    this.arm()
  }
  /** What arrived live stays live: it gets its place before the rest of the archive is registered as history. */
  private takeLiveArrivals(l:Lane,version:string) {
    const {owner,connector,sessionOwner,stream}=l.scope
    for(const {receipt,received} of this.store.chats.liveArrivals(owner,connector,sessionOwner,version,stream,l.key)){
      // The inbox still holds it, tries it again and counts the failures.
      try{this.consider(receipt,received)}catch{continue}
    }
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
    return this.rooms.known().some(l=>l.scope.connector===connector && this.refused.has(l.key) && this.connected(l))?'model_not_first_party':undefined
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
    const l=this.rooms.open(source,owner,stream)
    if(!l)return
    this.work.exclude({scope:l.key,version},target,'withdrawn')
    const revision=replaceRevision(this.store,this.work,l,version,target,event)
    if(revision)this.received(source,owner,revision,this.clock.now().getTime(),version)
    for(const root of this.store.links.origins(target))this.signalOrigin(l,root,version,'cross-withdrawal/'+event,this.clock.now().getTime())
    if(l.scope.reminders)for(const item of unique([...this.store.chats.affected(l.key,version,target),...this.store.replies.chatAffected(l.key,version,target)])) {
      const id=watchId(l,version,item)
      if(this.store.personal.watch(id))this.store.personal.signal(id,'chat-withdrawal/'+event,this.clock.now().getTime())
    }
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
      const item=(await this.views.projected(l,access,b.item)).get(b.item)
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
    if(access?.version===b.version && this.views.isLinked(l,access.version,watch.goalRef as Ref)) {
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
    const item=this.views.project(l,saved,visible).get(id),root=item && visible.get(item.anchor)
    if(!item || !root?.position || item.data.category==='life')return null
    const origin=this.store.archive.forAccount(item.anchor,l.scope)
    const head=origin && await this.interval(l,access,origin,verifyInterval)
    if(head==null)return null
    const extra=await this.cross.evidence(l,access.version,item,true,verifyInterval)
    if(!extra.complete)return null
    const merged=this.views.project(l,saved,visible,extra.events).get(id)
    if(!merged || this.views.isLinked(l,access.version,merged.anchor))return null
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
  /**
   * Kept with the message itself: a new message counts as unread here before anything acts on this conversation again.
   * It asks for no reading. The inbox does, through `consider`.
   */
  received(source:string,owner:Ref,row:Change,received:number,version:string) {
    const l=this.rooms.open(source,owner,row.stream)
    const entry=l && readingLine(l,row)
    if(!l || !entry && l.client.projectPerception)return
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
    if(row.isSelf)this.sentReply(l,version,row.id)
    this.store.chats.put(l.key,version,row.id,received,row.occurredAt,entry.position ?? 0)
    if(l.scope.reminders && row.replyTo && !row.isSelf)for(const id of this.store.replies.chatAffected(l.key,version,row.replyTo,row.author)){
      const watch=watchId(l,version,id)
      if(this.store.personal.watch(watch))this.store.personal.signal(watch,'chat-reply/'+row.id,received)
    }
  }
  /** A delivery was confirmed. Its message may have come back already, or still be on its way. */
  delivered(owner:string,stream:Ref,event:Ref) {
    for(const l of this.lanes){
      const version=l.scope.owner===owner && l.scope.stream===stream && this.versions.get(l.key)
      if(version)this.store.transaction(()=>this.sentReply(l,version,event))
    }
  }
  private sentReply(l:Lane,version:string,event:Ref) {
    const item=recordSentReply(this.store,l,version,event,id=>this.views.cachedItems(l,version,id).get(id))
    if(!item)return
    this.views.recordMatter(l,version,item)
    this.resumeTasks(l.scope.owner)
    this.changed?.()
  }
  /** Apply the wake rules to one arrival. `briefing` and `gone` wake no agent; undefined means nobody reads here. */
  consider(receipt:SourceReceipt,received:number):WakeReason|'history'|'gone'|undefined {
    const {connector,member,version,stream,event,live}=receipt
    const l=this.rooms.open(connector,member,stream)
    if(!l)return
    const row=readingEvidence(this.store,l,event)
    const entry=row && readingLine(l,row)
    if(!entry)return 'gone'
    const reply=!!(entry.replyTo && readingEvidence(this.store,l,entry.replyTo)?.isSelf ||
      entry.thread && this.store.chats.ownThread(l.key,version,entry.thread,entry.at))
    const reason=!live ? undefined : receipt.asksOwner ? 'direct' : wakeReason(this.store,{
      ...l.scope,account:member,own:entry.own,mentions:entry.mentions,text:entry.text,at:entry.at,now:received,
      author:entry.author,direct:!!l.scope.direct,replyToOwner:reply,
    },()=>this.views.openAt(l,version,entry))
    const direct=!row.isSelf && (!!l.scope.direct || !!receipt.asksOwner || entry.mentions.includes(member))
    if(row.isSelf || reason==='briefing')this.store.chats.finish(l.key,version,[row.id])
    const digestAt=reason==='briefing' && this.customWindow && !this.model
      ? this.work.window({scope:l.key,version,lane:'live'},received,this.digestMs) : undefined
    this.work.put(l,version,row.id,String(row.rev??''),row.occurredAt,received,live,direct,reason,digestAt)
    this.arm()
    return reason ?? 'history'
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
    const initial=this.rooms.live(l)
    if(!initial)throw Error('Conversation authorization changed')
    const muted=!!initial.muted
    const rows=unique(ids).flatMap(id=>{
      const row=readingEvidence(this.store,l,id)
      return row?.stream===l.scope.stream?[row]:[]
    })
    const recheck=async()=>{
      if(client!==this.connectors[l.scope.connector])throw Error('Conversation authorization changed')
      const current=await this.access(l)
      const scope=this.rooms.live(l)
      if(current?.version!==access.version || current.kind!==access.kind ||
        !scope || muted!==!!scope.muted || client!==this.connectors[l.scope.connector])throw Error('Conversation authorization changed')
    }
    const visible=await confirmReading(l,rows,recheck,target=>this.store.archive.current(target,l.scope))
    await recheck()
    return rows.filter(row=>visible.has(row.id) && isDeepStrictEqual(row,readingEvidence(this.store,l,row.id)))
  }
  async verifiedArtifact(l:Lane,version:string,id:Ref) {
    const access=await this.access(l)
    if(!l.client.projectPerception || access?.version!==version)return
    return (await this.verifiedRows(l,[id],access))[0]
  }
  private async lines(l:Lane,ids:Ref[],access:Access) {
    const result=new Map<Ref,ChatLine>()
    for(const row of await this.verifiedRows(l,ids,access)) {
      const item=readingLine(l,row)
      if(item)result.set(item.id,item)
    }
    return result
  }
  rewriteMatter(owner:string,id:string) {this.views.rewriteMatter(owner,id)}
  readCached(owner:string) {return this.views.readCached(owner)}
  alertCandidates(owner:string,now:number,until:number){return this.views.alertCandidates(owner,now,until)}
  alertItem(owner:string,id:string){return this.views.alertItem(owner,id)}
  async read(owner:string,id?:string) {
    const rows:ReturnType<ChatViews['present']>[]=[],sources=this.lanes.filter(l=>l.scope.owner===owner)
    let incomplete=false
    for(const l of sources) {
      try {
        const access=await this.access(l)
        if(!access){incomplete=true;continue}
        incomplete ||= this.store.chats.needsRetry(l.key,access.version)
        for(const item of (await this.views.projected(l,access,id)).values()){
          if(item.data.state!=='done' && this.store.replies.current(owner,item.data.id,{scope:l.key,version:access.version,root:item.anchor,epoch:businessEpoch(item.data)})) {
            const checked=await this.checkedItem(l,access,item.data.id,true)
            if(!checked){incomplete=true;continue}
            rows.push(this.views.present(l,access,checked.item))
          } else rows.push(this.views.present(l,access,item))
        }
      } catch {incomplete=true}
    }
    return {rows,incomplete}
  }
  /** Every request item recorded in this owner's lanes for the project, readable or not. */
  knownItems(owner:string,project:string) {
    return this.store.chats.items(this.lanes.filter(l=>l.scope.owner===owner && l.scope.project===project).map(l=>l.key))
  }
  /** 这几个会话里有没有已经接上的。没接上时看不见一件事，不等于它没有了。 */
  connectedTo(scopes:readonly string[]) {return scopes.some(scope=>this.versions.has(scope))}
  async calendarReservation(owner:string,id:string) {
    for (const lane of this.lanes.filter(l => l.scope.owner===owner && this.store.chats.hasItem(l.key,id))) {
      const access = await this.access(lane)
      if (!access) continue
      const checked = await this.checkedItem(lane,access,id,true)
      if (checked?.current()) return { ...this.views.present(lane,access,checked.item),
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
      const item=(await this.views.projected(l,access,b.item)).get(b.item)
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
  // 只撤回本人见到的那一次判断。复核原文和版本，不执行发送，也不要求来源支持扫全量历史。
  private async undoProgress(l:Lane,access:Access,id:string,input:Extract<OwnerAction,{action:'undo_progress'}>) {
    const {owner}=l.scope
    const saved=this.store.chats.signals(l.key,access.version,id)
    const visible=await this.lines(l,saved.flatMap(s=>[s.root,s.signal.anchor,...s.proofs]),access)
    const item=this.views.project(l,saved,visible).get(id)
    if(!item || this.views.isLinked(l,access.version,item.anchor))throw new CorrectionError(409,'Item changed')
    const scope={scope:l.key,version:access.version,root:item.anchor}
    const extra=await this.cross.evidence(l,access.version,item,false,false)
    if(extra.events.length || !extra.complete)throw new CorrectionError(409,'Item changed')
    return this.store.transaction(()=>{
      if(!this.available(l,access.version,item.data.pendingSince) || !extra.current() ||
        !isDeepStrictEqual(saved,this.store.chats.signals(l.key,access.version,id)) ||
        !visible.has(item.anchor) || [...visible.keys()].some(id=>!readingEvidence(this.store,l,id)))
        throw new CorrectionError(409,'Chat history changed')
      const actions=this.store.personal.snoozes
      if(actions.replay(owner,id,input,scope))return this.views.present(l,access,item)
      if(item.progress?.event!==input.event)throw new CorrectionError(409,'Progress changed')
      const at=this.clock.now().getTime()
      actions.apply(owner,item.data,input,at,scope)
      const restored=this.views.project(l,this.store.chats.signals(l.key,access.version,id),visible).get(id)
      if(!restored || restored.progress?.event===input.event)throw new CorrectionError(409,'Progress changed')
      // 先把这件事在账本里重新打开，再收回以它办结为由写好的后件。
      this.views.recordMatter(l,access.version,id,true)
      cancelBlocked(this.store,owner,at)
      const draft=this.work.get(scope,input.event)?.draft
      const intent=draft && this.store.outbound.getIntent(owner,draft)
      if(intent && intent.sourceReply?.followUp?.item===id && intent.sourceReply.followUp.event===input.event)
        this.store.outbound.discardDraft(owner,intent.idempotencyKey,at,'progress_undone')
      const w=watchId(l,access.version,id)
      if(this.store.personal.watch(w))this.store.personal.signal(w,'owner-action/'+input.requestId,at)
      return this.views.present(l,access,restored)
    })
  }
  private async applyAction(owner:string,id:string,input:OwnerAction) {
    for(const l of this.lanes.filter(l=>l.scope.owner===owner && this.store.chats.hasItem(l.key,id))) {
      const access=await this.access(l)
      if(!access || !this.store.chats.signals(l.key,access.version,id).length)continue
      if(input.action==='undo_progress')return this.undoProgress(l,access,id,input)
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
          this.views.recordMatter(l,access.version,id)
          if(binding)this.store.replies.save(owner,id,input.requestId,binding,checked.head)
          if(l.scope.session)this.store.context.services.readingModels?.quality.feedback(
            l.scope.connector,l.scope.session,item.anchor,input.action==='undo'?null:true,
          )
          if(this.store.personal.watch(w))this.store.personal.signal(w,'owner-action/'+input.requestId,at)
        }
        return this.views.present(l,access,item)
      })
    }
    throw new CorrectionError(404,'Not found')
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
          const item=(await this.views.projected(lane,grant,id)).get(id)
          if(item?.data.streams.includes(stream) && item.data.evidence.some(e=>e.ref===event))ids.add(id)
        }
      } catch { /* An unavailable room cannot authorize an association. */ }
    }
    return [...ids]
  }
  original(owner:string,id:string,event:Ref) {return this.views.original(owner,id,event)}
  readingLane(owner:string,scope:string,version:string) {
    for(const l of this.rooms.known()) {
      if(l.scope.owner===owner && l.key===scope && this.current(l,version))return l
    }
  }

  private current(l:Lane,version:string) {
    const s=this.rooms.live(l)
    return !!s && !this.stopped && this.connected(l) &&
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
    const work=ids.map(id=>this.work.get(key,id)).filter(row=>row?.wake_reason!=='briefing')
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

  async brief(owner:string,session?:string) {
    const cut=this.clock.now().getTime()
    for(const l of this.lanes) {
      if(l.scope.owner!==owner || l.scope.direct || l.client.projectPerception ||
        (session && session!==l.scope.session))continue
      const version=this.versions.get(l.key)
      if(!version || this.refused.has(l.key) || !this.current(l,version))continue
      // 先重试上次失败的那段，再读这次的新消息，两段各自一次调用。
      for(const onlyNew of [false,true]){
        while(this.slots.live.running)await this.slots.live.running
        if(this.stopped)break
        const job=this.work.briefing({scope:l.key,version},cut,onlyNew)
        if(job)await this.run(l,job)
      }
    }
  }

  private intervalMs(l:Lane,job:WorkBatch) {
    if(job.lane==='live' && !l.scope.direct && !l.client.projectPerception && !this.customWindow)return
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
      this.work.forgetFailures()
      this.work.wake(owner,['no_reading_source','provider_error','invalid_response','deadline','permission','unsupported','privacy'])
    }
    this.work.wake(owner,['paused','limit'])
    this.arm()
  }

  async stop(){
    this.stopped=true
    this.signal.abort()
    this.cancelRetry?.()
    for(const slot of Object.values(this.slots))slot.cancel?.()
    await Promise.all(Object.values(this.slots).map(slot=>slot.running))
  }

  private arm() {
    if(this.stopped)return
    const now=this.clock.now().getTime()
    this.cancelRetry?.()
    const retryAt=this.work.retryFailed(now)
    this.cancelRetry=retryAt===undefined?undefined:this.clock.schedule(retryAt-now,()=>this.arm())
    if(this.refused.size)for(const l of this.lanes){
      const version=this.refused.has(l.key) && this.versions.get(l.key)
      if(version)this.work.withhold({scope:l.key,version},'privacy',this.batching,now,!!this.model)
    }
    if(this.slots.live.running && this.slots.history.running)return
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
    slot.running=this.readBatch.read(l,job).catch(()=>{
      this.work.wait(job,'permission')
      this.onBatchError?.({scope:l.key,version:job.version,events:job.ids,error:'reading_pending'})
    })
    try{await slot.running}finally{slot.running=undefined;this.arm()}
  }
}
