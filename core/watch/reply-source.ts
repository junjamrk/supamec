import { createHash } from 'node:crypto'
import { formatRef,parseRef,type Change,type Ref } from '../domain.ts'
import type { Watch } from './decide.ts'
import { recognizeCard } from './card-input.ts'
import type { CardWatchBinding } from './card-source.ts'
import type { Clock,UserSessionConnector } from '../ports.ts'
import type { Store } from '../storage/store.ts'
import type { ReplyBinding, ReplyWaitStatus } from '../storage/reply-waits.ts'

type Scope={id:string,project:string,entity:string,capability:string}
type Target={token:string,label:string,sentAt:string,excerpt:string,binding:ReplyBinding}
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
function mentions(anchor:Change) {
  return (anchor.content?.blocks ?? []).flatMap(b=>b.type==='text'?b.spans.flatMap(s=>s.type==='mention'?[s]:[]):[])
}
function label(text:string,ref:string) {
  return text.replace(/[\p{Cc}\p{Cf}]/gu,'').trim().slice(0,80) || parseRef(ref).nativeId
}

export class ReplySource {
  private store:Store
  private owner:string
  private clock:Clock
  private bindings:ReadonlyMap<string,CardWatchBinding>
  private connectors:Readonly<Record<string,UserSessionConnector>>
  constructor(store:Store,owner:string,clock:Clock,bindings:ReadonlyMap<string,CardWatchBinding>,connectors:Readonly<Record<string,UserSessionConnector>>) {
    this.store=store;this.owner=owner;this.clock=clock;this.bindings=bindings;this.connectors=connectors
  }
  private entity(card:Change,b:CardWatchBinding) {
    const key=recognizeCard(card,b)
    return key===null?null:formatRef({platform:b.platform,tenant:b.tenant,kind:'entity',nativeId:b.nativeIdPrefix+key})
  }
  private async granted(b:CardWatchBinding) {
    const c=this.connectors[b.connector]
    if(!c?.confirmMessages || !c.historyHead)return null
    const first=await c.me()
    if(first.owner!==b.sessionOwner || (await c.probe(b.stream)).history==='none')return null
    const last=await c.me()
    return first.owner===last.owner && first.grantVersion===last.grantVersion?last.grantVersion:null
  }
  private async confirmed(b:CardWatchBinding,version:string,events:Change[]):Promise<Set<Ref>> {
    const c=this.connectors[b.connector]
    if(!c?.confirmMessages || await this.granted(b)!==version)return new Set()
    const unique=[...new Map(events.map(e=>[e.id,e])).values()]
    const visible=await c.confirmMessages(b.sessionOwner,unique)
    if(await this.granted(b)!==version)return new Set()
    return new Set(unique.filter(e=>visible.has(e.id) && this.store.archive.forAccount(e.id,b)).map(e=>e.id))
  }
  private async verify(b:CardWatchBinding,version:string,events:Change[]) {
    const visible=await this.confirmed(b,version,events)
    return events.every(e=>visible.has(e.id))
  }
  private *followups(card:Change,b:CardWatchBinding) {
    const entries=this.store.replies
    for(const anchor of entries.children(card.id,b.stream,b,true))yield {anchor,peerMessage:null}
    for(const human of entries.children(card.id,b.stream,b,false)) {
      if(human.authorKind!=='human' || human.author===b.sessionOwner || Date.parse(human.occurredAt)<Date.parse(card.occurredAt))continue
      for(const anchor of entries.children(human.id,b.stream,b,true))yield {anchor,peerMessage:human}
    }
  }
  private *candidates(scope:Scope,b:CardWatchBinding,binding:string,at:number) {
    const account=parseRef(b.sessionOwner)
    for(const root of this.store.replies.roots(scope.entity,b.stream)) {
      const card=this.store.archive.forAccount(root,b)
      if(!card || this.entity(card,b)!==scope.entity || Date.parse(card.occurredAt)>at)continue
      for(const {anchor,peerMessage} of this.followups(card,b)) {
        const created=Date.parse(anchor.occurredAt)
        if(anchor.author!==b.sessionOwner || anchor.authorKind!=='human' || created>at || created<Date.parse((peerMessage ?? card).occurredAt))continue
        const recipients=peerMessage?[{ref:peerMessage.author,label:this.store.archive.accountName(b,peerMessage.author)}]:mentions(anchor)
        const excerpt=(anchor.content?.blocks ?? []).flatMap(block=>block.type==='text'?[block.spans.map(s=>s.type==='text'?s.text:s.label).join('')]:[])
          .join(' ').replace(/[\p{Cc}\p{Cf}]/gu,' ').trim().slice(0,64)
        for(const who of recipients) {
          const peer=parseRef(who.ref)
          if(who.ref===b.sessionOwner || who.ref===b.author || peer.platform!==account.platform || peer.tenant!==account.tenant)continue
          const prior=this.store.replies.children(anchor.id,b.stream,b,false,who.ref)
            .filter(r=>r.authorKind==='human' && Date.parse(r.occurredAt)>=created && Date.parse(r.occurredAt)<=at)
          const identity={binding,connector:b.connector,sessionOwner:b.sessionOwner,stream:b.stream,root,intermediate:peerMessage?.id ?? null,anchor:anchor.id,peer:who.ref}
          yield {chain:[card,...(peerMessage?[peerMessage]:[]),anchor],prior,identity,label:label(who.label,who.ref),sentAt:anchor.occurredAt,excerpt}
        }
      }
    }
  }
  async targets(scope:Scope,at:number):Promise<Target[]> {
    const result=new Map<string,Target>()
    for(const [key,b] of this.bindings) {
      if(b.project!==scope.project || b.capability!==scope.capability)continue
      try {
        const choices=[...this.candidates(scope,b,key,at)]
        if(!choices.length)continue
        const version=await this.granted(b)
        if(!version)continue
        // One position-batched read per binding verifies shared ancestors and keeps inaccessible candidates out.
        const visible=await this.confirmed(b,version,choices.flatMap(c=>[...c.chain,...c.prior]))
        for(const c of choices) {
          if(!c.chain.every(e=>visible.has(e.id)) || c.prior.some(e=>visible.has(e.id)))continue
          const binding={...c.identity,grantVersion:version}
          const token=digest([this.owner,scope.id,binding])
          result.set(token,{token,label:c.label,sentAt:c.sentAt,excerpt:c.excerpt,binding})
        }
      } catch { /* An unavailable conversation cannot supply a selectable recipient. */ }
    }
    return [...result.values()].sort((a,b)=>b.sentAt.localeCompare(a.sentAt)||a.token.localeCompare(b.token))
  }
  private chain(bound:ReplyBinding,b:CardWatchBinding,entity:string):Change[]|null {
    const card=this.store.archive.forAccount(bound.root,b)
    const anchor=this.store.replies.children(bound.intermediate ?? bound.root,b.stream,b,true,undefined,undefined,bound.anchor).find(e=>e.id===bound.anchor && e.author===b.sessionOwner)
    const intermediate=bound.intermediate && this.store.replies.children(bound.root,b.stream,b,false,bound.peer,undefined,bound.intermediate).find(e=>
      e.id===bound.intermediate && e.authorKind==='human' && e.author===bound.peer)
    if(!card || this.entity(card,b)!==entity || !anchor)return null
    if(bound.intermediate ? !intermediate : !mentions(anchor).some(m=>m.ref===bound.peer))return null
    return [card,...(intermediate?[intermediate]:[]),anchor]
  }
  async evidence(watch:Watch,snapshotRef:string,seq:number,mayRead:(event:Change)=>boolean) {
    const scoped=this.store.personal.snoozes.binding(watch,snapshotRef)
    if(!scoped || watch.owner!==this.owner)return null
    const proof=this.store.replies.proof(watch.owner,String(scoped.id),seq)
    if(!proof)return null
    const bound=proof.binding,b=this.bindings.get(bound.binding)
    if(!b || b.project!==watch.project || b.capability!==scoped.capability)return null
    const chain=this.chain(bound,b,watch.entity)
    const [answer]=this.store.replies.children(bound.anchor,b.stream,b,false,bound.peer,undefined,proof.event)
    if(!chain || !answer || answer.authorKind!=='human' || ![...chain,answer].every(mayRead))return null
    try {
      if(await this.verify(b,bound.grantVersion,[...chain,answer]))return {event:answer,grant:b}
    } catch { /* A history read may fail after the original decision. */ }
    return null
  }
  async enroll(bound:ReplyBinding,entity:string) {
    try {
      const b=this.bindings.get(bound.binding)
      if(!b)return null
      const head=await this.connectors[bound.connector]?.historyHead?.(bound.stream,bound.sessionOwner,bound.grantVersion)
      const chain=this.chain(bound,b,entity)
      if(head==null || !chain || !await this.verify(b,bound.grantVersion,chain))return null
      return head
    } catch { return null }
  }
  async check(owner:string,id:string,entity:string,at:number,delivery:boolean) {
    const wait=this.store.replies.current(owner,id)
    if(!wait)return true
    const bound=wait.binding,b=this.bindings.get(bound.binding)
    let matched:string|null=null
    let unverifiedEvent:Ref|null=null
    let status:ReplyWaitStatus='waiting'
    let didVerify=false
    try {
      if(b && await this.granted(b)===bound.grantVersion) {
        const chain=this.chain(bound,b,entity)
        if(chain) {
          didVerify=true
          const evaluated=this.store.replies.evaluateAnswers(bound,wait.head,wait.at,at)
          const candidates=[...evaluated.verified,...evaluated.unverified]
          if(candidates.length) {
            const visible=await this.confirmed(b,bound.grantVersion,[...chain,...candidates])
            if(chain.every(e=>visible.has(e.id))) {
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
      }
    } catch { /* A failed verification keeps the private reminder waiting. */ }
    const latest=this.store.replies.current(owner,id)
    if(latest?.requestId!==wait.requestId || latest.matched!==wait.matched)return false
    const now=this.clock.now().getTime()
    const outcomeEvent=(matched as Ref|null) ?? unverifiedEvent
    const outcomeReason=status==='verified'
      ? '已核验到文字回复'
      : status==='answered_unverified'
        ? '收到纯图片/截图回复，内容待人工核验（未自动办结）'
        : ''
    this.store.transaction(()=>{
      this.store.replies.confirm(owner,id,wait.requestId,matched,now)
      if(didVerify || status!=='waiting' || wait.matched!==null) {
        this.store.replies.recordOutcome(owner,id,wait.requestId,status,outcomeEvent,outcomeReason,now)
      }
    })
    return !delivery || matched!==null && matched===wait.matched
  }
  ingest(source:string,member:string,row:Change,at:number) {
    for(const r of this.store.replies.watchesForReply(source,member,row))
      this.store.personal.obligationChanged(String(r.owner),String(r.project),String(r.entity),String(r.id),'reply/'+digest(row.id),at)
  }
}
