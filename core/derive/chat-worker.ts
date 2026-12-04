import type { SourceSnapshot,Watch } from '../watch/decide.ts'
import { matchesSourceMessage } from '../connectors/verified-message.ts'
import { type Change,type Ref } from '../domain.ts'
import { businessEpoch,type OwnerAction } from '../storage/snoozes.ts'
import { ChatReplies } from './chat-replies.ts'
import { CorrectionError } from '../knowledge/correction.ts'
import { withdrawal } from '../storage/message-context.ts'
import type { Clock,ModelPort,UserSessionConnector } from '../ports.ts'
import type { Store } from '../storage/store.ts'
import type { ReplyBinding } from '../storage/reply-waits.ts'
import type { SavedChatSignal } from '../storage/chat-intake.ts'
import { accepted,chatEntity,digest,directed,line,requestOf,transition,type ChatItem,type ChatLine,type ChatScope } from './chat-intake.ts'

export interface ChatIntakeConfig {scopes:ChatScope[],model:ModelPort}
type Lane={key:string,scope:ChatScope,client:UserSessionConnector}
type Access={version:string,kind:string}
export const chatAgreement='chat-request-deadline'
function watchId(l:Lane,version:string,item:string){return 'chat/'+digest([l.key,version,item,chatAgreement])}
const retryMs=120_000
function unique<T>(values:Iterable<T>){return [...new Set(values)]}
export class ChatWorker {
  private store:Store
  private clock:Clock
  private model:ModelPort
  private lanes:Lane[]
  private replies:ChatReplies
  private cancel?:()=>void
  private running?:Promise<void>
  private stopped=true
  private available:(l:Lane,version:string,from:string)=>boolean
  constructor(store:Store,clock:Clock,config:ChatIntakeConfig,connectors:Record<string,UserSessionConnector>,
    available:(l:Lane,version:string,from:string)=>boolean) {
    this.available=available
    this.replies=new ChatReplies(store)
    this.store=store;this.clock=clock;this.model=config.model
    this.lanes=config.scopes.map(scope=>{
      const client=connectors[scope.connector]
      if(!client?.confirmMessages || !client.conversation)throw Error('Chat intake requires verifiable account history')
      const key=digest([scope.owner,scope.project,scope.connector,scope.sessionOwner,scope.stream,scope.aliases,scope.sensitivity])
      return {key,scope,client}
    })
    const rooms=this.lanes.map(l=>JSON.stringify([l.scope.connector,l.scope.sessionOwner,l.scope.stream]))
    if(new Set(rooms).size!==rooms.length)throw Error('Duplicate chat intake scope')
  }
  registered(source:string,owner:Ref,stream:Ref,version:string) {
    const l=this.lanes.find(l=>l.scope.connector===source && l.scope.sessionOwner===owner && l.scope.stream===stream)
    if(!l)return
    const now=this.clock.now().getTime()
    this.store.transaction(()=>{
      this.store.chats.seed(l.key,version,source,owner,stream,now,now-(l.client.initialHistoryMs ?? 14*86_400_000))
      if(l.scope.reminders)for(const saved of this.store.chats.roots(l.key,version))this.enroll(l,version,saved,false)
    })
    this.arm()
  }
  private enroll(l:Lane,version:string,saved:SavedChatSignal,changed:boolean) {
    const {signal,root}=saved
    if(!l.scope.reminders || signal.kind==='life')return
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
    if(l.scope.reminders)for(const item of unique([...this.store.chats.affected(l.key,version,target),...this.store.replies.chatAffected(l.key,version,target)])) {
      const id=watchId(l,version,item)
      if(this.store.personal.watch(id))this.store.personal.signal(id,'chat-withdrawal/'+event,this.clock.now().getTime())
    }
  }
  private binding(watch:Watch) {
    const b=watch.chatBinding
    const l=b && this.lanes.find(l=>l.scope.reminders && l.key===b.scope && l.scope.owner===watch.owner && l.scope.project===watch.project)
    return l && b && watch.id===watchId(l,b.version,b.item) && watch.entity===chatEntity(b.item) && watch.subject===chatAgreement ? {l,b}:null
  }
  async evidenceGrant(watch:Watch,refs:readonly string[]) {
    try {
      const bound=this.binding(watch)
      if(!bound)return null
      const {l,b}=bound,access=await this.access(l)
      if(!access || access.version!==b.version)return null
      const item=(await this.projected(l,access,b.item)).get(b.item)
      const history=new Set(item?.data.evidence.map(e=>e.ref))
      return item?.anchor===watch.goalRef && refs.every(r=>history.has(r))?l.scope:null
    } catch { return null }
  }
  async observation(watch:Watch,verifyInterval=false):Promise<SourceSnapshot|null> {
    const bound=this.binding(watch)
    if(!bound)return null
    const {l,b}=bound,access=await this.access(l)
    const checked=access?.version===b.version && await this.checkedItem(l,access,b.item,verifyInterval)
    if(!checked || checked.item.anchor!==watch.goalRef)return null
    const {item}=checked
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
    const head=await l.client.historyHead?.(l.scope.stream,l.scope.sessionOwner,access.version)
    if(head==null || !this.available(l,access.version,root.at) || this.store.chats.hasUnclassified(l.key,access.version) ||
      !this.store.chats.covered(l.key,access.version,l.scope.connector,l.scope.sessionOwner,l.scope.stream,root.position,head))return null
    // A remote edit can keep both its message ID and ordinal. Reconcile the whole relevant interval before sending.
    if(verifyInterval) {
      const checked=await l.client.verifyHistoryWindow?.(l.scope.stream,l.scope.sessionOwner,access.version,root.position,head,row=>{
        const target=withdrawal(row)
        if(target)return this.store.archive.withdrawn(target,l.scope.stream) && this.store.archive.received(target,l.scope)
        const prior=this.store.archive.forAccount(row.id,l.scope)
        return !!prior && prior.cursor===row.cursor && prior.replyTo===row.replyTo && prior.thread===row.thread && matchesSourceMessage(prior,row)
      })
      if(!checked || this.store.chats.hasUnclassified(l.key,access.version) || !this.available(l,access.version,root.at))return null
    }
    const current=()=>this.available(l,access.version,root.at) && !this.store.chats.hasUnclassified(l.key,access.version) &&
      refs.every(r=>visible.has(r)===!!this.store.archive.forAccount(r,l.scope)) &&
      digest(saved)===digest(this.store.chats.signals(l.key,access.version,id))
    if(!current() || await this.replies.reconcile(l,access,item,this.clock.now().getTime(),current)===false || !current())return null
    return {item,head,current}
  }
  locallyCurrent(watch:Watch,prior:SourceSnapshot) {
    const bound=this.binding(watch)
    if(!bound || typeof prior.measures.start!=='number')return false
    const {l,b}=bound
    return this.available(l,b.version,new Date(prior.measures.start).toISOString()) && !this.store.chats.hasUnclassified(l.key,b.version) &&
      prior.sourceMessages?.every(ref=>this.store.archive.forAccount(ref as Ref,l.scope)?.stream===l.scope.stream)===true
  }
  async canDeliver(watch:Watch,previous:SourceSnapshot) {
    const current=await this.observation(watch,true)
    return !!current && !current.closed && current.ref===previous.ref && current.measures.content===previous.measures.content
  }
  ingest(source:string,owner:Ref,row:Change,received:number,version:string) {
    const at=Date.parse(row.occurredAt)
    const entry=line(row)
    if(at>received || !entry)return
    const l=this.lanes.find(l=>l.scope.connector===source && l.scope.sessionOwner===owner && l.scope.stream===row.stream)
    if(l){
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
  private async lines(l:Lane,ids:Ref[],access:Access) {
    const rows=unique(ids).flatMap(id=>{
      const row=this.store.archive.forAccount(id,l.scope)
      return row?.stream===l.scope.stream?[row]:[]
    })
    const visible=rows.length ? await l.client.confirmMessages!(l.scope.sessionOwner,rows) : new Set<Ref>()
    const current=await this.access(l)
    if(current?.version!==access.version || current.kind!==access.kind)throw Error('Conversation authorization changed')
    const result=new Map<Ref,ChatLine>()
    for(const row of rows) {
      const item=line(row)
      if(item && visible.has(item.id) && this.store.archive.forAccount(row.id,l.scope))result.set(item.id,item)
    }
    return result
  }
  private project(l:Lane,saved:SavedChatSignal[],visible:Map<Ref,ChatLine>) {
    const items=new Map<string,ChatItem>()
    for(const {signal,root,proofs} of saved){
      const src=visible.get(signal.anchor),old=items.get(signal.item)
      if(!src || !proofs.every(p=>visible.has(p)) || root!==signal.anchor && !old)continue
      const next=transition(l.scope,signal,src,old)
      if(next)items.set(signal.item,next)
    }
    return items
  }
  private async projected(l:Lane,access:Access,item?:string,asOf?:string) {
    const saved=this.store.chats.signals(l.key,access.version,item,asOf)
    const visible=await this.lines(l,saved.flatMap(s=>[s.root,s.signal.anchor,...s.proofs]),access)
    return this.project(l,saved,visible)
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
    const data=item.data.category==='life'?item.data:this.store.personal.snoozes.project(item.data,this.clock.now().getTime(),{scope:l.key,version:access.version,root:item.anchor})
    const waitingFor=data.state==='snoozed' && 'condition' in data.until && data.until.condition==='reply' ? this.replies.peerLabel(l,item) : undefined
    return {...data,waitingFor,deadlineBasis:item.deadlineBasis,owner:l.scope.owner,project:l.scope.project,sourceTitle:{zh:'会话原文',en:'Conversation'}}
  }
  async original(owner:string,id:string,event:Ref) {
    for(const l of this.lanes.filter(l=>l.scope.owner===owner)){
      try {
        const access=await this.access(l)
        if(!access)continue
        const item=(await this.projected(l,access,id)).get(id)
        if(!item?.data.history.some(h=>h.evidence.some(e=>e.ref===event)))continue
        const w=this.store.archive.window(l.scope.stream,event,l.scope,()=>true,0)
        if(w)return {...w,focus:event,before:null,after:null,gaps:[],owner,checkedAt:this.clock.now().getTime(),
          related:{decisions:[],watches:[],knowledge:[],obligations:[id]}}
      } catch { /* Source access can change between opening the ledger and clicking. */ }
    }
    return null
  }
  private async process(l:Lane,version:string,ids:Ref[]) {
    const access=await this.access(l)
    if(!access || access.version!==version)throw Error('Chat scope unavailable')
    const batch=await this.lines(l,ids,access)
    const fresh=[...batch.values()]
    if(!fresh.length)throw Error('Chat batch unavailable')
    const first=fresh[0]!
    const contextIds=this.store.chats.preceding(l.key,version,first.at,first.position ?? 0,first.id)
    const parents=fresh.flatMap(m=>m.replyTo?[m.replyTo]:[])
    const threads=fresh.flatMap(m=>{
      const root=m.thread && this.store.chats.ownThread(l.key,version,m.thread,m.at)
      return root?[root]:[]
    })
    const past=await this.lines(l,unique([...contextIds,...parents,...threads]),access)
    const all=new Map([...past,...batch])
    const selected=fresh.filter(m=>directed(m,l.scope,access.kind,all))
    if(selected.length) {
      const open=[...(await this.projected(l,access,undefined,selected[0]!.at)).values()].filter(i=>i.data.state!=='done')
      const context=contextIds.flatMap(id=>past.has(id)?[past.get(id)!]:[])
      // Additional verified parents and thread membership authorize inclusion. Only the ten context lines reach the model.
      const req=requestOf(l.scope,access.kind,selected,context,open,all)
      const output=await this.model.generate(req)
      const used=unique([...all.keys(),...open.flatMap(i=>i.data.evidence.map(e=>e.ref as Ref))])
      const current=await this.lines(l,used,access)
      if(this.stopped || used.some(id=>!current.has(id)))throw Error('Chat evidence changed')
      const signals=accepted(l.scope,version,this.model.model,access.kind,selected,[...past.values()],open,output.items)
      const roots=new Map(open.map(i=>[i.data.id,i.anchor]))
      this.store.transaction(()=>{
        for(const s of signals) {
          const source=current.get(s.anchor)!,root=roots.get(s.item) ?? s.anchor
          const proofs:Ref[]=[]
          if(source.replyTo && current.has(source.replyTo))proofs.push(source.replyTo)
          if(source.thread && access.kind!=='dm' && !source.own && !source.mentions.includes(l.scope.sessionOwner)){
            const own=[...current.values()].find(p=>p.own && (p.id===source.thread || p.thread===source.thread) && p.at<=source.at)
            if(own)proofs.push(own.id)
          }
          const saved={signal:s,root,proofs}
          this.store.chats.save(l.key,version,saved);this.enroll(l,version,saved,true);roots.set(s.item,root)
        }
        this.finish(l,version,ids,batch)
      })
    } else this.store.transaction(()=>this.finish(l,version,ids,batch))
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
    const jobs=this.lanes.flatMap(l=>{const j=this.store.chats.next(l.key,now);return j?[{l,...j}]:[]})
    const next=jobs.sort((a,b)=>a.due-b.due)[0]
    if(!next)return
    this.cancel=this.clock.schedule(Math.max(0,next.due-now),async()=>{
      if(this.stopped)return
      if(!next.version){this.arm();return}
      const version=next.version,ids=this.store.chats.batch(next.l.key,version,this.clock.now().getTime())
      this.running=this.process(next.l,version,ids).catch(()=>{
        this.store.chats.finish(next.l.key,version,ids,this.clock.now().getTime()+retryMs)
      })
      try{await this.running}finally{this.running=undefined;this.arm()}
    })
  }
}
