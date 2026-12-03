import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Capabilities } from '../capabilities.ts'
import { categorySchema, formatRef, parseRef, participantRefSchema, streamSchema, type CardSignal } from '../domain.ts'
import type { Clock, UserSessionConnector } from '../ports.ts'
import type { Store } from '../storage/store.ts'
import type { OnArchivedChange } from '../sources.ts'
import type { SourceSnapshot, Watch } from './decide.ts'
import { recognizeCard, projectObservation } from './card-input.ts'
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
export type CardWatchBinding = z.infer<typeof schema>
const digest = (parts: unknown) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

export class CardSource {
  private bindings = new Map<string, CardWatchBinding>()
  private owner: string
  private connectors: Record<string, UserSessionConnector>
  private caps: Capabilities
  private store: Store
  private clock: Clock

  constructor(inputs: readonly CardWatchBinding[], owner: string, connectors: Record<string, UserSessionConnector>,
    caps: Capabilities, store: Store, clock: Clock) {
    this.owner = owner
    this.connectors = connectors
    this.caps = caps
    this.store = store
    this.clock = clock
    const goals = new Set<string>()
    for (const input of inputs) {
      const binding = schema.parse(input)
      const endpoint = new URL(binding.origin)
      const members = [binding.sessionOwner,binding.stream,binding.author].map(parseRef)
      if (!Object.hasOwn(connectors,binding.connector) || endpoint.protocol !== 'https:' || endpoint.origin !== binding.origin ||
          !/^\/(?:[A-Za-z0-9_~-]+\/?)*$/u.test(binding.pathname) || !/^[A-Za-z0-9_-]+$/u.test(binding.parameter) ||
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
  }
  // Runs within the archive + checkpoint transaction. No network call belongs in this hook.
  ingest: OnArchivedChange = (source, sessionOwner, row, at) => {
    if (Date.parse(row.occurredAt) > at) return
    for (const [version, binding] of this.bindings) {
      if (source !== binding.connector || sessionOwner !== binding.sessionOwner) continue
      const id = recognizeCard(row,binding)
      if (id === null) continue
      const entity = formatRef({platform:binding.platform,tenant:binding.tenant,kind:'entity',nativeId:binding.nativeIdPrefix + id})
      const signal: CardSignal = {id:'signal/'+digest([row.id,'notification',entity]),events:[row.id],entityKey:entity,
        kind:'notification',category:binding.category,via:{recognizer:'card-url-v1'},occurredAt:row.occurredAt}
      this.store.recordCardSignal(signal,new Date(at).toISOString())
      const watchId = 'card/' + digest([this.owner,binding.project,binding.subject,entity])
      const existing = this.store.personal.watch(watchId)
      if (existing) {
        if (existing.cardBinding === version) this.store.personal.signal(watchId,row.id,at)
      } else {
        this.store.personal.create({id:watchId,owner:this.owner,project:binding.project,subject:binding.subject,entity,
          predicate:binding.predicate,requires:binding.requires,goalRef:row.id,cardBinding:version},at)
      }
    }
  }

  private binding(watch: Watch) {
    const binding = watch.cardBinding && this.bindings.get(watch.cardBinding)
    if (!binding || watch.owner !== this.owner || watch.project !== binding.project || watch.subject !== binding.subject) return null
    const ref = parseRef(watch.entity)
    return ref.kind === 'entity' && ref.platform === binding.platform && ref.tenant === binding.tenant &&
      ref.nativeId.startsWith(binding.nativeIdPrefix) ? binding : null
  }
  private async authorized(watch: Watch, history = false) {
    const binding = this.binding(watch)
    if (!binding) return false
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
    return projectObservation(record,watch,binding,this.clock.now().getTime())
  }
  async contextGrant(watch: Watch, stream: string) {
    const binding = this.binding(watch)
    if (!binding || binding.stream !== stream || !await this.authorized(watch,true)) return null
    return {connector:binding.connector,sessionOwner:binding.sessionOwner}
  }
  async canDeliver(watch: Watch, evidence: SourceSnapshot) {
    const id = privateReadId(evidence.ref)
    const binding = this.binding(watch)
    return !!binding && id !== null && await this.authorized(watch) && this.caps.enabled(binding.capability) &&
      (!this.store.hasEvidence(id) || !!await this.inspect(watch,evidence)) &&
      this.store.isCurrentRead(watch,binding.capability,watch.entity,id)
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
