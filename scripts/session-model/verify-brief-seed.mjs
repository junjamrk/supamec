import assert from 'node:assert/strict'
import { withDemo } from './demo-driver.mjs'
import { evaluateCronMatch, nextScheduledMinute } from '../../core/proactivity/scheduler/cron.ts'

for (const [expr, from, zone, expected] of [
  ['09:00,13:30,18:30', '2026-12-18T01:00:00Z', 'Asia/Singapore', '2026-12-18T05:30:00Z'],
  ['09:00,13:30,18:30', '2026-12-18T10:30:23Z', 'Asia/Singapore', '2026-12-19T01:00:00Z'],
  ['02:30', '2025-03-09T05:00:00Z', 'America/New_York', '2025-03-10T06:30:00Z'],
  ['30 1 * * *', '2025-11-02T05:41:15Z', 'America/New_York', '2025-11-02T06:30:00Z'],
  ['0 8 31 * *', '2026-02-01T10:12:00Z', 'UTC', '2026-02-28T08:00:00Z'],
  ['15 11 29 2 *', '2096-03-01T00:12:00Z', 'UTC', '2104-02-29T11:15:00Z'],
  ['0 10 * * 1-5', '2026-12-18T10:00:00Z', 'UTC', '2026-12-21T10:00:00Z'],
  ['@every 30m', '2026-03-06T10:15:30Z', 'Asia/Kathmandu', '2026-03-06T10:30:00Z'],
]) {
  const at = nextScheduledMinute(expr, Date.parse(from), zone)
  assert.equal(at, Date.parse(expected), expr)
  assert.equal(evaluateCronMatch(expr, at, zone).matches, true)
  console.log('PASS', expr, zone, from, '→', new Date(at).toISOString())
}
assert.equal(nextScheduledMinute('invalid', Date.now(), 'UTC'), undefined)
assert.equal(nextScheduledMinute('59 23 31 2 *', Date.now(), 'UTC'), undefined)

for (const mode of ['disabled', 'empty', 'custom']) {
  await withDemo(['--verify-sources', '--brief-' + mode], async ({ api, command }) => {
    const current = async () => {
      const rows = (await api('routines')).items.filter(r => r.match?.builtin === 'briefing')
      assert.equal(rows.length, 1)
      return rows[0]
    }
    const checkPreview = async row => {
      const preview = await api('routines/results')
      if (row.state === 'paused') assert.equal(preview.nextBriefingAt, undefined)
      else {
        assert(preview.nextBriefingAt > Date.now() - 1000)
        assert.equal(evaluateCronMatch(row.scheduleExpr, preview.nextBriefingAt, row.match.timeZone).matches, true)
      }
    }
    const first = await current()
    await checkPreview(first)
    console.log(mode, first.state, first.scheduleExpr)
    assert.equal(first.state, mode === 'custom' ? 'active' : 'paused')
    if (mode === 'custom') assert.equal(first.scheduleExpr, '08:34,11:15')
    const state = first.state === 'active' ? 'paused' : 'active'
    await api('routines/' + first.routineId, 'PATCH', { state })
    await command('restart')
    const next = await current()
    assert.equal(next.routineId, first.routineId)
    assert.equal(next.state, state)
    await checkPreview(next)
    assert.equal(next.scheduleExpr, first.scheduleExpr)
  })
}
console.log('PASS initial briefing settings and explicit owner changes across restart.')
