import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { Capabilities } from '../capabilities.ts'
import { categorySchema, formatRef, parseRef, participantRefSchema, streamSchema, observationErrorSchema, type CardSignal, type ObservationError } from '../domain.ts'
import type { Clock, UserSessionConnector } from '../ports.ts'
import type { Store } from '../storage/store.ts'
import type { OnArchivedChange } from '../sources.ts'
import type { SourceSnapshot, Watch } from './decide.ts'
import { isArgusSummary,recognizeCard, projectObservation } from './card-input.ts'
import { ReplySource } from './reply-source.ts'
import { privateReadId } from '../capability-evidence.ts'

const name = z.string().trim().min(1)
const field = name.refine(s => !['__proto__','prototype','constructor'].includes(s))
const measure = z.union([z.string(),z.number().finite(),z.boolean()])
const schema = z.object({
  connector: name, sessionOwner: participantRefSchema, stream: streamSchema, author: participantRefSchema,
  project: name, subject: name, category: categorySchema, origin: name, pathname: name, parameter: name,
  capability: name, platform: name, tenant: name, nativeIdPrefix: name, entityType: name,
  projectField: field, closedField: field, measures: z.record(field,field),
  predicate: z.discriminatedUnion('kind', [
    z.object({kind:z.literal('elapsed'),anchor:field}).strict(), z.object({kind:z.literal('assignee')}).strict(),
  ]), requires: z.record(field,measure),
}).strict()
const argusSchema = schema.omit({pathname:true,parameter:true}).extend({
  template: z.literal('argus.autofix-mr-card'), category:z.literal('mr'),
}).strict()
const cardSchema = z.union([schema,argusSchema])
export type CardWatchBinding = z.infer<typeof cardSchema>
const discoverySchema=schema.omit({connector:true,sessionOwner:true,stream:true,author:true,origin:true,pathname:true,parameter:true,category:true})
  .extend({query:name}).strict()
export type DiscoveryWatchBinding=z.infer<typeof discoverySchema>
type Binding=CardWatchBinding|DiscoveryWatchBinding
const digest = (parts: unknown) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

export class CardSource {
  readonly replies:ReplySource
  private bindings = new Map<string, CardWatchBinding>()
  private discoveries = new Map<string,DiscoveryWatchBinding>()
  private summaryDiscovery=new Map<CardWatchBinding,string>()
  private wakeDiscovery=new Map<string,()=>void>()
  private issues=new Map<string,{source:string,kind:ObservationError['kind'],title?:{zh:string,en:string},scope?:string}>()
  discoveryIssues() {
    return [...new Map([...this.issues.values()].map(i=>[JSON.stringify([i.source,i.kind,i.scope]),i])).values()]
  }
  private owner: string
  private connectors: Record<string, UserSessionConnector>
  private caps: Capabilities
  private store: Store
  private clock: Clock

