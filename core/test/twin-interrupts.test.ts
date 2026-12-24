import assert from 'node:assert/strict'
import { it } from 'node:test'
import type { Change, Ref } from '../domain.ts'
import { notifyReadOnlyRequest } from '../bootstrap/alert-outbox.ts'
import { VirtualClock } from '../clock.ts'
import { InboxSourceRuntime } from '../connectors/inbox-runtime.ts'
import { AgentJudge } from '../reading/agent-judge.ts'
import { decodeChat } from '../reading/codecs.ts'
import type { DecisionRequest } from '../reading/decision.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { nextBriefingAt, seedAutomations } from '../proactivity/automation-catalog.ts'
import { RoutineScheduler } from '../proactivity/routines.ts'
import { sessionId } from '../sessions/model.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { sessionStreams } from '../sessions/streams.ts'
import { Store } from '../storage/store.ts'
import { workPack } from '../../packs/work/index.ts'

const owner = 'owner'
const ref = (kind: string, id: string) => `ref:slack/demo/${kind}/${id}` as Ref
const member = ref('participant', 'owner'), peer = ref('participant', 'zhang')
const now = Date.parse('2026-12-10T04:00:00.000Z')

function chat(t: { after(fn: () => void): void }, urgency: 'high' | 'normal') {
  const store = new Store(':memory:')
  t.after(() => store.close())
  store.context.packRegistry.register(workPack)
  const dm = ref('conversation', 'dm'), at = new Date(now - 1000).toISOString()
  store.directory(dm, { ref: dm, kind: 'dm', title: '张敏', members: [member, peer] }, at)
  const row: Change = { id: ref('message', 'm1'), stream: dm, author: peer, authorKind: 'human', isSelf: false,
    kind: 'message.created', conversationKind: 'dm', occurredAt: at,
    content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '我这边卡住了，等你给个口令才能继续' }] }] } }
  store.transaction(() => store.ingest('slack', row, dm, true, at, member))
  const sources = { installed: () => [], canDeliver: () => true, matchesDelivery: () => true }
  const seed = sessionStreams(store, owner, sources as never)[0]!
  const id = sessionId(seed)
  store.rawDb.prepare(`INSERT INTO reading_items(owner,source,member,stream,session,scope,version,event,revision,occurred,received,direct,lane,rubric,judgment)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(owner, 'slack', member, dm, id, 's', 'v', row.id, '', at, now, 1, 'live', 'conversation-1', JSON.stringify({ urgency }))
  store.rawDb.prepare(`INSERT INTO agent_specs(spec_id, owner, name, role, runtime_id, model, sandbox_tier, max_sensitivity, system_prompt, tools_json, created_at, updated_at)
    VALUES('chief', ?, 'Chief', 'chief', 'internal', 'default', 'seatbelt_ro', 'normal', 'Chief', '[]', ?, ?)`).run(owner, now, now)
  const scheduler = new RoutineScheduler(store.rawDb, { nowMs: () => now })
  seedAutomations(scheduler, { owner, chiefSpecId: 'chief', timeZone: 'UTC', times: ['09:00'], nowMs: now })
  const attentionEngine = new AttentionEngine(store.rawDb, {
    timeZone: 'UTC', nowMs: () => now, nextBriefingAt: (who, at) => nextBriefingAt(scheduler, who, at),
  })
  attentionEngine.recordPresenceSnapshot(owner, { frontApp: 'Finder', canNotify: true, canNotifyAt: now, updatedAt: now, idleSeconds: 1 }, now)
  const clock = new VirtualClock(now)
  const runtime = store.context.services.inboxSourceRuntime = new InboxSourceRuntime({ db: store.rawDb, owner, clock })
  const alerts: Array<{ kind: string }> = []
  const alert = () => notifyReadOnlyRequest({
    store, clock, ownerForKnowledge: owner, attentionEngine,
    config: { owner, onProactiveDecision() {}, proactivity: { alertDelivery: 'native', timeZone: 'UTC' } } as never,
    refs: { sourceService: sources, api: { sessionAlert: (_: string, a: { kind: string }) => { alerts.push(a); return 1 }, alertsListening: () => true } } as never,
  }, id, row.id, now)
  return { store, id, seed, alerts, alert, attentionEngine, scheduler, runtime }
}

it('interrupts once when an ordinary contact is blocked on the owner, and leaves the rest for the briefing', async t => {
  const blocked = chat(t, 'high')
  await blocked.alert()
  await blocked.alert()
  assert.deepEqual(blocked.alerts.map(a => a.kind), ['waiting'])

  const calm = chat(t, 'normal')
  await calm.alert()
  assert.deepEqual(calm.alerts, [])
})

it('is not stopped by the outbox’s own daily cap', async t => {
  const lab = chat(t, 'high')
  lab.runtime.outbox.updatePolicy({ maxInterruptsPerDay: 1 })
  lab.runtime.outbox.enqueue({ owner, recipientKey: 'elsewhere', kind: 'alert', payload: {} })
  await lab.runtime.outbox.drainReady(owner, async () => ({ ok: true }))
  await lab.alert()
  assert.deepEqual(lab.alerts.map(a => a.kind), ['waiting'])
})

it('asks the agent when the facts leave it open, and interrupts only on a quoted yes', async t => {
  const ask = async (worse: boolean, quote: string) => {
    const lab = chat(t, 'normal')
    const seen: DecisionRequest[] = []
    lab.store.context.services.judge = new AgentJudge({ fallback: () => undefined, models: () => ({
      describe: () => ({ available: true }),
      async decide(request: DecisionRequest) {
        seen.push(request)
        return { status: 'answered', judge: 'agent', call: 'c', usage: {}, answers: decodeChat(request, { items: [{ id: 'item',
          answers: { worse }, quotes: { worse: [{ from: 'item', quote }] } }] }) }
      },
    }) as never })
    await lab.alert()
    assert.equal(JSON.parse(seen[0]!.items[0]!.evidence).nextBriefing, '2026-12-10T09:00:00.000Z')
    return lab.alerts.length
  }
  assert.equal(await ask(true, '等你给个口令才能继续'), 1)
  assert.equal(await ask(true, '她说很急'), 0, 'the message does not say that')
  assert.equal(await ask(false, ''), 0)
})

it('stays quiet for a muted conversation even when someone is blocked', async t => {
  const lab = chat(t, 'high')
  lab.store.rawDb.prepare(`INSERT INTO session_state(owner, session_id, level, muted, pinned, updated_at, autonomy_at) VALUES (?,?,?,1,0,?,?)`)
    .run(owner, lab.id, 'ask', now, now)
  assert.equal(new SessionPreferences(lab.store.rawDb).list(owner).get(lab.id)?.muted, true)
  await lab.alert()
  assert.deepEqual(lab.alerts, [])
})

it('measures the wait to the briefing the owner actually scheduled', t => {
  const lab = chat(t, 'normal')
  assert.equal(lab.attentionEngine.hoursToNextBriefing(owner, now), 5)
  const briefing = lab.scheduler.listRoutines(owner).find(r => r.match?.builtin === 'briefing')!
  lab.scheduler.updateRoutine(briefing.routineId, { scheduleExpr: '30 4 * * *' })
  assert.equal(lab.attentionEngine.hoursToNextBriefing(owner, now), 0.5)
  const due = (hours: number) => lab.attentionEngine.evaluate({
    owner, intent: 'decision', ddlHours: hours, weighWaiting: true, now, ref: `d${hours}` }, { recordLedger: false }).channel
  assert.equal(due(0.4), 'interrupt', 'due before the briefing')
  assert.notEqual(due(2), 'interrupt', 'the briefing comes first')
})
