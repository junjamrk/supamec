import { test } from 'node:test'
import assert from 'node:assert/strict'
import { simulate, verifyLedger, verifyThrough, interval, type Frame } from '../../apps/bitcoin-paper/simulation.ts'
import { observations } from '../../apps/bitcoin-paper/observations.ts'
import { signalV1 } from '../sdk/index.ts'

const time = (n: number) => new Date(Date.UTC(2026,11,1)+n*interval).toISOString().replace('.000Z','Z')
function frame(n=0):Frame {
  return {at:time(n), mark:100,lower:99,upper:110,atr:1,macro:1,crowd:0,news:0,
    kol:1,kolEntry:100,kolAt:time(n),minutes:Array.from({length:30},()=>[99.85,100.1,100])}
}

test('a pending limit expires without a fill and future or late KOL information cannot select an order',()=>{
  for (const kolAt of [time(1),null,time(-2)]) {
    const replay = [{...frame(),kolAt}]
    assert.equal(simulate(replay,'T1').rows[0]?.decision,'STALE_KOL')
    assert.equal(simulate(replay,'T0').rows[0]?.decision,'BUY_LIMIT')
  }
  assert.equal(simulate([{...frame(),kolEntry:92}],'T1').rows[0]?.decision,'LATE_COPY')
  const tape = frame()
  tape.minutes.fill([100,101,100])
  const ledger = simulate([tape],'T0')
  assert.equal(ledger.fills.length,0)
  assert.equal(verifyLedger(ledger).equity,1000)
  assert.throws(()=>simulate([tape,frame(2)],'T1'),/Discontinuous/)
})

test('stop first inside an ambiguous minute, cooldown, three partial exits, and independent fee verification',()=>{
  const loss = (i:number)=>{
    const q = frame(i)
    q.minutes[1] = [97,106,100]
    return q
  }
  const win = frame(2)
  win.minutes[1] = [99.95,106,105]
  const tape = [loss(0),loss(1),win]
  const result = simulate(tape,'T1')
  assert.deepEqual(result.fills.map(f=>f.reason),['LIMIT','STOP','LIMIT','STOP','LIMIT','TP1','TP2','TP3'])
  assert.equal(result.rows[2]?.cooldown,true)
  const order = result.fills[4]!
  assert.equal(order.fee,Math.round(order.qty*order.price*0.0002*1e8)/1e8)
  const receipts = verifyLedger(result)
  assert.equal(receipts.intervals,3)
  assert.equal(receipts.reserve,800)
  assert.equal(observations(simulate(tape,'T0'),result).map(r=>signalV1.parse(r)).length,3)
  const stored = JSON.parse(JSON.stringify(result))
  stored.rows[0].cash = 200
  assert.throws(()=>verifyLedger(stored),/balance/)
  result.fills[0]!.fee = 0
  assert.throws(()=>verifyLedger(result),/Invalid fill/)
})

test('short positions are covered at the final minute, disallow mixed price tapes and unbacked settlement',()=>{
  const f = {...frame(),lower:90,upper:101,macro:-1 as const,kol:-1 as const}
  const t1 = simulate([f],'T1')
  assert.deepEqual(t1.fills.map(f=>f.side),['SELL','BUY'])
  assert.equal(t1.fills.at(-1)?.reason,'END')
  assert.ok(verifyLedger(t1).fills)
  const t0 = simulate([f],'T0')
  t0.rows[0]!.close++
  assert.throws(()=>observations(t0,t1),/Different/)
  t1.fills.pop()
  assert.throws(()=>verifyLedger(t1),/receipts/)
})


test('incremental accounting cannot read ahead and a marked open position is not a final settlement',()=>{
  const ledger=simulate([frame(),frame(1)],'T1')
  const first=verifyThrough(ledger,1)
  assert.equal(first.intervals,1)
  assert.equal(first.settled,false)
  assert.equal(first.equity,ledger.rows[0]!.equity)
  ledger.rows[1]!.cash+=100
  assert.deepEqual(verifyThrough(ledger,1),first)
  assert.throws(()=>verifyLedger(ledger),/balance/)
  assert.throws(()=>verifyThrough(ledger,0),/interval/)
  assert.throws(()=>verifyThrough(ledger,3),/interval/)
})
