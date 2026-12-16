import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { replayApp } from '../app-replay.mjs'
import { EvolutionService } from '../../core/knowledge/evolution/service.ts'
import { observations } from '../../apps/bitcoin-paper/observations.ts'
import { interval, verifyLedger, verifyThrough } from '../../apps/bitcoin-paper/simulation.ts'

const owner = 'paper'
const json = path=>JSON.parse(readFileSync(path,'utf8'))
const digest = file=>createHash('sha256').update(readFileSync(file)).digest('hex')

// Check compliance with a fixed data freshness rule, not profitability. The decision is
// independently read from the archived ledger and the label comes from the immutable input.
async function reflect(dbPath, dir) {
  const db = new DatabaseSync(dbPath)
  try {
    const evo = new EvolutionService({db,owner})
    const tape = json(join(dir,'market.json'))
    const path = join(dir,'T1.json')
    const version = digest(path)
    const ledger = json(path)
    verifyLedger(ledger)
    const scopeKey = 'scenario:bitcoin-paper'
    const ruleText = 'When KOL evidence is unavailable or stale, do not open a new paper order.'
    const cases = tape.flatMap((q,i)=>{
      const row = ledger.rows[i]
      if (row.at !== q.at || ledger.rows[i-1]?.active) return []
      const fraction = (q.mark-q.lower)/(q.upper-q.lower)
      const side = fraction < 0.25 ? 1 : fraction > 0.75 ? -1 : 0
      if (!side || q.macro === -side) return []
      const age = q.kolAt ? Date.parse(q.at)-Date.parse(q.kolAt) : Infinity
      if (q.kol !== null && age >= 0 && age <= interval && (!q.kol || q.kolEntry !== null)) return []
      const trade = ['BUY_LIMIT','SELL_LIMIT'].includes(row.decision) || row.fills.some(f=>f.reason==='LIMIT')
      if (!trade && row.decision!=='STALE_KOL') return []
      return [{taskId:'freshness-'+q.at, decision:trade?'enter':'abstain',tick:row.tick}]
    })
    if (cases.length < 3 || cases.slice(0,2).some(c=>c.decision!=='abstain')) return {eligible:cases.length, status:'insufficient'}
    const observed = await evo.observeImplicit({owner,scopeKey,sourceKind:'preference',ruleText,
      occurrenceCount:2,signalKind:'independent_trial'})
    if (!observed.rule) throw new Error('Missing candidate rule')
    const ruleId = observed.rule.ruleId
    const feedback = cases.slice(2).map(({taskId,decision,tick})=>{
      const receipt = {kind:'independent_read_back', taskId, reference:'T1.json#'+tick,version,
        expectedDecision:'abstain',actualDecision:decision,passed:decision==='abstain'}
      return evo.recordVerifiedOutcome({owner,scopeKey,ruleId,ruleText,taskId,decision,evidence:receipt})
    })
    const rule = evo.listRules(owner,{scopeKey}).find(r=>r.ruleId===ruleId)
    return {ruleText,scopeKey,eligible:cases.length,checked:feedback.length,credited:feedback.filter(f=>f.credited).length,
      incorrect:cases.slice(2).filter(c=>c.decision==='enter').length,status:rule?.status,version}
  } finally {db.close()}
}

export async function review(dir,continuous=false) {
  const dbPath = join(dir,'core.sqlite')
  const read = arm=>json(join(dir,arm+'.json'))
  const events = observations(read('T0'),read('T1'))
  const manifestPath = fileURLToPath(new URL('../../apps/archive/bitcoin-paper.json',import.meta.url))
  const core = await replayApp({dir,manifestPath,events,continuous,review(prompt,last) {
    const payload = prompt.split('Untrusted observation data (JSON)\n')[1]?.split('\n')[0]
    const observed = JSON.parse(payload ?? 'null')
    const tick=last.fields.tick
    if (observed?.observedAt!==last.observedAt || observed.fields?.tick!==last.fields.tick ||
        observed.fields.t0Equity!==last.fields.t0Equity || observed.fields.t1Equity!==last.fields.t1Equity) {
      throw new Error('Missing or mismatched observation')
    }
    if (observed.history?.length!==Math.min(tick-1,2) || observed.history.some((h,i)=>h.fields.tick!==tick-i-1)) throw new Error('Wrong observation history')
    if (prompt.startsWith('CHECK_SETTLEMENT')) return {T0:verifyThrough(read('T0'),tick), T1:verifyThrough(read('T1'),tick)}
    if (prompt.startsWith('CHECK_DRAWDOWN')) {
      const settlement = JSON.parse(observed.upstream.settlement)
      if (settlement.T1.equity!==observed.fields.t1Equity) throw new Error('Conflicting upstream settlement')
      const rows = read('T1').rows.slice(0,tick)
      return {minCash:Math.min(...rows.map(row=>row.cash)),cooldown:rows.filter(r=>r.cooldown).length,
        stale:rows.filter(r=>r.decision==='STALE_KOL').length}
    }
    throw new Error('Unrecognized review task')
  }, readback(reviews,signal) {
    const base=read('T0'), modified=read('T1')
    const tick=signal.fields.tick, rows=modified.rows.slice(0,tick)
    const matched=reviews.settlement.T0.equity===base.rows[tick-1].equity &&
      reviews.settlement.T1.equity===rows.at(-1).equity &&
      rows.every(r=>r.cash>=0) &&
      reviews.risk.minCash===Math.min(...rows.map(r=>r.cash)) &&
      reviews.risk.cooldown===rows.filter(r=>r.cooldown).length &&
      reviews.risk.stale===rows.filter(r=>r.decision==='STALE_KOL').length
    return {reference:'T0.json+T1.json#'+tick,version:createHash('sha256').update(JSON.stringify([base.rows[tick-1],rows.at(-1)])).digest('hex'),
      fields:{ledgerMatched:matched}}
  }})
  if (core.reviews.settlement?.T1?.equity !== read('T1').equity ||
      core.reviews.settlement?.T0?.equity !== read('T0').equity ||
      !(core.reviews.risk?.minCash>=0)) throw new Error('Incorrect settlement result')
  return {core,learning:await reflect(dbPath,dir)}
}
