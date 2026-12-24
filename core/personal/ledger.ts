import { responsibilityId } from '../storage/responsibilities.ts'
import { privateReadId } from '../capability-evidence.ts'
import type { Store } from '../storage/store.ts'
import { freshnessOf, type Capabilities } from '../capabilities.ts'
import { deskResponse, type DeskBriefItem, type DeskCard, type DeskResponse } from '../api/schemas.ts'
import { buildFunnelView, type ConfidenceLevel, type FunnelTier, type GradedFunnelView, type UrgencyLevel } from '../derive/funnel.ts'
import { CorrectionError } from '../knowledge/correction.ts'
import { formatDreamBriefSummary } from '../knowledge/dream.ts'
import type { actionRequest } from '../storage/snoozes.ts'
import type { z } from 'zod'
import type { ReplySource } from '../watch/reply-source.ts'
import type { ReplyBinding } from '../storage/reply-waits.ts'
import { parseRef,type Obligation } from '../domain.ts'

import type { ChatWorker } from '../derive/chat-worker.ts'
import { UnifiedMatterLedger } from './matters.ts'
import { recordResponsibility } from './matter-obligations.ts'
import { isNativeMatterVisible, listVerifiedNativeMatters, loadResolvedMatterStatuses } from './matters-projection.ts'
import { describe, parsePredicate, propose } from '../rules/predicate.ts'
import { baselineOnly, RuleLabels, ruleItem, type RuleSubject } from '../rules/facts.ts'
import type { RuleItem } from '../rules/ignore-rules.ts'

const week=7*86_400_000
const open=(state:string)=>state==='pending_me' || state==='waiting_other' || state==='snoozed'

type PrivateObligation=Obligation & {actionVersion?:string,owner:string,project:string,sourceTitle:{zh:string,en:string},
  confidence?:ConfidenceLevel,urgency?:UrgencyLevel,tier?:FunnelTier,freshness?:'FRESH'|'SWR'|'EXPIRED'|'UNVERIFIED',checkedAt?:string|null,
  ignoredBy?:{rule:string,version:number,description:string,reason:'confirmed'|'new_item'}}
