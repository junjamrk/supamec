import type { z } from 'zod'
import { hostTimeZone, type Clock } from '../clock.ts'
import { ConnectionError } from '../model/connection-types.ts'
import type { UsageAttempt, UsageLedger } from '../model/usage.ts'
import { briefingSlots } from '../notifications/briefing-time.ts'
import { withStoreSavepoint } from '../storage/savepoint.ts'
import { allowed, keyFor, level, mode, readingPolicy, transition,
  type PoolKey, type PoolState, type ReadingPolicy, type policyUpdate, type readingStatus } from './policy.ts'

export type ReadingPool = Pick<PoolKey,'sourceKind'> & { program?: string }
export interface HistoryBackfillPreview {
  readonly sourceId: string
  readonly estimatedTotalItems: number
  readonly boundedItems: number
  readonly lookbackDays: number
  readonly estimatedEventCost: number
  readonly remainingHistoryBudget: number
  readonly percentOfHistoryBudget: number
  readonly exceedsBudget: boolean
  readonly requiresOwnerApproval: true
}
export interface EventQuotaSummary {
  readonly liveEventsUsed: number
  readonly liveEventsBudget: number
  readonly historyEventsUsed: number
  readonly historyEventsBudget: number
  readonly subscriptionLiveCeiling: number
  readonly subscriptionHistoryCeiling: number
  readonly maxInitialHistoryDays: number
  readonly maxInitialHistoryItems: number
  readonly paused: boolean
}
type Lane = PoolKey['lane']
type Settings = { settings:ReadingPolicy; revision:number }
type Status = z.infer<typeof readingStatus>
type Limit = 'paused'|'limit'
type SubscriptionWindow = { period:'primary'|'secondary'; usedPercent:number; windowDurationMins:number; resetsAt:number }
const priority = (m:PoolState['mode']) => mode.options.indexOf(m)
const period = (tokens:number, percent:number) => Math.floor(tokens*percent/100)
const poolKey = (pool:string, lane:Lane) => keyFor(pool==='local'?'local':pool==='metered'?'metered':'subscription',lane,pool.split(':')[1])

/** Single-writer reservations and receipts share the same transaction. Never refund ambiguous attempts. */
export class ReadingLimits {
  private readonly ledger: UsageLedger
  private readonly defaults: ReadingPolicy
  private readonly midnights = new Map<string,number>()
  private cancel?: () => void
  private clock?: Clock
  private onRenew?: () => void
  private armed?: number
  private waitingForCapacity = false

  constructor(ledger:UsageLedger, defaults?:Partial<ReadingPolicy>) {
    this.ledger=ledger
    this.defaults=readingPolicy.parse(defaults ?? {})
  }

  configuration():Settings {
    const {db,owner}=this.ledger
    const row=db.prepare('SELECT settings,revision FROM reading_limits WHERE owner=?').get(owner)
    return row ? { settings:readingPolicy.parse({...this.defaults,...JSON.parse(String(row.settings))}), revision:Number(row.revision) }
      : { settings:this.defaults, revision:0 }
  }

  update(input:z.infer<typeof policyUpdate>) {
    const {db,owner,now}=this.ledger
    const {revision,...patch}=input
    const changed=withStoreSavepoint(db,()=>{
      const state=this.configuration()
      if(revision!==undefined && revision!==state.revision)throw new ConnectionError('settings_changed',409)
      const value=readingPolicy.parse({...state.settings,...patch})
      if(value.subscriptionPercent+value.subscriptionHistoryPercent>90)throw new ConnectionError('invalid_share')
      const prior=db.prepare('SELECT settings FROM reading_limits WHERE owner=?').get(owner)
      const overrides:Partial<ReadingPolicy>=prior?JSON.parse(String(prior.settings)):{}
      const shares=patch.subscriptionPercent!==undefined || patch.subscriptionHistoryPercent!==undefined
      const stored=overrides.subscriptionPercent!==undefined && overrides.subscriptionHistoryPercent!==undefined
      const effectiveChange=JSON.stringify(value)!==JSON.stringify(state.settings)
      if(!effectiveChange && (!shares || stored))return false
      // Persist the validated pair together so later defaults cannot consume the owner's margin.
      const {subscriptionPercent,subscriptionHistoryPercent}=value
      const saved={...overrides,...patch,...(shares && {subscriptionPercent,subscriptionHistoryPercent})}
      db.prepare(`INSERT INTO reading_limits VALUES(?,?,1,?)
        ON CONFLICT(owner) DO UPDATE SET settings=excluded.settings,revision=reading_limits.revision+1,updated_at=excluded.updated_at`)
        .run(owner,JSON.stringify(saved),now())
      if(!effectiveChange)return false
      for(const key of this.keys())this.remember(this.state(key,false),value.paused?'paused':'settings')
      return true
    })
    if(changed)this.schedule()
    return changed
  }

