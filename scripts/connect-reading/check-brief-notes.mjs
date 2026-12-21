// Issue notes are projections of changes made through the real API and worker.
// Faults below temporarily invalidate existing rows in the isolated demo only.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { listAutomationResults, getSession } from '../../core/api/routes/sessions.contract.ts'
import { until, withDemo } from '../session-model/demo-driver.mjs'
import { ask, budget, connect, meteredDemo } from './check-limits.mjs'
import { addReader, demoReading, install } from './check-wait.mjs'
import { inject } from './inject.mjs'
import { day } from './traffic.mjs'

const depth = 'models/reading/depth'
const sessionPath = id => 'sessions/' + encodeURIComponent(id)
const isDepth = line => line.note?.kind === 'depth'
const pending = list => list.filter(item => item.briefing && isDepth(item))
const issues = list => list.filter(item => item.kind === 'briefing' && item.readingLines?.some(isDepth))
const notes = list => list.flatMap(row => [row, ...(row.readingLines ?? [])]).filter(isDepth)
const ids = list => notes(list).map(line => line.note.id).sort()

async function verifyAccess(ctx, session, feed, expected) {
  const { root, stateDir } = ctx
  assert.equal(dirname(dirname(stateDir)), root)
  const db = new DatabaseSync(join(stateDir, 'super-agent.sqlite'), { timeout: 2000 })
  try {
    for (const [table, faults] of [
      ['reading_depth_changes', { session: 'missing', owner: 'other', reason: 'untrusted', interval_ms: -1 }],
      ['reading_items', {
        session: 'other', source: 'different', member: 'ref:slack/demo/participant/other',
        revision: 'expired', rules: 'withdrawn', rubric: 'invalid', judge_wait: 'permission', version: 'revoked',
        graph_wait: 'permission', digest_wait: 'permission', deep_wait: 'permission',
      }],
    ]) {
      const saved = db.prepare('SELECT rowid AS row_id,* FROM ' + table + ' WHERE session=?').all(session)
      assert(saved.length > 0)
      for (const [field, invalid] of Object.entries(faults)) {
        const update = db.prepare('UPDATE ' + table + ' SET ' + field + '=? WHERE rowid=?')
        try {
          for (const row of saved) update.run(invalid, row.row_id)
          assert.deepEqual(ids(await feed()), [], field)
        } finally {
          for (const row of saved) update.run(row[field], row.row_id)
        }
      }
    }
    assert.deepEqual(ids(await feed()), expected)
  } finally { db.close() }
  console.log('PASS wrong owner, invisible session, invalid reason or interval and withdrawn or mismatched reading evidence suppress notes')
}

