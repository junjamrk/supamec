import { z } from 'zod'

// An offline experiment. No exchange transport, signed requests or live position API.
const price = z.number().finite().positive().max(1e9)
const vote = z.union([z.literal(-1), z.literal(0), z.literal(1)])
export const frameSchema = z.object({
  at: z.string().datetime(), mark: price, lower: price, upper: price, atr: price,
  macro: vote, crowd: vote, news: vote, kol: vote.nullable(), kolEntry: price.nullable(),
  kolAt: z.string().datetime().nullable(),
  minutes: z.array(z.tuple([price,price,price])).length(30),
}).strict().refine(f => f.lower < f.upper && f.minutes.every(([low, high, close]) => low <= close && close <= high))
export type Frame = z.infer<typeof frameSchema>
type Quote = Omit<Frame,'minutes'>
type Side = 'BUY'|'SELL'
export type Arm = 'T0' | 'T1'
export type Fill = { at: string; side: Side; qty: number; price: number; fee: number; pnl: number; reason: string; order: number }
type Position = { direction: number; entry: number; stop: number; risk: number; qty: number; remaining: number; target: number; order: number; net: number }
const round = (x: number) => Math.round(x*1e8)/1e8
const time = (ms:number) => new Date(ms).toISOString()
export const interval = 1_800_000
export const capital = 1000, reserve = 800

export function judge(q: Quote, arm: Arm) {
  const progress = (q.mark-q.lower)/(q.upper-q.lower)
  const dir = progress < 0.25 ? 1 : progress > 0.75 ? -1 : 0
  const t0 = 55 + dir * (10*q.macro + 6*q.crowd + 8*q.news)
  const lag = q.kolAt ? Date.parse(q.at)-Date.parse(q.kolAt) : Infinity
  const known = q.kol !== null && lag >= 0 && lag <= interval && (!q.kol || q.kolEntry !== null)
  const t1 = known ? t0 + 12*dir*q.kol! : null
  const veto = !dir ? 'MID_BOX' : q.macro === -dir ? 'MACRO' :
    arm === 'T1' && !known ? 'STALE_KOL' :
    arm === 'T1' && q.kol === dir && q.kolEntry && dir*(q.mark/q.kolEntry-1) > 0.035 ? 'LATE_COPY' :
    (arm === 'T1' ? t1! : t0) < 55 ? 'LOW_SCORE' : null
  return { t0, t1, dir, veto }
}

// Each frame starts with information known at the decision time. Its next 30 candles are
// settlement-only. Unfilled limits expire at the next frame. Stop wins intraminute ties.
export function simulate(input: readonly Frame[], arm: Arm) {
  if (!input.length) throw new Error('Missing market frames')
  let cash = capital - reserve, losses = 0, peak = capital, drawdown = 0
  let pos: Position | undefined
  const fills: Fill[] = []
  const rows = []
  let previous: number | undefined, lastClose = 0
  for (const [index, raw] of input.entries()) {
    const {minutes,...q} = frameSchema.parse(raw)
    const start = Date.parse(q.at)
    if (previous !== undefined && (start-previous !== interval || q.mark !== lastClose)) throw new Error('Discontinuous market tape')
    previous = start
    const {t0,t1,dir,veto} = judge(q,arm)
    const risk = Math.min(q.mark*0.1,1.2*q.atr)
    const entry = round(q.mark - dir*q.atr*0.08)
    const budget = Math.min(cash*0.08,20)*(losses >= 2 ? 0.5 : 1)
    const qty = entry > 0 ? Math.floor(Math.min(budget/(risk+entry*0.001), cash/entry)*1e6)/1e6 : 0
    let armed = !pos && !veto && qty > 0 && round(risk) > 0 && round(entry-dir*risk) > 0
    const decision = pos ? 'HOLD' : veto ?? (!armed ? 'NO_BUDGET' : dir > 0 ? 'BUY_LIMIT' : 'SELL_LIMIT')
    const order = index+1, fillStart = fills.length, cooldown = losses >= 2
    const exit = (p: Position, price: number, amount: number, at: string, reason: string) => {
      const fee = round(amount*price*0.0004)
      const pnl = round((price-p.entry)*amount*p.direction-fee)
      cash = round(cash+pnl)
      p.net = round(p.net+pnl)
      p.remaining = round(p.remaining-amount)
      fills.push({at,side:p.direction === 1 ? 'SELL' : 'BUY',qty:amount,price,fee,pnl,reason,order:p.order})
      if (p.remaining <= 0) { losses = p.net < 0 ? losses+1 : 0; pos = undefined }
    }
    for (const [minute,[low,high,close]] of minutes.entries()) {
      const at = time(start+(minute+1)*60_000)
      let opened = false
      if (armed && low <= entry && entry <= high) {
        const fee = round(entry*qty*0.0002)
        cash = round(cash-fee)
        pos = {direction:dir,entry,stop:round(entry-dir*risk),risk,qty,remaining:qty,target:0,order,net:-fee}
        fills.push({at,side:dir === 1 ? 'BUY' : 'SELL',qty,price:entry,fee,pnl:-fee,reason:'LIMIT',order})
        armed = false
        opened = true
      }
      const p = pos
      if (p) {
        // A gap through a stop is charged at the first available, less favorable boundary.
        const stopHit = () => p.direction === 1 ? low <= p.stop : high >= p.stop
        if (stopHit()) {
          exit(p, p.direction === 1 ? Math.min(high,p.stop) : Math.max(low,p.stop),p.remaining,at,'STOP')
        } else if (!opened) {
          while (pos && p.target < 3) {
            const target = round(p.entry+p.direction*p.risk*[1.3,2.3,3.5][p.target]!)
            if (p.direction === 1 ? high < target : low > target) break
            const size = p.target === 2 ? p.remaining : round(0.4*p.qty)
            exit(p,target,size,at,'TP'+(++p.target))
            p.stop = p.entry
            if (pos && stopHit()) { exit(p,p.stop,p.remaining,at,'STOP'); break }
          }
        }
      }
      if (pos && index === input.length-1 && minute === 29) exit(pos,close,pos.remaining,at,'END')
      if (cash < 0) throw new Error('Insufficient paper balance. Reserve cannot fund losses.')
      lastClose = close
      const equity = reserve + cash + (pos ? (close-pos.entry)*pos.direction*pos.remaining : 0)
      peak = Math.max(peak,equity)
      drawdown = Math.max(drawdown, 100*(1-equity/peak))
    }
    const unrealized = pos ? (lastClose-pos.entry)*pos.direction*pos.remaining : 0
    rows.push({ tick:order, at:q.at, end:time(start+interval), mark:q.mark, close:lastClose, t0,t1,
      decision, cooldown, equity:round(reserve+cash+unrealized), cash, benchmark:round(capital*lastClose/input[0]!.mark),
      fills:fills.slice(fillStart), active:pos ? {entry:pos.entry,stop:pos.stop,remaining:pos.remaining} : null })
  }
  return { arm, rows, fills, equity:round(reserve+cash), drawdown:round(drawdown), fees:round(fills.reduce((sum,x)=>sum+x.fee,0)) }
}
export type Ledger = ReturnType<typeof simulate>

