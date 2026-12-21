import { createHash } from 'node:crypto'
import type { PeopleIdentity } from '../pack-ports.ts'
import type { DatabaseSync } from 'node:sqlite'
import { entityRefSchema, parseRef } from '../domain.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import { OutboundStore } from '../outbound/intents.ts'
import type { SituationLoops } from '../proactivity/loop-ledger/situations.ts'
import { readSharedMatter, type AuthorizeSharedMatter } from './shared-matter.ts'

interface Request {
  leftLoopId: string
  rightLoopId: string
  calendar: string
  startIso: string
  endIso: string
}

function iso(value:number) {
  if (!Number.isSafeInteger(value) || value%1000 || Math.abs(value)>8.64e15) throw new Error('Invalid meeting instant')
  return new Date(value).toISOString()
}

/** Trusted owner surface only. Approval names one snapshot and a single
 * personal reservation. It grants neither account linking nor IM delivery. */
export class MeetingReschedules {
  private readonly db:DatabaseSync
  private readonly owner:string
  private readonly loops:SituationLoops
  private readonly authorize?:AuthorizeSharedMatter
  private readonly identity?: PeopleIdentity
  constructor(db:DatabaseSync,owner:string,loops:SituationLoops,authorize?:AuthorizeSharedMatter, identity?: PeopleIdentity) {
    this.identity = identity
    this.db=db; this.owner=owner; this.loops=loops; this.authorize=authorize
  }

  review(request:Request) {
    try {
      const {leftLoopId,rightLoopId,calendar}=request
      const a=this.loops.getById(leftLoopId), b=this.loops.getById(rightLoopId)
      if (!a || !b || !calendar.trim()) return null
      const matter=readSharedMatter(this.db,this.owner,this.authorize,a,b,this.identity)
      if (!matter) return null
      const row=this.db.prepare("SELECT p.entity,p.project,p.read_id,e.grant_digest,e.contract,e.fields FROM responsibility_loops p JOIN private_evidence e ON e.read_id=p.read_id WHERE p.owner=? AND p.id=? AND p.revision=? AND p.type='calendar.event' AND p.phase='pending_me'")
        .get(this.owner,matter.obligationId,matter.revision)
      if (!row) return null
      const resource=parseRef(String(row.entity))
      const fields=JSON.parse(String(row.fields)) as {key:string;kind:string;value:unknown}[]
      const value=(key:string,kind:string)=>{
        const entries=fields.filter(f=>f.key===key)
        if (entries.length!==1 || entries[0]!.kind!==kind) throw new Error('Missing calendar evidence')
        return entries[0]!.value
      }
      const title=value('title','text'), expectedETag=value('etag','text')
      const previousStartIso=iso(value('start','instant') as number), previousEndIso=iso(value('end','instant') as number)
      const startIso=iso(Date.parse(request.startIso)), endIso=iso(Date.parse(request.endIso))
      if (resource.kind!=='entity' || typeof title!=='string' || !title.trim() || typeof expectedETag!=='string' ||
          !/^"[^"\s]+"$/u.test(expectedETag) || !row.grant_digest || !row.contract ||
          ![request.startIso,request.endIso].every(v=>/(Z|[+-]\d\d:\d\d)$/u.test(v)) ||
          previousEndIso<=previousStartIso || endIso<=startIso || startIso===previousStartIso) return null
      const details={...matter,calendar,title,expectedETag,previousStartIso,previousEndIso,startIso,endIso,
        calendarAccount:resource.tenant,eventId:resource.nativeId}
      const digest=createHash('sha256').update(JSON.stringify([this.owner,row,details,
        [a,b].map(l=>[l.loopId,l.sourceRef,l.accountId,l.grantVersion,l.updatedAt])])).digest('hex')
      return {details,digest,entity:String(row.entity),project:String(row.project),grantVersion:String(row.grant_digest)}
    } catch { return null }
  }

  async approve(gate:OutboundGate, request:Request, consent:{confirmedBy:string;digest:string}) {
    const reviewed=this.review(request)
    if (!reviewed || consent.confirmedBy!==this.owner || reviewed.digest!==consent.digest ||
        !gate.getChannelRouter()?.hasWriter('calendar_invite')) throw new Error('Meeting review unavailable or expired')
    const {details:d,digest,project,grantVersion,entity}=reviewed
    const target=entityRefSchema.parse(entity)
    const draft=gate.createDraft({
      owner:this.owner,initiatedBy:'owner',project,target,sourceRef:'meeting-review:'+digest,
      actionKind:'business_write',
      provenance:[{kind:'entity',ref:entity,sensitivity:'normal'}],knowledgeRevisions:[digest],audience:[],
      requestedLevel:'observe',grantVersion,
      actionIntent:{kind:'reschedule_event',channel:'calendar_invite',target:d.calendar,
        domainIntent:{kind:'calendar.event',channel:'calendar_invite',target:d.calendar,operation:'update',
          eventId:d.eventId,title:d.title,startIso:d.startIso,endIso:d.endIso,attendees:[],redLines:['business_write','commitment']},
        redLines:['business_write','commitment'],payload:{eventId:d.eventId,calendarAccount:d.calendarAccount,
          expectedETag:d.expectedETag,requestId:digest,title:d.title,previousStartIso:d.previousStartIso,
          previousEndIso:d.previousEndIso,startIso:d.startIso,endIso:d.endIso,attendees:[]}},
    })
    if (draft.draftRevision!==1 || draft.actionIntent?.payload.requestId!==digest) throw new Error('Meeting review changed')
    const sent=await gate.approveAndSubmit(this.owner,draft.idempotencyKey,{
      draftRevision:1,knowledgeRevisions:[digest],grantVersion,audience:[],acknowledgedRedLines:true,
    })
    const result={state:sent.state,idempotencyKey:sent.idempotencyKey,closed:false}
    const stored=new OutboundStore(this.db).getIntent(this.owner,sent.idempotencyKey)
    if (!stored || stored.state!=='confirmed' || stored.receipt!==entity || stored.manualResolution ||
        !stored.acknowledgedRedLines || !stored.resolvedAt || stored.evidence?.kind!=='read_back' ||
        stored.evidence.reference!==d.eventId || stored.evidence.version.split('/').map(v=>Date.parse(v)).join('/')!==
          [Date.parse(d.startIso),Date.parse(d.endIso)].join('/')) return result
    // Check both grants and loop revisions again after the external I/O.
    this.db.exec('SAVEPOINT close_reviewed_meeting')
    try {
      if (this.review(request)?.digest!==digest) throw new Error('Grant changed')
      const at=stored.resolvedAt
      const changed=this.loops.apply([request.leftLoopId,request.rightLoopId].map(id=>({
        loop:this.loops.getById(id)!,state:'done',at,effect:'resolvedLoops',resolution:'calendar_read_back:'+sent.idempotencyKey,
      })))
      if (changed.resolvedLoops.length!==2) throw new Error('Partial meeting transition')
      this.db.exec('RELEASE close_reviewed_meeting')
      return {...result,closed:true}
    } catch {
      this.db.exec('ROLLBACK TO close_reviewed_meeting; RELEASE close_reviewed_meeting')
      return result
    }
  }
}