  private keys(active?:ReadingPool) {
    const {db,owner}=this.ledger
    const pools=new Set(['metered','local'])
    if(active)pools.add(keyFor(active.sourceKind,'live',active.program).pool)
    for(const row of db.prepare(`SELECT DISTINCT program FROM model_usage
      WHERE owner=? AND sourceKind='subscription' AND program IS NOT NULL`).all(owner))pools.add('subscription:'+String(row.program))
    return [...pools].flatMap(name=>[poolKey(name,'live'),poolKey(name,'history')])
  }

  private midnight(day:string) {
    const {now,timeZone}=this.ledger
    const known=this.midnights.get(day)
    if(known)return known
    const {next}=briefingSlots(now(),{timeZone:timeZone??hostTimeZone(),times:['00:00']})
    this.midnights.clear()
    this.midnights.set(day,next)
    return next
  }

  // Only a higher ceiling for this exact pool and lane can release an overrun
  // before renewal. A pause or a change to history must not clear a live hold.
  private heldAfterExcess(key:PoolKey, at:number, ceiling:number) {
    const {db,owner}=this.ledger
    const changes=db.prepare(`SELECT reason,ceiling FROM reading_transitions
      WHERE owner=? AND pool=? AND lane=? AND renews>? ORDER BY seq DESC`)
    let newer=ceiling
    for(const row of changes.iterate(owner,key.pool,key.lane,at)){
      const earlier=Number(row.ceiling)
      if(earlier<newer)return false
      if(row.reason==='excess')return true
      newer=earlier
    }
    return false
  }

  state(key:PoolKey, includeBound=true):PoolState {
    const {db,owner,now}=this.ledger
    const {settings}=this.configuration()
    const day=this.ledger.day()
    const at=now()
    const {pool,sourceKind,lane}=key
    const history=lane==='history'
    let ceiling:number|null=null
    let renews:number|null=null
    let reportedPercent:number|null=null
    let unit:PoolState['unit']='unlimited'
    let used=0,reserved=0,overrun=false
    if(sourceKind==='subscription'){
      unit='calls'
      const program=pool.slice('subscription:'.length)
      const windowMs=settings.windowMinutes*60_000
      const totals=db.prepare(`SELECT COUNT(*) n,COUNT(*) FILTER(WHERE outcome='pending') pending,MIN(at) first
        FROM model_usage WHERE owner=? AND origin='reading' AND sourceKind='subscription'
        AND program=? AND lane=? AND at>?`).get(owner,program,lane,at-windowMs)!
      ceiling=period(settings.estimatedCalls,history ? settings.subscriptionHistoryPercent : settings.subscriptionPercent)
      reserved=Number(totals.pending)
      used=Number(totals.n)-reserved
      renews=Number(totals.first??at)+windowMs
      const reports=db.prepare(`SELECT percent,until_at FROM subscription_windows
        WHERE owner=? AND program=? AND until_at>? ORDER BY percent DESC`).all(owner,program,at)
      if(reports.length){
        reportedPercent=Number(reports[0]!.percent)
        renews=Math.min(renews,...reports.map(r=>Number(r.until_at)))
      }
    }else{
      const values=db.prepare(`SELECT SUM(CASE WHEN outcome='pending' THEN reserved ELSE 0 END) held,
        SUM(CASE WHEN outcome<>'pending' THEN charged ELSE 0 END) spent,
        MAX(charged>reserved) exceeded FROM model_usage
        WHERE owner=? AND origin='reading' AND sourceKind=? AND lane=? AND day=?`).get(owner,sourceKind,lane,day)!
      used=Number(values.spent??0)
      reserved=Number(values.held??0)
      if(sourceKind==='metered'){
        ceiling=history ? settings.historyTokens : settings.dailyTokens
        overrun=!!values.exceeded && this.heldAfterExcess(key,at,ceiling)
        renews=this.midnight(day)
        unit='tokens'
      }
    }
    let current=level(settings,used,ceiling)
    if(!settings.paused && (overrun || (reportedPercent!==null && reportedPercent>=90)))current='rules'
    if(includeBound && current!=='paused'){
      const last=this.last(key)
      if(last?.reason==='bound' && last.renews && last.renews>at
        && last.ceiling===ceiling && priority(last.mode)>priority(current))current=last.mode
    }
    return {...key,used,reserved,ceiling,renews,reportedPercent,unit,mode:current,estimated:sourceKind==='subscription'}
  }