// Independent accounting pass, fed from a persisted ledger, never an agent's own summary.
export function verifyLedger(ledger: Ledger) {
  const result = verifyThrough(ledger,ledger.rows.length)
  if (!result.settled || result.equity !== ledger.equity || ledger.fees !== result.fees ||
      JSON.stringify(ledger.rows.flatMap(row=>row.fills)) !== JSON.stringify(ledger.fills)) {
    throw new Error('Unsettled paper account or inconsistent paper receipts')
  }
  const {equity,intervals,fills,reserve}=result
  return {equity,intervals,fills,reserve}
}

// Mark an in-flight position at this interval's close. Do not inspect later rows.
export function verifyThrough(ledger: Ledger, through:number) {
  let balance = capital, quantity = 0, previousEnd: number | undefined
  const open = new Map<number, {price:number,qty:number}>()
  if (!Number.isInteger(through) || through<1 || through>ledger.rows.length) throw new Error('Invalid ledger interval')
  const rows = ledger.rows.slice(0,through)
  const fills = rows.flatMap(row=>row.fills)
  if (JSON.stringify(fills) !== JSON.stringify(ledger.fills.slice(0,fills.length))) {
    throw new Error('Inconsistent paper receipts')
  }
  let fees = 0
  for (const [index,row] of rows.entries()) {
    const at = Date.parse(row.at), end = Date.parse(row.end)
    if (row.tick !== index+1 || (previousEnd !== undefined && at !== previousEnd) || end-at !== interval ||
        !(row.mark > 0 && row.close > 0) || (index && row.mark !== ledger.rows[index-1]!.close)) {
      throw new Error('Missing observation interval')
    }
    previousEnd = end
    let receiptTime = at, entered = false
    for (const f of row.fills) {
      const signed = f.side === 'BUY' ? f.qty : -f.qty
      const maker = f.reason === 'LIMIT'
      const fee = round(f.price*f.qty*(maker ? 0.0002 : 0.0004))
      const old = open.get(f.order)
      const when = Date.parse(f.at)
      if (!(when > at && when >= receiptTime && when <= end && f.qty > 0 && f.price > 0) ||
          !['BUY','SELL'].includes(f.side) || fee !== f.fee ||
          (maker ? entered || open.size || f.order !== row.tick || row.decision !== f.side+'_LIMIT' ||
            round(f.qty*f.price) > round(balance-reserve) :
            !['TP1','TP2','TP3','STOP','END'].includes(f.reason) || !old || old.qty*signed >= 0 ||
            Math.abs(signed) > Math.abs(old.qty)+1e-9)) throw new Error('Invalid fill')
      entered ||= maker
      receiptTime = when
      const realized = old ? (old.price-f.price)*signed : 0
      if (round(realized-fee) !== f.pnl) throw new Error('Unexpected profit')
      quantity = round(quantity+signed)
      if (quantity) open.set(f.order,{price:old?.price ?? f.price,qty:quantity})
      else open.delete(f.order)
      fees += fee
      balance = round(balance+f.pnl)
    }
    const position = open.values().next().value
    const equity = round(balance+(position ? (row.close-position.price)*quantity : 0))
    if (equity !== row.equity || row.cash !== round(balance-reserve) || row.cash < 0 ||
        (position ? row.active?.remaining !== Math.abs(quantity) || row.active.entry !== position.price :
          row.active !== null)) throw new Error('Paper balance mismatch')
  }
  return {equity:rows.at(-1)!.equity, intervals:through, fills:fills.length, reserve, settled:quantity===0, fees:round(fees)}
}
