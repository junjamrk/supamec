import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { obligationSchema, type Obligation } from '../domain.ts'
import type { EvidenceReceipt } from '../capability-evidence.ts'
import type { ReadScope, Recorded } from './store.ts'

import type { ResponsibilityFact } from '../ports.ts'
import type { ResponsibilityLoops } from '../proactivity/loop-ledger/responsibilities.ts'

export interface CreatedResponsibility { owner:string, project:string, id:string, capability:string, type:string, data:Obligation, at:number }

export function responsibilityId(scope:ReadScope, capability:string, entity:string, receipt:Pick<EvidenceReceipt,'contract'|'grant'>, policy:string) {
  return createHash('sha256').update(JSON.stringify([scope.owner,scope.project,capability,entity,receipt.grant,receipt.contract,policy])).digest('hex')
}
/**
 * Obligations established by reading a system of record. They live in the loop ledger (`open_loops`,
 * written through `ResponsibilityLoops`) and are read through the `responsibility_loops` view; this
 * class owns the ordering rules that decide which observation may change one.
 */
export class Responsibilities {
  private db: DatabaseSync
  private loops: ResponsibilityLoops
  private created?: (row: CreatedResponsibility) => void
  private recorded?: (id: string) => void
  constructor(db: DatabaseSync, loops: ResponsibilityLoops, created?: (row: CreatedResponsibility) => void, recorded?: (id: string) => void) {
    this.db = db; this.loops = loops; this.created = created; this.recorded = recorded
  }
  /** Every item ID ever recorded for this owner and project, including items the owner can no longer view. */
  ids(owner:string, project:string) {
    return this.db.prepare('SELECT id FROM responsibility_loops WHERE owner=? AND project=?').all(owner,project).map(row=>String(row.id))
  }
  ticket(scope:ReadScope, capability:string, entity:string) {
    return Number(this.db.prepare(`INSERT INTO responsibility_requests VALUES(?,?,?,?,1)
      ON CONFLICT(owner,project,capability,entity) DO UPDATE SET ticket=ticket+1 RETURNING ticket`)
      .get(scope.owner,scope.project,capability,entity)!.ticket)
  }
  record(scope:ReadScope, item:Recorded, receipt:EvidenceReceipt, fact:ResponsibilityFact, ticket:number) {
    const latest=this.db.prepare('SELECT ticket FROM responsibility_requests WHERE owner=? AND project=? AND capability=? AND entity=?')
      .get(scope.owner,scope.project,item.source.capability,item.entityKey)
    if (latest?.ticket!==ticket)return
    const id=responsibilityId(scope,item.source.capability,item.entityKey,receipt,fact.policy)
    const prev=this.db.prepare('SELECT * FROM responsibility_loops WHERE id=?').get(id)
    if (prev && (ticket <= Number(prev.ticket) || fact.revision < Number(prev.revision) ||
        prev.phase==='done' && fact.phase!=='done' && (fact.reopenAt ?? fact.revision)<=Number(prev.revision))) return
    if (!prev && (fact.phase==='released' || fact.phase==='done')) return
    const at=item.observedAt, evidence=[{kind:'observation' as const,ref:'observation/private/'+item.id}]
    const old:Obligation|undefined=prev && obligationSchema.parse(JSON.parse(String(prev.data)))
    if (old?.state==='done' && old.resolution.kind==='observation' && old.resolution.scope==='final-instance' &&
        (fact.resolutionScope!=='final-instance' || prev?.revision===fact.revision && old.conclusion!==fact.conclusion)) return
    const entry={occurredAt:at,reason:fact.conclusion,reasonEn:fact.conclusionEn,evidence}
    if (prev && old && (fact.phase==='released' || prev.phase===fact.phase && old.conclusion===fact.conclusion)) {
      const release=fact.phase==='released' && prev.phase!==fact.phase
      const stored=release ? {...old,history:[...old.history,{state:'released',...entry}]} : old
      this.loops.update(id,{phase:fact.phase,revision:fact.revision,ticket,readId:item.id,data:JSON.stringify(stored)})
      this.recorded?.(id)
      return
    }
    if (fact.phase==='released') return
    const state=fact.phase
    const history=[...(old?.history ?? []),{state,...entry}]
    const data=obligationSchema.parse({id,state,category:fact.category,systemOfRecord:item.source.capability,entityKey:item.entityKey,
      conclusion:fact.conclusion,conclusionEn:fact.conclusionEn,direction:state==='pending_me'?'owe_other':state==='waiting_other'?'waiting':old?.direction,
      pendingSince:state==='done'?old?.pendingSince:at,priority:'P2',priorityReason:'已核对责任，紧急程度待确认',streams:[],evidence,history,
      ...(state==='done' && {resolution:{...evidence[0],terminal:true,scope:fact.resolutionScope}})})
    this.loops.upsert({id,owner:scope.owner,project:scope.project,capability:item.source.capability,entity:item.entityKey,type:item.entityType,
      phase:state,revision:fact.revision,ticket,changed:at,readId:item.id,data:JSON.stringify(data)})
    // Owner rules see a new item in the same transaction that creates it, before any Watch can remind about it.
    if (!prev && (state==='pending_me' || state==='waiting_other')) this.created?.({owner:scope.owner,project:scope.project,id,
      capability:item.source.capability,type:item.entityType,data,at:Date.parse(item.recorded_at)})
    this.recorded?.(id)
  }
  restore(binding:string,scope:ReadScope,capability:string,keys:ReadonlySet<string>,grant?:string) {
    const known=this.db.prepare(`SELECT m.entity,m.revision FROM private_discovery_members m WHERE m.binding=? AND m.owner=? AND m.project=?
      AND m.listed=1 AND NOT EXISTS(SELECT 1 FROM responsibility_loops o JOIN private_evidence e ON e.read_id=o.read_id
      WHERE o.owner=m.owner AND o.project=m.project AND o.capability=? AND o.entity=m.entity AND (? IS NULL OR e.grant_digest=?))
      `).all(binding,scope.owner,scope.project,capability,grant ?? null,grant ?? null)
    const queue=this.db.prepare('INSERT INTO responsibility_rechecks VALUES(?,?,?,?,?,0) ON CONFLICT DO NOTHING')
    const refresh:string[]=[]
    for(const row of known) {
      const entity=String(row.entity)
      if(!keys.has(entity))continue
      queue.run(binding,scope.owner,scope.project,entity,row.revision!)
      if(grant)refresh.push(entity)
    }
    return refresh
  }
  schedule(binding:string, scope:ReadScope, capability:string, entity:string, revision:number) {
    const known=this.db.prepare("SELECT 1 FROM responsibility_loops WHERE owner=? AND project=? AND capability=? AND entity=? AND phase IN ('pending_me','waiting_other') LIMIT 1")
      .get(scope.owner,scope.project,capability,entity)
    if (known) this.db.prepare(`INSERT INTO responsibility_rechecks VALUES(?,?,?,?,?,0)
      ON CONFLICT(binding,owner,project,entity) DO UPDATE SET revision=excluded.revision,attempts=0`).run(binding,scope.owner,scope.project,entity,revision)
  }
  pending(binding:string,scope:ReadScope) {
    return this.db.prepare('SELECT entity,revision FROM responsibility_rechecks WHERE binding=? AND owner=? AND project=? ORDER BY attempts,entity LIMIT 12')
      .all(binding,scope.owner,scope.project).map(row=>({entity:String(row.entity),revision:Number(row.revision)}))
  }
  finish(binding:string,scope:ReadScope,entity:string,revision:number,verified:boolean) {
    const op=verified?'DELETE FROM responsibility_rechecks':'UPDATE responsibility_rechecks SET attempts=attempts+1'
    this.db.prepare(op+' WHERE binding=? AND owner=? AND project=? AND entity=? AND revision=?').run(binding,scope.owner,scope.project,entity,revision)
  }
  candidates(owner:string, midnight:string, id?:string) {
    const filter=id===undefined ? "(phase!='done' OR changed>=?)" : 'id=?'
    return this.db.prepare(`SELECT id,project,entity,type,capability,read_id,data,phase,revision FROM responsibility_loops
      WHERE owner=? AND phase!='released' AND `+filter+' ORDER BY changed DESC,id').all(owner,id ?? midnight).map(row=>({
        id:String(row.id),project:String(row.project),entity:String(row.entity),type:String(row.type),capability:String(row.capability),
        readId:Number(row.read_id),phase:String(row.phase),revision:Number(row.revision),data:obligationSchema.parse(JSON.parse(String(row.data))) }))
  }
}
