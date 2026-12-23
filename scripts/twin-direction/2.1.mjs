import assert from 'node:assert/strict'
import { measure } from './agent-benchmark.mjs'

async function main() {

  const result = await measure({ pairs: 11 })
  const cold = result.filter(r => r.kind === 'fresh')
  const hot = result.filter(r => r.kind === 'resident')
  const cli = result.filter(r => r.kind === 'cli')
  for (const group of [cold, hot, cli]) {
    assert.equal(group.length, 11)
    assert.equal(new Set(group.map(r=>r.pid)).size,group===hot?1:11)
    assert.equal(new Set(group.map(r=>r.id)).size,11)
    for (const row of group) {
      assert.ok(row.ms>0 && row.valid)
      assert.ok(row.input>0 && row.output>0 && row.cached===0)
      assert.equal(row.input,cold[row.index].input)
      assert.equal(row.output,cold[row.index].output)
      assert.equal(row.checksum,cold[row.index].checksum)
      assert.equal(row.turn,group===hot?row.index+2:1)
    }
  }
  assert.equal(new Set(result.map(r=>r.receipt)).size,result.length)
  assert.equal(result.length,34)
  assert.equal(result.find(r=>r.kind==='first').pid,hot[0].pid)
  console.log('每轮答案、消息指纹、用量回执、进程数和会话轮次都已核对。')
}

await main()
