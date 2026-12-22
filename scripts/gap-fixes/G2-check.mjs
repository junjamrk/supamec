import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { withDemo, until } from '../session-model/demo-driver.mjs'
import { addReader, demoReading, install } from '../connect-reading/check-wait.mjs'
import { ask } from '../connect-reading/check-limits.mjs'
import { replay } from '../connect-reading/check-day.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { signature } from '../connect-reading/traffic.mjs'

async function check(ctx) {
  const { rows, api, command, stateDir } = ctx
  const workday = process.argv.includes('--workday')
  if (workday) await replay(ctx)
  else await install(ctx)
  const reader = workday ? { kind: 'provider', ...rows("SELECT provider AS id, model FROM model_usage WHERE origin='reading' LIMIT 1")[0] } : await addReader(ctx)
  await api('models/connections/uses', 'PUT', { purpose: 'thinking', selected: reader })
  await ask(api)
  await ask(api)
  const { run } = await api('harness/runs', 'POST', { title: 'G2 离线回放' })
  const { session } = await api('harness/runs/' + run.runId + '/agents', 'POST',
    { specId: 'demo-researcher', prompt: 'G2-private-marker', autoStart: true })
  await until(() => rows("SELECT 1 FROM harness_events WHERE session_id=? AND kind='runtime.completed'", session.sessionId).length, 'ACP')
  if (!workday) await inject(command, [{ room: 'group', text: signature }])
  await until(() => rows('SELECT 1 FROM reading_items WHERE judged_at IS NOT NULL AND digest_at IS NOT NULL').length, '摘读', 20000)
  const calls = rows('SELECT * FROM model_usage ORDER BY seq')
  const events = rows('SELECT seq,kind FROM harness_events WHERE session_id=? ORDER BY seq', session.sessionId)
  const turns = rows("SELECT json_extract(response_json,'$.meter.elapsedMs') ms FROM durable_requests WHERE scope='chief_ask' AND status='completed'")
  console.log('回环各次调用', calls.map(c => [c.origin, c.purpose, c.stage, c.measurement, c.input, c.cached, c.output, c.elapsedMs]))
  console.log('幕僚计时', turns.map(r => r.ms), 'ACP 事件', events.map(r => r.kind))
  assert.equal(turns.length, 2)
  assert(calls.some(c => c.origin === 'reading'))
  assert(calls.some(c => c.provider === 'acp' && c.outcome === 'ok'))
  assert(calls.every(c => Number.isSafeInteger(c.elapsedMs) && c.elapsedMs >= 0), '已结算的调用缺少逐次耗时')
  const day = calls[0].day
  const guide = join(import.meta.dirname, 'G2.mjs')
  const invoke = (...args) => execFileSync(process.execPath, [guide, ...args], { encoding: 'utf8' }).trim()
  assert.match(invoke(), /只读/)
  const collect = () => invoke('--state', stateDir, '--day', day, '--sample')
  const location = collect()
  assert.equal(collect(), location)
  const read = file => readFileSync(join(location, file + '.json'), 'utf8')
  const reports = ['调用', '幕僚', 'ACP', '阅读收据']
  const data = reports.map(name => JSON.parse(read(name)))
  assert.doesNotMatch(JSON.stringify(data), /G2-private-marker|Reply 1462|远航发布|api-token|Bearer /)
  const [attempts, chief, acp, receipt] = data
  assert.equal(attempts.items.length, calls.length)
  assert.deepEqual(attempts.items.map(c => c.elapsedMs), calls.map(c => c.elapsedMs))
  assert.equal(chief.distribution.n, 2)
  assert.equal(chief.distribution.p95, Math.max(...turns.map(t => t.ms)))
  assert.deepEqual(acp.tasks[0].events.map(e => e.kind), events.map(e => e.kind))
  assert.equal(acp.tasks[0].complete, true)
  assert.equal(acp.tasks[0].calls[0].measurement, 'unreported')
  assert.equal(acp.tasks[0].calls[0].input, null)
  assert.deepEqual(receipt.totals, (await api('models/reading/receipts')).totals)
  assert.equal(receipt.totals.reading.messages, workday ? 102 : 1)
  assert.equal(rows('SELECT count(*) n FROM outbound_intents')[0].n, 0)
  console.log('回环输出目录', location)
  console.log('通过。逐次用量、幕僚分布、完整事件序列、阅读收据、重复运行、脱敏与零外发。')
}
await withDemo(demoReading, check)
