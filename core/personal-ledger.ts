import { responsibilityId } from './storage/responsibilities.ts'
import { privateReadId } from './capability-evidence.ts'
import type { Store } from './storage/store.ts'
import { freshnessOf, type Capabilities } from './capabilities.ts'
import { buildFunnelView, type ConfidenceLevel, type FunnelTier, type GradedFunnelView, type UrgencyLevel } from './derive/funnel.ts'
import { CorrectionError } from './knowledge/correction.ts'
import type { actionRequest } from './storage/snoozes.ts'
import type { z } from 'zod'
import type { ReplySource } from './watch/reply-source.ts'
import type { ReplyBinding } from './storage/reply-waits.ts'
import { parseRef,type Obligation } from './domain.ts'

import type { ChatWorker } from './derive/chat-worker.ts'
import { describe, parsePredicate, propose } from './rules/predicate.ts'
import { baselineOnly, RuleLabels, ruleItem, type RuleSubject } from './rules/facts.ts'
import type { RuleItem } from './rules/ignore-rules.ts'

const week=7*86_400_000
const open=(state:string)=>state==='pending_me' || state==='waiting_other' || state==='snoozed'

type PrivateObligation=Obligation & {actionVersion?:string,owner:string,project:string,sourceTitle:{zh:string,en:string},
  confidence?:ConfidenceLevel,urgency?:UrgencyLevel,tier?:FunnelTier,freshness?:'FRESH'|'SWR'|'EXPIRED'|'UNVERIFIED',checkedAt?:string|null,
  ignoredBy?:{rule:string,version:number,description:string,reason:'confirmed'|'new_item'}}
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
  /**
   * Pure read-only check of recorded owner-rule effects (zero DB writes on GET!).
   * New items receive their rule effect on write (`Store` Responsibilities callback, `ChatWorker` save, `activateRule`).
   */
  private ignore(owner:string,item:PrivateObligation):PrivateObligation {
    const effect=this.store.personal.rules.effect(owner,item.id)
    if(!effect)return item
    const {until:_until,resumeState:_resume,undoUntil:_undo,...rest}=item as PrivateObligation & {undoUntil?:string,until?:unknown,resumeState?:unknown}
    const entry={state:'ignored' as const,occurredAt:new Date(effect.at).toISOString(),reason:'本人规则「'+effect.description+'」忽略了这项。',
      reasonEn:'Ignored by your rule: '+effect.description,evidence:[{kind:'manual' as const,ref:'rule/'+effect.ruleId+'@'+effect.ruleVersion}]}
    const history=[...item.history,entry].sort((a,b)=>Date.parse(a.occurredAt)-Date.parse(b.occurredAt))
    return {...rest,state:'ignored',history,ignoredBy:{rule:effect.ruleId,version:effect.ruleVersion,description:effect.description,reason:effect.reason}} as unknown as PrivateObligation
  }
  /** Pure-read materialized ledger & L0–L3 graded funnel backed strictly by local SQLite (zero live SoR/IM RPCs, zero writes). */
  readMaterialized(owner:string,now:Date,completedSince?:number):{
    groups:{snoozed:PrivateObligation[],pending_me:PrivateObligation[],waiting_other:PrivateObligation[],done_today:PrivateObligation[],life:PrivateObligation[]},
    ignored:PrivateObligation[],
    funnel:GradedFunnelView<PrivateObligation>,
    lastCheckedAt:string|null,
  } {
    const midnight=new Date(now); midnight.setHours(0,0,0,0)
    const start=completedSince===undefined ? midnight.toISOString() : new Date(completedSince).toISOString()
    const nowMs=now.getTime()
    const groups:{snoozed:PrivateObligation[],pending_me:PrivateObligation[],waiting_other:PrivateObligation[],done_today:PrivateObligation[],life:PrivateObligation[]}=
      {snoozed:[],pending_me:[],waiting_other:[],done_today:[],life:[]}
    const ignored:PrivateObligation[]=[]
    const allObligations:PrivateObligation[]=[]
    let latestCheckedMs=0

    for(const row of this.store.responsibilities.candidates(owner,start)){
      const presented=this.present(owner,row,now)
      if(!presented)continue
      const proof=this.store.evidence(row.readId)
      const entity=this.store.entity(row.entity)
      const checkedMs=proof?.checkedAt ?? (entity ? Date.parse(entity.last_confirmed_at) : 0)
      if(checkedMs>latestCheckedMs)latestCheckedMs=checkedMs
      const freshness=entity ? freshnessOf({last_confirmed_at:entity.last_confirmed_at,freshness:entity.observation.freshness},now) : 'UNVERIFIED'
      const enriched:PrivateObligation={
        ...presented,
        freshness,
        checkedAt:checkedMs?new Date(checkedMs).toISOString():null,
      }
      const item=this.ignore(owner,enriched)
      allObligations.push(item)
      if(item.state==='ignored')ignored.push(item)
      else if(item.state==='snoozed')groups.snoozed.push(item)
      else if(item.category==='life')groups.life.push(item)
      else if(item.state==='done')groups.done_today.push(item)
      else if(item.state==='pending_me' || item.state==='waiting_other')groups[item.state].push(item)
    }

    if(this.chats){
      for(const row of this.chats.readCached(owner)){
        const muted=row.streams.some(stream=>!!this.store.superAgent.isMuted(owner,{stream}))
          || !!this.store.superAgent.isMuted(owner,{sender:row.counterparty?.ref})
        if(muted)continue
        const enriched:PrivateObligation={...row,freshness:'UNVERIFIED',checkedAt:null}
        const item=this.ignore(owner,enriched)
        if(item.state==='done' && item.history.at(-1)!.occurredAt<start)continue
        allObligations.push(item)
        if(item.state==='ignored')ignored.push(item)
        else if(item.state==='snoozed')groups.snoozed.push(item)
        else if(item.category==='life')groups.life.push(item)
        else if(item.state==='done')groups.done_today.push(item)
        else if(item.state==='pending_me' || item.state==='waiting_other')groups[item.state].push(item)
      }
    }

    const candidates=this.store.superAgent.listCandidates(owner).filter(c=>{
      if(c.state!=='open' && c.state!=='promoted')return false
      return !this.store.superAgent.isMuted(owner,{
        stream:c.stream,
        ...(c.sender?{sender:c.sender}:{}),
        ...(c.template?{template:c.template}:{}),
      })
    })
    const stats=this.store.superAgent.observeStats(owner)
    const funnel=buildFunnelView(allObligations,candidates,nowMs,stats.sensitivityBlocked)
    return {groups,ignored,funnel,lastCheckedAt:latestCheckedMs?new Date(latestCheckedMs).toISOString():null}
  }
  /** Items for a dry run or activation: what the owner can see now, plus every known ID of the project for the baseline. */
  private async ruleScope(owner:string,now:Date,project?:string) {
    const view=await this.read(owner,now,undefined,now.getTime()-week)
    const visible=[...Object.values(view.groups).flat(),...view.ignored]
    const labels=new RuleLabels()
    for(const item of visible)labels.add(item as RuleSubject)
    const items=(project:string)=>{
      const rows:RuleItem[]=visible.filter(i=>i.project===project).map(i=>ruleItem(i as RuleSubject))
      const seen=new Set(rows.map(r=>r.id))
      for(const id of [...this.store.responsibilities.ids(owner,project),...(this.chats?.knownItems(owner,project) ?? [])]) {
        if(!seen.has(id)){seen.add(id);rows.push(baselineOnly(id,project))}
      }
      return rows
    }
    return {visible,labels,items,incomplete:view.verificationIncomplete,project}
  }
  async ruleProposal(owner:string,id:string,clock:()=>Date) {
    const now=clock()
    const mat=this.readMaterialized(owner,now,now.getTime()-week)
    const matVisible=[...Object.values(mat.groups).flat(),...mat.ignored]
    let visible=matVisible
    let origin=visible.find(i=>i.id===id)
    if(!origin){
      const scope=await this.ruleScope(owner,now)
      visible=scope.visible
      origin=visible.find(i=>i.id===id)
    }
    if(!origin || !open(origin.state))throw new CorrectionError(404,'Not found')
    const labels=new RuleLabels()
    for(const item of visible)labels.add(item as RuleSubject)
    const similar=visible.filter(i=>i.id!==id && i.project===origin.project).map(i=>ruleItem(i as RuleSubject).facts)
    const {conditions}=propose(ruleItem(origin as RuleSubject).facts,similar)
    return {origin:id,project:origin.project,conditions:conditions.map(c=>({leaf:c.leaf,selected:c.selected,label:describe(c.leaf,labels.label)}))}
  }
  async dryRunRule(owner:string,input:{origin:string,predicate?:unknown},clock:()=>Date) {
    const now=clock(), scope=await this.ruleScope(owner,now)
    const origin=scope.visible.find(i=>i.id===input.origin)
    if(!origin || !open(origin.state))throw new CorrectionError(404,'Not found')
    const run=this.store.personal.rules.dryRun(owner,origin.project,{origin:input.origin,predicate:input.predicate},scope.items(origin.project),now.getTime())
    return {...run,description:describe(run.predicate,scope.labels.label),verificationIncomplete:scope.incomplete}
  }
  async activateRule(owner:string,input:{requestId:string,origin:string,predicate?:unknown,proof:string,acknowledged:string[]},clock:()=>Date) {
    const now=clock(), scope=await this.ruleScope(owner,now)
    // A retried request finds its origin already ignored by this very rule.
    const origin=scope.visible.find(i=>i.id===input.origin)
    if(!origin)throw new CorrectionError(404,'Not found')
    const description=describe(parsePredicate(input.predicate),scope.labels.label)
    // Known IDs are re-read inside the transaction: an item recorded after the dry run changes the proof and is never swept in unconfirmed.
    return this.store.transaction(()=>this.store.personal.rules.activate(owner,{...input,predicate:input.predicate,project:origin.project,description},
      scope.items(origin.project),now.getTime()))
  }
  async changeRule(owner:string,id:string,kind:'disable'|'delete',input:{requestId:string,baseVersion:number},clock:()=>Date) {
    const now=clock(), rule=this.store.personal.rules.view(owner,id)
    const items=rule ? (await this.ruleScope(owner,now)).items(rule.project) : []
    const rules=this.store.personal.rules
    return this.store.transaction(()=>kind==='disable' ? rules.disable(owner,{...input,id},items,now.getTime()) : rules.remove(owner,{...input,id},items,now.getTime()))
  }
  rules(owner:string) { return {items:this.store.personal.rules.list(owner)} }
  async rule(owner:string,id:string,clock:()=>Date) {
    const view=this.store.personal.rules.view(owner,id)
    if(!view)throw new CorrectionError(404,'Not found')
    const titles=new Map((await this.ruleScope(owner,clock())).visible.map(i=>[i.id,i.conclusion]))
    const {items,...rule}=view
    const shown=items.map(i=>({...i,...(titles.has(i.id) && {title:titles.get(i.id)})}))
    return {rule,items:shown,hidden:shown.filter(i=>!('title' in i)).length}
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
    return {...data,owner,project:row.project,entityType:row.type,sourceTitle,conclusionEn:data.conclusionEn ?? legacy(data.conclusion),
      history:data.history.map(h=>({...h,reasonEn:h.reasonEn ?? legacy(h.reason)}))}
  }
  async read(owner:string, now:Date, id?:string, completedSince?:number) {
    const midnight=new Date(now); midnight.setHours(0,0,0,0)
    const start=completedSince===undefined ? midnight.toISOString() : new Date(completedSince).toISOString()
    const rows=this.store.responsibilities.candidates(owner,start,id)
    const groups:{snoozed:PrivateObligation[],pending_me:PrivateObligation[],waiting_other:PrivateObligation[],done_today:PrivateObligation[],life:PrivateObligation[]}=
      {snoozed:[],pending_me:[],waiting_other:[],done_today:[],life:[]}
    let detail:PrivateObligation|undefined, verificationIncomplete=false
    const ignored:PrivateObligation[]=[]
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
      for(const found of await Promise.all(rows.slice(i,i+3).map(verify))){
        if(!found)continue
        const item=this.ignore(owner,found)
        if (id) detail=item
        else if(item.state==='ignored')ignored.push(item)
        else if(item.state==='snoozed')groups.snoozed.push(item)
        else if(item.category==='life')groups.life.push(item)
        else if(item.state==='done')groups.done_today.push(item)
        else if(item.state==='pending_me' || item.state==='waiting_other')groups[item.state].push(item)
      }
    }
    if(this.chats) {
      const chat=await this.chats.read(owner,id)
      verificationIncomplete ||= chat.incomplete
      for(const row of chat.rows){
        const item=this.ignore(owner,row)
        if(id)detail=item
        else if(item.state==='ignored')ignored.push(item)
        else if(item.state==='snoozed')groups.snoozed.push(item)
        else if(item.category==='life')groups.life.push(item)
        else if(item.state==='pending_me' || item.state==='waiting_other')groups[item.state].push(item)
        else if(item.state==='done' && item.history.at(-1)!.occurredAt>=start)groups.done_today.push(item)
      }
    }
    return {groups,detail,verificationIncomplete,ignored}
  }
}
