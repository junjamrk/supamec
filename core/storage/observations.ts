import { createHash } from 'node:crypto'
import { formatRef } from '../domain.ts'
import type { SignalV1, ObservationSourceV1 } from '../connectors/observation-source.ts'
import { withStoreSavepoint } from './savepoint.ts'
import type { Store } from './store.ts'
import type { Example, Recall, VerifiedLesson } from '../knowledge/evolution/transfer.ts'

export type Progress = {
  projected?:boolean
  results?:Record<string,{runId:string;sessionId:string;body:string}>
  skipped?:string[]
  started?:Record<string,number>
  retryAfter?:number
  lesson?:VerifiedLesson
  recall?:Recall
  replayed?:boolean
  forgotten?:boolean
  plan?:{decision:string;revision:number;ruleId:string|null}
  decision?:{batchId:string;decision:string;revision:number;ruleId:string|null}
  feedback?:{reference:string;version:string;field:string;value:string|number|boolean;passed:boolean;expectedDecision?:string}
  error?:string
}
export type Observation = {id:string; signal:SignalV1; progress:Progress; status:string}
export class ObservationConflict extends Error {}
type Row = {event_id:string; payload:string; progress:string; status:string}
const decode = (row:Row):Observation => ({
  id:row.event_id, signal:JSON.parse(row.payload), progress:JSON.parse(row.progress), status:row.status,
})
const scoped = 'owner=? AND source=? AND installation=? AND grant_version=?'
const hash = (parts:string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

// One canonical record per revision, including historical and revoked observations.
// A version change preserves identity, but cannot replay or retrieve the old version's data.
export class ObservationStore {
  private readonly store: Store
  private readonly scope: string[]
  private readonly tenant: string
  readonly scopeKey:string
  constructor(store:Store, owner:string, source:string, port:ObservationSourceV1) {
    this.store = store
    this.tenant = hash([owner,port.tenant])
    this.scope = [owner,source,hash([port.tenant,port.installation]),port.grantVersion]
    this.scopeKey = source + '.' + hash(this.scope)
  }

  private get db() { return this.store.rawDb }
  private get identity() { return this.scope.slice(0,3) }
  ref(subject:string, revision?:string) {
    const parts = [...this.identity,subject]
    if (revision !== undefined) parts.push(revision)
    return formatRef({platform:'source',tenant:this.tenant,kind:'entity',nativeId:hash(parts)})
  }
  checkpoint() {
    return this.db.prepare('SELECT scanned_at FROM app_source_checkpoint WHERE '+scoped)
      .get(...this.scope)?.scanned_at as number|undefined
  }

  private insert(items:SignalV1[], now:number, baseline:boolean) {
    const insert = this.db.prepare(`INSERT INTO app_observations
      (event_id,owner,source,installation,grant_version,subject,observed_at,received_at,payload,status)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(event_id) DO NOTHING`)
    const old = this.db.prepare('SELECT payload FROM app_observations WHERE event_id=?')
    for (const item of items) {
      const id = this.ref(item.subject,item.revision)
      const payload = JSON.stringify(item)
      if (!insert.run(id,...this.scope,item.subject,Date.parse(item.observedAt),now,payload,baseline?'baseline':'pending').changes &&
          old.get(id)?.payload !== payload) throw new ObservationConflict('Conflicting immutable observation')
    }
  }
  save(items:SignalV1[], now:number, baseline:boolean) {
    withStoreSavepoint(this.db, ()=>{
      this.insert(items,now,baseline)
      this.db.prepare(`INSERT INTO app_source_checkpoint VALUES(?,?,?,?,?)
        ON CONFLICT(owner,source,installation) DO UPDATE SET grant_version=excluded.grant_version,scanned_at=excluded.scanned_at`)
        .run(...this.scope,now)
    })
  }
  // Push may arrive out of order. It never advances the independent pull checkpoint.
  publish(item:SignalV1, now:number) {
    return withStoreSavepoint(this.db, ()=>{
      this.insert([item],now,false)
      const receipt = this.eventReceipt(item.subject,item.revision)
      if (!receipt) throw new ObservationConflict('Revision belongs to a previous grant')
      return receipt
    })
  }
  eventReceipt(subject:string, revision:string) {
    const eventId = this.ref(subject,revision)
    const row = this.db.prepare(`SELECT status, json_extract(progress,'$.feedback.reference') AS reference,
      json_extract(progress,'$.feedback.version') AS version FROM app_observations WHERE ${scoped} AND event_id=?`)
      .get(...this.scope,eventId)
    if (!row) return
    const evidenceId = typeof row.reference==='string' && typeof row.version==='string'
      ? hash([eventId,row.reference,row.version]) : null
    return {eventId,status:String(row.status),evidenceId}
  }
  revoke() {
    withStoreSavepoint(this.db, ()=>{
      this.db.prepare('DELETE FROM app_source_checkpoint WHERE '+scoped).run(...this.scope)
      this.db.prepare("UPDATE app_observations SET status='revoked' WHERE "+scoped+" AND status IN ('running','pending')").run(...this.scope)
    })
  }
  next(now=Date.now()) {
    const row = this.db.prepare("SELECT * FROM app_observations WHERE "+scoped+
      " AND status IN ('running','pending') AND COALESCE(json_extract(progress,'$.retryAfter'),0)<=? ORDER BY observed_at,rowid LIMIT 1")
      .get(...this.scope,now) as Row|undefined
    return row && decode(row)
  }
  update(item:Observation, status:string) {
    const changed = this.db.prepare('UPDATE app_observations SET status=?,progress=? WHERE '+scoped+' AND event_id=? AND status=?')
      .run(status,JSON.stringify(item.progress),...this.scope,item.id,item.status)
    if (!changed.changes) throw new Error('Stale observation')
    item.status = status
  }
  find(id:string) {
    const row = this.db.prepare('SELECT * FROM app_observations WHERE '+scoped+' AND event_id=?').get(...this.scope,id) as Row|undefined
    if (!row) throw new Error('Unknown observation')
    return decode(row)
  }
  recent(limit:number) {
    return (this.db.prepare('SELECT * FROM app_observations WHERE '+scoped+' ORDER BY observed_at DESC,rowid DESC LIMIT ?')
      .all(...this.scope,limit) as Row[]).map(decode)
  }
  activity() {
    const latest = new Map(this.recent(25).map(row=>[row.id,row]))
    // An older unresolved decision must remain accessible even if a noisy source
    // has pushed it off the first page. Settling it makes room for the next task.
    const pending = this.db.prepare(`SELECT * FROM app_observations WHERE ${scoped}
      AND status='completed' AND json_type(progress,'$.decision')='object'
      ORDER BY observed_at,rowid LIMIT 25`).all(...this.scope) as Row[]
    for (const row of pending) if (!latest.has(row.event_id)) latest.set(row.event_id,decode(row))
    // Let the owner inspect and withdraw cited evidence even when its
    // original task has fallen off the activity page. One hop only.
    const cited=new Set([...latest.values()].flatMap(item=>item.progress.recall?.sources ?? []))
    for (const id of cited) if (!latest.has(id)) latest.set(id,this.find(id))
    return [...latest.values()]
  }
  // Use the existing receipt as the only source of truth. Select the latest
  // settled revision BEFORE filtering for a reusable lesson: deleting a newer
  // lesson or rejecting a correction must never revive an obsolete revision.
  *lessons(asOf:number):Generator<Example> {
    const rows=this.db.prepare(`SELECT a.event_id,json_extract(a.progress,'$.lesson') lesson,
      json_extract(a.progress,'$.feedback.version') version
      FROM app_observations a WHERE ${scoped} AND a.status='verified' AND a.observed_at<?
      AND json_extract(a.progress,'$.feedback.passed')=1
      AND json_extract(a.progress,'$.lesson.verifiedAt')<=?
      AND a.event_id NOT IN (SELECT j.value FROM app_observations,
        json_each(progress,'$.recall.sources') j WHERE ${scoped} AND status='rejected'
        AND json_extract(progress,'$.replayed')=1)
      AND NOT EXISTS (SELECT 1 FROM app_observations b
        WHERE (b.owner,b.source,b.installation,b.grant_version,b.subject)=
              (a.owner,a.source,a.installation,a.grant_version,a.subject)
        AND b.status IN ('verified','rejected') AND (b.observed_at,b.rowid)>(a.observed_at,a.rowid))
      ORDER BY a.observed_at DESC,a.rowid DESC`).iterate(...this.scope,asOf,asOf,...this.scope)
    for (const row of rows) yield {eventId:String(row.event_id),version:String(row.version),lesson:JSON.parse(String(row.lesson))}
  }
  forget(eventId:string) {
    const item=this.find(eventId)
    if (item.status!=='verified' || !item.progress.lesson) throw Error('No reusable lesson')
    delete item.progress.lesson
    item.progress.forgotten=true
    this.update(item,item.status)
    return {eventId,forgotten:true}
  }
  history(signal:SignalV1, limit:number) {
    return (this.db.prepare(`SELECT * FROM app_observations WHERE ${scoped} AND subject=? AND observed_at<?
      AND status IN ('baseline','completed','verified','rejected') ORDER BY observed_at DESC,rowid DESC LIMIT ?`)
      .all(...this.scope,signal.subject,Date.parse(signal.observedAt),limit) as Row[]).map(row=>{
        const {signal,progress} = decode(row)
        return {observedAt:signal.observedAt,title:signal.title,fields:signal.fields,
          ...(progress.feedback?.passed ? {verified:progress.results} : {})}
      })
  }
  runsSince(at:number) {
    return Number(this.db.prepare(`SELECT count(*) n FROM app_observations a,json_each(a.progress,'$.started') j
      WHERE ${scoped} AND j.value>?`).get(...this.scope,at)?.n)
  }
  preset(pack:string, specId:string) {
    const alias = specId+'.'+hashOwner(this.scope[0]!)
    const row = this.db.prepare('SELECT id,revision FROM pack_preset_owners WHERE owner=? AND pack=? AND id IN (?,?)')
      .get(this.scope[0]!,pack,specId,alias)
    if (!row || this.store.harness.specRevisions.latest(this.scope[0]!,String(row.id))?.revision !== row.revision) return
    return this.store.harness.getAgentSpec(String(row.id))
  }
  receipt(id:string, spec:string) {
    return this.db.prepare(`SELECT d.lifecycle_state state,d.run_id runId,d.session_id sessionId,b.body
      FROM delegation_records d LEFT JOIN board_messages b ON b.run_id=d.run_id AND b.from_session_id=d.session_id AND b.topic='result'
      WHERE d.owner=? AND d.logical_event_key=? AND d.agent_spec_id=?`).get(this.scope[0]!,id,spec) as
      {state:string;runId:string;sessionId:string;body:string|null}|undefined
  }
}

const hashOwner = (owner:string) => createHash('sha256').update(owner).digest('hex').slice(0,16)
