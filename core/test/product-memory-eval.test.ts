import { it } from 'node:test'
import assert from 'node:assert/strict'
import { runAll } from '../tools/eval/memory-replay.ts'
import { score } from '../tools/eval/memory-eval.ts'
import { createRunner } from '../tools/eval/product-runner.ts'

it('scores cold product databases through the frozen memory acceptance gate', async () => {
  const trace = await runAll(createRunner)
  const report = score(trace)
  assert.deepEqual(report.errors, [], JSON.stringify(report.errors))
  assert.equal(report.passed, true)
})

it('reopens the same private inbox and decision with different owner, goal, document and elapsed time', async t => {
  const hour = 3_600_000, origin = Date.parse('2034-11-01T12:00:00Z')
  const at = (h: number) => new Date(origin + h * hour).toISOString()
  const owner = 'reviewer-77', project = 'sprint-validation', goal = 'local/goal/watch-41'
  const sourceRef = 'docs/adr/new-project/v8#wait'
  const current = { type: 'observation', ref: 'ops/refresh', project,
    observedAt: at(7), startedAt: at(0), checksPassed: true, state: 'active', freshUntil: at(8) }
  let reads = 0
  const runner = await createRunner({ owner, project, origin: at(0), account: 'fixture-local',
    notifications: { private: true, quietHours: [] }, knowledgeReads: 'on', policyVersion: 'private-v9' }, {
    readCurrent(id) { assert.equal(id, project); reads++; return current },
  })
  t.after(() => runner.close())
  await runner.step(at(0), [
    { type: 'document', project, revision: sourceRef, readers: [owner], validFrom: at(0),
      quote: '此次演练灰度观察满 7 小时后再评估。' },
    { type: 'watch_request', ref: goal, owner, project, text: '观察期达到且其他条件就绪时提醒我。' },
    { ...current, ref: 'ops/start', observedAt: at(0) },
  ])
  const before = await runner.snapshot(at(0))
  assert.equal(before.decision.action, 'wait')
  assert.equal(before.nextWakeAt, at(7))
  assert.deepEqual(before.decision.knowledgeRefs, [sourceRef])
  await runner.restart(at(1))
  await runner.step(at(7), [])
  const after = await runner.snapshot(at(7))
  assert.equal(after.decision.action, 'remind_owner')
  assert.equal(after.deliveries.length, 1)
  assert.equal(after.deliveries[0]?.recipient, owner)
  assert.equal(after.deliveries[0]?.decisionId, after.decision.id)
  assert.deepEqual(after.deliveries[0]?.knowledgeRefs, [sourceRef])
  assert.ok(after.decision.evidenceRefs.includes(current.ref))
  await runner.restart(at(8))
  assert.deepEqual(await runner.snapshot(at(0)), before)
  assert.deepEqual(await runner.snapshot(at(7)), after)
  assert.equal(reads, 1)
})

it('refreshes dynamic SoR observations without serving stale cached bodies on non-cached replay', async t => {
  const hour = 3_600_000, origin = Date.parse('2034-12-01T08:00:00Z')
  const at = (h: number) => new Date(origin + h * hour).toISOString()
  const owner = 'reviewer-88', project = 'dynamic-sor-check', goal = 'local/goal/watch-88'
  const sourceRef = 'docs/adr/dynamic-sor/v1#wait'
  let currentObs: Record<string, unknown> | null = {
    type: 'observation', ref: 'ops/sor-state', project,
    observedAt: at(0), startedAt: at(0), checksPassed: false, state: 'active', freshUntil: at(1),
  }
  const runner = await createRunner({
    owner, project, origin: at(0), account: 'fixture-local',
    notifications: { private: true, quietHours: [] }, knowledgeReads: 'on', policyVersion: 'private-v10',
  }, {
    readCurrent(id) { assert.equal(id, project); return currentObs },
  })
  t.after(() => runner.close())

  await runner.step(at(0), [
    { type: 'document', project, revision: sourceRef, readers: [owner], validFrom: at(0),
      quote: '此次演练灰度观察满 2 小时后再评估。' },
    { type: 'watch_request', ref: goal, owner, project, text: '观察期达到且其他条件就绪时提醒我。' },
    currentObs,
  ])
  const waitSnap = await runner.snapshot(at(0))
  assert.equal(waitSnap.decision.action, 'wait')

  // Dynamic SoR transitions to checksPassed: true at at(2) with the same ref — must not serve stale cached body!
  currentObs = {
    type: 'observation', ref: 'ops/sor-state', project,
    observedAt: at(2), startedAt: at(0), checksPassed: true, state: 'active', freshUntil: at(3),
  }
  await runner.step(at(2), [])
  const remindSnap = await runner.snapshot(at(2))
  assert.equal(remindSnap.decision.action, 'remind_owner')
  assert.ok(remindSnap.context.some(c => c.ref === 'ops/sor-state' && c.text.includes('"checksPassed":true')))
})
