import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { formatAttentionDay } from '../../core/proactivity/attention-math.ts'
import { cacheHitRatioSQL } from '../../core/model/usage.ts'
import { readingReceipts } from '../../core/reading/receipts.ts'
import { resolveMecPaths } from '../../core/storage/paths.ts'

const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 20)
const byTime = (a, b) => a - b

export function distribution(samples) {
  const values = samples.filter(Number.isSafeInteger).sort(byTime)
  const n = values.length
  const rank = p => n ? values[Math.ceil(n * p) - 1] : null
  return { n, missing: samples.length - n, p50: rank(.5), p95: rank(.95), max: rank(1) }
}

function chiefTurns(db, owner, day, zone) {
  const midnight = Date.parse(day + 'T00:00:00Z')
  const turns = db.prepare(`SELECT created_at AS at, status,
    json_extract(response_json,'$.meter.elapsedMs') AS elapsedMs,
    json_extract(response_json,'$.meter.turns') AS steps,
    json_extract(response_json,'$.stoppedReason') AS stop
    FROM durable_requests WHERE owner=? AND scope='chief_ask'
    AND created_at BETWEEN ? AND ? ORDER BY created_at, rowid`)
    .all(owner, midnight - 86400000, midnight + 172800000)
    .filter(t => formatAttentionDay(t.at, zone) === day)
  return { turns, distribution: distribution(turns.map(t => t.elapsedMs)) }
}

function workday(db, day, zone, owner) {
  const reported = db.prepare("SELECT 1 FROM pragma_table_info('model_usage') WHERE name='cacheReported'").get()
  const ratio = reported ? cacheHitRatioSQL : "CASE WHEN measurement='measured' AND cached>0 AND input>0 THEN 1.0*cached/input END"
  const turn = db.prepare(`SELECT request_id FROM durable_requests WHERE owner=? AND scope='chief_ask' AND status='completed'
    AND session_id=? AND ? BETWEEN created_at AND updated_at AND json_extract(response_json,'$.meter.turns')=1 LIMIT 2`)
  const raw = db.prepare(`SELECT seq, at, origin, purpose, stage, lane, role, provider, program, model,
    sourceKind, session, outcome, measurement, input, cached, output, costUsd, elapsedMs, ${ratio} AS cacheHitRatio
    FROM model_usage WHERE owner=? AND day=? ORDER BY seq`).all(owner, day)
  if (!raw.length) throw Error('这天没有用量记录。请核对日期、本人和 Core 的状态目录。')
  if (raw.some(r => formatAttentionDay(r.at, zone) !== day)) throw Error('时区与账本日期不符。用 --zone 指定幕僚的时区。')
  const purposes = new Map()
  const sessions = new Map()
  const items = raw.map(({ session, provider, model, program, ...row }) => {
    const item = { ...row, channel: fingerprint([provider, model, program]) }
    if (row.origin === 'owner' && row.purpose === 'chief' && session) {
      item.session = fingerprint([owner, session])
      const turns = turn.all(owner, session, row.at)
      if (turns.length === 1) item.turn = fingerprint([owner, session, turns[0].request_id])
    }
    if (row.measurement === 'unreported') item.input = item.cached = item.output = null
    const key = JSON.stringify([row.origin, row.purpose, row.stage])
    if (!purposes.has(key)) purposes.set(key, [])
    purposes.get(key).push(item)
    if (provider === 'acp' && session && row.origin === 'owner') {
      if (!sessions.has(session)) sessions.set(session, [])
      sessions.get(session).push(item)
    }
    return item
  })
  const groups = [...purposes.values()].map(group => {
    const { origin, purpose, stage } = group[0]
    return { origin, purpose, stage, calls: group.length, elapsedMs: distribution(group.map(g => g.elapsedMs)) }
  })
  const timeline = db.prepare(`SELECT e.seq, e.created_at AS at, e.kind FROM harness_events e
    JOIN runs r ON e.run_id=r.run_id WHERE r.owner=? AND e.session_id=? ORDER BY e.seq`)
  const tasks = [...sessions].map(([session, calls]) => {
    const events = timeline.all(owner, session)
    const start = events.findIndex(e => ['session.spawned','session.started','session.forked'].includes(e.kind))
    const end = events.findLastIndex(e => e.kind === 'runtime.completed')
    return { calls, events, complete: start >= 0 && end > start && calls.some(c => c.outcome === 'ok') }
  })
  const receipt = readingReceipts({ db, owner, day: () => day }, { days: '1' })
  receipt.items = receipt.items.map(row => ({ ...row, source: row.source && fingerprint(row.source) }))
  receipt.models = receipt.models.map(fingerprint)
  const chief = chiefTurns(db, owner, day, zone)
  const missing = [
    !chief.distribution.n && '幕僚回合',
    !tasks.some(t => t.complete) && '完成的 ACP 任务',
    !receipt.totals.reading.messages && '来源阅读',
    items.some(c => c.elapsedMs == null) && '未结算或无耗时的调用',
  ].filter(Boolean)
  return { 调用: { items, groups, missing }, 幕僚: chief, ACP: { tasks }, 阅读收据: receipt }
}

export function collect({ day, owner, state, zone, sample = false }) {
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || new Date(day).toISOString().slice(0, 10) !== day) throw Error('日期应为 YYYY-MM-DD')
  const timeZone = new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone
  const db = new DatabaseSync(resolveMecPaths({ stateDir: state }).dbPath, { readOnly: true, timeout: 3000 })
  try {
    db.exec('PRAGMA query_only=ON; BEGIN')
    if (!owner) {
      const owners = db.prepare('SELECT DISTINCT owner FROM model_usage WHERE day=? LIMIT 2').all(day)
      if (owners.length > 1) throw Error('当天有多个本人，请用 --owner 指定。')
      owner = owners[0]?.owner ?? ''
    }
    const data = workday(db, day, timeZone, owner)
    const type = sample ? '回环' : '本人'
    const root = resolve(import.meta.dirname, '../../.audit/gap-fixes/G2', type, day, fingerprint([timeZone, data]))
    mkdirSync(root, { recursive: true, mode: 0o700 })
    for (const [name, result] of Object.entries(data)) {
      const path = join(root, name + '.json')
      const text = JSON.stringify({ type, day, timeZone, ...result }, null, 2) + '\n'
      try { writeFileSync(path, text, { mode: 0o600, flag: 'wx' }) }
      catch (e) {
        if (e.code !== 'EEXIST' || readFileSync(path, 'utf8') !== text) throw e
      }
    }
    return { root, missing: data.调用.missing }
  } finally { db.close() }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    state: { type: 'string' }, day: { type: 'string' }, zone: { type: 'string' }, owner: { type: 'string' },
    sample: { type: 'boolean' }, help: { type: 'boolean' },
  } })
  if (!values.day || values.help) console.log(readFileSync(join(import.meta.dirname, 'G2.md'), 'utf8'))
  else {
    const { root, missing } = collect(values)
    console.log(root)
    if (missing.length) {
      console.error('收据还不完整。请核对' + missing.join('、'))
      process.exitCode = 2
    }
  }
}
