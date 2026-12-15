import type { Judgment, PerceptionJudge } from '../perception/judge.ts'
import type { Change,Ref } from '../domain.ts'
import type { ModelPort,UserSessionConnector } from '../ports.ts'
import type { Store } from '../storage/store.ts'
import type { LinkedSignal } from '../storage/chat-links.ts'
import { accepted,digest,line,requestOf,type ChatItem,type ChatLine,type ChatScope,type ChatSignal } from './chat-intake.ts'

export type ChatLane={key:string,scope:ChatScope,client:UserSessionConnector}
export type ChatAccess={version:string,kind:string}
export function sameProject(a:ChatLane,b:ChatLane) {
  return a.key!==b.key && a.scope.owner===b.scope.owner && a.scope.connector===b.scope.connector &&
    a.scope.sessionOwner===b.scope.sessionOwner && a.scope.project===b.scope.project
}
type Reads={
  access:(l:ChatLane)=>Promise<ChatAccess|null>
  base:(l:ChatLane,access:ChatAccess,id:string,at:string)=>Promise<ChatItem|undefined>
  available:(l:ChatLane,version:string,at:string)=>boolean
  interval:(l:ChatLane,access:ChatAccess,start:Change,full:boolean)=>Promise<number|null>
}
export type CrossEvent={signal:ChatSignal,line:ChatLine,bridge:Change,lane:ChatLane}
export class CrossRoomChats {
  private store:Store
  private lanes:ChatLane[]
  private reads:Reads
  private readonly judge:PerceptionJudge
  private model:ModelPort
  constructor(store:Store,lanes:ChatLane[],reads:Reads,model:ModelPort,judge:PerceptionJudge){
    this.judge=judge
    this.store=store;this.lanes=lanes;this.reads=reads;this.model=model
  }
  private origin(local:ChatLane,id:Ref) {
    const row=this.store.archive.forAccount(id,local.scope)
    const lane=row && this.lanes.find(other=>sameProject(local,other) && other.scope.stream===row.stream)
    return lane && row?{lane,row}:undefined
  }
  private matchesForward(bridge:Change,origin:Change) {
    const quoted=bridge.content?.blocks.at(-1)
    return bridge.forwardedFrom===origin.id && quoted?.type==='quote' && quoted.ref===origin.id &&
      (!quoted.text.trim() || quoted.text.trim()===line(origin)?.text)
  }
  private bridges(l:ChatLane,root:Ref,peer:Ref) {
    const request=this.store.archive.forAccount(root,l.scope)
    if(!request)return []
    return this.store.links.forwards(root).flatMap(id=>{
      const origin=this.origin(l,id)
      if(!origin || !this.matchesForward(origin.row,request) || origin.row.authorKind!=='human' ||
         (!origin.row.isSelf && origin.row.author!==peer))return []
      return [origin]
    })
  }
  private async visible(l:ChatLane,access:ChatAccess,rows:Change[]) {
    const remote=await l.client.confirmMessages!(l.scope.sessionOwner,rows)
    if((await this.reads.access(l))?.version!==access.version)return new Set<Ref>()
    return new Set(rows.filter(r=>remote.has(r.id) && !!this.store.archive.forAccount(r.id,l.scope)).map(r=>r.id))
  }
  private async confirmed(l:ChatLane,access:ChatAccess,rows:Change[]) {
    const visible=await this.visible(l,access,rows)
    return rows.every(r=>visible.has(r.id))
  }
  // Only a direct reply, a single native forwarded message and the original authorized account can form an edge.
  async classify(l:ChatLane,access:ChatAccess,msg:ChatLine,judged:Map<string,Judgment>):Promise<LinkedSignal|undefined> {
    if(!msg.replyTo || msg.own!==(msg.author===l.scope.sessionOwner))return
    const parents:Change[]=[],seen=new Set<Ref>()
    let bridge=this.store.archive.forAccount(msg.replyTo,l.scope)
    let before=msg.at
    while(bridge && !bridge.forwardedFrom){
      if(!bridge.replyTo || seen.has(bridge.id) || bridge.stream!==l.scope.stream || bridge.authorKind!=='human' || bridge.occurredAt>before)return
      if(!this.store.links.local(l.key,access.version,bridge.id).length)return
      seen.add(bridge.id);parents.unshift(bridge);before=bridge.occurredAt
      bridge=this.store.archive.forAccount(bridge.replyTo,l.scope)
    }
    if(!bridge?.forwardedFrom || bridge.stream!==l.scope.stream || bridge.authorKind!=='human' || bridge.occurredAt>before)return
    const origin=this.origin(l,bridge.forwardedFrom)
    if(!origin || origin.row.occurredAt>bridge.occurredAt || !this.matchesForward(bridge,origin.row))return
    const grant=await this.reads.access(origin.lane)
    if(!grant)return
    const root=this.store.chats.atAnchor(origin.lane.key,grant.version,origin.row.id)
    if(!root || root.root!==origin.row.id)return
    const bridgeId=bridge.id
    if(parents.some(p=>!this.store.links.local(l.key,access.version,p.id).some(link=>
      link.scope===origin.lane.key && link.version===grant.version && link.root===root.root && link.bridge===bridgeId)))return
    const item=await this.reads.base(origin.lane,grant,root.signal.item,msg.at)
    if(!item || item.data.state==='done' || item.data.category==='life' || (!bridge.isSelf && bridge.author!==item.peer) ||
      (!msg.own && msg.author!==item.peer) || msg.mentions.some(ref=>ref!==(msg.own?item.peer:l.scope.sessionOwner)))return
    const source=this.store.archive.forAccount(msg.id,l.scope)
    if(!source || !await this.confirmed(l,access,[bridge,...parents,source]))return
    const direct=parents.at(-1) ?? bridge
    const parent:ChatLine={id:direct.id,own:direct.isSelf,author:direct.author,at:direct.occurredAt,text:'',mentions:[]}
    // Only the local utterance and opaque identity/direction go to the model. Foreign titles and history stay private.
    const masked={...item,data:{...item.data,conclusion:''}}
    const req=requestOf(l.scope,access.kind,[msg],[],[masked],new Map([[bridge.id,parent]]))
    req.instructions+='\n本条回复通过已核实的消息引用链指向一份单条转发。若明确延续被转发事项，使用 open.id。另起话题时不要关联。'
    const sensitivity=[l.scope.sensitivity,origin.lane.scope.sensitivity]
    req.sensitivity=sensitivity.includes('l4')?'l4':sensitivity.includes('unknown')?'unknown':'normal'
    req.promptVersion+='-forward-1'
    // An original may arrive after the local reply has already been judged. Its independently verified grant
    // and item are new evidence. A single-room receipt cannot decide the association with this item.
    const scope=digest([l.key,origin.lane.key,grant.version,item.data.id])
    const grading=await this.judge.evaluate(scope,access.version,[msg.id],this.model,()=>req)
    if((await this.reads.access(origin.lane))?.version!==grant.version || !await this.confirmed(l,access,[bridge,...parents,source]))throw Error('Forwarded request changed')
    judged.set(msg.id,grading)
    const choices=grading.items.filter(v=>v.anchor===msg.id)
    if(choices.length!==1 || choices[0]!.refersTo!==item.data.id || choices[0]!.kind==='life')return
    const kind=choices[0]!.kind
    if((kind==='request' && item.data.direction!=='owe_other') || (kind==='waiting' && item.data.direction!=='owed_by_other'))return
    // The selected counterparty is known from both verified rooms, even when the owner forwarded the original herself.
    const [signal]=accepted(l.scope,access.version,this.model.model,access.kind,[msg],[parent],[item],choices,{anchor:msg.id,peer:item.peer})
    if(!signal || signal.item!==item.data.id)return
    const current=await this.reads.base(origin.lane,grant,root.signal.item,msg.at)
    if(current?.anchor!==item.anchor || current.data.state!==item.data.state || !await this.confirmed(l,access,[bridge,...parents,source]))throw Error('Forwarded request changed')
    if(!current.data.evidence.every(e=>!!this.store.archive.forAccount(e.ref as Ref,origin.lane.scope)))throw Error('Original request changed')
    signal.promptVersion=req.promptVersion
    return {scope:origin.lane.key,version:grant.version,root:item.anchor,otherScope:l.key,otherVersion:access.version,bridge:bridge.id,parents:parents.map(p=>p.id),signal}
  }
  async evidence(l:ChatLane,version:string,item:ChatItem,strict:boolean,full:boolean) {
    if(!this.lanes.some(other=>sameProject(l,other)))return {events:[] as CrossEvent[],complete:true,current:()=>true}
    const links=this.store.links.forRoot(l.key,version,item.anchor)
    const initial=this.bridges(l,item.anchor,item.peer)
    const events:CrossEvent[]=[],guards:Array<()=>boolean>=[]
    let complete=true
    for(const {lane,row:bridge} of initial){
      if(bridge.occurredAt<item.data.pendingSince)continue
      try {
        const grant=await this.reads.access(lane)
        if(!grant){complete=false;continue}
        if(strict && await this.reads.interval(lane,grant,bridge,full)===null){complete=false;continue}
        const local=links.filter(r=>r.otherScope===lane.key && r.otherVersion===grant.version && r.bridge===bridge.id)
        const rows=local.flatMap(link=>{
          const row=this.store.archive.forAccount(link.signal.anchor,lane.scope),message=row && line(row)
          if(row?.stream!==lane.scope.stream || row.replyTo!==(link.parents.at(-1) ?? bridge.id) || !message || message.at<bridge.occurredAt)return []
          const parents=link.parents.map(id=>this.store.archive.forAccount(id,lane.scope))
          if(parents.some((p,i)=>!p || p.stream!==lane.scope.stream || p.replyTo!==(link.parents[i-1] ?? bridge.id)))return []
          return [{link,row,message,parents:parents.filter((p):p is Change=>!!p)}]
        })
        const visible=await this.visible(lane,grant,[bridge,...rows.flatMap(r=>[...r.parents,r.row])])
        if(!visible.has(bridge.id)){complete=false;continue}
        for(const {link,message,parents} of rows){
          if(visible.has(message.id) && parents.every(p=>visible.has(p.id)))events.push({signal:link.signal,line:message,bridge,lane})
          else complete=false
        }
        guards.push(()=>this.reads.available(lane,grant.version,bridge.occurredAt) && !this.store.chats.hasUnclassified(lane.key,grant.version) && !!this.store.archive.forAccount(bridge.id,lane.scope) &&
          rows.every(r=>[...r.parents,r.row].every(p=>!!this.store.archive.forAccount(p.id,lane.scope))))
      } catch {complete=false}
    }
    const current=()=>guards.every(g=>g()) && digest(this.bridges(l,item.anchor,item.peer).map(r=>r.row.id))===digest(initial.map(r=>r.row.id)) &&
      digest(this.store.links.forRoot(l.key,version,item.anchor))===digest(links)
    return {events,complete,current}
  }
}
