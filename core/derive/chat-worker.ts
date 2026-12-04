import type { Change, Ref } from '../domain.ts'
import type { Clock,ModelPort,UserSessionConnector } from '../ports.ts'
import type { Store } from '../storage/store.ts'
import type { SavedChatSignal } from '../storage/chat-intake.ts'
import { accepted,digest,directed,line,requestOf,transition,type ChatItem,type ChatLine,type ChatScope } from './chat-intake.ts'

export interface ChatIntakeConfig {scopes:ChatScope[],model:ModelPort}
type Lane={key:string,scope:ChatScope,client:UserSessionConnector}
type Access={version:string,kind:string}
const retryMs=120_000
function unique<T>(values:Iterable<T>){return [...new Set(values)]}
export class ChatWorker {
  private store:Store
  private clock:Clock
  private model:ModelPort
  private lanes:Lane[]
  private cancel?:()=>void
  private running?:Promise<void>
  private stopped=true
  constructor(store:Store,clock:Clock,config:ChatIntakeConfig,connectors:Record<string,UserSessionConnector>) {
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
    this.store.transaction(()=>this.store.chats.seed(l.key,version,source,owner,stream,now,now-(l.client.initialHistoryMs ?? 14*86_400_000)))
    this.arm()
  }
  ingest(source:string,owner:Ref,row:Change,received:number,version:string) {
    const at=Date.parse(row.occurredAt)
    const entry=line(row)
    if(at>received || !entry)return
    const l=this.lanes.find(l=>l.scope.connector===source && l.scope.sessionOwner===owner && l.scope.stream===row.stream)
    if(l){this.store.chats.put(l.key,version,row.id,received,row.occurredAt,entry.position ?? 0);this.arm()}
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
        for(const item of (await this.projected(l,access,id)).values())rows.push(this.present(l,item))
      } catch {incomplete=true}
    }
    return {rows,incomplete}
  }
  private present(l:Lane,item:ChatItem) {
    return {...item.data,deadlineBasis:item.deadlineBasis,owner:l.scope.owner,project:l.scope.project,sourceTitle:{zh:'会话原文',en:'Conversation'}}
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
          this.store.chats.save(l.key,version,{signal:s,root,proofs});roots.set(s.item,root)
        }
        this.finish(l,version,ids,batch)
      })
    } else this.store.transaction(()=>this.finish(l,version,ids,batch))
  }
  private finish(l:Lane,version:string,ids:Ref[],batch:Map<Ref,ChatLine>){
    this.store.chats.finish(l.key,version,[...batch.keys()])
    this.store.chats.finish(l.key,version,ids.filter(id=>!batch.has(id)),this.clock.now().getTime()+retryMs)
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
