import { messageRefSchema, type Change, type Ref } from '../domain.ts'
import type { PersonalAccess } from './routes/personal.ts'
import type { Store } from '../storage/store.ts'
import type { ContextGrant } from '../storage/message-context.ts'
import type { ChatWorker } from '../derive/chat-worker.ts'
import type { CardSource } from '../watch/card-source.ts'
import type { SavedDecision } from '../watch/repository.ts'
import { parseRevisionRef } from '../knowledge/correction.ts'
import { privateReadId } from '../capability-evidence.ts'

export interface MessageAccess {
  resolve?(stream: Ref): Promise<ContextGrant | null>
  mayRead?(event: Change): boolean
  confirm?(grant:ContextGrant,events:readonly Change[]):Promise<Set<Ref>>
  mayViewObligation?(id: string): boolean
}
export class MessageContextAPI {
  private store: Store
  private access: PersonalAccess
  private cards?: CardSource
  private chats?: ChatWorker
  constructor(store: Store, access: PersonalAccess, cards?: CardSource,chats?:ChatWorker) {
    this.store=store; this.access=access; this.cards=cards; this.chats=chats
  }
  discoveryIssues() { return this.cards?.discoveryIssues() ?? [] }
  async decisionView(id: number) {
    const decision=this.store.personal.watches.byId(this.access.owner,id), trace=this.store.personal.trace(id,this.access.owner)
    if (!decision || !trace || !this.access.canView(decision,trace)) return null
    const sourceWatch = this.store.personal.watch(decision.watchId)
    if (sourceWatch?.cardBinding && this.store.privateArchive() && !await this.cards?.canReadSource(sourceWatch)) return null
    if(sourceWatch?.chatBinding) {
      for(const ref of decision.evidenceRefs.filter(r=>r.startsWith('reply-check/')))if(!await this.replyEvidence(decision,ref))return null
      const refs=decision.evidenceRefs.filter(ref=>!ref.startsWith('reply-check/') && !this.store.personal.snoozes.chatActionEvidence(sourceWatch,ref,decision.asOf))
      const grant=await this.chats?.evidenceGrant(sourceWatch,refs)
      if(!grant || !this.access.canView(decision,trace) || !refs.every(ref=>{
        const row=this.store.archive.forAccount(ref as Ref,grant)
        return row && this.mayRead(row)
      }))return null
      return {decision,observation:null,discoveryRef:undefined}
    }
    const snapshot=trace.observation
    const readId=snapshot && privateReadId(snapshot.ref)
    if (!snapshot || readId===null || !this.store.hasEvidence(readId)) {
      if (this.store.personal.watch(decision.watchId)?.discoveryBinding) return null
      return {decision,observation:null,discoveryRef:undefined}
    }
    const watch=this.store.personal.watch(decision.watchId)
    const inspection=watch && await this.cards?.inspect(watch,snapshot)
    if (!inspection || !this.access.canView(decision,trace)) return null
    const observation=decision.evidenceRefs.includes(inspection.ref) ? inspection : null
    return {decision,observation,discoveryRef:watch?.discoveryBinding && decision.evidenceRefs.includes(watch.goalRef) ? watch.goalRef : undefined}
  }
  private mayRead = (event: Change) => this.access.messages?.mayRead?.(event) ?? true
  private async permission(event: Change, decision?: SavedDecision) {
    const watch=decision && this.store.personal.watch(decision.watchId)
    let grant: ContextGrant | null = null, legacy = false
    try {
      if(!decision)grant=await this.chats?.messageGrant(this.access.owner,event) ?? null
      if(watch?.chatBinding) {
        const scope=await this.chats?.evidenceGrant(watch,[event.id])
        if(scope?.stream!==event.stream)return null
        grant=scope
      }
      if (watch?.cardBinding) {
        grant=await this.cards?.contextGrant(watch,event.stream) ?? null
        if (!grant) return null
        // Older releases atomically saved this exact signed-in card's signal and Watch, before per-event receipts existed.
        legacy=watch.goalRef===event.id && this.store.signalsForEvent(event.id).some(s=>s.entityKey===watch.entity)
      }
      if (this.access.messages?.resolve) {
        const current=await this.access.messages.resolve(event.stream)
        if (!current || (grant && (current.connector!==grant.connector || current.sessionOwner!==grant.sessionOwner))) return null
        grant=current
      }
    } catch { return null }
    if (!grant || (decision && !await this.decisionView(decision.id))) return null
    const scoped=this.store.archive.forAccount(event.id,grant,legacy)
    if (!scoped || scoped.stream!==event.stream || !this.mayRead(scoped)) return null
    return {grant,legacy}
  }
  private async replyEvidence(decision:SavedDecision,ref:string) {
    const watch=this.store.personal.watch(decision.watchId)
    const snapshot=this.store.personal.trace(decision.id,this.access.owner)?.observation
    const seq=Number(ref.slice('reply-check/'.length))
    if(!watch || !snapshot || !/^reply-check\/[1-9]\d*$/.test(ref) || !Number.isSafeInteger(seq) || !decision.evidenceRefs.includes(ref))return null
    const proof=watch.chatBinding?await this.chats?.replyEvidence(watch,seq,this.mayRead):await this.cards?.replies.evidence(watch,snapshot.ref,seq,this.mayRead)
    if(!proof)return null
    const policy=this.access.messages
    try {
      if(policy?.resolve) {
        const current=await policy.resolve(proof.event.stream)
        if(current?.connector!==proof.grant.connector || current.sessionOwner!==proof.grant.sessionOwner)return null
      }
      if(policy?.confirm && !(await policy.confirm(proof.grant,[proof.event])).has(proof.event.id))return null
      return proof
    } catch { return null }
  }
  async reply(id:number,seq:number,now:()=>number) {
    const view=await this.decisionView(id)
    if(!view)return null
    const proof=await this.replyEvidence(view.decision,'reply-check/'+seq)
    if(!proof || !await this.decisionView(id))return null
    const {event,grant}=proof
    const window=this.store.archive.window(event.stream,event.id,grant,this.mayRead,0)
    if(!window)return null
    return {...window,event:event.id,focus:event.id,before:null,after:null,gaps:[],owner:this.access.owner,checkedAt:now(),
      related:{decisions:[id],watches:[view.decision.watchId],knowledge:[],obligations:[]}}
  }
  async anchors(decision: SavedDecision) {
    const anchors: {stream:Ref,event:Ref,evidenceRef?:string}[]=[]
    for (const ref of decision.evidenceRefs) {
      if(ref.startsWith('reply-check/')) {
        const proof=await this.replyEvidence(decision,ref)
        if(proof)anchors.push({stream:proof.event.stream,event:proof.event.id,evidenceRef:ref})
        continue
      }
      const parsed=messageRefSchema.safeParse(ref)
      if (!parsed.success) continue
      const event=this.store.archive.event(parsed.data)
      if (!event) continue
      const access=await this.permission(event,decision)
      if (!access || !this.store.archive.event(event.id)) continue
      const confirm=this.access.messages?.confirm
      if (!confirm || (await confirm(access.grant,[event])).has(event.id)) anchors.push({stream:event.stream,event:event.id})
    }
    return anchors
  }
  async context(stream: Ref, ref: Ref, fromDecision: number | undefined, radius: number, now: () => number, around = ref) {
    const canonical=this.store.canonical(stream), event=this.store.archive.event(ref)
    if (!event || event.stream!==canonical) return null
    const related=this.store.archive.related(ref,this.access.owner)
    if (fromDecision!==undefined && !related.includes(fromDecision)) return null
    let permission
    for (const id of fromDecision===undefined ? related : [fromDecision]) {
      const decision=(await this.decisionView(id))?.decision
      if (decision) permission=await this.permission(event,decision)
      if (permission) break
    }
    if (!permission && fromDecision===undefined) permission=await this.permission(event)
    if (!permission) return null
    const at=now()
    // The original citation remains the authority boundary when moving through a long transcript.
    const cited=this.store.archive.forAccount(ref,permission.grant,permission.legacy)
    if (!cited || cited.stream!==canonical || !this.mayRead(cited)) return null
    const window=this.store.archive.window(event.stream,around,permission.grant,this.mayRead,radius,around===ref && permission.legacy)
    if (!window) return null
    const confirm=this.access.messages?.confirm
    if (confirm) {
      const ids=new Set([ref,around,...window.items.map(item=>item.id),window.before,window.after].filter((id):id is Ref=>!!id))
      const candidates=[...ids].flatMap(id=>{
        const row=this.store.archive.forAccount(id,permission.grant,permission.legacy && id===ref)
        return row && row.stream===canonical && this.mayRead(row) ? [row] : []
      })
      const allowed=await confirm(permission.grant,candidates)
      if (!allowed.has(ref) || !allowed.has(around)) return null
      window.items=window.items.filter(item=>allowed.has(item.id))
      if (window.before && !allowed.has(window.before)) window.before=null
      if (window.after && !allowed.has(window.after)) window.after=null
    }
    const decisions: SavedDecision[]=[]
    for (const id of related) {
      const view=await this.decisionView(id)
      if (view) decisions.push(view.decision)
    }
    if (fromDecision!==undefined && !decisions.some(d=>d.id===fromDecision)) return null
    const knowledge=this.access.knowledge
    const knowledgeRefs=[...new Set(decisions.flatMap(d=>d.knowledgeRefs))].filter(value=>{
      const key=parseRevisionRef(value)
      if (!key || !knowledge) return false
      const repo=this.store.personal.knowledge
      const version=repo.revision(this.access.owner,key.id,at,key.revision), head=repo.revision(this.access.owner,key.id,at)
      return [version,head].every(c=>!!c && c.readers.includes(this.access.owner) && knowledge.canRead(c))
    })
    const mayView=this.access.messages?.mayViewObligation
    const obligations=mayView?this.store.archive.obligations(ref,canonical,mayView):[]
    const chatIds=await this.chats?.related(this.access.owner,ref,canonical) ?? []
    return {...window,event:ref,focus:around,owner:this.access.owner,checkedAt:at,related:{decisions:decisions.map(d=>d.id),
      watches:[...new Set(decisions.map(d=>d.watchId))],knowledge:knowledgeRefs,
      obligations:[...new Set([...obligations,...chatIds])]}}
  }
}
