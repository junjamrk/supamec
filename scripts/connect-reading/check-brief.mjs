import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { until, withDemo } from '../session-model/demo-driver.mjs'
import { addReader, demoReading, install } from './check-wait.mjs'
import { inject } from './inject.mjs'
import { moved, decisionFor } from './traffic.mjs'

const summary = decisionFor(moved).change

// Faults apply only to an isolated, live record. Never manufacture positive
// results. The daemon must hide the original and recover when the fault clears.
async function staleRows({ root, stateDir }, preview) {
  assert.equal(dirname(dirname(stateDir)), root)
  const db = new DatabaseSync(join(stateDir, 'super-agent.sqlite'), { timeout: 2000 })
  try {
    const fact = db.prepare("SELECT rowid id,* FROM reading_findings WHERE kind='brief' AND summary=?").get(summary)
    const item = db.prepare('SELECT rowid id,* FROM reading_items WHERE scope=? AND version=? AND event=?')
      .get(fact.scope, fact.version, fact.event)
    for (const [table, row, faults] of [
      ['reading_items', item, {
        member: 'ref:slack/demo/participant/another', source: 'foreign', session: 'other-session',
        rules: 'withdrawn', revision: 'superseded', lane: 'history', rubric: 'old', digest_call: 'wrong-call',
      }],
      ['reading_findings', fact, {
        target: 'linked', owner: 'foreign', quote: 'not in the original', recorded: fact.recorded - 25 * 3600_000,
      }],
    ]) {
      for (const [column, invalid] of Object.entries(faults)) {
        const change = value => db.prepare('UPDATE ' + table + ' SET ' + column + '=? WHERE rowid=?').run(value, row.id)
        change(invalid)
        try { assert.equal(await preview(), 0, column) } finally { change(row[column]) }
      }
    }
    const grant = version => {
      db.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON')
      db.prepare('UPDATE reading_findings SET version=? WHERE event=?').run(version, fact.event)
      db.prepare('UPDATE reading_items SET version=? WHERE rowid=?').run(version, item.id)
      db.exec('COMMIT')
    }
    grant('withdrawn-installation')
    try { assert.equal(await preview(), 0, 'expired grant') } finally { grant(item.version) }
    assert.equal(await preview(), 1)
  } finally { db.close() }
  console.log('PASS wrong account, grant, source, owner, session, revision, rubric, call, quote, target, history and stale day all hidden')
}

await withDemo(demoReading, async ctx => {
  const { api, rows, command, stateDir } = ctx
  const list = async () => (await api('routines/results')).items
  const findings = () => rows(`SELECT i.session,f.summary FROM reading_findings f JOIN reading_items i
    USING(owner,scope,version,event) WHERE f.kind='brief' AND f.target='' AND f.summary=?`, summary)
  const entry = item => item.text === summary
  const pending = items => items.filter(item => item.briefing && entry(item))
  const published = items => items.filter(item => item.kind === 'briefing').flatMap(item => item.readingLines ?? []).filter(entry)
  const session = id => 'sessions/' + encodeURIComponent(id)
  await install(ctx)
  await addReader(ctx)
  await inject(command, [{ room: 'group', text: moved }])
  await until(() => rows("SELECT 1 FROM reading_items WHERE next_digest IS NOT NULL").length, 'live judgment')
  await inject(command, [], 3000)
  await until(() => findings().length, 'live digest', 18000)
  const [finding] = findings()
  assert.equal(findings().length, 1)
  const source = session(finding.session)
  const [preview] = pending(await list())
  assert.equal(preview?.sessionId, finding.session)
  const digest = await api('digest/latest')
  assert.equal(digest.sections.brief.filter(row => row.title === summary).length, 1)
  assert(digest.text.includes(' · 简报 ' + digest.counts.brief + ' · '))
  assert.equal(digest.unified_briefing.sections.funnel_brief.filter(row => row.title === summary).length, 1)
  assert.equal(rows("SELECT 1 FROM unified_briefings WHERE instr(payload_json,?)>0", summary).length, 0)
  assert.equal(pending(await list()).length, 1)
  console.log('PASS live reading → one linked preview and one finding in each owner digest projection')
  await staleRows(ctx, async () => pending(await list()).length)
  const routine = (await api('routines')).items.find(item => item.match?.builtin === 'briefing')
  const run = () => api('routines/' + routine.routineId + '/run', 'POST', {})
  const actions = () => rows(`SELECT (SELECT count(*) FROM model_usage) calls, (SELECT count(*) FROM push_log) notices,
    (SELECT count(*) FROM unified_briefings) digests,
    (SELECT count(*) FROM personal_outbound_intents) personal, (SELECT count(*) FROM outbound_intents) sends`)
  const before = actions()
  assert.equal((await run()).result.state, 'completed')
  await run()
  const feed = await list()
  const issue = feed.find(item => published([item]).length)
  const chief = session(issue.sessionId)
  const report = async () => (await api(chief)).results
  const linked = [{ sessionId: finding.session, title: preview.title, text: summary }]
  assert.deepEqual(published(feed), linked)
  assert(!JSON.stringify(issue.lines).includes(summary))
  assert(!issue.text.includes(summary))
  assert.deepEqual(published(await report()), linked)
  assert.deepEqual(pending(feed), [])
  assert.equal(issue.text, issue.lines.map(item => item.title + ' · ' + item.text).join('\n'))
  assert.equal(rows("SELECT 1 FROM automation_results WHERE instr(content,?)>0", summary).length, 0)
  assert.deepEqual(actions(), before)
  const latest = async () => (await api('digest/latest')).sections.brief.filter(row => row.title === summary).length
  assert.equal(await latest(), 1)
  await command('receipts')
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, 'receipts.json'), 'utf8')), [])
  console.log('PASS two real runs → one source link in the briefing and chief session, no persisted copy, added model call, notification or delivery')
  await api(source, 'PATCH', { muted: true })
  assert.deepEqual(published(await list()), [])
  assert.deepEqual(published(await report()), [])
  assert.equal(await latest(), 0)
  await api(source, 'PATCH', { muted: false })
  assert.deepEqual(published(await list()), linked)
  await command('restart')
  await until(async () => published(await list()).length === 1, 'restored grant')
  assert.deepEqual(published(await report()), linked)
  await api('sources/slack.user/disconnect', 'POST', {})
  assert.deepEqual(published(await list()), [])
  assert.deepEqual(published(await report()), [])
  console.log('PASS muting hides the row in both views, restart restores only once, disconnect revokes both views')
})
