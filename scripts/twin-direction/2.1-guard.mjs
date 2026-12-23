import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readFileSync } from 'node:fs'
import { measure } from './agent-benchmark.mjs'

async function main() {
  const rows=await measure({pairs:1,variant:'missing'})
  assert(rows.every(r=>r.input===null && r.output===null && r.cached===null))
  console.log('没有单次回执时保留空值，忽略累计的 9999。')
  await assert.rejects(measure({pairs:1,variant:'wrong'}),/invalid_decision/u)
  console.log('拒绝不属于本题的旧答案。')
  const entry='scripts/twin-direction/2.1-owner.mjs'
  assert.equal(spawnSync(process.execPath,[entry]).status,64)
  const log=join(tmpdir(),'check-owner.jsonl')
  const result=spawnSync(process.execPath,[entry,'--run-real',process.execPath,
    join(process.cwd(),'scripts/twin-direction/check-peer.mjs'),log,'normal'],{encoding:'utf8',timeout:30000})
  assert.equal(result.status,0,result.stderr)
  const seen=readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line))
  assert.equal(seen.length,11)
  assert.equal(new Set(seen.map(row=>row.pid)).size,6)
  console.log('本人入口缺参数拒绝启动，指定临时替身后通过 11 轮检查。')
}

await main()
