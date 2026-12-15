import type { Ledger } from './simulation.ts'

export function observations(a: Ledger, b: Ledger) {
  if (a.arm !== 'T0' || b.arm !== 'T1' || a.rows.length !== b.rows.length) throw new Error('Expected paired T0 and T1')
  return b.rows.map((row,i) => {
    const base = a.rows[i]!
    if (base.at !== row.at || base.close !== row.close || base.benchmark !== row.benchmark) throw new Error('Different market tapes')
    return {
      subject:'BTC-USDT', revision:row.at, observedAt:row.end, title:'BTC · paper only',
      summary:`T0 ${base.decision} / T1 ${row.decision}`,
      fields:{ tick:row.tick, close:row.close, benchmark:row.benchmark, t0Equity:base.equity,
        t1Equity:row.equity, fills:row.fills.length, cooldown:row.cooldown, t1Cash:row.cash,
        t0Cash:base.cash, t0Fills:base.fills.length, stale:row.decision==='STALE_KOL' },
    }
  })
}