  private last(key:PoolKey) {
    const {db,owner}=this.ledger
    const row=db.prepare('SELECT * FROM reading_transitions WHERE owner=? AND pool=? AND lane=? ORDER BY seq DESC LIMIT 1')
      .get(owner,key.pool,key.lane)
    return row && transition.parse(row)
  }

  private remember(view:PoolState, reason:string) {
    const {db,owner,now}=this.ledger
    const prior=this.last(view)
    const adjustment=prior && view.sourceKind==='metered' && prior.ceiling!==view.ceiling &&
      (reason==='settings'||reason==='paused')
    if(reason!=='excess' && !adjustment && (prior?.mode??'full')===view.mode && !(reason==='settings' && prior?.reason==='bound'))return
    db.prepare(`INSERT INTO reading_transitions(owner,at,pool,lane,mode,reason,used,ceiling,renews)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(owner,now(),view.pool,view.lane,view.mode,reason,view.used,view.ceiling,view.renews)
  }

  /** A preflight hint only. Settlement and the atomic check in admit remain authoritative. */
  headroom(lane:Lane,stage:'judge'|'digest') {
    const state=this.state(keyFor('metered',lane),false)
    if(state.ceiling===null || !allowed(state.mode,stage))return 0
    const max=stage==='judge'?state.ceiling:period(state.ceiling,100-this.configuration().settings.reservePercent)
    return Math.max(0,max-state.used-state.reserved)
  }

  private dailyEventCounts(lane: Lane): { used: number; pending: number } {
    const { db, owner } = this.ledger
    const day = this.ledger.day()
    const row = db.prepare(`
      SELECT
        COUNT(*) FILTER (WHERE outcome <> 'pending') AS used,
        COUNT(*) FILTER (WHERE outcome = 'pending') AS pending
      FROM model_usage
      WHERE owner = ? AND origin = 'reading' AND lane = ? AND day = ?
    `).get(owner, lane, day) as { used?: number; pending?: number } | undefined
    return { used: Number(row?.used ?? 0), pending: Number(row?.pending ?? 0) }
  }

  admit(attempt:UsageAttempt):{reserved:number}|{blocked:Limit} {
    const {context:c,sourceKind,program}=attempt
    if(c.origin==='owner')return {reserved:0}
    const lane: Lane = c.lane ?? 'live'
    const { settings } = this.configuration()
    // A bound explains the previous request, not the price of the next one.
    // Recheck its actual size. An overrun still freezes the entire pool.
    const state=this.state(keyFor(sourceKind,lane,program),false)
    const stage=c.stage==='judge' && (!c.role || c.role==='active') ? 'judge' : c.stage==='deep' ? 'deep':'digest'
    if(state.mode==='paused')return {blocked:'paused'}
    if(!allowed(state.mode,stage))return {blocked:'limit'}
    // B6: Enforce configured daily event quota consistently across non-subscription pools alongside token/call ceilings.
    if (sourceKind !== 'subscription') {
      const eventBudget = lane === 'history' ? settings.historyEventBudget : settings.dailyEvents
      const counts = this.dailyEventCounts(lane)
      if (counts.used + counts.pending + 1 > eventBudget) {
        if (counts.used + 1 <= eventBudget) this.waitingForCapacity = true
        else this.remember({ ...state, mode: 'rules' }, 'bound')
        return { blocked: 'limit' }
      }
    }
    if(state.ceiling===null)return {reserved:0}
    const reserved=sourceKind==='subscription'?1:Math.max(1,attempt.bound??1)
    const {reservePercent}=settings
    const ceiling=stage==='judge'?state.ceiling:period(state.ceiling,100-reservePercent)
    if(state.used+state.reserved+reserved>ceiling){
      if(state.used+reserved<=ceiling)this.waitingForCapacity=true
      else if(reserved<=ceiling){
        const next=stage==='judge'?'rules':stage==='deep'?'no_deep':'judge'
        const display=this.state(state)
        if(priority(display.mode)<priority(next))this.remember({...state,mode:next},'bound')
      }
      // A single item larger than the entire allowance waits in its own queue.
      return {blocked:'limit'}
    }
    this.remember(state,'usage')
    return {reserved}
  }

  settled(attempt:UsageAttempt, excess=false) {
    if(attempt.context.origin!=='reading')return
    const view=this.state(keyFor(attempt.sourceKind,attempt.context.lane??'live',attempt.program))
    if(excess && view.ceiling!==null)this.remember({...view,mode:view.mode==='paused'?'paused':'rules'},'excess')
    else this.remember(view,'usage')
    this.schedule()
    if(this.waitingForCapacity){
      this.waitingForCapacity=false
      queueMicrotask(()=>this.onRenew?.())
    }
  }

  observe(program:string, reports:SubscriptionWindow[]) {
    const {db,owner,now}=this.ledger
    const set=db.prepare(`INSERT INTO subscription_windows VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner,program,period)
      DO UPDATE SET reported=excluded.reported,percent=excluded.percent,until_at=excluded.until_at,window_ms=excluded.window_ms`)
    for(const r of reports)if(r.resetsAt*1000>now()){
      set.run(owner,program,r.period,now(),r.usedPercent,r.resetsAt*1000,r.windowDurationMins*60_000)
    }
    this.schedule()
  }

  status(active?:ReadingPool,available=false):Status {
    const {db,owner}=this.ledger
    const waiting:Status['waiting']=[]
    for(const stage of ['judge','digest','deep'] as const){
      const rows=db.prepare(`SELECT lane,${stage}_wait reason,count(*) n FROM reading_items WHERE owner=?
        AND rules IS NULL AND ${stage}_wait IS NOT NULL GROUP BY lane,reason`).all(owner)
      for(const row of rows)waiting.push({stage,lane:row.lane==='live'?'live':'history',reason:String(row.reason),count:Number(row.n)})
    }
    for(const row of db.prepare(`SELECT reason, CASE WHEN job LIKE 'checkin:%' THEN 'deep' ELSE 'digest' END stage,
        count(*) n FROM reading_maintenance WHERE owner=? AND reason IS NOT NULL
          AND (job NOT LIKE 'checkin:%' OR EXISTS (
            SELECT 1 FROM routines r WHERE r.owner=reading_maintenance.owner AND r.routine_id=substr(job,9)
              AND r.kind='daily_checkin' AND r.state='active' AND r.plan_json IS NULL))
        GROUP BY reason,stage`).all(owner)){
      const stage=row.stage==='deep'?'deep':'digest'
      const existing=waiting.find(item=>item.lane==='live' && item.stage===stage && item.reason===row.reason)
      if(existing)existing.count+=Number(row.n)
      else waiting.push({stage,lane:'live',reason:String(row.reason),count:Number(row.n)})
    }
    const changes=db.prepare('SELECT * FROM reading_transitions WHERE owner=? ORDER BY seq DESC LIMIT 80')
      .all(owner).map(row=>transition.parse(row))
    return {...this.configuration(),available,pool:active?keyFor(active.sourceKind,'live',active.program).pool:null,
      current:this.keys(active).map(key=>this.state(key)),changes,waiting}
  }

  arm(clock:Clock, onRenew:()=>void) {
    this.clock=clock
    this.onRenew=onRenew
    this.schedule()
  }

  schedule() {
    const {clock}=this
    if(!clock)return
    const now=clock.now().getTime()
    const times=this.keys().map(key=>this.state(key)).flatMap(view=>
      view.renews && (view.sourceKind==='metered'||view.used||view.reserved||view.reportedPercent!==null) ? [view.renews] : [])
    const next=Math.min(...times)
    if(!Number.isFinite(next) || next===this.armed)return
    this.cancel?.()
    this.armed=next
    this.cancel=clock.schedule(Math.min(2_147_483_647,Math.max(1,next-now)),()=>{
      this.armed=undefined
      for(const key of this.keys())this.remember(this.state(key),'window')
      this.onRenew?.()
      this.schedule()
    })
  }

  /**
   * Event-based quota visibility (B6): uses the exact same window & budget accounting as `admit()`.
   * For subscription pools, reports counts over the active program's `windowMinutes` window;
   * for metered/local pools, reports daily counts against `dailyEvents` / `historyEventBudget`.
   */
  eventQuotaSummary(active?: ReadingPool): EventQuotaSummary {
    const { settings } = this.configuration()
    const subLive = period(settings.estimatedCalls, settings.subscriptionPercent)
    const subHist = period(settings.estimatedCalls, settings.subscriptionHistoryPercent)
    if (active?.sourceKind === 'subscription') {
      const liveState = this.state(keyFor('subscription', 'live', active.program), false)
      const histState = this.state(keyFor('subscription', 'history', active.program), false)
      return {
        liveEventsUsed: liveState.used + liveState.reserved,
        liveEventsBudget: liveState.ceiling ?? subLive,
        historyEventsUsed: histState.used + histState.reserved,
        historyEventsBudget: histState.ceiling ?? subHist,
        subscriptionLiveCeiling: subLive,
        subscriptionHistoryCeiling: subHist,
        maxInitialHistoryDays: settings.maxInitialHistoryDays,
        maxInitialHistoryItems: settings.maxInitialHistoryItems,
        paused: settings.paused,
      }
    }
    const live = this.dailyEventCounts('live')
    const history = this.dailyEventCounts('history')
    return {
      liveEventsUsed: live.used + live.pending,
      liveEventsBudget: settings.dailyEvents,
      historyEventsUsed: history.used + history.pending,
      historyEventsBudget: settings.historyEventBudget,
      subscriptionLiveCeiling: subLive,
      subscriptionHistoryCeiling: subHist,
      maxInitialHistoryDays: settings.maxInitialHistoryDays,
      maxInitialHistoryItems: settings.maxInitialHistoryItems,
      paused: settings.paused,
    }
  }

  /**
   * Upfront history backfill budget preview (B6): bounds lookback & item count to the recent window
   * and returns the exact event quota impact so the owner must explicitly approve before bulk reading.
   */
  estimateHistoryBackfill(input: {
    readonly sourceId: string
    readonly estimatedItemCount: number
    readonly requestedLookbackDays?: number
    readonly batchSize?: number
    readonly activePool?: ReadingPool
  }): HistoryBackfillPreview {
    const { settings } = this.configuration()
    const summary = this.eventQuotaSummary(input.activePool)
    const lookbackDays = Math.max(1, Math.min(settings.maxInitialHistoryDays, Math.floor(input.requestedLookbackDays ?? settings.maxInitialHistoryDays)))
    const rawCount = Math.max(0, Math.floor(input.estimatedItemCount))
    const boundedItems = Math.min(rawCount, settings.maxInitialHistoryItems)
    const batchSize = Math.max(1, Math.floor(input.batchSize ?? 10))
    const estimatedEventCost = boundedItems === 0 ? 0 : Math.ceil(boundedItems / batchSize)
    const remainingHistoryBudget = Math.max(0, summary.historyEventsBudget - summary.historyEventsUsed)
    const percentOfHistoryBudget = summary.historyEventsBudget > 0
      ? Math.min(100, Math.round((estimatedEventCost / summary.historyEventsBudget) * 100))
      : 100
    return {
      sourceId: input.sourceId,
      estimatedTotalItems: rawCount,
      boundedItems,
      lookbackDays,
      estimatedEventCost,
      remainingHistoryBudget,
      percentOfHistoryBudget,
      exceedsBudget: estimatedEventCost > remainingHistoryBudget,
      requiresOwnerApproval: true,
    }
  }

  close() {
    this.cancel?.()
    this.clock=undefined
    this.onRenew=undefined
    this.armed=undefined
  }
}