await withDemo(demoReading, async ctx => {
  const { api, command, rows } = ctx
  await install(ctx)
  await addReader(ctx)
  const feed = async () => listAutomationResults.spec.response.parse(await api('routines/results')).items
  const detail = async id => getSession.spec.response.parse(await api(sessionPath(id)))
  const actions = () => rows(`SELECT
    (SELECT COUNT(*) FROM model_usage) calls,
    (SELECT COUNT(*) FROM push_log) notices,
    (SELECT COUNT(*) FROM personal_outbound_intents) intents,
    (SELECT COUNT(*) FROM outbound_intents) sends`)[0]
  const chatter = day.flatMap(wave => wave.rows).filter(row => row.text.includes('coffee'))
  for (let i = 0; i < 3; i++) {
    await inject(command, [chatter[i]], 60_000)
    await until(() => rows('SELECT 1 FROM reading_items WHERE digest_at IS NOT NULL').length === i + 1,
      'distinct quiet digest ' + (i + 1), 12000)
  }
  const [change] = rows('SELECT * FROM reading_depth_changes')
  assert.equal(change.reason, 'quiet')
  const { session } = change
  const conversation = (await detail(session)).session
  const before = actions()
  const pin = level => api(depth, 'PATCH', { session, level })
  assert.equal(pending(await feed()).length, 1)
  for (const level of ['judge', 'digest', 'judge', 'judge', null]) await pin(level)
  const list = await feed()
  const previews = pending(list)
  const expected = ids(list)
  assert.equal(previews.length, 5)
  assert.equal(new Set(expected).size, 5)
  assert.equal(rows('SELECT count(*) n FROM reading_depth_changes WHERE session=?', session)[0].n, 5)
  assert.deepEqual(previews.map(item => item.note.level), ['digest', 'judge', 'digest', 'judge', 'digest'])
  assert.deepEqual(previews.map(item => item.note.reason), ['quiet', 'pinned', 'pinned', 'pinned', 'quiet'])
  assert.equal(previews[0].text, previews[4].text)
  assert.equal(previews[1].text, previews[3].text)
  for (const item of previews) {
    assert.equal(item.id, item.note.id)
    assert.equal(item.title, conversation.title)
    assert.equal(item.sessionId, session)
    assert.equal(item.note.pinned, item.note.reason === 'pinned')
    assert.equal(item.note.intervalMs, item.note.pinned ? 1500 : 6000)
    assert(item.text.includes('阅读深度'))
  }
  assert.deepEqual(ids(await feed()), expected)
  await verifyAccess(ctx, session, feed, expected)
  console.log('PASS three low-yield windows, manual pin, repeated pin and unpin produce exactly five stable IDs, including two pairs of identical text')

  const routine = (await api('routines')).items.find(row => row.match?.builtin === 'briefing')
  const run = () => api('routines/' + routine.routineId + '/run', 'POST', {})
  assert.equal((await run()).result.state, 'completed')
  await run()
  const first = await feed()
  const [issue] = issues(first)
  assert.equal(issues(first).length, 1)
  assert.deepEqual(pending(first), [])
  assert.deepEqual(ids(first), expected)
  const chief = async () => (await detail(issue.sessionId)).results
  assert.deepEqual(ids(await chief()), expected)
  assert.equal(issue.text, issue.lines.map(line => line.title + ' · ' + line.text).join('\n'))
  assert.deepEqual(ids((await detail(session)).results), [])
  const latest = async () => (await api('digest/latest')).sections.brief.map(item => item.id).filter(id => id.startsWith('depth-')).sort()
  assert.deepEqual(await latest(), expected)
  assert.equal(rows("SELECT 1 FROM automation_results WHERE instr(content,'depth-')>0").length, 0)
  assert.equal(rows("SELECT 1 FROM unified_briefings WHERE instr(payload_json,'depth-')>0").length, 0)
  assert.deepEqual(actions(), before)
  console.log('PASS one covering issue despite repeated runs, linked in Chief and manual owner digest, no persistent copy, notification or extra model call')

  await pin('rules')
  const [next] = pending(await feed())
  assert.equal(next.note.level, 'rules')
  assert(!expected.includes(next.id))
  assert.deepEqual(ids(await chief()), expected)
  await inject(command, [], 25 * 3600_000)
  assert.deepEqual(ids(pending(await feed())), [next.id])
  assert.deepEqual(await latest(), [next.id])
  await run()
  const all = [...expected, next.id].sort()
  const second = await feed()
  assert.equal(issues(second).length, 2)
  assert.deepEqual(ids(second), all)
  assert.deepEqual(ids(await chief()), all)
  assert.deepEqual(ids([issues(second)[0]]), [next.id])
  assert.deepEqual(ids([issues(second)[1]]), expected)
  assert.equal(issues(second)[1].id, issue.id)
  assert.deepEqual(await latest(), [next.id])
  assert.deepEqual(actions(), before)
  console.log('PASS new changes wait 25 hours for the next issue and never move earlier notes between issues')

  const mute = muted => api(sessionPath(session), 'PATCH', { muted })
  await mute(true)
  assert.deepEqual(ids(await feed()), [])
  assert.deepEqual(ids(await chief()), [])
  assert.deepEqual(await latest(), [])
  await mute(false)
  assert.deepEqual(ids(await feed()), all)
  assert.equal((await detail(session)).session.level, conversation.level)
  await command('restart')
  await until(async () => ids(await feed()).length === all.length, 'restored depth receipts')
  assert.deepEqual(ids(await feed()), all)
  assert.deepEqual(ids(await chief()), all)
  await command('receipts')
  assert.deepEqual(JSON.parse(readFileSync(join(ctx.stateDir, 'receipts.json'), 'utf8')), [])
  await api('sources/slack.user/disconnect', 'POST', {})
  assert.deepEqual(ids(await feed()), [])
  assert.deepEqual(ids(await chief()), [])
  assert.deepEqual(await latest(), [])
  assert.equal(rows('SELECT 1 FROM reading_depth_changes WHERE session=?', session).length, 0)
  console.log('PASS mute hides both views, restore and restart preserve IDs, unchanged autonomy and no send, disconnect removes all linked notices')
})

const aggregate = list => list.flatMap(row => [row, ...(row.readingLines ?? [])])
  .filter(row => row.note?.kind === 'usage' || row.note?.kind === 'limit')
const daily = list => aggregate(list).filter(row => row.note.kind === 'usage')
const changes = list => aggregate(list).filter(row => row.note.kind === 'limit')
const noteIds = list => aggregate(list).map(row => row.note.id).sort()
function compareDaily(line, report) {
  assert.equal(line.sessionId, '')
  assert.equal(line.note.day, report.through)
  assert.equal(line.title, report.through + ' 模型用量')
  for (const role of ['reading', 'owner']) {
    const fields = Object.entries(line.note[role])
    assert(fields.length >= 11)
    for (const [name, value] of fields) assert.equal(value, report.totals[role][name], role + ' ' + name)
  }
}

