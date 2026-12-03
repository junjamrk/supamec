import { createHash } from 'node:crypto'
import type { Clock } from '../ports.ts'
import type { Store } from '../storage/store.ts'
import type { PersonalAgent } from '../personal-agent.ts'
import type { Claim } from './select.ts'
import { readAgreement, type Agreement, type DocumentChoice, type DocumentExcerpt } from './markdown-agreement.ts'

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
export const documentMigration = {id:'013-project-documents',dependsOn:['008-knowledge'],sql:`
  CREATE TABLE project_documents(
    claim_id TEXT PRIMARY KEY, candidate_id TEXT NOT NULL UNIQUE, owner TEXT NOT NULL, scope TEXT NOT NULL,
    source_version TEXT NOT NULL, authority TEXT NOT NULL, readable INTEGER, grant_generation INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE document_editions(
    id INTEGER PRIMARY KEY, binding TEXT NOT NULL REFERENCES project_documents(claim_id), source_version TEXT NOT NULL,
    authority TEXT NOT NULL, recorded_at INTEGER NOT NULL, outcome TEXT NOT NULL, claim_id TEXT, revision INTEGER, excerpt TEXT,
    UNIQUE(claim_id,revision),
    FOREIGN KEY(claim_id,revision) REFERENCES knowledge_claims(id,revision));`}

function scope(doc:ProjectDocument) {
  return JSON.stringify([doc.project,doc.subject,doc.ref,doc.sourceKey ?? doc.ref,doc.heading,doc.field,doc.choices?.map(c=>[c.label,c.value]).sort() ?? null])
}
function candidateId(id:string) {
  return 'document-candidate/'+createHash('sha256').update(id).digest('hex')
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
  private onError:(error:unknown)=>void
  constructor(store:Store,owner:string,clock:Clock,docs:readonly ProjectDocument[],interval:number,onError:(error:unknown)=>void) {
    if (!Number.isSafeInteger(interval) || interval<=0 || interval>2_147_483_647) throw Error('Invalid document refresh interval')
    this.store=store; this.owner=owner; this.clock=clock; this.interval=interval; this.onError=onError
    for (const doc of docs) {
      if (doc.claimId.startsWith('document-candidate/') || [doc.claimId,doc.project,doc.subject,doc.ref,doc.heading,doc.field].some(k=>!k.trim()) ||
          this.documents.has(doc.claimId)) throw Error('Invalid or duplicate project document binding')
      this.documents.set(doc.claimId,doc)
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
  private async update(doc:ProjectDocument) {
    const agent=this.store.personal, repo=agent.knowledge
    if (!doc.canRead()) return
    const registered=repo.document(doc.claimId), docScope=scope(doc)
    if (registered && (registered.owner!==this.owner || registered.scope!==docScope)) throw Error('Project document binding changed scope')
    const editions:{snapshot:Omit<DocumentSnapshot,'markdown'>,parsed:Agreement}[]=[]
    for await (const edition of doc.read(registered?.position ?? null)) {
      if (this.stopped || !doc.canRead()) return
      const {markdown,...snapshot}=edition
      if (!snapshot.version.trim() || !Number.isSafeInteger(snapshot.validFrom) ||
          !['project_decider','inferred','assistant_delegated'].includes(snapshot.authority)) throw Error('Invalid project document receipt')
      editions.push({snapshot,parsed:readAgreement(markdown ?? '',doc.heading,doc.field,doc.choices)})
    }
    if (!editions.length || this.stopped || !doc.canRead()) return
    const at=this.clock.now().getTime()
    this.store.transaction(()=>{
      const current=repo.document(doc.claimId)
      if (current?.position.version!==registered?.position.version || current?.position.authority!==registered?.position.authority) return
      const pending=candidateId(doc.claimId)
      if (!current && (repo.has(doc.claimId) || repo.has(pending))) throw Error('Project document would overwrite an existing knowledge source')
      let previous=current?.position
      for (const {snapshot,parsed} of editions) {
        if (previous?.version===snapshot.version && previous.authority===snapshot.authority) continue
        if (snapshot.authority==='project_decider' && doc.isDecisionVersion && !doc.isDecisionVersion(snapshot.version))
          throw Error('Project decision attestation changed during receipt')
        repo.acceptDocumentPosition(doc.claimId,pending,this.owner,docScope,snapshot)
        this.apply(doc,snapshot,parsed,pending,at)
        previous=snapshot
      }
    })
  }
  private apply(doc:ProjectDocument,snapshot:Omit<DocumentSnapshot,'markdown'>,parsed:Agreement,pending:string,at:number) {
    const agent=this.store.personal, head=agent.knowledge.revision(this.owner,doc.claimId,at)
    const authoritative=snapshot.authority==='project_decider' && head?.authority!=='owner'
    let claim:Claim|undefined
    const outcome=parsed.kind==='agreement'?(authoritative?'accepted':'candidate'):parsed.kind
    if (parsed.kind==='agreement') {
      claim=this.record(agent,doc,authoritative?doc.claimId:pending,snapshot,at,authoritative?'accepted':'candidate',parsed.value,parsed.excerpt)
    } else if (authoritative && head?.status==='accepted') {
      claim=this.record(agent,doc,doc.claimId,snapshot,at,'withdrawn','')
    }
    agent.knowledge.recordDocumentEdition(doc.claimId,snapshot,at,outcome,claim,parsed.kind==='agreement'?parsed.excerpt:undefined)
  }
  private record(agent:PersonalAgent,doc:ProjectDocument,id:string,s:Omit<DocumentSnapshot,'markdown'>,at:number,
    status:Claim['status'],value:string,excerpt?:DocumentExcerpt) {
    const head=agent.knowledge.revision(this.owner,id,at)
    const revision=(head?.revision ?? 0)+1
    return agent.remember({id,owner:this.owner,project:doc.project,subject:doc.subject,readers:[this.owner],revision,
      supersedes:head?.revision ?? null,status,value,authority:s.authority,validFrom:s.validFrom,validTo:null,
      source:{kind:'document',ref:doc.ref,version:s.version,anchor:excerpt?'L'+excerpt.startLine+'-L'+excerpt.endLine:'document'}},at).claim
  }
  refresh() {
    this.running??=this.scan().finally(()=>{ this.running=undefined })
    return this.running
  }
  private async scan() {
    for (const doc of this.documents.values()) {
      if (this.stopped) break
      try { await this.update(doc) } catch (error) { this.onError(error) }
    }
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
