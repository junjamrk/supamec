import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { distribution } from './G2.mjs'

export function summarize(turns, tasks, real) {
  const completed = turns.filter(t => t.stop === 'completed' && t.status === 'completed')
  const elapsed = distribution(completed.map(t => t.elapsedMs))
  const timed = turns.filter(t => t.stop === 'timeout').length
  const calls = tasks.flatMap(t => t.calls)
  const acp = calls.filter(call => call.purpose === 'chief')
  const program = distribution(acp.filter(c => c.outcome === 'ok').map(c => c.elapsedMs))
  const recommend = (spread, censored) => real && spread.n && !spread.missing && !censored
    ? Math.max(1, Math.ceil(spread.max / 1000)) * 1000 : null
  return {
    幕僚: { 完整轮次: elapsed, 轮次总数: turns.length, 超时: timed, 其他未完整: turns.length - completed.length - timed,
      步数: distribution(completed.map(t => t.steps)) },
    程序: { 调用: distribution(calls.map(c => c.elapsedMs)), 幕僚调用: program,
      中断: calls.filter(c => c.outcome === 'interrupted').length },
    建议: real ? {
      前台毫秒参考: recommend(elapsed, timed || turns.length !== completed.length),
      程序幕僚毫秒参考: recommend(program, acp.length !== program.n),
    } : null,
    口径: '整轮按请求计，程序按单次调用计。分位用最近秩。参考值取能覆盖当天已完成样本的最小正整秒，出现截尾或缺项时留空。未改任何设定。小样本、工具和排队可能影响分布。',
  }
}

function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { sample: { type: 'boolean' } } })
  assert.equal(positionals.length, 1, '请指定 G2 证据目录')
  const read = key => JSON.parse(readFileSync(join(positionals[0], key + '.json'), 'utf8'))
  const chief = read('幕僚')
  const agent = read('ACP')
  const type = values.sample ? '回环' : '本人'
  assert(chief.type === type && agent.type === type, '本人和回环须分开')
  assert.equal(chief.day, agent.day)
  assert.equal(chief.timeZone, agent.timeZone)
  const content = { 类型: type, 日期: chief.day, 时区: chief.timeZone, ...summarize(chief.turns, agent.tasks, !values.sample) }
  const text = JSON.stringify(content, null, 2) + '\n'
  const dir = resolve(import.meta.dirname, '../../.audit/gap-fixes/G6', type)
  const file = join(dir, createHash('sha256').update(text).digest('hex').slice(0, 20) + '.json')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { writeFileSync(file, text, { mode: 0o600, flag: 'wx' }) }
  catch (error) { if (error.code !== 'EEXIST' || readFileSync(file, 'utf8') !== text) throw error }
  console.log(file)
}
if (import.meta.main) main()