await withDemo(meteredDemo, async ctx => {
  const { api, rows, command } = ctx
  const { counts, set, view } = budget(ctx)
  const feed = async () => listAutomationResults.spec.response.parse(await api('routines/results')).items
  const report = () => api('models/reading/receipts')
  const quiet = () => rows(`SELECT
    (SELECT COUNT(*) FROM model_usage) calls,
    (SELECT COUNT(*) FROM push_log) notices,
    (SELECT COUNT(*) FROM personal_outbound_intents) intents,
    (SELECT COUNT(*) FROM outbound_intents) sends`)[0]
  await connect(ctx)
  assert.deepEqual(aggregate(await feed()), [])
  const chatter = day.flatMap(wave => wave.rows).find(row => row.text.includes('coffee'))
  await inject(command, [chatter])
  await until(() => counts().digest === 1, 'one complete quiet reading window', 10000)
  await ask(api)
  const usage = await report()
  assert(usage.totals.reading.calls >= 2)
  assert(usage.totals.owner.calls >= 1)
  const spent = (await view()).used
  const before = quiet()
  const sequence = ['no_deep', 'slow', 'judge', 'rules']
  for (const [index, ratio] of [0.5, 0.64, 0.75, 1].entries()) {
    await set({ dailyTokens: Math.floor(spent / ratio) })
    assert.equal((await view()).mode, sequence[index])
  }
  for (const paused of [true, true, false, false]) await set({ paused })
  await set({ dailyTokens: 500000 })
  const preview = await feed()
  const lines = changes(preview).reverse()
  assert.deepEqual(lines.map(line => line.note.mode), [...sequence, 'paused', 'full', 'full'])
  assert.deepEqual(lines.filter(line => !line.note.pool).map(line => line.note.reason), ['pause', 'resume'])
  assert(lines.filter(line => line.note.pool).every(line => line.note.pool === 'metered' && line.note.lane === 'live' && line.note.used === spent))
  assert(aggregate(preview).every(row => row.sessionId === '' && row.note.id === row.id && row.briefing))
  assert.equal(daily(preview).length, 1)
  compareDaily(daily(preview)[0], usage)
  assert.deepEqual(quiet(), before)
  const original = noteIds(preview)
  assert.equal(original.length, new Set(original).size)
  console.log('PASS all four reductions, one global pause and resume across pools, full recovery, one private daily usage preview', JSON.stringify(daily(preview)[0].note))
  const routine = (await api('routines')).items.find(row => row.match?.builtin === 'briefing')
  const run = () => api('routines/' + routine.routineId + '/run', 'POST', {})
  assert.equal((await run()).result.state, 'completed')
  await run()
  const published = await feed()
  assert.deepEqual(noteIds(published), original)
  const first = published.find(item => item.kind === 'briefing' && daily([item]).length)
  assert.deepEqual(noteIds([first]), original)
  const chief = async () => getSession.spec.response.parse(await api(sessionPath(first.sessionId))).results
  assert.deepEqual(noteIds(await chief()), original)
  assert.deepEqual(quiet(), before)
  const serialized = () => rows(`SELECT
    (SELECT COUNT(*) FROM automation_results WHERE instr(content,'usage-')>0 OR instr(content,'limit-')>0) results,
    (SELECT COUNT(*) FROM unified_briefings WHERE instr(payload_json,'usage-')>0 OR instr(payload_json,'limit-')>0) digests`)[0]
  const manual = await api('digest/latest')
  const listed = manual.sections.brief.map(item => item.id).filter(id => original.includes(id)).sort()
  assert.deepEqual(listed, original)
  assert.deepEqual({ ...serialized() }, { results: 0, digests: 0 })
  assert.deepEqual(quiet(), before)
  console.log('PASS one covering issue and manual projection, no saved text, model call, notification or external delivery')

  await ask(api)
  const updated = await feed()
  const latest = await report()
  assert(latest.totals.owner.calls > usage.totals.owner.calls)
  assert.deepEqual(noteIds(updated), original)
  compareDaily(daily(updated)[0], latest)
  assert.equal(updated.find(item => daily([item]).length).id, first.id)
  await inject(command, [], 25 * 3600_000)
  await ask(api)
  const next = await feed()
  assert.equal(daily(next).length, 2)
  const pendingDay = daily(next).find(row => row.briefing)
  compareDaily(pendingDay, await report())
  assert(!original.includes(pendingDay.note.id))
  assert.deepEqual(noteIds(await chief()), original)
  const after = quiet()
  await run()
  await run()
  const all = [...original, pendingDay.note.id].sort()
  assert.deepEqual(noteIds(await feed()), all)
  assert.deepEqual(noteIds(await chief()), all)
  assert.deepEqual(quiet(), after)
  await command('restart')
  assert.deepEqual(noteIds(await feed()), all)
  assert.deepEqual(noteIds(await chief()), all)
  assert.deepEqual({ ...serialized() }, { results: 0, digests: 0 })
  await command('receipts')
  assert.deepEqual(JSON.parse(readFileSync(join(ctx.stateDir, 'receipts.json'), 'utf8')), [])
  console.log('PASS same-day usage updates the existing ID, next-day usage gets its own issue, restart preserves both exactly once')
})