/** The matter ledger decides whether an item is closed. The source row beside it only supplies its text and history. */
function applyMatterClosure(closures:ReturnType<typeof loadResolvedMatterStatuses>,item:PrivateObligation):PrivateObligation {
  const closed=closures.get(item.id)
  if(!closed || item.state==='done' || item.state==='ignored')return item
  if(closed.status==='ignored')return {...item,state:'ignored'}
  return {...item,state:'done',resolution:{kind:'manual',ref:item.id},history:[...item.history,
    {state:'done',occurredAt:new Date(closed.resolvedAtMs).toISOString(),reason:'Unified matter resolved',evidence:item.evidence}]}
}
export class PersonalLedger {
  private store:Store
  private caps:Capabilities
  private replies?:ReplySource
  readonly chats?:ChatWorker
  constructor(store:Store,caps:Capabilities,replies?:ReplySource,chats?:ChatWorker) { this.store=store; this.caps=caps; this.replies=replies;this.chats=chats }
  /** Clean public SQLite accessor for Matter Ledger routes (eliminates private field casts). */
  get rawDb() { return this.store.rawDb }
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
    return this.readMaterializedWithPreload(owner, now, completedSince).mat
  }
  private readMaterializedWithPreload(owner:string,now:Date,completedSince?:number) {
    const midnight=new Date(now); midnight.setHours(0,0,0,0)
    const start=completedSince===undefined ? midnight.toISOString() : new Date(completedSince).toISOString()
    const nowMs=now.getTime()
    const groups:{snoozed:PrivateObligation[],pending_me:PrivateObligation[],waiting_other:PrivateObligation[],done_today:PrivateObligation[],life:PrivateObligation[]}=
      {snoozed:[],pending_me:[],waiting_other:[],done_today:[],life:[]}
    const ignored:PrivateObligation[]=[]
    const allObligations:PrivateObligation[]=[]
    let latestCheckedMs=0
    const resolvedMatters = loadResolvedMatterStatuses(this.store.rawDb, owner)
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
      const item=applyMatterClosure(resolvedMatters,this.ignore(owner,enriched))
      allObligations.push(item)
      if(item.state==='ignored')ignored.push(item)
      else if(item.state==='snoozed')groups.snoozed.push(item)
      else if(item.category==='life')groups.life.push(item)
      else if(item.state==='done')groups.done_today.push(item)
      else if(item.state==='pending_me' || item.state==='waiting_other')groups[item.state].push(item)
    }

    const muteLookup=loadActiveMuteLookup(this.store,owner)
    if(this.chats){
      for(const row of this.chats.readCached(owner)){
        const muted=row.streams.some(stream=>muteLookup.streams.has(stream))
          || (row.counterparty?.ref ? muteLookup.senders.has(row.counterparty.ref) : false)
        if(muted)continue
        const enriched:PrivateObligation={...row,freshness:'UNVERIFIED',checkedAt:null}
        const item=applyMatterClosure(resolvedMatters,this.ignore(owner,enriched))
        if(item.state==='done' && item.history.at(-1)!.occurredAt<start)continue
        allObligations.push(item)
        if(item.state==='ignored')ignored.push(item)
        else if(item.state==='snoozed')groups.snoozed.push(item)
        else if(item.category==='life')groups.life.push(item)
        else if(item.state==='done')groups.done_today.push(item)
        else if(item.state==='pending_me' || item.state==='waiting_other')groups[item.state].push(item)
      }
    }

    const allCandidates = this.store.funnel.listCandidates(owner)
    let suppressedCandidates = 0
    const candidates = allCandidates.filter(c=>{
      if(c.state==='dismissed' || c.state==='muted') suppressedCandidates += 1
      if(c.state!=='open' && c.state!=='promoted')return false
      if(resolvedMatters.has(c.id) || (c.entityKey && resolvedMatters.has(c.entityKey))) return false
      return !muteLookup.isMuted({
        stream:c.stream,
        sender:c.sender,
        template:c.template,
      })
    })
    const stats=this.store.funnel.observeStats(owner)
    const funnel=buildFunnelView(allObligations,candidates,nowMs,stats.sensitivityBlocked, this.store.context.packRegistry.allUrgentCategories())
    return {
      mat: {groups,ignored,funnel,lastCheckedAt:latestCheckedMs?new Date(latestCheckedMs).toISOString():null},
      preloaded: { muteLookup, stats, suppressedCandidates },
    }
  }
  /** Pure-read 3-plane desk view (`pending_me` 1-conversation-1-card, `waiting_other`, `brief`, `suppressed_count`). */
  readDesk(owner:string,now:Date):DeskResponse {
    const { mat, preloaded } = this.readMaterializedWithPreload(owner,now)
    return buildDeskView(this.store,owner,mat,preloaded)
  }
  /** Items for a dry run or activation: what the owner can see now, plus every known ID of the project for the baseline. */
  private async ruleScope(owner:string,now:Date,project?:string) {
    const view=await this.read(owner,now,undefined,now.getTime()-week)
    const visible=[...Object.values(view.groups).flat(),...view.ignored]
    const labels=new RuleLabels(this.store.context.packRegistry.mergedUiLabels())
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
    const labels=new RuleLabels(this.store.context.packRegistry.mergedUiLabels())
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
    const items=scope.items(origin.project)
    return this.store.transaction(()=>{
      const result=this.store.personal.rules.activate(owner,{...input,predicate:input.predicate,project:origin.project,description},items,now.getTime())
      this.rewriteMatters(owner,items,now)
      return result
    })
  }
  /** A rule that starts, stops or is removed changes which matters the owner still has. */
  private rewriteMatters(owner:string,items:readonly {id:string}[],now:Date) {
    for(const {id} of items){
      recordResponsibility(this.store.rawDb,this.store.personal,id,now.getTime())
      this.chats?.rewriteMatter(owner,id)
    }
  }
  async changeRule(owner:string,id:string,kind:'disable'|'delete',input:{requestId:string,baseVersion:number},clock:()=>Date) {
    const now=clock(), rule=this.store.personal.rules.view(owner,id)
    const items=rule ? (await this.ruleScope(owner,now)).items(rule.project) : []
    const rules=this.store.personal.rules
    return this.store.transaction(()=>{
      const result=kind==='disable' ? rules.disable(owner,{...input,id},items,now.getTime()) : rules.remove(owner,{...input,id},items,now.getTime())
      this.rewriteMatters(owner,items,now)
      return result
    })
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
        recordResponsibility(this.store.rawDb,this.store.personal,id,now.getTime())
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
    let detail:PrivateObligation|undefined, verificationIncomplete=false, chatsIncomplete=false
    const ignored:PrivateObligation[]=[]
    // 来源明确说没有了、本人已经停用这个来源，或重新登录后旧凭据作废。登录过期、暂时读不到都不算。
    const gone:string[]=[]
    const verify=async (row:typeof rows[number])=>{
      const receipt=this.store.evidence(row.readId)
      if (!receipt || !this.caps.enabled(row.capability)){gone.push(row.id);return}
      const subject={owner,project:row.project,entityKey:row.entity,entityType:row.type}
      let changed=false
      try {
        const allowed=await this.caps.confirmEvidence(row.capability,subject,receipt,item=>{
          const fact=this.caps.responsibility(row.capability,item)
          if (!fact || responsibilityId(subject,row.capability,row.entity,receipt,fact.policy)!==row.id) return false
          if (fact.revision<row.revision) { verificationIncomplete=true; return false }
          changed=fact.phase!==row.phase || fact.conclusion!==row.data.conclusion || fact.revision!==row.revision
          return true
        },()=>{gone.push(row.id)})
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
        else if('kind' in error && error.kind==='not_found')gone.push(row.id)
      }
    }
    const resolvedMatters = loadResolvedMatterStatuses(this.store.rawDb, owner)
    for(let i=0;i<rows.length;i+=3){
      for(const found of await Promise.all(rows.slice(i,i+3).map(verify))){
        if(!found)continue
        const item=applyMatterClosure(resolvedMatters,this.ignore(owner,found))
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
      chatsIncomplete=chat.incomplete
      verificationIncomplete ||= chatsIncomplete
      for(const row of chat.rows){
        const item=applyMatterClosure(resolvedMatters,this.ignore(owner,row))
        if(id)detail=item
        else if(item.state==='ignored')ignored.push(item)
        else if(item.state==='snoozed')groups.snoozed.push(item)
        else if(item.category==='life')groups.life.push(item)
        else if(item.state==='pending_me' || item.state==='waiting_other')groups[item.state].push(item)
        else if(item.state==='done' && item.history.at(-1)!.occurredAt>=start)groups.done_today.push(item)
      }
    }
    // C1/E2 (Blocker #8 + Major #10): Project ONLY verified native/external unified matters
    // (never leaking unverified source-backed chat/responsibility rows when source verification fails).
    const seen = new Set<string>([
      ...(detail ? [detail.id] : []),
      ...groups.snoozed.map(i => i.id),
      ...groups.pending_me.map(i => i.id),
      ...groups.waiting_other.map(i => i.id),
      ...groups.done_today.map(i => i.id),
      ...groups.life.map(i => i.id),
      ...ignored.map(i => i.id),
    ])
    const muteLookupRead = loadActiveMuteLookup(this.store, owner)
    for (const projected of listVerifiedNativeMatters(this.store.rawDb, owner, {
      id,
      includeResolvedSinceMs: Date.parse(start),
      nowMs: now.getTime(),
      seenIds: seen,
      isMuted: q => muteLookupRead.isMuted(q),
    })) {
      const item = this.ignore(owner, projected)
      if (id) detail = item
      else if (item.state === 'ignored') ignored.push(item)
      else if (item.state === 'snoozed') groups.snoozed.push(item)
      else if (item.category === 'life') groups.life.push(item)
      else if (item.state === 'done') groups.done_today.push(item)
      else if (item.state === 'pending_me' || item.state === 'waiting_other') groups[item.state].push(item)
    }
    return {groups,detail,verificationIncomplete,chatsIncomplete,ignored,gone}
  }
}

