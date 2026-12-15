// Standalone producer. The operator can route its one JSON line into the journal of an
// installed app. The only timestamp from the host is the availability of this replay.
import { synthetic } from './tape.mjs'
import { simulate, verifyLedger } from './simulation.ts'
import { observations } from './observations.ts'

const tape = synthetic()
const base = simulate(tape,'T0'), variant = simulate(tape,'T1')
verifyLedger(base)
verifyLedger(variant)
const last = observations(base,variant).at(-1)
const observedAt = new Date().toISOString()
console.log(JSON.stringify({
  ...last, subject:'synthetic-replay', revision:observedAt, observedAt,
  title:'固定合成样本 · 七天模拟终局',
  summary:'仅供接入验收。这是模拟行情回放的汇总，未提供实时行情或逐笔凭证。',
  fields:{...last.fields,synthetic:true,periodEndedAt:last.observedAt,
    t0Fees:base.fees,t1Fees:variant.fees,t0Drawdown:base.drawdown,t1Drawdown:variant.drawdown},
}))
