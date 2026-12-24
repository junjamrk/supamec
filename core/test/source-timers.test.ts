import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { TimerPlanner } from '../proactivity/scheduler/timer-plan.ts'
import { TimerService } from '../proactivity/scheduler/timers.ts'
import { UnifiedInbox } from '../connectors/unified-inbox.ts'
import { Store } from '../storage/store.ts'
import { readingSource } from './reading-source-fixture.ts'
import { sourceEngine } from './source-engine-fixture.ts'

const MINUTE = 60_000, HOUR = 60 * MINUTE

describe('timers hang off matters', () => {
  it('reminds the owner shortly before a deadline, once, and not at all when the matter closed first', async t => {
    const { adapter } = readingSource('早', 'dm')
    const engine = await sourceEngine(t, adapter, { alerts: true })
    await engine.presence({ locked: false })
    const alerts = await engine.listen()
    const ledger = new UnifiedMatterLedger(engine.db)
    const now = engine.clock.now().getTime()
    const open = (title: string) => ledger.upsertMatter({ owner: engine.owner, title, status: 'pending_owner', dueAtMs: now + 30 * MINUTE, nowMs: now }).matterId
    const kept = open('交合同'), closed = open('订会议室')
    await engine.settle(2 * MINUTE)
    const timers = () => engine.db.prepare("SELECT matter_id, status FROM timers WHERE kind = 'reminder' ORDER BY matter_id").all().map(row => ({ ...row }))
    assert.deepEqual(timers(), [kept, closed].sort().map(matter_id => ({ matter_id, status: 'scheduled' })))
    ledger.resolveMatter({ owner: engine.owner, matterId: closed, reason: 'completed', nowMs: engine.clock.now().getTime() })
    await engine.settle(12 * MINUTE)
    assert.equal(alerts.length, 0, 'too early')
    await engine.settle(10 * MINUTE)
    assert.deepEqual(alerts.map(alert => alert.kind), ['deadline'])
    assert.equal(timers().find(row => row.matter_id === closed)?.status, 'cancelled_with_matter')
  })

  it('chases an unanswered matter after two quiet days, says how late it is, and starts over when something happens', () => {
    const store = new Store(':memory:')
    const start = Date.parse('2026-12-01T09:00:00Z')
    const timers = new TimerService(store.rawDb), planner = new TimerPlanner(store.rawDb, timers, 'me')
    const ledger = new UnifiedMatterLedger(store.rawDb), inbox = new UnifiedInbox(store.rawDb)
    const matterId = ledger.upsertMatter({ owner: 'me', title: '等报价', status: 'waiting_other', nowMs: start }).matterId
    planner.planMatters(start)
    assert.deepEqual(timers.fireDueTimers('me', inbox, start + 47 * HOUR), [])
    ledger.upsertMatter({ owner: 'me', matterId, title: '等报价', summary: '说明天给', nowMs: start + 47 * HOUR })
    planner.planMatters(start + 47 * HOUR)
    assert.deepEqual(timers.fireDueTimers('me', inbox, start + 60 * HOUR), [], 'news restarted the wait')

    const woke = start + 47 * HOUR + 50 * HOUR
    const [fired] = timers.fireDueTimers('me', inbox, woke)
    assert.equal(fired?.matterId, matterId)
    const { payload } = inbox.getEntry(fired!.inboxId)!
    assert.equal(payload.kind === 'timer_due' && payload.instructions, 'Late by 2h 0m')
    planner.planMatters(woke)
    assert.deepEqual(timers.fireDueTimers('me', inbox, woke + 72 * HOUR), [], 'the same silence is chased once')
    store.close()
  })
})
