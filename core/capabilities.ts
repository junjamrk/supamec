import type { ApiEvent } from './api-schemas.ts'
import { formatRef, freshnessSchema, observationErrorSchema, observationSchema } from './domain.ts'
import type { Freshness, Observation, ObservationError } from './domain.ts'
import type { Capability, Clock, DiscoveryQuery } from './ports.ts'
import type { Store } from './storage/store.ts'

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

export class Capabilities {
  private adapters: Map<string, Capability>
  private clock: Clock
  private store: Store
  private publish: (event: ApiEvent) => void
  private running = new Set<Promise<void>>()
  private refreshes = new Map<string, Promise<void>>()
  private timers = new Set<() => void>()
  private stopped = false

  constructor(adapters: Capability[], clock: Clock, store: Store, publish: (event: ApiEvent) => void) {
    this.adapters = new Map(adapters.map(cap => [cap.descriptor.name, cap]))
    if (this.adapters.size !== adapters.length) throw new Error('Duplicate capability name')
    for (const { descriptor } of adapters) {
      const names = new Set<string>()
      for (const q of descriptor.queries) {
        if (!q.name || names.has(q.name) || !Number.isFinite(q.intervalSec) || q.intervalSec <= 0)
          throw new RangeError('Invalid discovery query')
        freshnessSchema.parse(q.freshness)
        names.add(q.name)
      }
    }
    this.clock = clock
    this.store = store
    this.publish = publish
  }
  private async run(cap: Capability, query: string, load: () => Promise<Observation[]>,
    fallback: Pick<Observation, 'entityKey' | 'entityType' | 'freshness'>, args: string[]) {
    const name = cap.descriptor.name
    let records: Observation[]
    try {
      records = observationSchema.array().parse(await load())
      if (records.some(row => row.source.capability !== name || !cap.descriptor.entityTypes.includes(row.entityType)))
        throw new Error('Observation does not match capability descriptor')
    } catch (e) {
      records = [{ ...fallback, observedAt: this.clock.now().toISOString(), fields: {}, source: { capability: name, command: query, args },
        status: 'error', error: failure(e) }]
    }
    const at = this.clock.now().toISOString()
    const events = this.store.transaction(() => {
      const added = records.map(obs => this.store.record(obs, at))
      const failed = records.find(obs => obs.status === 'error')
      this.store.runResult(name, { at, query, count: added.length, status: failed ? 'error' : 'ok', error: failed?.error }, at)
      return added
    })
    for (const data of events) this.publish({ type: 'observation.recorded', data })
  }
  private async schedule(cap: Capability, query: DiscoveryQuery) {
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
  status() { return [...this.adapters.keys()].map(name => this.store.capabilityStatus(name)) }
  private refresh(cap: Capability, old: Observation) {
    const key = old.entityKey
    let task = this.refreshes.get(key)
    if (!task) {
      task = this.run(cap, 'get', async () => {
        const item = await cap.get(key)
        if (item.entityKey !== key) throw new Error('Observation does not match requested entity')
        return [item]
      }, { entityKey: key, entityType: old.entityType, freshness: old.freshness }, [key])
        .finally(() => this.refreshes.delete(key))
      this.refreshes.set(key, task)
    }
    return task
  }
  async entity(key: string) {
    let projection = this.store.entity(key)
    if (!projection) return undefined
    const state = () => freshnessOf({ last_confirmed_at: projection!.last_confirmed_at,
      freshness: projection!.observation.freshness }, this.clock.now())
    const cap = this.adapters.get(projection.observation.source.capability)
    const original = state()
    if (cap && original !== 'FRESH' && !this.stopped) {
      const refresh = this.refresh(cap, projection.observation)
      if (original === 'EXPIRED') { await refresh; projection = this.store.entity(key)! }
    }
    const { observation, last_confirmed_at, last_changed_at, error } = projection
    const age = (this.clock.now().getTime() - Date.parse(last_confirmed_at)) / 1000
    const freshness = state()
    return { entityKey: key, entityType: observation.entityType, fields: observation.fields, last_confirmed_at, last_changed_at,
      freshness, error, usable: freshness !== 'EXPIRED' || (!!error && age < observation.freshness.maxAgeSec + observation.freshness.sieSec) }
  }
  async stop() {
    this.stopped = true
    for (const cancel of this.timers) cancel()
    await Promise.allSettled([...this.running, ...this.refreshes.values()])
  }
}
