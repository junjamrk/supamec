import type { Clock } from '../clock.ts'
import type { Observation, ObservationStore } from '../storage/observations.ts'
import type { ObservationSourceV1, SignalV1 } from './observation-source.ts'
import type { UnifiedInbox } from './unified-inbox.ts'

// No re-emission of a source event. Resume the same grant-bound delivery on a later scan.
export class ObservationDeferred extends Error {}

export class ObservationRunner {
  private readonly clock: Clock
  private readonly source: ObservationSourceV1
  readonly log: ObservationStore
  private readonly execute: (item:Observation)=>Promise<void>
  private readonly onError: (error:unknown)=>void
  private readonly inbox?: { readonly store: UnifiedInbox; readonly owner: string; readonly sourceId: string; readonly trusted: boolean; readonly localOnly: boolean }
  private cancel?:()=>void
  private scanning?:Promise<void>
  private processing?:Promise<void>
  private cancelWake?:()=>void
  private ended?: 'closed' | 'revoked'
  private problem?: string

  constructor(clock:Clock, source:ObservationSourceV1, log:ObservationStore,
      execute:(item:Observation)=>Promise<void>, onError:(error:unknown)=>void,
      inbox?: { readonly store: UnifiedInbox; readonly owner: string; readonly sourceId: string; readonly trusted?: boolean; readonly localOnly?: boolean }) {
    this.clock=clock
    this.source=source
    this.log=log
    this.execute=execute
    this.onError=onError
    if (inbox) {
      this.inbox = {
        store: inbox.store,
        owner: inbox.owner,
        sourceId: inbox.sourceId,
        trusted: inbox.trusted ?? false,
        localOnly: inbox.localOnly ?? (source.archive === 'private'),
      }
    }
  }
  get active() { return !this.ended }
  health() {
    return {lastScan:this.log.checkpoint(),error:this.problem,processing:!!this.processing,
      runsLastHour:this.log.runsSince(this.clock.now().getTime()-3_600_000)}
  }
  async start() {
    if (this.ended || this.scanning || this.cancel) throw new Error('Observation runner already started')
    const poll = async()=>{
      if (this.ended) return
      let arrived=0
      this.scanning=this.scan().then(count=>{arrived=count})
      try {
        await this.scanning
        this.problem=undefined
      } catch (error) {
        if (!this.ended) {
          this.problem=error instanceof Error ? error.message : 'Observation scan failed'
          this.onError(error)
        }
      } finally {
        this.scanning=undefined
        if (!this.ended) {
          this.cancel=this.clock.schedule(this.source.pollIntervalMs,poll)
          // New items are announced by the inbox. A scan without any still resumes deferred and interrupted ones.
          if (!this.inbox || !arrived) this.drain()
        }
      }
    }
    await poll()
  }
  // Push and pull share one consumer. A push is acknowledged once it is durable,
  // without waiting for (or advancing) the file scan.
  publish(signal:SignalV1, now:number) {
    if (!this.inbox) {
      const receipt=this.log.publish(signal,now)
      if (receipt.status==='pending') this.wake()
      return receipt
    }
    return this.inbox.store.runInTransaction(()=>{
      const receipt=this.log.publish(signal,now)
      if (receipt.status==='pending') this.announce([signal],now)
      return receipt
    })
  }
  wake() {
    if (this.ended || this.cancelWake) return
    this.cancelWake=this.clock.schedule(0,()=>{
      this.cancelWake=undefined
      this.drain()
    })
  }
  private drain() {
    if (!this.ended && !this.processing) {
      this.processing=this.process().catch(this.onError).finally(()=>{this.processing=undefined})
    }
  }
  private async scan():Promise<number> {
    const previous=this.log.checkpoint()
    const now=this.clock.now().getTime()
    if (previous!==undefined && previous>now) throw new Error('Observation clock moved backwards')
    // The inclusive overlap is measured from the last successful scan. A source
    // that first exposes older data must provide explicit push or backfill.
    const from=new Date(previous===undefined ? 0 : previous-300_000).toISOString()
    const to=new Date(now).toISOString()
    const cursors=new Set<string>()
    const items:SignalV1[]=[]
    let page:string|undefined, bytes=0
    do {
      const result=await this.source.read({from,to,page})
      if (this.ended) return 0
      if (result.gaps.length) throw new Error('Incomplete observation range')
      bytes+=Buffer.byteLength(JSON.stringify(result.items))
      if (bytes>32*1024*1024 || items.length+result.items.length>50_000) throw new Error('Observation scan exceeded budget')
      for (const item of result.items) items.push(item)
      page=result.next
      if (page!==undefined) {
        if (!page || cursors.has(page) || cursors.size>=128) throw new Error('Invalid observation cursor')
        cursors.add(page)
      }
    } while (page!==undefined)
    // B1 (#14): receipts, baseline, inbox entries and cursor commit together.
    const commit = () => {
      const isBaseline = this.log.checkpoint() === undefined && this.source.initialSync !== 'backfill'
      this.log.save(items, now, isBaseline)
      if (!this.inbox) return 0
      const { store, owner, sourceId } = this.inbox
      // Overlapping scans repeat items, and a baseline never becomes work.
      const arrived = isBaseline ? [] : items.filter(item => {
        const status = this.log.eventReceipt(item.subject, item.revision)?.status
        return status === 'pending' || status === 'running'
      })
      const added = this.announce(arrived, now)
      store.advanceCursor({ owner, sourceId, watermarkMs: now, nowMs: now })
      return added
    }
    return this.inbox ? this.inbox.store.runInTransaction(commit) : commit()
  }
  private announce(signals:readonly SignalV1[], now:number):number {
    if (!this.inbox || !signals.length) return 0
    const { store, owner, sourceId, trusted, localOnly } = this.inbox
    return store.enqueueBatch(signals.map(sig => ({
      owner,
      sourceId,
      externalId: sig.subject,
      revision: sig.revision,
      streamRef: `${this.source.tenant}:${sig.subject}`,
      trustDomain: {
        domainId: `obs:${trusted ? 'trusted' : 'untrusted'}:${localOnly ? 'local:' : ''}${sourceId}`,
        trusted,
        localOnly,
        sensitivity: localOnly ? 'l4' : (trusted ? 'normal' : 'unknown'),
        sourceId,
      },
      occurredAtMs: Date.parse(sig.observedAt) || now,
      receivedAtMs: now,
      payload: {
        kind: 'observation_v1',
        itemId: sig.subject,
        status: sig.fields.status === 'resolved' || sig.fields.status === 'progressed' ? sig.fields.status : 'new',
        entityRef: `${this.source.tenant}:${sig.subject}`,
        title: sig.title,
        ...(sig.summary ? { summary: sig.summary } : {}),
        fields: sig.fields,
      },
    }))).filter(result => !result.deduplicated).length
  }
  private async process() {
    while (!this.ended) {
      const item=this.log.next(this.clock.now().getTime())
      if (!item) return
      delete item.progress.retryAfter
      delete item.progress.error
      this.log.update(item,'running')
      try {
        await this.execute(item)
        if (!this.ended && item.status==='running') this.log.update(item,'completed')
      } catch (error) {
        // Ordinary shutdown waits for this worker. Preserve a late deferral so
        // a quick restart cannot bypass its delay. Never revive retired work.
        const deferred=error instanceof ObservationDeferred
        if (this.ended==='revoked' || (this.ended && !deferred)) return
        if (item.status!=='running') { this.onError(error); continue }
        item.progress.error=error instanceof Error ? error.message : 'Observation processing failed'
        if (deferred) {
          item.progress.retryAfter=this.clock.now().getTime()+this.source.pollIntervalMs
          this.log.update(item,'pending')
          continue
        }
        this.log.update(item,'failed')
        this.onError(error)
      }
    }
  }
  async stop(revoke=false) {
    if (this.ended) return
    this.ended=revoke?'revoked':'closed'
    this.cancel?.()
    this.cancelWake?.()
    if (revoke) this.log.revoke()
    await this.source.revoke?.()
    await Promise.allSettled([this.scanning,this.processing])
  }
}
