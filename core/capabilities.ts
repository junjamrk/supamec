import type { ApiEvent } from './api/schemas.ts'
import { formatRef, freshnessSchema, observationErrorSchema, observationSchema, parseRef } from './domain.ts'
import type { Freshness, Obligation, Observation, ObservationError } from './domain.ts'
import { entityLookupRouteSchema } from './ports.ts'
import type { Capability, Clock, DiscoveryQuery, EntityLookupRoute, ProjectedObligation } from './ports.ts'
import type { ReadScope, Recorded, Store } from './storage/store.ts'
import { contractDigest, evidenceContract, grantDigest, projectFields, type EvidenceContract, type EvidenceReceipt, type EvidenceSubject } from './capability-evidence.ts'

/**
 * Clones a capability descriptor while preserving property descriptors (including
 * getter-backed `lookupRoutes` such as `ScmAdapter.descriptor.lookupRoutes`).
 */
export function cloneCapabilityDescriptor<T extends Capability['descriptor']>(
  descriptor: T,
  overrides: Partial<T> = {},
): T {
  const clone = Object.defineProperties({}, Object.getOwnPropertyDescriptors(descriptor)) as T
  for (const key of Reflect.ownKeys(overrides)) {
    const desc = Object.getOwnPropertyDescriptor(overrides, key)
    if (desc && desc.value !== undefined) {
      Object.defineProperty(clone, key, desc)
    }
  }
  return clone
}

export function freshnessOf(entity: { last_confirmed_at: string, freshness: Freshness }, now: Date) {
  const age = (now.getTime() - Date.parse(entity.last_confirmed_at)) / 1000
  if (age < entity.freshness.maxAgeSec) return 'FRESH'
  if (age < entity.freshness.maxAgeSec + entity.freshness.swrSec) return 'SWR'
  return 'EXPIRED'
}
function failure(error: unknown): ObservationError {
  const typed = observationErrorSchema.safeParse(error)
  return typed.success ? typed.data : { kind: 'unavailable', message: error instanceof Error ? error.message : String(error) }
}

export class EntityLookupFailed extends Error {
  readonly reason: ObservationError
  constructor(reason: ObservationError) { super(reason.kind); this.reason = reason }
}

type EntityTarget = Pick<Observation, 'entityKey' | 'entityType' | 'freshness'>
type RegisteredRoute = EntityLookupRoute & { capability: Capability }

export class Capabilities {
  private adapters: Map<string, Capability>
  private clock: Clock
  private store: Store
  private publish: (event: ApiEvent) => void
  private routes: RegisteredRoute[] = []
  private routedAdapters = new Set<Capability>()
  private running = new Set<Promise<unknown>>()
  private refreshes = new Map<string, Promise<Recorded>>()
  private timers = new Set<() => void>()
  private stopped = false
  private privateNames: Set<string>
  private schedulableNames: Set<string>
  private contracts = new Map<string, Map<string, EvidenceContract>>()
  private projectionSelfId?: string
  private onProjectedObligation?: (event: {
    capability: string
    observation: Observation
    projection: ProjectedObligation
  }) => void