  constructor(inputs: readonly CardWatchBinding[], owner: string, connectors: Record<string, UserSessionConnector>,
    caps: Capabilities, store: Store, clock: Clock, discoveries:readonly DiscoveryWatchBinding[]=[]) {
    this.owner = owner
    this.connectors = connectors
    this.caps = caps
    this.store = store
    this.clock = clock
    this.replies=new ReplySource(store,owner,clock,this.bindings,connectors)
    const goals = new Set<string>()
    for (const input of inputs) {
      const binding = cardSchema.parse(input)
      const endpoint = new URL(binding.origin)
      const members = [binding.sessionOwner,binding.stream,binding.author].map(parseRef)
      if (!Object.hasOwn(connectors,binding.connector) || endpoint.protocol !== 'https:' || endpoint.origin !== binding.origin ||
          ('pathname' in binding && (!/^\/(?:[A-Za-z0-9_~-]+\/?)*$/u.test(binding.pathname) || !/^[A-Za-z0-9_-]+$/u.test(binding.parameter))) ||
          members.some(m => m.platform !== members[0]!.platform || m.tenant !== members[0]!.tenant) ||
          [binding.sessionOwner,binding.stream,binding.author].some((ref,i) => formatRef(members[i]!) !== ref)) {
        throw Error('Invalid card source scope or endpoint')
      }
      const needed = Object.keys(binding.requires)
      if (binding.predicate.kind === 'elapsed') needed.push(binding.predicate.anchor)
      if (needed.some(key => !Object.hasOwn(binding.measures,key))) throw Error('Missing card source measure')
      const goal = digest([binding.project,binding.subject,binding.platform,binding.tenant,binding.nativeIdPrefix])
      if (goals.has(goal)) throw Error('Ambiguous card watch binding')
      goals.add(goal)
      binding.measures = Object.fromEntries(Object.entries(binding.measures).sort(([a],[b]) => a < b ? -1 : 1))
      binding.requires = Object.fromEntries(Object.entries(binding.requires).sort(([a],[b]) => a < b ? -1 : 1))
      this.bindings.set(digest(binding), binding)
    }
    const registered=new Set<string>()
    for (const item of discoveries) {
      const binding=discoverySchema.parse(item)
      const needed=Object.keys(binding.requires)
      if (binding.predicate.kind==='elapsed') needed.push(binding.predicate.anchor)
      if (needed.some(k=>!Object.hasOwn(binding.measures,k))) throw Error('Missing discovery measure')
      const match=(b:Binding)=>digest([b.project,b.subject,b.platform,b.tenant,b.nativeIdPrefix])
      const rule=(b:Binding)=>digest([b.capability,b.entityType,b.projectField,b.closedField,b.predicate,
        Object.entries(b.requires).sort(),Object.entries(b.measures).sort()])
      if (registered.has(match(binding)) || [...this.bindings.values()].some(b=>match(b)===match(binding) && rule(b)!==rule(binding)))
        throw Error('Ambiguous discovery watch binding')
      registered.add(match(binding))
      const version=digest([match(binding),rule(binding),binding.query])
      this.discoveries.set(version,binding)
      for(const card of this.bindings.values()){
        if('template' in card && match(card)===match(binding))this.summaryDiscovery.set(card,version)
      }
    }
  }
  async discover(stopped:()=>boolean,onError:(error:unknown)=>void,versions:ReadonlySet<string>) {
    for (const version of versions) {
      const binding=this.discoveries.get(version)!
      if (stopped()) return
      const scope={owner:this.owner,project:binding.project}
      try {
        const {keys,grant}=await this.caps.discoverPrivate(binding.capability,binding.query,binding.entityType,{...scope,nativeIdPrefix:binding.nativeIdPrefix})
        if (stopped()) return
        if (keys.some(key=>!this.matchesEntity(key,binding))) throw Error('Out-of-scope discovered entity')
        const at=this.clock.now().getTime()
        this.store.transaction(()=>{
          if (this.caps.tracksResponsibilities(binding.capability)) {
            const rechecked=this.store.responsibilities.restore(version,scope,binding.capability,new Set(keys),grant)
            for(const entity of rechecked) {
              const watch='card/'+digest([this.owner,binding.project,binding.subject,entity])
              if(this.store.personal.watch(watch))this.store.personal.signal(watch,'discovery-grant/'+digest([version,entity,grant!]),at)
            }
          }
          for (const change of this.store.reconcileMembers(version,scope,keys)) {
            const {entity}=change
            if (!change.listed) this.store.responsibilities.schedule(version,scope,binding.capability,entity,change.revision)
            const id='card/'+digest([this.owner,binding.project,binding.subject,entity])
            const watch=this.store.personal.watch(id)
            const source='discovery/'+digest([version,entity,change.revision])
            if (!watch && change.listed) this.store.personal.create({...scope,id,entity,subject:binding.subject,
              predicate:binding.predicate,requires:binding.requires,discoveryBinding:version,goalRef:source},at)
            else if (watch?.discoveryBinding===version || (watch?.cardBinding && this.bindings.has(watch.cardBinding)))
              this.store.personal.signal(id,source,at)
          }
        })
        this.issues.delete(version)
      } catch (error) {
        if (stopped()) return
        const known=observationErrorSchema.safeParse(error)
        const kind=known.success ? known.data.kind : 'unavailable'
        this.issues.set(version,{source:binding.capability,title:this.caps.title(binding.capability,binding.entityType),kind,
          ...(known.success && known.data.kind==='auth_missing_scope' && {scope:known.data.scope})})
        onError(error)
      }
      // A disappearing search result can be a role transfer, a terminal MR, or an access failure.
      const retry=this.store.responsibilities.pending(version,scope)
      for (let i=0;i<retry.length && !stopped();i+=3) {
        await Promise.all(retry.slice(i,i+3).map(async ({entity,revision})=>{
          const read=await this.caps.checked(entity,binding.capability,binding.entityType,scope)
          if (!stopped()) this.store.responsibilities.finish(version,scope,entity,revision,!!read)
        }))
      }
    }
  }
  scheduleDiscovery(overrideMs:number|undefined,onError:(error:unknown)=>void) {
    let stopped=false
    const jobs=[...this.discoveries].map(([id,b])=>{
      const query=this.caps.discoveryQuery(b.capability,b.query)
      const ms=overrideMs ?? Math.ceil(1000*(query?.intervalSec ?? 900))
      if(!Number.isSafeInteger(ms) || ms<=0 || ms>2_147_483_647)throw Error('Invalid discovery interval')
      const versions=new Set([id])
      let cancel:(()=>void)|undefined,running:Promise<void>|undefined
      let cancelHint:(()=>void)|undefined,nextHintAt=0
      const poke=()=>{
        if(stopped || running || cancelHint)return
        cancelHint=this.clock.schedule(Math.max(250,nextHintAt-this.clock.now().getTime()),async()=>{
          cancelHint=undefined
          if(this.store.discoveryHint(this.owner,id)===undefined)return
          nextHintAt=this.clock.now().getTime()+30_000
          await refresh()
        })
      }
      const refresh=()=>{
        if(stopped)return Promise.resolve()
        if(!running){
          cancel?.();cancelHint?.();cancelHint=undefined
          const revision=this.store.discoveryHint(this.owner,id)
          const started=this.clock.now().getTime()
          running=this.discover(()=>stopped,onError,versions).finally(()=>{
            running=undefined
            if(stopped)return
            if(revision!==undefined && !this.issues.has(id))this.store.acknowledgeDiscovery(this.owner,id,revision)
            const outstanding=this.store.discoveryHint(this.owner,id)
            if(outstanding!==undefined && outstanding!==revision)poke()
            const elapsed=this.clock.now().getTime()-started
            const slow=query?.slowScanMs!==undefined && elapsed>query.slowScanMs
            cancel=this.clock.schedule(slow ? Math.min(2_147_483_647,2*ms) : ms,refresh)
          })
        }
        return running
      }
      this.wakeDiscovery.set(id,poke)
      return {refresh,async stop(){cancel?.();cancelHint?.();await running}}
    })
    return {async refresh(){for(const job of jobs)await job.refresh()},
      async stop(){stopped=true;await Promise.all(jobs.map(job=>job.stop()))}}
  }
  // Runs within the archive + checkpoint transaction. No network call belongs in this hook.
  ingest: OnArchivedChange = (source, sessionOwner, row, at) => {
    if (Date.parse(row.occurredAt) > at) return
    this.replies.ingest(source,sessionOwner,row,at)
    for (const [version, binding] of this.bindings) {
      if (source !== binding.connector || sessionOwner !== binding.sessionOwner) continue
      const id = recognizeCard(row,binding)
      if (id === null) {
        const discovery=this.summaryDiscovery.get(binding)
        if (discovery && isArgusSummary(row,binding)) {
          this.store.hintDiscovery(this.owner,discovery)
          this.wakeDiscovery.get(discovery)?.()
        }
        continue
      }
      const entity = formatRef({platform:binding.platform,tenant:binding.tenant,kind:'entity',nativeId:binding.nativeIdPrefix + id})
      const signal: CardSignal = {id:'signal/'+digest([row.id,'notification',entity]),events:[row.id],entityKey:entity,
        kind:'notification',category:binding.category,via:{recognizer:'template' in binding ? binding.template : 'card-url-v1'},occurredAt:row.occurredAt}
      this.store.recordCardSignal(signal,new Date(at).toISOString())
      const watchId = 'card/' + digest([this.owner,binding.project,binding.subject,entity])
      const existing = this.store.personal.watch(watchId)
      if (existing) {
        if (existing.cardBinding === version) this.store.personal.signal(watchId,row.id,at)
        else if ('template' in binding && existing.discoveryBinding && this.summaryDiscovery.get(binding)===existing.discoveryBinding) {
          // An independently enrolled business Watch may recheck. Its evidence stays in that account.
          this.store.personal.signal(watchId,signal.id,at)
        }
      } else {
        this.store.personal.create({id:watchId,owner:this.owner,project:binding.project,subject:binding.subject,entity,
          predicate:binding.predicate,requires:binding.requires,goalRef:row.id,cardBinding:version},at)
      }
    }
  }