const PRIORITY_RANK: Record<'P0' | 'P1' | 'P2' | 'P3', number> = { P0: 0, P1: 1, P2: 2, P3: 3 }

function normalizeIsoOrNull(value: string | null | undefined): string | null {
  if (!value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

function loadActiveMuteLookup(store: Store, owner: string) {
  const mutes = store.funnel.listMutes(owner, true)
  const streams = new Set<string>()
  const senders = new Set<string>()
  const templates = new Set<string>()
  for (const m of mutes) {
    if (m.kind === 'stream') streams.add(m.target)
    else if (m.kind === 'sender') senders.add(m.target)
    else if (m.kind === 'template') templates.add(m.target)
  }
  return {
    streams,
    senders,
    templates,
    isMuted(query: { stream?: string | null; sender?: string | null; template?: string | null }): boolean {
      return Boolean(
        (query.stream && streams.has(query.stream))
        || (query.sender && senders.has(query.sender))
        || (query.template && templates.has(query.template)),
      )
    },
  }
}

function scrubLegacyTierTokens(text: string): string {
  return text
    .replace(/（默认归入\s*L[0-3]\s*待核）/gu, '（简报待核）')
    .replace(/\b[LT][0-3]\b/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export function buildDeskView(
  store: Store,
  owner: string,
  mat: {
    groups: {
      snoozed: PrivateObligation[]
      pending_me: PrivateObligation[]
      waiting_other: PrivateObligation[]
      done_today: PrivateObligation[]
      life: PrivateObligation[]
    }
    ignored: PrivateObligation[]
    funnel: GradedFunnelView<PrivateObligation>
  },
  preloaded?: {
    muteLookup?: ReturnType<typeof loadActiveMuteLookup>
    stats?: ReturnType<Store['funnel']['observeStats']>
    suppressedCandidates?: number
  },
): DeskResponse {
  const unverifiedWaits = store.replies.listUnverifiedByOwner(owner)

  type RawPending = {
    id: string
    stream: string | null
    title: string
    project: string
    category: string
    priority: 'P0' | 'P1' | 'P2' | 'P3'
    disposition: 'interrupt' | 'ledger'
    state: 'pending_me' | 'open' | 'promoted'
    dueAt: string | null
    pendingSince: string | null
    freshness: 'FRESH' | 'SWR' | 'EXPIRED' | 'UNVERIFIED'
    entityKey: string | null
    reason?: string
  }

  const rawPending: RawPending[] = []
  const waitingMap = new Map<string, DeskCard>()

  const pushWaiting = (ob: PrivateObligation, disposition: 'interrupt' | 'ledger') => {
    if (waitingMap.has(ob.id)) return
    const unverified = unverifiedWaits.get(ob.id)
    const waitingFor = (ob as PrivateObligation & { waitingFor?: string }).waitingFor
    waitingMap.set(ob.id, {
      id: ob.id,
      stream: ob.streams[0] ?? null,
      title: ob.conclusion,
      project: ob.project ?? 'default',
      category: ob.category,
      priority: ob.priority,
      disposition,
      state: unverified ? 'answered_unverified' : ob.state === 'snoozed' ? 'snoozed' : 'waiting_other',
      dueAt: normalizeIsoOrNull(ob.dueAt),
      pendingSince: normalizeIsoOrNull(ob.pendingSince),
      freshness: ob.freshness ?? (ob.systemOfRecord === 'chat' ? 'UNVERIFIED' : 'FRESH'),
      itemCount: 1,
      items: [{
        id: ob.id,
        title: ob.conclusion,
        category: ob.category,
        priority: ob.priority,
        dueAt: normalizeIsoOrNull(ob.dueAt),
      }],
      entityKey: ob.entityKey ?? null,
      ...(waitingFor ? { waitingFor } : {}),
      ...(unverified ? { reason: unverified.reason } : ob.priorityReason ? { reason: scrubLegacyTierTokens(ob.priorityReason) } : {}),
      replyStatus: unverified ? 'answered_unverified' : 'pending',
      unverifiedReplyRef: unverified?.event ?? null,
    })
  }

  for (const entry of [...mat.funnel.dispositions.interrupt, ...mat.funnel.dispositions.ledger]) {
    const disposition = entry.disposition === 'interrupt' ? 'interrupt' : 'ledger'
    if (entry.kind === 'obligation' && entry.item) {
      const ob = entry.item
      if (ob.state === 'waiting_other') {
        pushWaiting(ob, disposition)
      } else if (ob.state === 'pending_me') {
        rawPending.push({
          id: ob.id,
          stream: ob.streams[0] ?? null,
          title: ob.conclusion,
          project: ob.project ?? 'default',
          category: ob.category,
          priority: ob.priority,
          disposition,
          state: 'pending_me',
          dueAt: normalizeIsoOrNull(ob.dueAt),
          pendingSince: normalizeIsoOrNull(ob.pendingSince),
          freshness: ob.freshness ?? (ob.systemOfRecord === 'chat' ? 'UNVERIFIED' : 'FRESH'),
          entityKey: ob.entityKey ?? null,
          ...(ob.priorityReason ? { reason: scrubLegacyTierTokens(ob.priorityReason) } : {}),
        })
      }
      continue
    }
    if (entry.kind === 'candidate' && entry.candidate) {
      const c = entry.candidate
      const priority: 'P0' | 'P1' | 'P2' | 'P3' =
        c.urgency === 'immediate' ? 'P0' : c.urgency === 'today' ? 'P1' : c.urgency === 'fyi' ? 'P3' : 'P2'
      rawPending.push({
        id: c.id,
        stream: c.stream || null,
        title: c.title,
        project: c.project,
        category: c.sourceKind,
        priority,
        disposition,
        state: c.state === 'promoted' ? 'promoted' : 'open',
        dueAt: normalizeIsoOrNull(c.dueAt),
        pendingSince: normalizeIsoOrNull(c.occurredAt),
        freshness: 'UNVERIFIED',
        entityKey: c.entityKey ?? null,
        ...(c.reason ? { reason: scrubLegacyTierTokens(c.reason) } : {}),
      })
    }
  }

  for (const ob of mat.groups.snoozed) {
    if (ob.state === 'snoozed' && 'condition' in ob.until && ob.until.condition === 'reply') {
      pushWaiting(ob, 'ledger')
    }
  }

  // Merge active UnifiedLoopLedger entries (voice commitments, ambient triage, deferred cards, migrated loops)
  const muteLookup = preloaded?.muteLookup ?? loadActiveMuteLookup(store, owner)
  const seenIds = new Set<string>([
    ...rawPending.map(p => p.id),
    ...waitingMap.keys(),
    ...mat.funnel.dispositions.brief.map(b => b.id),
  ])
  const resolvedInMatters = loadResolvedMatterStatuses(store.rawDb, owner)
  for (const loop of store.openLoops.listDeskLoops(owner)) {
    if (seenIds.has(loop.loopId) || (loop.originId && seenIds.has(loop.originId))) continue
    if (resolvedInMatters.has(loop.loopId) || (loop.originId && resolvedInMatters.has(loop.originId))) continue
    if (loop.kind === 'candidate') continue
    if (loop.stream && muteLookup.streams.has(loop.stream)) continue
    seenIds.add(loop.loopId)
    const priority: 'P0' | 'P1' | 'P2' | 'P3' =
      loop.urgency === 'immediate' ? 'P0' : loop.urgency === 'today' ? 'P1' : loop.urgency === 'fyi' ? 'P3' : 'P2'
    const dueAtIso = loop.dueAt != null ? new Date(loop.dueAt).toISOString() : loop.slaDueAt != null ? new Date(loop.slaDueAt).toISOString() : null
    if (loop.state === 'waiting_other' || loop.unifiedState === 'answered_unverified') {
      waitingMap.set(loop.loopId, {
        id: loop.loopId,
        stream: loop.stream ?? loop.conversationKey ?? loop.sourceRef ?? null,
        title: loop.title,
        project: loop.project ?? 'default',
        category: loop.kind,
        priority,
        disposition: 'ledger',
        state: loop.unifiedState === 'answered_unverified' ? 'answered_unverified' : 'waiting_other',
        dueAt: dueAtIso,
        pendingSince: new Date(loop.openedAt).toISOString(),
        freshness: 'UNVERIFIED',
        itemCount: 1,
        items: [{ id: loop.loopId, title: loop.title, category: loop.kind, priority, dueAt: dueAtIso }],
        entityKey: loop.entityKey ?? loop.sourceRef ?? null,
        ...(loop.summary ? { reason: scrubLegacyTierTokens(loop.summary) } : {}),
        replyStatus: loop.unifiedState === 'answered_unverified' ? 'answered_unverified' : 'pending',
        unverifiedReplyRef: null,
      })
    } else {
      rawPending.push({
        id: loop.loopId,
        stream: loop.stream ?? loop.conversationKey ?? loop.sourceRef ?? null,
        title: loop.title,
        project: loop.project ?? 'default',
        category: loop.kind,
        priority,
        disposition: loop.tier === 'L1' ? 'interrupt' : 'ledger',
        state: 'pending_me',
        dueAt: dueAtIso,
        pendingSince: new Date(loop.openedAt).toISOString(),
        freshness: 'UNVERIFIED',
        entityKey: loop.entityKey ?? loop.sourceRef ?? null,
        ...(loop.summary ? { reason: scrubLegacyTierTokens(loop.summary) } : {}),
      })
    }
  }

  // C1/E2 (Blocker #6 fix): Project ONLY verified native/external unified matters into Desk,
  // excluding source-backed `chat`/`chat_signals`/`responsibility_loops` rows & muted streams/senders!
  if (store.rawDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='matters'").get()) {
    const matterLedger = new UnifiedMatterLedger(store.rawDb)
    for (const matter of matterLedger.listMatters(owner, { statuses: ['pending_owner', 'waiting_other', 'in_progress'] })) {
      if (seenIds.has(matter.matterId)) continue
      if (!isNativeMatterVisible(store.rawDb, owner, matter, { isMuted: q => muteLookup.isMuted(q) })) continue
      seenIds.add(matter.matterId)
      const priority: 'P0' | 'P1' | 'P2' | 'P3' =
        matter.urgency === 'high' ? 'P0' : matter.urgency === 'low' ? 'P3' : 'P2'
      const dueAtIso = matter.dueAtMs != null ? new Date(matter.dueAtMs).toISOString() : null
      const primaryRef = matter.primarySessionId ?? matter.sessionIds[0] ?? matter.entityRefs[0] ?? null
      // Blocker #7 fix: Redact hidden/unverified/muted predecessor titles inside Desk `pausedBecause`!
      const readiness = matterLedger.evaluateReadiness(owner, matter.matterId, {
        isMatterVisible: m => isNativeMatterVisible(store.rawDb, owner, m, { isMuted: q => muteLookup.isMuted(q) }),
      })
      const reason = readiness.pausedBecause ?? (matter.summary || undefined)
      const freshness = matter.touchedByUntrustedSource ? 'UNVERIFIED' as const : 'FRESH' as const
      if (matter.status === 'waiting_other') {
        waitingMap.set(matter.matterId, {
          id: matter.matterId,
          stream: primaryRef,
          title: matter.title,
          project: matter.clueFrameId ?? 'default',
          category: matter.category,
          priority,
          disposition: 'ledger',
          state: 'waiting_other',
          dueAt: dueAtIso,
          pendingSince: new Date(matter.createdAtMs).toISOString(),
          freshness,
          itemCount: 1,
          items: [{ id: matter.matterId, title: matter.title, category: matter.category, priority, dueAt: dueAtIso }],
          entityKey: matter.entityRefs[0] ?? null,
          ...(reason ? { reason } : {}),
          replyStatus: 'pending',
          unverifiedReplyRef: null,
        })
      } else {
        rawPending.push({
          id: matter.matterId,
          stream: primaryRef,
          title: matter.title,
          project: matter.clueFrameId ?? 'default',
          category: matter.category,
          priority,
          disposition: matter.urgency === 'high' ? 'interrupt' : 'ledger',
          state: 'pending_me',
          dueAt: dueAtIso,
          pendingSince: new Date(matter.createdAtMs).toISOString(),
          freshness,
          entityKey: matter.entityRefs[0] ?? null,
          ...(reason ? { reason } : {}),
        })
      }
    }
  }

  // 1-conversation-1-card collapse for `pending_me`.
  const byConversation = new Map<string, RawPending[]>()
  for (const item of rawPending) {
    const convKey = item.stream ?? `item:${item.entityKey ?? item.id}`
    const bucket = byConversation.get(convKey)
    if (bucket) bucket.push(item)
    else byConversation.set(convKey, [item])
  }

  const comparePending = (a: RawPending, b: RawPending) => {
    if (a.disposition !== b.disposition) return a.disposition === 'interrupt' ? -1 : 1
    if (PRIORITY_RANK[a.priority] !== PRIORITY_RANK[b.priority]) return PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
    if (a.dueAt && b.dueAt && a.dueAt !== b.dueAt) return a.dueAt < b.dueAt ? -1 : 1
    if (a.dueAt && !b.dueAt) return -1
    if (!a.dueAt && b.dueAt) return 1
    return (a.pendingSince ?? '').localeCompare(b.pendingSince ?? '') || a.id.localeCompare(b.id)
  }

  const pending_me: DeskCard[] = []
  for (const group of byConversation.values()) {
    group.sort(comparePending)
    const primary = group[0]!
    pending_me.push({
      id: primary.id,
      stream: primary.stream,
      title: primary.title,
      project: primary.project,
      category: primary.category,
      priority: primary.priority,
      disposition: primary.disposition,
      state: primary.state,
      dueAt: primary.dueAt,
      pendingSince: primary.pendingSince,
      freshness: primary.freshness,
      itemCount: group.length,
      items: group.map(item => ({
        id: item.id,
        title: item.title,
        category: item.category,
        priority: item.priority,
        dueAt: item.dueAt,
      })),
      entityKey: primary.entityKey,
      ...(primary.reason ? { reason: primary.reason } : {}),
    })
  }
  pending_me.sort((a, b) => {
    if (a.disposition !== b.disposition) return a.disposition === 'interrupt' ? -1 : 1
    if (PRIORITY_RANK[a.priority] !== PRIORITY_RANK[b.priority]) return PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
    if (a.dueAt && b.dueAt && a.dueAt !== b.dueAt) return a.dueAt < b.dueAt ? -1 : 1
    return a.id.localeCompare(b.id)
  })

  const waiting_other = [...waitingMap.values()].sort((a, b) => {
    const aUnv = a.replyStatus === 'answered_unverified' ? 0 : 1
    const bUnv = b.replyStatus === 'answered_unverified' ? 0 : 1
    if (aUnv !== bUnv) return aUnv - bUnv
    if (PRIORITY_RANK[a.priority] !== PRIORITY_RANK[b.priority]) return PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
    return a.id.localeCompare(b.id)
  })

  const brief: DeskBriefItem[] = [
    ...mat.funnel.dispositions.brief.map(entry => ({
      id: entry.id,
      kind: entry.kind,
      title: entry.title,
      project: entry.project,
      category: entry.category,
      disposition: 'brief' as const,
      reason: scrubLegacyTierTokens(entry.reason ?? ''),
      dueAt: normalizeIsoOrNull(entry.dueAt),
      stream: entry.stream ?? entry.candidate?.stream ?? entry.item?.streams[0] ?? null,
      entityKey: entry.candidate?.entityKey ?? entry.item?.entityKey ?? null,
    })),
    ...store.knowledgeJournal.listDreamRuns(owner, { status: 'committed', limit: 5 })
      .filter(dream => dream.pagesUpdated > 0)
      .map(dream => ({
        id: dream.dreamId,
        kind: 'dream' as const,
        title: formatDreamBriefSummary(dream),
        project: 'memory',
        category: 'kb_dream',
        disposition: 'brief' as const,
        reason: scrubLegacyTierTokens(dream.diffSummary || `分支 ${dream.branchName} (${dream.headSha?.slice(0, 7) ?? 'pending'})`),
        dueAt: null,
        stream: null,
        entityKey: null,
      })),
  ]

  const stats = preloaded?.stats ?? store.funnel.observeStats(owner)
  const suppressedCandidates = preloaded?.suppressedCandidates
    ?? store.funnel.listCandidates(owner).filter(c => c.state === 'dismissed' || c.state === 'muted').length
  const suppressed_count =
    mat.ignored.length
    + suppressedCandidates
    + Math.max(stats.byTier.L0, stats.sensitivityBlocked)

  return deskResponse.parse({
    pending_me,
    waiting_other,
    brief,
    suppressed_count,
  })
}