  constructor(
    shared: Capability[],
    clock: Clock,
    store: Store,
    publish: (event: ApiEvent) => void,
    personal: Capability[] = [],
    projectionOptions?: {
      selfId?: string
      onProjectedObligation?: (event: {
        capability: string
        observation: Observation
        projection: ProjectedObligation
      }) => void
    },
  ) {
    const personalSet = new Set(personal)
    const adapters = [...shared,...personal]
    this.privateNames = new Set(
      adapters
        .filter(cap => {
          const scope = cap.descriptor.aclScope ?? (personalSet.has(cap) ? 'owner' : 'shared')
          return scope === 'owner'
        })
        .map(cap => cap.descriptor.name),
    )
    this.schedulableNames = new Set(
      adapters
        .filter(cap => {
          if (cap.descriptor.schedulable !== undefined) return cap.descriptor.schedulable
          if (cap.descriptor.aclScope === 'owner') return true
          return !personalSet.has(cap)
        })
        .map(cap => cap.descriptor.name),
    )
    if (new Set(adapters.map(cap => cap.descriptor.name)).size !== adapters.length) throw new Error('Duplicate capability name')
    this.adapters = new Map(adapters.filter(cap => cap.descriptor.enabled !== false).map(cap => [cap.descriptor.name, cap]))
    for (const capability of this.adapters.values()) {
      const { descriptor } = capability
      const contracts = new Map<string,EvidenceContract>()
      for (const contract of evidenceContract.array().parse(descriptor.evidence ?? [])) {
        if (!this.privateNames.has(descriptor.name) || !capability.authorizeEvidence ||
            !descriptor.entityTypes.includes(contract.entityType) || contracts.has(contract.entityType))
          throw new TypeError('Private evidence requires an authorized, unique personal capability type')
        contracts.set(contract.entityType,contract)
      }
      this.contracts.set(descriptor.name,contracts)
      if (descriptor.lookupRoutes !== undefined) {
        this.routedAdapters.add(capability)
        for (const route of entityLookupRouteSchema.array().parse(descriptor.lookupRoutes)) {
          if (!descriptor.entityTypes.includes(route.entityType)) throw new TypeError('Lookup route has undeclared entity type')
          const conflict = this.routes.some(r => r.platform === route.platform && r.tenant === route.tenant &&
            (r.nativeIdPrefix.startsWith(route.nativeIdPrefix) || route.nativeIdPrefix.startsWith(r.nativeIdPrefix)))
          if (conflict) throw new TypeError('Overlapping entity lookup routes')
          this.routes.push({ ...route, capability })
        }
      }
      const names = new Set<string>()
      for (const q of descriptor.queries) {
        if (!q.name || names.has(q.name) || !Number.isFinite(q.intervalSec) || q.intervalSec <= 0)
          throw new RangeError('Invalid discovery query')
        if(q.slowScanMs!==undefined && (!Number.isSafeInteger(q.slowScanMs) || q.slowScanMs<=0))throw new RangeError('Invalid discovery time budget')
        freshnessSchema.parse(q.freshness)
        names.add(q.name)
      }
    }
    this.clock = clock
    this.store = store
    this.publish = publish
    this.projectionSelfId = projectionOptions?.selfId
    this.onProjectedObligation = projectionOptions?.onProjectedObligation
  }

  setProjectionHandler(
    selfId: string | undefined,
    handler?: (event: {
      capability: string
      observation: Observation
      projection: ProjectedObligation
    }) => void,
  ): void {
    this.projectionSelfId = selfId
    this.onProjectedObligation = handler
  }

