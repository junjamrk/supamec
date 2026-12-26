import type { Clock } from '../ports.ts'
import type { Store } from '../storage/store.ts'
import type { Claim } from './select.ts'
import type { DocumentChoice } from './markdown-agreement.ts'

export type DocumentAuthority = 'project_decider' | 'inferred' | 'assistant_delegated'
export interface DocumentPosition { version: string, authority: DocumentAuthority }
export interface DocumentSnapshot extends DocumentPosition { markdown: string | null, validFrom: number }
export interface ProjectDocument {
  claimId: string
  project: string
  subject: string
  ref: string
  sourceKey?: string
  heading: string
  field: string
  choices?: readonly DocumentChoice[]
  canRead(): boolean
  isDecisionVersion?(version:string):boolean
  /** Yield immutable editions in source order. Verify ancestry when advancing from a saved version. */
  read(previous: DocumentPosition | null): AsyncIterable<DocumentSnapshot>
}
import { documentMigration } from '../storage/migrations/index.ts'

export { documentMigration }

function scope(doc:ProjectDocument) {
  return JSON.stringify([doc.project,doc.subject,doc.ref,doc.sourceKey ?? doc.ref,doc.heading,doc.field,doc.choices?.map(c=>[c.label,c.value]).sort() ?? null])
}

export class ProjectDocuments {
  private documents = new Map<string,ProjectDocument>()
  private running?: Promise<void>
  private cancel?: () => void
  private stopped = false
  private store:Store
  private owner:string
  private clock:Clock
  private interval:number
  constructor(store:Store,owner:string,clock:Clock,docs:readonly ProjectDocument[],interval:number) {
    if (!Number.isSafeInteger(interval) || interval<=0 || interval>2_147_483_647) throw Error('Invalid document refresh interval')
    this.store=store; this.owner=owner; this.clock=clock; this.interval=interval
    for (const doc of docs) {
      if (doc.claimId.startsWith('document-candidate/') || [doc.claimId,doc.project,doc.subject,doc.ref,doc.heading,doc.field].some(k=>!k.trim()) ||
          this.documents.has(doc.claimId)) throw Error('Invalid or duplicate project document binding')
      this.documents.set(doc.claimId,doc)
    }
    if (this.documents.size || store.personal.knowledge.documentIds(owner).length) {
      store.personal.knowledge.permitsDocument = this.permits
    }
  }
  permits = (claim:Claim) => {
    const registered=this.store.personal.knowledge.document(claim.id)
    if (!registered) return true
    const doc=this.documents.get(registered.claimId)
    if (registered.owner!==this.owner || !doc || registered.scope!==scope(doc)) return false
    try {
      if (!doc.canRead()) return false
      return claim.status!=='accepted' || claim.authority!=='project_decider' || !doc.isDecisionVersion ||
        doc.isDecisionVersion(claim.source.version)
    } catch { return false }
  }
  refresh() {
    this.running??=this.scan().finally(()=>{ this.running=undefined })
    return this.running
  }
  private async scan() {
    if (this.stopped) return
    const now=this.clock.now().getTime(), agent=this.store.personal
    this.store.transaction(()=>{
      for (const id of agent.knowledge.documentIds(this.owner)) {
        const head=agent.knowledge.revision(this.owner,id,now)
        if (!head) continue
        const readable=this.permits(head)
        const generation=agent.knowledge.updateDocumentAccess(id,readable)
        if (generation===null) continue
        if (!readable) agent.drafts.invalidateKnowledge(this.owner,head.project,id+'@'+head.revision,now)
        for (const watch of agent.watches.affected(this.owner,head.project,'subject',head.subject)) {
          agent.signal(watch,'document-access/'+id+'/'+generation,now)
        }
      }
    })
  }
  async start() {
    if (!this.documents.size) { await this.refresh(); return }
    const tick=async()=>{
      await this.refresh()
      if (!this.stopped) this.cancel=this.clock.schedule(this.interval,tick)
    }
    await tick()
  }
  async stop() { this.stopped=true; this.cancel?.(); await this.running }
}
