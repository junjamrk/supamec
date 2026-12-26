import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import { UnifiedInbox } from '../connectors/unified-inbox.ts'
import { InboxWorker } from '../connectors/inbox-worker.ts'
import type { TrustDomain } from '../contracts/plan-to-nine.ts'
import { seedAutomations } from '../proactivity/automation-catalog.ts'
import { RoutineScheduler } from '../proactivity/routines.ts'
import { DecisionLogStore } from '../proactivity/scheduler/decision-log.ts'
import { OutboxScheduler } from '../proactivity/scheduler/outbox-scheduler.ts'
import { runFullRetentionPass } from '../proactivity/scheduler/retention-bridge.ts'
import { isTokenRevoked } from '../security/session-token.ts'
import { Store } from '../storage/store.ts'
import { at, stream } from './fixture.ts'

const owner = 'owner'
const start = Date.parse('2026-12-23T11:30:00.000Z')
const MINUTE = 60_000, DAY = 86_400_000

function opened(t: TestContext) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  return store
}
const direct: TrustDomain = { domainId: 'dm', trusted: true, localOnly: false, sensitivity: 'normal', sourceId: 'chat' }
function arrival(inbox: UnifiedInbox, id: string, trustDomain: TrustDomain) {
  return inbox.enqueue({ owner, sourceId: 'chat', externalId: id, revision: '1', trustDomain, batchWindowKey: 'w', occurredAtMs: start,
    receivedAtMs: start, payload: { kind: 'poll_item', itemId: id, status: 'new', ref: 'r:' + id, title: id } }).entry.inboxId
}

it('messages held by a Core that died, and one whose handling failed, are both handled later', async t => {
  let now = start
  const store = opened(t)
  const inbox = new UnifiedInbox(store.rawDb, { nowMs: () => now })
  const held = arrival(inbox, 'held', direct), broken = arrival(inbox, 'broken', { ...direct, domainId: 'other' })
  assert.equal(inbox.leaseNextDomainBatch({ owner, nowMs: now, bypassCoalesce: true })?.entries.length, 1)

  const handled: string[] = [], retries: Array<() => void> = []
  let failures = 1
  const worker = new InboxWorker({
    inbox, owner, nowMs: () => now, decisionLog: new DecisionLogStore(store.rawDb, { nowMs: () => now }), onError() {},
    schedule: (_ms, run) => { retries.push(run); return () => {} },
    handle(entry) {
      if (entry.externalId === 'broken' && failures-- > 0) throw new Error('once')
      handled.push(entry.externalId)
      return { state: 'woke', reason: 'direct' }
    },
  })
  t.after(() => worker.stop())
  await worker.pump()
  assert.deepEqual(handled, ['held'])
  now += 6_000
  retries.at(-1)!()
  await worker.pump()
  assert.deepEqual(handled, ['held', 'broken'])
  assert.deepEqual([held, broken].map(id => inbox.getEntry(id)?.status), ['processed', 'processed'])
})

it('a message that must stay on this Mac never travels in one batch with one that may leave it', t => {
  const inbox = new UnifiedInbox(opened(t).rawDb, { nowMs: () => start })
  const open = arrival(inbox, 'open', direct)
  const local = arrival(inbox, 'local', { ...direct, localOnly: true, sensitivity: 'l4' })
  const lease = () => {
    const batch = inbox.leaseNextDomainBatch({ owner, nowMs: start, bypassCoalesce: true })!
    const ids = batch.entries.map(entry => entry.inboxId)
    inbox.commitBatchFenced({ leaseId: batch.leaseId, processedEntryIds: ids, completedAtMs: start })
    return ids
  }
  assert.deepEqual([lease(), lease()].sort(), [[open], [local]].sort())
})

it('housekeeping deletes no message, however old', t => {
  const store = opened(t)
  const room = stream('alpha')
  store.directory(room, { ref: room, kind: 'group', title: 'Busy room' }, at(0))
  for (let i = 0; i < 5; i++) {
    store.ingest('chat', { id: `ref:sim/lab/message/old-${i}`, stream: room, kind: 'message.created', author: 'ref:sim/lab/participant/unit-1',
      authorKind: 'human', isSelf: false, occurredAt: at(i) }, room, true, at(i))
  }
  const stored = () => store.messages(room, 10).items.length
  assert.equal(stored(), 5)
  runFullRetentionPass(store.rawDb, owner, Date.parse(at(0)) + 800 * DAY)
  assert.equal(stored(), 5)
})

it('clean-up forgets a revoked token only once it has expired', t => {
  const { harness, rawDb } = opened(t)
  for (const [jti, ttlSeconds] of [['old', 60], ['live', 7200]] as const) harness.revokeSessionToken({ jti, sessionId: 's', runId: 'r', ttlSeconds })
  runFullRetentionPass(rawDb, owner, Date.now() + 3_600_000)
  assert.deepEqual(['old', 'live'].map(jti => isTokenRevoked(rawDb, jti)), [false, true])
})

it('after days asleep each routine runs once, not once for every day missed', async t => {
  const db = opened(t).rawDb
  const scheduler = new RoutineScheduler(db, { nowMs: () => start })
  const before = start - 3 * DAY
  db.prepare(`INSERT INTO agent_specs(spec_id, owner, name, role, runtime_id, model, sandbox_tier, max_sensitivity, system_prompt, tools_json, created_at, updated_at)
    VALUES('chief', ?, 'Chief', 'chief', 'internal', 'default', 'seatbelt_ro', 'normal', 'Chief', '[]', ?, ?)`).run(owner, before, before)
  seedAutomations(scheduler, { owner, chiefSpecId: 'chief', timeZone: 'UTC', nowMs: before })
  const ran: string[] = []
  const tick = (now: number) => scheduler.runCronTick(owner, now, { timeZone: 'UTC', onTrigger: ({ routineId }) => { ran.push(routineId); return { state: 'completed', result: 'ok' } } })
  await tick(start)
  assert.ok(ran.length > 0)
  assert.equal(new Set(ran).size, ran.length)
  const first = ran.length
  await tick(start + MINUTE)
  assert.equal(ran.length, first)
})

function outbox(t: TestContext) {
  const state = { locked: false }
  const queue = new OutboxScheduler(opened(t).rawDb, { nowMs: () => start, isScreenLocked: () => state.locked, claimLeaseTtlMs: 10_000 })
  const add = (id: string) => queue.enqueue({ owner, recipientKey: id, kind: 'reminder', payload: { text: id }, scheduledForMs: start, nowMs: start }).item.entryId
  return { state, queue, add }
}

it('a reminder is delivered once even when a second pass starts while the first is still delivering it', async t => {
  const { queue, add } = outbox(t)
  add('a')
  const delivering = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  let deliveries = 0
  const deliver = async () => { deliveries++; delivering.resolve(); await finish.promise; return { ok: true } }
  const first = queue.drainReady(owner, deliver, start)
  await delivering.promise
  const second = queue.drainReady(owner, deliver, start + MINUTE)
  finish.resolve()
  await Promise.all([first, second])
  assert.equal(deliveries, 1)
})

it('when the Mac is locked halfway, the remaining reminders wait', async t => {
  const { state, queue, add } = outbox(t)
  const ids = [add('a'), add('b')]
  const delivered: string[] = []
  const deliver = async ({ entryId }: { entryId: string }) => { delivered.push(entryId); state.locked = true; return { ok: true } }
  await queue.drainReady(owner, deliver, start)
  assert.equal(delivered.length, 1)
  state.locked = false
  await queue.drainReady(owner, deliver, start + MINUTE)
  assert.deepEqual(delivered.sort(), ids.sort())
})
