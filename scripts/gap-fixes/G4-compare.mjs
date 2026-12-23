import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

function pair(rows, first) {
  const chief = rows.filter(row => row.origin === 'owner' && row.purpose === 'chief')
  const found = chief.filter(row => row.seq >= first).slice(0, 2)
  assert.equal(found.length, 2, '缺少两个新的幕僚请求')
  if (first) assert.equal(found[0].seq, first, '起点必须是幕僚调用序号')
  const [a,b] = found
  assert(a.session && a.session === b.session && a.turn && b.turn && a.turn !== b.turn, '需要同会话内两个独立且各一步的幕僚请求')
  assert(a.channel && a.channel === b.channel, '两轮来源或模型不同')
  assert(found.every(item => item.outcome === 'ok' && item.measurement === 'measured' && item.input > 0 &&
    Number.isSafeInteger(item.cached) && item.cached >= 0 && item.input >= item.cached &&
    chief.filter(row => row.turn === item.turn).length === 1), '需要无重试的成功请求和实际用量')
  return found
}

function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    sample: { type: 'boolean' }, base: { type: 'string' }, from: { type: 'string' },
  } })
  const type = values.sample ? '回环' : '本人'
  const load = path => JSON.parse(readFileSync(join(path, '调用.json'), 'utf8'))
  if (positionals.length === 1) {
    const report = load(positionals[0])
    assert.equal(report.type, type, '本人和回环须分开')
    console.log(type, report.day, '逐次调用收据，输入已含缓存，未报或估算时不推算命中率。')
    console.log('序号\t用途\t输入\t命中\t缓存命中率\t耗时（毫秒）')
    const labels = { judge: '判断', digest: '摘读', deep: '精读', chief: '幕僚', assistant: '助手' }
    for (const item of report.items) {
      const { seq, stage, purpose, input, cached, cacheHitRatio, elapsedMs } = item
      const percent = cacheHitRatio == null ? '未报告' : (cacheHitRatio * 100).toFixed(3) + '%'
      console.log([seq, labels[stage ?? purpose] ?? '其他', input ?? '—', cacheHitRatio == null ? '—' : cached, percent, elapsedMs ?? '—'].join('\t'))
    }
    return
  }
  assert.equal(positionals.length, 2, '用法为 node scripts/gap-fixes/G4-compare.mjs 基线目录 [新版目录]')
  const [old, current] = positionals.map(load)
  assert(old.type === type && current.type === type, '本人和回环须分开')
  const end = old.items.at(-1).seq
  const before = pair(old.items, Number(values.base ?? 0))
  const after = pair(current.items.filter(row => row.seq > end), Number(values.from ?? 0))
  assert.equal(before[0].channel, after[0].channel, '基线与新版的提供方、模型或程序不同')
  assert(after.every(item => item.cacheHitRatio === item.cached / item.input), '新版未提供可靠的命中计数')
  if (!values.sample) assert([...before, ...after].every(item => item.sourceKind === 'metered'), '真实提供方需使用计量服务')
  const view = ({ seq, input, cached, cacheHitRatio }) => ({ 序号: seq, 总输入: input, 命中: cached, 占比: cacheHitRatio })
  const delta = before[1].cacheHitRatio == null ? null : (after[1].cacheHitRatio - before[1].cacheHitRatio) * 100
  const data = {
    类型: type, 通道: after[0].channel, 基线日期: old.day, 新版日期: current.day,
    基线: before.map(view), 新版: after.map(view), 第二轮变化百分点: delta,
    说明: '旧账本的零可能表示未提供。占比为空时不推算变化。回环计数不能证明真实命中。',
  }
  const text = JSON.stringify(data, null, 2) + '\n'
  const dir = resolve(import.meta.dirname, '../../.audit/gap-fixes/G4', type)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, createHash('sha256').update(text).digest('hex').slice(0, 20) + '.json')
  try { writeFileSync(file, text, { flag: 'wx', mode: 0o600 }) }
  catch (error) { if (error.code !== 'EEXIST' || readFileSync(file, 'utf8') !== text) throw error }
  console.log(file)
  assert(after[1].cached > 0, '第二轮实际命中为零，验收未通过')
}
main()
