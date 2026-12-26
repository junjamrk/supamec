import { messageRefSchema, type Change, type Ref } from '../domain.ts'
import type { PersonalAccess } from './routes/personal.ts'
import type { Store } from '../storage/store.ts'
import type { ContextGrant } from '../storage/message-context.ts'
import type { ChatWorker } from '../derive/chat-worker.ts'
import type { SavedDecision } from '../watch/repository.ts'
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
  private chats?: ChatWorker
  constructor(store: Store, access: PersonalAccess, chats?:ChatWorker) {
    this.store=store; this.access=access; this.chats=chats
  }
  async decisionView(id: number) {
    const decision=this.store.personal.watches.byId(this.access.owner,id), trace=this.store.personal.trace(id,this.access.owner)
    if (!decision || !trace || !this.access.canView(decision,trace)) return null
    const sourceWatch = this.store.personal.watch(decision.watchId)
    if (sourceWatch?.cardBinding && this.store.privateArchive()) return null
    if(sourceWatch?.chatBinding) {
      for(const ref of decision.evidenceRefs.filter(r=>r.startsWith('reply-check/')))if(!await this.replyEvidence(decision,ref))return null
      const refs=decision.evidenceRefs.filter(ref=>!ref.startsWith('reply-check/') && !this.store.personal.snoozes.chatActionEvidence(sourceWatch,ref,decision.asOf))
      const grant=await this.chats?.evidenceGrant(sourceWatch,refs)
      if(!grant || !this.access.canView(decision,trace) || !refs.every(ref=>{
        const row=this.store.archive.forAccount(ref as Ref,grant)
        return row && this.mayRead(row)
      }))return null
      return {decision}
    }
    const snapshot=trace.observation
    const readId=snapshot && privateReadId(snapshot.ref)
    // Nothing can re-check a private business read behind an older decision, so that decision stays closed.
    if (snapshot && readId!==null && this.store.hasEvidence(readId)) return null
    return sourceWatch?.discoveryBinding ? null : {decision}
  }
  private mayRead = (event: Change) => this.access.messages?.mayRead?.(event) ?? true
  private async permission(event: Change, decision?: SavedDecision) {
    const watch=decision && this.store.personal.watch(decision.watchId)
    let grant: ContextGrant | null = null
    try {
      if(!decision)grant=await this.chats?.messageGrant(this.access.owner,event) ?? null
      if(watch?.chatBinding) {
        const scope=await this.chats?.evidenceGrant(watch,[event.id])
        if(scope?.stream!==event.stream)return null
        grant=scope
      }
      if (watch?.cardBinding) return null
      if (this.access.messages?.resolve) {
        const current=await this.access.messages.resolve(event.stream)
        if (!current || (grant && (current.connector!==grant.connector || current.sessionOwner!==grant.sessionOwner))) return null
        grant=current
      }
    } catch { return null }
    if (!grant || (decision && !await this.decisionView(decision.id))) return null
    const scoped=this.store.archive.forAccount(event.id,grant)
    if (!scoped || scoped.stream!==event.stream || !this.mayRead(scoped)) return null
    return {grant}
  }
  private async replyEvidence(decision:SavedDecision,ref:string) {
    const watch=this.store.personal.watch(decision.watchId)
    const snapshot=this.store.personal.trace(decision.id,this.access.owner)?.observation
    const seq=Number(ref.slice('reply-check/'.length))
    if(!watch || !snapshot || !/^reply-check\/[1-9]\d*$/.test(ref) || !Number.isSafeInteger(seq) || !decision.evidenceRefs.includes(ref))return null
    const proof=watch.chatBinding?await this.chats?.replyEvidence(watch,seq,this.mayRead):undefined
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
}
