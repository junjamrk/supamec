import { responsibilityId } from './storage/responsibilities.ts'
import { privateReadId } from './capability-evidence.ts'
import type { Store } from './storage/store.ts'
import type { Capabilities } from './capabilities.ts'
import { CorrectionError } from './knowledge/correction.ts'
import type { actionRequest } from './storage/snoozes.ts'
import type { z } from 'zod'
import type { ReplySource } from './watch/reply-source.ts'
import type { ReplyBinding } from './storage/reply-waits.ts'
import { parseRef,type Obligation } from './domain.ts'

import type { ChatWorker } from './derive/chat-worker.ts'

type PrivateObligation=Obligation & {actionVersion?:string,owner:string,project:string,sourceTitle:{zh:string,en:string}}
export class PersonalLedger {
  private store:Store
  private caps:Capabilities
  private replies?:ReplySource
  readonly chats?:ChatWorker
  constructor(store:Store,caps:Capabilities,replies?:ReplySource,chats?:ChatWorker) { this.store=store; this.caps=caps; this.replies=replies;this.chats=chats }
  private async targets(item:PrivateObligation,now:Date) {
    if(item.state!=='pending_me' && item.state!=='waiting_other')return []
    if(item.systemOfRecord==='chat')return (await this.chats?.targets(item.owner,item.id)) ?? []
    if(!this.replies)return []
    return this.replies.targets({id:item.id,project:item.project,entity:item.entityKey,capability:item.systemOfRecord},now.getTime())
  }
  async inspect(owner:string,id:string,clock:()=>Date) {
    const {detail}=await this.read(owner,clock(),id)
    if(!detail)return
    const offers=await this.targets(detail,clock())
    if(!offers.length)return detail
    const current=(await this.read(owner,clock(),id)).detail
    if(current?.actionVersion!==detail.actionVersion)return current
    const replyTargets=offers.map(({token,label,sentAt,excerpt,binding})=>{
      const ambiguous=offers.some(other=>other.token!==token && other.label===label && other.sentAt===sentAt &&
        other.excerpt.slice(0,24)===excerpt.slice(0,24))
      const qualifier=ambiguous?parseRef(binding.peer).nativeId+' / '+parseRef(binding.anchor).nativeId:undefined
      return {token,label,sentAt,excerpt,qualifier}
    })
    return {...current,replyTargets}
  }
  async observation(owner:string,now:Date,obligationId:string,ref:string) {
    const id=privateReadId(ref)
    if(id===null)return
    // Check the current object's grant and its responsibility before disclosing even an old field.
    const {detail}=await this.read(owner,now,obligationId)
    const event=detail?.history.find(entry=>entry.evidence.some(e=>e.kind==='observation' && e.ref===ref))
    if(!detail || !event)return
    const row=this.store.responsibilities.candidates(owner,now.toISOString(),obligationId)[0]
    const proof=this.store.evidence(id), head=row && this.store.evidence(row.readId)
    if(!row || !proof || !head || proof.owner!==owner || proof.project!==row.project || proof.capability!==row.capability ||
        proof.entityKey!==row.entity || proof.grant!==head.grant || proof.contract!==head.contract ||
        proof.observedAt!==Date.parse(event.occurredAt) || proof.checkedAt<proof.observedAt)return
    const metadata=this.caps.evidenceMetadata(row.capability,row.type,proof.contract)
    return metadata && {...metadata,obligationId,ref,owner,project:row.project,entity:row.entity,capability:row.capability,
      transitionAt:Date.parse(event.occurredAt),observedAt:proof.observedAt,checkedAt:proof.checkedAt,fields:proof.fields}
  }
  async act(owner:string, id:string, input:z.infer<typeof actionRequest>, clock:()=>Date) {
    const {detail,verificationIncomplete}=await this.read(owner,clock(),id)
    if(!detail)throw new CorrectionError(verificationIncomplete?503:404,verificationIncomplete?'Verification temporarily unavailable':'Not found')
    if(detail.systemOfRecord==='chat' && this.chats)return this.chats.act(owner,id,input)
    let enrollment:{binding:ReplyBinding,head:number}|undefined
    if(input.action==='snooze' && 'token' in input.until && !this.store.personal.snoozes.replay(owner,id,input)) {
      const token=input.until.token
      const target=(await this.targets(detail,clock())).find(t=>t.token===token)
      if(!target)throw new CorrectionError(409,'Reply target no longer available')
      const verified=(await this.read(owner,clock(),id)).detail
      if(!verified)throw new CorrectionError(404,'Not found')
      if(verified.actionVersion!==input.baseVersion)throw new CorrectionError(409,'Item changed')
      const head=await this.replies?.enroll(target.binding,detail.entityKey)
      if(head==null)throw new CorrectionError(409,'Conversation could not be verified')
      enrollment={binding:target.binding,head}
    }
    return this.store.transaction(()=>{
      const now=clock(), row=this.store.responsibilities.candidates(owner,now.toISOString(),id)[0]
      if(!row)throw new CorrectionError(404,'Not found')
      const snoozes=this.store.personal.snoozes
      if(snoozes.apply(owner,row.data,input,now.getTime())) {
        if(enrollment)this.store.replies.save(owner,id,input.requestId,enrollment.binding,enrollment.head)
        this.store.personal.obligationChanged(owner,row.project,row.entity,id,input.requestId,now.getTime())
      }
      const result=this.present(owner,row,now)
      if(!result)throw new CorrectionError(404,'Not found')
      return result
    })
  }
  private present(owner:string,row:ReturnType<Store['responsibilities']['candidates']>[number],now:Date) {
    const sourceTitle=this.caps.title(row.capability,row.type)
    if (!sourceTitle)return
    const data=this.store.personal.snoozes.project(row.data,now.getTime())
    const legacy=(value:string)=>this.caps.legacyConclusionEn(row.capability,value)
    return {...data,owner,project:row.project,sourceTitle,conclusionEn:data.conclusionEn ?? legacy(data.conclusion),
      history:data.history.map(h=>({...h,reasonEn:h.reasonEn ?? legacy(h.reason)}))}
  }
  async read(owner:string, now:Date, id?:string, completedSince?:number) {
    const midnight=new Date(now); midnight.setHours(0,0,0,0)
    const start=completedSince===undefined ? midnight.toISOString() : new Date(completedSince).toISOString()
    const rows=this.store.responsibilities.candidates(owner,start,id)
    const groups:{snoozed:PrivateObligation[],pending_me:PrivateObligation[],waiting_other:PrivateObligation[],done_today:PrivateObligation[],life:PrivateObligation[]}=
      {snoozed:[],pending_me:[],waiting_other:[],done_today:[],life:[]}
    let detail:PrivateObligation|undefined, verificationIncomplete=false
    const verify=async (row:typeof rows[number])=>{
      const receipt=this.store.evidence(row.readId)
      if (!receipt || !this.caps.enabled(row.capability))return
      const subject={owner,project:row.project,entityKey:row.entity,entityType:row.type}
      let changed=false
      try {
        const allowed=await this.caps.confirmEvidence(row.capability,subject,receipt,item=>{
          const fact=this.caps.responsibility(row.capability,item)
          if (!fact || responsibilityId(subject,row.capability,row.entity,receipt,fact.policy)!==row.id) return false
          if (fact.revision<row.revision) { verificationIncomplete=true; return false }
          changed=fact.phase!==row.phase || fact.conclusion!==row.data.conclusion || fact.revision!==row.revision
          return true
        })
        if (!allowed) return
        if (changed) {
          const updated=await this.caps.checked(row.entity,row.capability,row.type,subject)
          if (!updated) { verificationIncomplete=true; return }
          const proof=this.store.evidence(updated.id), fact=this.caps.responsibility(row.capability,updated)
          if (!proof || !fact || responsibilityId(subject,row.capability,row.entity,proof,fact.policy)!==row.id || fact.phase==='released')return
          const latest=this.store.responsibilities.candidates(owner,start,row.id)[0]
          if (!latest || latest.phase!==fact.phase || latest.revision!==fact.revision || latest.data.conclusion!==fact.conclusion) { verificationIncomplete=true; return }
          return this.present(owner,latest,now)
        }
        const latest=this.store.responsibilities.candidates(owner,start,row.id)[0]
        if (latest && latest.phase===row.phase && latest.revision===row.revision && latest.data.conclusion===row.data.conclusion)
          return this.present(owner,latest,now)
        verificationIncomplete=true
      } catch(error) {
        if (!(error && typeof error==='object' && 'kind' in error &&
            ['not_found','auth_required','auth_missing_scope'].includes(String(error.kind)))) verificationIncomplete=true
      }
    }
    for(let i=0;i<rows.length;i+=3){
      for(const item of await Promise.all(rows.slice(i,i+3).map(verify))){
        if(!item)continue
        if (id) detail=item
        else if(item.state==='snoozed')groups.snoozed.push(item)
        else if(item.category==='life')groups.life.push(item)
        else if(item.state==='done')groups.done_today.push(item)
        else if(item.state==='pending_me' || item.state==='waiting_other')groups[item.state].push(item)
      }
    }
    if(this.chats) {
      const chat=await this.chats.read(owner,id)
      verificationIncomplete ||= chat.incomplete
      for(const item of chat.rows){
        if(id)detail=item
        else if(item.state==='snoozed')groups.snoozed.push(item)
        else if(item.category==='life')groups.life.push(item)
        else if(item.state==='pending_me' || item.state==='waiting_other')groups[item.state].push(item)
        else if(item.state==='done' && item.history.at(-1)!.occurredAt>=start)groups.done_today.push(item)
      }
    }
    return {groups,detail,verificationIncomplete}
  }
}
