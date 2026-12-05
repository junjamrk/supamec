import type { Change,Ref } from '../domain.ts'
import type { UserSessionConnector } from '../ports.ts'
import type { Store } from '../storage/store.ts'
import {
  classifyReplyEvent,
  isImageOnlyReply,
  type ReplyBinding,
  type ReplyWaitOutcome,
  type ReplyWaitStatus,
} from '../storage/reply-waits.ts'
import { businessEpoch } from '../storage/snoozes.ts'
import { digest,line,type ChatItem,type ChatScope } from './chat-intake.ts'

export { classifyReplyEvent, isImageOnlyReply, type ReplyWaitOutcome, type ReplyWaitStatus }

type Room={key:string,scope:ChatScope,client:UserSessionConnector}
type Access={version:string,kind:string}
type Candidate={binding:ReplyBinding,chain:Change[],anchor:Change}

export class ChatReplies {
  private store:Store
  constructor(store:Store){this.store=store}
  peerLabel(room:Room,item:ChatItem) {
    return this.store.archive.accountName(room.scope,item.peer).replace(/[\p{Cc}\p{Cf}]/gu,'').trim().slice(0,80)
  }
  private candidates(room:Room,access:Access,item:ChatItem) {
    const {scope}=room,peer=item.peer,root=item.anchor
    const source=this.store.archive.forAccount(root,scope)
    const result=new Map<Ref,Candidate>()
    if(source?.stream!==scope.stream)return result
    const add=(anchor:Change,parent?:Change)=>{
      const content=line(anchor)
      if(!content?.own || anchor.author!==scope.sessionOwner)return
      if(content.mentions.length && !content.mentions.includes(peer))return
      if(access.kind!=='dm' && !content.mentions.includes(peer) && parent?.author!==peer)return
      if(!parent && result.has(anchor.id))return
      const intermediate=parent && parent.id!==root?parent.id:null
      result.set(anchor.id,{anchor,chain:[source,...(intermediate?[parent!]:[]),anchor],
        binding:{binding:room.key,grantVersion:access.version,connector:scope.connector,sessionOwner:scope.sessionOwner,stream:scope.stream,
          root,intermediate,anchor:anchor.id,peer}})
    }
    for(const {ref} of item.data.evidence) {
      const event=this.store.archive.forAccount(ref as Ref,scope)
      if(event?.stream!==scope.stream)continue
      if(event.isSelf)add(event)
      else if(event.author===peer && event.authorKind==='human'){
        for(const child of this.store.replies.children(event.id,scope.stream,scope,true))add(child,event)
      }
    }
    return result
  }
  private async confirmed(room:Room,access:Access,rows:Change[]) {
    const {scope,client}=room
    const member=await client.me()
    if(member.owner!==scope.sessionOwner || member.grantVersion!==access.version)return new Set<Ref>()
    const unique=[...new Map(rows.map(r=>[r.id,r])).values()]
    const visible=await client.confirmMessages!(scope.sessionOwner,unique),current=await client.me()
    return current.owner===member.owner && current.grantVersion===access.version ? visible : new Set<Ref>()
  }
  async targets(room:Room,access:Access,item:ChatItem,at:number) {
    if(item.data.state==='done' || item.data.category==='life')return []
    const candidates=[...this.candidates(room,access,item).values()].filter(c=>Date.parse(c.anchor.occurredAt)<=at)
    const priorReplies=(c:Candidate)=>this.store.replies.children(c.anchor.id,room.scope.stream,room.scope,false,item.peer)
      .filter(r=>r.authorKind==='human' && Date.parse(r.occurredAt)<=at)
    const offers=candidates.map(c=>({...c,prior:priorReplies(c)}))
    if(!offers.length)return []
    const visible=await this.confirmed(room,access,offers.flatMap(c=>[...c.chain,...c.prior]))
    const label=this.peerLabel(room,item)
    return offers.filter(c=>c.chain.every(e=>visible.has(e.id)) && !c.prior.some(r=>visible.has(r.id))).map(c=>({
      current:()=>{
        const fresh=this.candidate(room,access,item,c.binding)
        return !!fresh && digest(fresh.chain)===digest(c.chain) && digest(priorReplies(fresh))===digest(c.prior)
      },
      token:digest([room.scope.owner,item.data.id,c.binding]),label,sentAt:c.anchor.occurredAt,
      excerpt:line(c.anchor)!.text.replace(/[\p{Cc}\p{Cf}]/gu,' ').trim().slice(0,64),binding:c.binding,
    })).sort((a,b)=>b.sentAt.localeCompare(a.sentAt)||a.token.localeCompare(b.token))
  }
  private candidate(room:Room,access:Access,item:ChatItem,b:ReplyBinding) {
    const c=this.candidates(room,access,item).get(b.anchor)
    return c && Object.entries(c.binding).every(([key,v])=>b[key as keyof ReplyBinding]===v)?c:null
  }
  async reconcileWithOutcome(room:Room,access:Access,item:ChatItem,at:number,current:()=>boolean):Promise<{ok:boolean,status:ReplyWaitStatus,matched:Ref|null,unverifiedEvent:Ref|null}|undefined> {
    if(item.data.state==='done')return undefined
    const owner=room.scope.owner,id=item.data.id,scope={scope:room.key,version:access.version,root:item.anchor,epoch:businessEpoch(item.data)}
    const wait=this.store.replies.current(owner,id,scope)
    if(!wait)return undefined
    const c=this.candidate(room,access,item,wait.binding)
    let matched:Ref|null=null
    let unverifiedEvent:Ref|null=null
    let status:ReplyWaitStatus='waiting'
    if(c) {
      const evaluated=this.store.replies.evaluateAnswers(c.binding,wait.head,wait.at,at)
      const candidates=[...evaluated.verified,...evaluated.unverified]
      if(candidates.length) {
        const visible=await this.confirmed(room,access,[...c.chain,...candidates])
        if(c.chain.every(e=>visible.has(e.id))) {
          matched=evaluated.verified.find(e=>visible.has(e.id))?.id ?? null
          if(matched) {
            status='verified'
          } else {
            unverifiedEvent=evaluated.unverified.find(e=>visible.has(e.id))?.id ?? null
            if(unverifiedEvent) status='answered_unverified'
          }
        }
      }
    }
    const latest=this.store.replies.current(owner,id,scope)
    if(!current() || latest?.requestId!==wait.requestId || latest.matched!==wait.matched) {
      return {ok:false,status,matched,unverifiedEvent}
    }
    const outcomeEvent=matched ?? unverifiedEvent
    const outcomeReason=status==='verified'
      ? '已核验到文字回复'
      : status==='answered_unverified'
        ? '收到纯图片/截图回复，内容待人工核验（未自动办结）'
        : ''
    this.store.transaction(()=>{
      this.store.replies.confirm(owner,id,wait.requestId,matched,at)
      this.store.replies.recordOutcome(owner,id,wait.requestId,status,outcomeEvent,outcomeReason,at)
    })
    return {ok:true,status,matched,unverifiedEvent}
  }
  async reconcile(room:Room,access:Access,item:ChatItem,at:number,current:()=>boolean) {
    const res=await this.reconcileWithOutcome(room,access,item,at,current)
    return res===undefined?undefined:res.ok
  }
  async evidence(room:Room,access:Access,item:ChatItem,seq:number,mayRead:(event:Change)=>boolean) {
    const proof=this.store.replies.proof(room.scope.owner,item.data.id,seq)
    const c=proof && this.candidate(room,access,item,proof.binding)
    if(!c || !proof)return null
    const answer=this.store.replies.children(c.anchor.id,room.scope.stream,room.scope,false,item.peer,undefined,proof.event)[0]
    if(!answer || answer.authorKind!=='human')return null
    const chain=[...c.chain,answer],visible=await this.confirmed(room,access,chain)
    return chain.every(e=>visible.has(e.id) && mayRead(e))?{event:answer,grant:room.scope}:null
  }
}
