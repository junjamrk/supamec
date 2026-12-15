import type { Clock } from '../clock.ts'
import type { Observation, ObservationStore } from '../storage/observations.ts'
import type { ObservationSourceV1, SignalV1 } from './observation-source.ts'

// No re-emission of a source event. Resume the same grant-bound delivery on a later scan.
export class ObservationDeferred extends Error {}

export class ObservationRunner {
  private readonly clock: Clock
  private readonly source: ObservationSourceV1
  readonly log: ObservationStore
  private readonly execute: (item:Observation)=>Promise<void>
  private readonly onError: (error:unknown)=>void
  private cancel?:()=>void
  private scanning?:Promise<void>
  private processing?:Promise<void>
  private cancelWake?:()=>void
  private ended?: 'closed' | 'revoked'
  private problem?: string

  constructor(clock:Clock, source:ObservationSourceV1, log:ObservationStore,
      execute:(item:Observation)=>Promise<void>, onError:(error:unknown)=>void) {
    this.clock=clock
    this.source=source
    this.log=log
    this.execute=execute
    this.onError=onError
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
      this.scanning=this.scan()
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
          this.drain()
        }
      }
    }
    await poll()
  }
  // Push and pull share one consumer. A push schedules work after the durable
  // acknowledgement, without waiting for (or advancing) the file scan.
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
  private async scan() {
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
      if (this.ended) return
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
    this.log.save(items,now,previous===undefined && this.source.initialSync!=='backfill')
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