  private emitProjectionIfSupported(cap: Capability, observation: Observation, selfId?: string): void {
    if (!cap.projectObligation || observation.status !== 'ok') return
    const targetSelf = selfId ?? this.projectionSelfId
    if (!targetSelf) return
    const projection = cap.projectObligation(observation, targetSelf, null)
    if (!projection) return
    this.onProjectedObligation?.({
      capability: cap.descriptor.name,
      observation,
      projection,
    })
  }
  private async run(cap: Capability, query: string, load: () => Promise<Observation[]>,
    fallback: EntityTarget, args: string[], scope?: ReadScope) {
    const name = cap.descriptor.name
    const contract = scope && this.contracts.get(name)?.get(fallback.entityType)
    const subject = scope && {owner:scope.owner,project:scope.project,entityKey:fallback.entityKey,entityType:fallback.entityType}
    const ticket=scope && cap.responsibility ? this.store.responsibilities.ticket(scope,name,fallback.entityKey) : undefined
    let receipt: EvidenceReceipt | undefined
    let records: Observation[]
    try {
      let grant:string|null=null
      if (contract && subject && cap.getAuthorized) {
        const verified=await cap.getAuthorized(subject)
        const item=observationSchema.parse(verified.observation)
        if (item.entityKey!==subject.entityKey || item.entityType!==subject.entityType) throw Error('Business evidence target mismatch')
        const freshness={...item.freshness,maxAgeSec:Math.min(item.freshness.maxAgeSec,fallback.freshness.maxAgeSec)}
        records=[{...item,freshness}]
        grant=grantDigest(verified.grant)
      } else {
        const before=contract && subject && await this.businessGrant(cap,subject)
        if (contract && !before) throw Error('Business evidence unavailable')
        records = observationSchema.array().parse(await load())
        if (contract && subject && before && before===await this.businessGrant(cap,subject)) grant=before
      }
      if (records.some(row => row.source.capability !== name || !cap.descriptor.entityTypes.includes(row.entityType)))
        throw new Error('Observation does not match capability descriptor')
      if (contract && subject) {
        const item=records[0]
        const fields = records.length === 1 && item?.status === 'ok' && item.evidenceVersion===contract.version &&
          projectFields(contract,item.fields)
        if (!fields || !grant || !this.enabled(name)) throw Error('Business evidence unavailable')
        receipt={contract:contractDigest(name,contract),grant,fields}
      }
    } catch (e) {
      records = [{ ...fallback, observedAt: this.clock.now().toISOString(), fields: {}, source: { capability: name, command: query, args },
        status: 'error', error: failure(e) }]
    }
    const at = this.clock.now().toISOString()
    if (scope) return this.store.transaction(() => records.map(record => {
      const saved=this.store.recordPrivateRead(scope,record,at,receipt)
      const fact=receipt && cap.responsibility?.(record)
      if (fact && receipt && ticket!==undefined) this.store.responsibilities.record(scope,saved,receipt,fact,ticket)
      this.emitProjectionIfSupported(cap, record, scope.owner)
      return saved
    }))
    const failed = records.find(obs => obs.status === 'error')
    const events = this.store.transaction(() => {
      const added = records.map(obs => this.store.record(obs, at))
      this.store.runResult(name, { at, query, count: added.length, status: failed ? 'error' : 'ok', error: failed?.error }, at)
      return added
    })
    for (const data of events) {
      if (!this.privateNames.has(name)) {
        this.publish({ type: 'observation.recorded', data })
        this.emitProjectionIfSupported(cap, data)
      }
    }
    return events
  }
  private async schedule(cap: Capability, query: DiscoveryQuery) {
    if (this.stopped || cap.descriptor.enabled === false || !this.schedulableNames.has(cap.descriptor.name)) return
    const task = this.run(cap, query.name, () => cap.discover(query.name), {
      entityKey: formatRef({ platform: 'core', tenant: cap.descriptor.name, kind: 'entity', nativeId: `discovery/${query.name}` }),
      entityType: 'discovery', freshness: query.freshness,
    }, [])
    this.running.add(task)
    try { await task } finally { this.running.delete(task) }
    if (this.stopped) return
    const cancel = this.clock.schedule(query.intervalSec * 1000, () => {
      this.timers.delete(cancel)
      return this.schedule(cap, query)
    })
    this.timers.add(cancel)
  }
  async start() {
    await Promise.all([...this.adapters.values()].flatMap(cap => cap.descriptor.queries.map(query => this.schedule(cap, query))))
  }
  status() { return [...this.adapters.keys()].filter(name => !this.privateNames.has(name)).map(name => this.store.capabilityStatus(name)) }
  sharedObservations(key: string) {
    return this.store.observations(key).filter(obs => !this.privateNames.has(obs.source.capability))
  }
  private route(key: string): RegisteredRoute | undefined {
    try {
      const ref = parseRef(key)
      if (ref.kind !== 'entity' || formatRef(ref) !== key) return
      const staticMatch = this.routes.find(
        r => r.platform === ref.platform && r.tenant === ref.tenant && ref.nativeId.startsWith(r.nativeIdPrefix),
      )
      if (staticMatch) return staticMatch
      for (const cap of this.routedAdapters) {
        const dynamicRoutes = cap.descriptor.lookupRoutes
        if (!dynamicRoutes) continue
        const match = dynamicRoutes.find(
          r => r.platform === ref.platform && r.tenant === ref.tenant && ref.nativeId.startsWith(r.nativeIdPrefix),
        )
        if (match) return { ...match, capability: cap }
      }
      return undefined
    } catch { return }
  }
  private async loadOne(cap: Capability, target: EntityTarget, route?: RegisteredRoute, scope?: ReadScope): Promise<Recorded> {
    const key = target.entityKey
    const [record] = await this.run(cap, 'get', async () => {
      const item = await cap.get(key)
      if (item.entityKey !== key || item.entityType !== target.entityType) throw new Error('Observation does not match requested entity')
      return [route ? { ...item, freshness: route.freshness } : item]
    }, target, [key], scope)
    return record!
  }
  // A Watch receives the evidence from its own read, including its immutable archive ID.
  async checked(key: string, capability: string, type: string, scope: ReadScope) {
    const route = this.route(key)
    if (this.stopped || !route || route.entityType !== type || route.capability.descriptor.name !== capability ||
        route.capability.descriptor.enabled === false) return null
    const task = this.loadOne(route.capability, {entityKey:key,entityType:type,freshness:route.freshness}, route,scope)
    this.running.add(task)
    try {
      const record = await task
      if (record.status !== 'ok' || !this.enabled(capability)) return null
      return record
    } finally { this.running.delete(task) }
  }
  enabled(capability: string) {
    const cap = this.adapters.get(capability)
    return !this.stopped && cap !== undefined && cap.descriptor.enabled !== false
  }
  discoveryQuery(name:string,query:string) {
    return this.adapters.get(name)?.descriptor.queries.find(q=>q.name===query)
  }
  async discoverPrivate(name:string,query:string,type:string,scope:ReadScope & {nativeIdPrefix?:string}) {
    const cap=this.adapters.get(name)
    if (!this.enabled(name) || !this.privateNames.has(name) || (!cap || !cap.discoverAuthorized && !cap.discoverKeys) || !cap.descriptor.queries.some(q=>q.name===query) ||
        !this.contracts.get(name)?.has(type)) throw Error('Private discovery unavailable')
    const page=cap.discoverAuthorized ? await cap.discoverAuthorized(query,scope) : undefined
    const grant=page ? grantDigest(page.grant) : undefined
    if(grant===null)throw Error('Private discovery returned an invalid grant')
    const keys=page ? page.keys : await cap.discoverKeys!(query,scope)
    if (!Array.isArray(keys) || keys.length>10000 || !this.enabled(name) || keys.some(key=>{
      const route=typeof key==='string' && this.route(key)
      return !route || route.capability!==cap || route.entityType!==type
    })) throw Error('Private discovery returned an incompatible result')
    return {keys:[...new Set(keys)],grant}
  }
  legacyConclusionEn(name:string,value:string) { return this.adapters.get(name)?.legacyConclusionEn?.(value) }
  evidenceMetadata(name:string,type:string,digest:string) {
    const contract=this.contracts.get(name)?.get(type)
    return this.enabled(name) && contract && contractDigest(name,contract)===digest ? {title:contract.title,version:contract.version} : null
  }
  tracksResponsibilities(name:string) { return !!this.adapters.get(name)?.responsibility }
  responsibility(name:string,item:Observation) { return this.adapters.get(name)?.responsibility?.(item) }
  title(name:string,type:string) { return this.contracts.get(name)?.get(type)?.title }
  recordLabel(name:string,type:string,readId:number) {
    const contract=this.contracts.get(name)?.get(type)
    if (!contract?.identifierField) return undefined
    const value=this.store.evidence(readId)?.fields.find(f=>f.key===contract.identifierField)?.value
    return typeof value==='string' ? contract.title.zh+' '+value : undefined
  }
  private async businessGrant(cap: Capability, subject: EvidenceSubject) {
    if (!this.enabled(cap.descriptor.name) || !cap.authorizeEvidence) return null
    try { return grantDigest(await cap.authorizeEvidence(subject)) } catch { return null }
  }
  async evidenceTitle(name: string, subject: EvidenceSubject, receipt: Pick<EvidenceReceipt,'contract'|'grant'>) {
    const cap=this.adapters.get(name), contract=this.contracts.get(name)?.get(subject.entityType)
    if (!cap || !contract || contractDigest(name,contract)!==receipt.contract ||
        await this.businessGrant(cap,subject)!==receipt.grant || !this.enabled(name)) return null
    return {title:contract.title,version:contract.version}
  }
  /** `replaced` 表示来源正常作答，但本人已经换过授权，这份旧凭据以后也不会再核实得上。 */
  async confirmEvidence(name:string,subject:EvidenceSubject,receipt:Pick<EvidenceReceipt,'contract'|'grant'>,matches:(item:Observation)=>boolean,
    replaced?:()=>void) {
    const cap=this.adapters.get(name), contract=this.contracts.get(name)?.get(subject.entityType)
    if (!this.enabled(name) || !cap || !contract || contractDigest(name,contract)!==receipt.contract) return false
    if (!cap.getAuthorized) return (await this.evidenceTitle(name,subject,receipt))!==null
    const {observation,grant}=await cap.getAuthorized(subject)
    const item=observationSchema.parse(observation)
    const live=grantDigest(grant)
    if (live && live!==receipt.grant && item.status==='ok' && item.entityKey===subject.entityKey) replaced?.()
    return item.status==='ok' && this.enabled(name) && live===receipt.grant && item.evidenceVersion===contract.version &&
      item.source.capability===name && item.entityType===subject.entityType && item.entityKey===subject.entityKey &&
      projectFields(contract,item.fields)!==null && matches(item)
  }
  private refresh(cap: Capability, target: EntityTarget, route?: RegisteredRoute) {
    const key = target.entityKey
    let task = this.refreshes.get(key)
    if (!task) {
      task = this.loadOne(cap, target, route).finally(() => this.refreshes.delete(key))
      this.refreshes.set(key, task)
    }
    return task
  }
  async entity(key: string, options?: { authorized?: boolean }) {
    let projection = this.store.entity(key)
    const route = this.route(key)
    const isOwnerOnly = Boolean(
      (route && this.privateNames.has(route.capability.descriptor.name)) ||
      (projection && this.privateNames.has(projection.observation.source.capability)),
    )
    if (isOwnerOnly && !options?.authorized) return undefined
    if (!projection) {
      if (!route || route.capability.descriptor.enabled === false || this.stopped) return undefined
      const record = await this.refresh(route.capability, { entityKey: key, entityType: route.entityType, freshness: route.freshness }, route)
      if (record.status === 'error') throw new EntityLookupFailed(record.error)
      projection = this.store.entity(key)
      if (!projection) return undefined
    } else {
      const cap = this.adapters.get(projection.observation.source.capability)
      const original = freshnessOf({ last_confirmed_at: projection.last_confirmed_at, freshness: projection.observation.freshness }, this.clock.now())
      // Legacy adapters can still refresh projections they discovered. For routed
      // adapters a cached key cannot grant access to another tenant after restart.
      const inScope = cap && ((!this.routedAdapters.has(cap) && !route) ||
        (route?.capability === cap && route.entityType === projection.observation.entityType))
      if (inScope && cap.descriptor.enabled !== false && original !== 'FRESH' && !this.stopped) {
        const obs = projection.observation
        const task = this.refresh(cap, { entityKey: key, entityType: obs.entityType, freshness: route?.freshness ?? obs.freshness }, route)
        if (original === 'EXPIRED') { await task; projection = this.store.entity(key)! }
      }
    }
    const { observation, last_confirmed_at, last_changed_at, error } = projection
    const age = (this.clock.now().getTime() - Date.parse(last_confirmed_at)) / 1000
    const freshness = freshnessOf({ last_confirmed_at, freshness: observation.freshness }, this.clock.now())
    return { entityKey: key, entityType: observation.entityType, fields: observation.fields, last_confirmed_at, last_changed_at,
      freshness, error, usable: freshness !== 'EXPIRED' || (!!error && age < observation.freshness.maxAgeSec + observation.freshness.sieSec) }
  }
  async stop() {
    this.stopped = true
    for (const cancel of this.timers) cancel()
    await Promise.allSettled([...this.running, ...this.refreshes.values()])
  }
}
