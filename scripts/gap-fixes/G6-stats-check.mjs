import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { summarize } from './G6-stats.mjs'

const folder = process.argv[2]
const read = file => JSON.parse(readFileSync(join(folder, file + '.json'), 'utf8'))
const run = (...args) => execFileSync(process.execPath, [join(import.meta.dirname, 'G6-stats.mjs'), folder, ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const location = run('--sample')
assert.equal(location, run('--sample'))
const output = JSON.parse(readFileSync(location, 'utf8'))
assert.equal(output.类型, '回环')
assert.equal(output.幕僚.完整轮次.n, read('幕僚').turns.length)
assert.equal(output.幕僚.完整轮次.p95, read('幕僚').distribution.p95)
assert.equal(output.程序.调用.n, read('ACP').tasks.flatMap(t => t.calls).length)
assert.equal(output.建议, null)
assert.throws(() => run(), /回环/)
console.log('复核通过', location, output)
function checkCensoring() {
  const complete = elapsedMs => ({ status: 'completed', stop: 'completed', steps: 1, elapsedMs })
  const tasks = [{ calls: [
    { purpose: 'assistant', elapsedMs: 123000, outcome: 'ok' },
    { purpose: 'chief', elapsedMs: 90001, outcome: 'ok' },
  ] }]
  const turns = Array.from({ length: 20 }, (_, i) => complete((i + 1) * 1000))
  const result = summarize(turns, tasks, true)
  assert.equal(result.幕僚.完整轮次.p50, 10000)
  assert.equal(result.幕僚.完整轮次.p95, 19000)
  assert.equal(result.建议.前台毫秒参考, 20000)
  assert.equal(result.建议.程序幕僚毫秒参考, 91000)
  for (const partial of [{ ...complete(45000), stop: 'timeout' }, complete(null), { status: 'in_flight' }]) {
    const blocked = summarize([...turns, partial], tasks, true)
    assert.equal(blocked.建议.前台毫秒参考, null)
    assert.equal(blocked.幕僚.完整轮次.n, 20)
    assert.equal(blocked.幕僚.完整轮次.p95, 19000)
  }
  const stopped = summarize([], [{ calls: [...tasks[0].calls, { purpose: 'chief', elapsedMs: 45000, outcome: 'interrupted' }] }], true)
  assert.equal(stopped.建议.前台毫秒参考, null)
  assert.equal(stopped.建议.程序幕僚毫秒参考, null)
  const fast = summarize([complete(0)], [], true)
  console.log('精度不足一毫秒的正时限参考', fast.建议.前台毫秒参考)
  assert.equal(fast.建议.前台毫秒参考, 1000)
  console.log('分位、缺项、截尾、未完成和程序分组通过。仅在内存检查计算，不导出本人记录。')
}
checkCensoring()