  private matchesEntity(entity:string,binding:Binding) {
    const ref=parseRef(entity)
    return ref.kind==='entity' && ref.platform===binding.platform && ref.tenant===binding.tenant &&
      ref.nativeId.startsWith(binding.nativeIdPrefix)
  }
  private binding(watch: Watch) {
    const binding = watch.cardBinding ? this.bindings.get(watch.cardBinding) : watch.discoveryBinding && this.discoveries.get(watch.discoveryBinding)
    if (!binding || watch.owner !== this.owner || watch.project !== binding.project || watch.subject !== binding.subject) return null
    return this.matchesEntity(watch.entity,binding) ? binding : null
  }
  private async authorized(watch: Watch, history = false) {
    const binding = this.binding(watch)
    if (!binding) return false
    // Discovery Watches originate in the business account. Their object ACL is checked by the capability.
    if (!('connector' in binding)) return true
    const connector = this.connectors[binding.connector]!
    const {link} = await connector.status()
    if (link !== 'online' && link !== 'degraded') return false
    const member=await connector.me()
    if (member.owner !== binding.sessionOwner) return false
    const probe = await connector.probe(binding.stream)
    const current=await connector.me()
    return current.owner===member.owner && current.grantVersion===member.grantVersion &&
      (probe.history !== 'none' || (!history && probe.live !== 'none'))
  }
  async read(watch: Watch) {
    const binding = this.binding(watch)
    if (!binding || !this.caps.enabled(binding.capability) || !await this.authorized(watch)) return null
    const record = await this.caps.checked(watch.entity,binding.capability,binding.entityType,watch)
    if (!record || !await this.authorized(watch) || !this.store.isCurrentRead(watch,binding.capability,watch.entity,record.id)) return null
    const snapshot=projectObservation(record,watch,binding,this.clock.now().getTime())
    if(snapshot) {
      const scoped=this.store.personal.snoozes.binding(watch,snapshot.ref)
      if(scoped && this.store.personal.snoozes.decisionInput(watch,snapshot,this.clock.now().getTime()))
        await this.replies.check(watch.owner,String(scoped.id),watch.entity,this.clock.now().getTime(),false)
    }
    if(!this.store.isCurrentRead(watch,binding.capability,watch.entity,record.id))return null
    const label=snapshot && this.caps.recordLabel(binding.capability,binding.entityType,record.id)
    return snapshot && label ? {...snapshot,entityLabel:label} : snapshot
  }
  async canReadSource(watch:Watch) {
    try { return await this.authorized(watch,true) } catch { return false }
  }
  async contextGrant(watch: Watch, stream: string) {
    const binding = this.binding(watch)
    if (!binding || !('connector' in binding) || binding.stream !== stream || !await this.authorized(watch,true)) return null
    return {connector:binding.connector,sessionOwner:binding.sessionOwner}
  }
  async canDeliver(watch: Watch, evidence: SourceSnapshot) {
    const id = privateReadId(evidence.ref)
    const binding = this.binding(watch)
    if (!binding || id===null || !this.caps.enabled(binding.capability) || !await this.authorized(watch)) return false
    const receipt=this.store.evidence(id)
    if (receipt) {
      const valid=await this.caps.confirmEvidence(binding.capability,{owner:watch.owner,project:watch.project,entityKey:watch.entity,entityType:binding.entityType},
        receipt,item=>{
          const now=this.clock.now()
          const latest=projectObservation({...item,id,recorded_at:now.toISOString()},watch,binding,now.getTime())
          return !!latest && latest.observedAt>=evidence.observedAt && latest.closed===evidence.closed && isDeepStrictEqual(latest.measures,evidence.measures)
        })
      if (!valid || !await this.authorized(watch,true)) return false
    } else if (watch.discoveryBinding) return false
    const scoped=this.store.personal.snoozes.binding(watch,evidence.ref)
    if(scoped && this.store.personal.snoozes.decisionInput(watch,evidence,this.clock.now().getTime()) &&
        !await this.replies.check(watch.owner,String(scoped.id),watch.entity,this.clock.now().getTime(),true))return false
    return this.store.isCurrentRead(watch,binding.capability,watch.entity,id)
  }
  async inspect(watch: Watch, snapshot: SourceSnapshot) {
    const id=privateReadId(snapshot.ref)
    const row=id!==null && this.store.evidence(id), binding=this.binding(watch)
    if (!row || !binding || row.capability!==binding.capability || row.entityKey!==watch.entity ||
        snapshot.owner!==watch.owner || snapshot.project!==watch.project || snapshot.entity!==watch.entity ||
        row.owner!==watch.owner || row.project!==watch.project || row.observedAt!==snapshot.observedAt ||
        row.checkedAt!==snapshot.checkedAt) return null
    try {
      if (!await this.authorized(watch,true)) return null
      const contract=await this.caps.evidenceTitle(row.capability,{owner:watch.owner,project:watch.project,entityKey:watch.entity,
        entityType:binding.entityType},row)
      return contract && {...contract,ref:snapshot.ref,capability:row.capability,entity:row.entityKey,
        observedAt:row.observedAt,checkedAt:row.checkedAt,freshUntil:snapshot.freshUntil,fields:row.fields}
    } catch { return null }
  }
}
