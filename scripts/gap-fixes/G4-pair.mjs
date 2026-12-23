import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { withDemo } from '../session-model/demo-driver.mjs'
import { addReader, demoReading } from '../connect-reading/check-wait.mjs'
import { ask } from '../connect-reading/check-limits.mjs'
import { collect } from './G2.mjs'

await withDemo(demoReading, async ctx => {
  const { api, rows, stateDir: state } = ctx
  const selected = await addReader(ctx)
  await api('models/connections/uses', 'PUT', { purpose: 'thinking', selected })
  const pair = async () => {
    await ask(api)
    await ask(api)
    const day = rows('SELECT day FROM model_usage LIMIT 1')[0].day
    return collect({ state, day, sample: true }).root
  }
  const base = await pair()
  const next = await pair()
  const items = JSON.parse(readFileSync(join(next, '调用.json'), 'utf8')).items
  console.log('回环脱敏行', items)
  assert.equal(items.length, 4)
  assert(items.every(i => i.session && i.session === items[0].session && i.turn && i.cacheHitRatio === i.cached / i.input))
  assert.equal(new Set(items.map(i => i.turn)).size, 4)
  const compare = (a,b,...args) => execFileSync(process.execPath, [join(import.meta.dirname, 'G4-compare.mjs'), a, b, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const printed = execFileSync(process.execPath, [join(import.meta.dirname, 'G4-compare.mjs'), next, '--sample'], { encoding: 'utf8' })
  assert.match(printed, /缓存命中率/)
  for (const item of items) assert(printed.includes((item.cacheHitRatio * 100).toFixed(3) + '%'))
  console.log(printed)
  const result = compare(base, next, '--sample')
  const evidence = JSON.parse(readFileSync(result, 'utf8'))
  assert.equal(evidence.新版[1].序号, 4)
  assert.equal(evidence.基线[1].序号, 2)
  assert.equal(evidence.新版[1].占比, items[3].cacheHitRatio)
  assert.throws(() => compare(base, next), /回环/)
  assert.throws(() => compare(base, base, '--sample'), /两个/)
  assert.equal(compare(base, next, '--sample'), result)
  console.log('回环证据', result, evidence)
  console.log('通过。不同请求、同会话、相同提供方和模型，每一组各两轮。拒绝重叠及回环冒用。')
})
