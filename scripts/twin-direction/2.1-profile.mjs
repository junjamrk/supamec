import { measure } from './agent-benchmark.mjs'
import assert from 'node:assert/strict'
const rows=await measure({pairs:9,variant:'profile'})
for(const kind of ['fresh','resident','cli']) {
  const group=rows.filter(r=>r.kind===kind)
  const median=f=>group.map(f).sort((a,b)=>a-b)[4]
  assert(group.every(row=>row.valid && Math.abs(Object.values(row.profile).reduce((a,b)=>a+b,0)-row.ms)<0.005))
  console.log('分段中位毫秒',kind,JSON.stringify(Object.fromEntries(
    Object.keys(group[0].profile).map(key=>[key,median(r=>r.profile[key])]))))
}
