import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { ApiError } from '../../core/api/context.ts'
import { handleChiefAndOpsRoutes } from '../../core/api/routes/chief-and-ops.ts'
import * as contract from '../../core/api/routes/chief-and-ops.contract.ts'
import { seedChiefSpec } from '../../core/harness/chief-spec.ts'
import { builtinInstructions, seedAutomations } from '../../core/proactivity/automation-catalog.ts'
import { detectOutboundFollowupIntent, evaluateCronMatch, RoutineScheduler } from '../../core/proactivity/routines.ts'
import { Store } from '../../core/storage/store.ts'
import { sessionDirectory } from '../../core/sessions/providers.ts'
import { workPack } from '../../packs/work/index.ts'

const state = mkdtempSync(join(tmpdir(), 'verify-routines-'))
const db = join(state, 'store.sqlite')
const owner = 'routine-owner'

async function verifyRoutines() {
  let nowMs = Date.parse('2026-12-18T01:00:23Z')
  const openScheduler = store => RoutineScheduler.fromStore(store, { nowMs: () => nowMs })

  function routineApi(deps) {
    return async (method, suffix, data, expected = 200, options = {}) => {
      const url = new URL('/api/routines' + suffix, 'http://localhost')
      const req = Readable.from(data === undefined ? [] : [JSON.stringify(data)])
      req.method = method
      req.headers = { 'content-type': 'application/json', 'idempotency-key': options.key }
      let status, body
      const res = { writeHead(code) { status = code }, end(json) { body = JSON.parse(json) } }
      const path = url.pathname.split('/').map(decodeURIComponent)
      const auth = { owner, isOwnerToken: !options.sessionToken }
      try {
        assert.equal(await handleChiefAndOpsRoutes('routines', { req, res, path, url, auth, owner, deps, nowMs }), true)
      } catch (error) {
        if (!(error instanceof ApiError)) throw error
        status = error.status
        body = { error: error.message }
      }
      assert.equal(status, expected, method + ' ' + suffix + ' ' + JSON.stringify(body))
      if (status === 200) {
        const pattern = path.length === 3 ? '/api/routines' : '/api/routines/{routineId}' + (path[4] ? '/' + path[4] : '')
        const route = Object.values(contract).find(r => r.spec?.path === pattern && r.spec.method === method)
        assert.deepEqual(route.spec.response.parse(body), body)
      }
      return body
    }
  }

  async function apiFixture(store, scheduler) {
    store.context.packRegistry.register(workPack)
    const deps = {
      store, clock: { now: () => new Date(nowMs) }, routineScheduler: scheduler,
      sourceService: { installed: () => [], canDeliver: () => true },
      harness: { store: store.harness, listPendingApprovals: () => [] },
    }
    const assistant = (specId, enabled = true) => store.harness.upsertAgentSpec({
      specId, owner, enabled, name: specId, runtimeId: 'internal', role: 'worker', workspaceMode: 'inherit', autonomy: 'ask', sandboxTier: 'seatbelt_ro', nowMs,
    })
    assistant('helper')
    assistant('helper-extra')
    assistant('disabled', false)
    assistant('deleted')
    store.harness.deleteAgentSpec('deleted', { soft: true, nowMs })
    const run = store.harness.createRun({ owner, title: 'Local worktree', nowMs })
    store.harness.createSession({
      runId: run.runId, agentSpecId: 'helper', runtimeId: 'internal', role: 'worker', cwd: state,
      worktreePath: state, bootEpoch: 'local', sandboxTier: 'seatbelt_ro', nowMs,
    })
    for (const kind of ['dm', 'group']) {
      const ref = 'ref:slack/local/conversation/' + kind
      store.directory(ref, { ref, kind, title: kind, members: ['ref:slack/local/participant/peer'] }, new Date(nowMs).toISOString())
    }
    const directory = await sessionDirectory(deps, owner)
    const id = (kind, specId) => directory.list().find(s => s.kind === kind && (!specId || s.specId === specId)).id
    return { deps, assistant, id, api: routineApi(deps) }
  }

  let store = new Store(db)
  using cleanup = new DisposableStack()
  cleanup.defer(() => {
    store.close()
    rmSync(state, { recursive: true, force: true })
  })

  const scheduler = openScheduler(store)
  const chief = seedChiefSpec(store.harness, owner, '', nowMs)
  const extension = scheduler.createRoutine({
    owner, agentSpecId: chief.specId, title: 'Merged changes', kind: 'event',
    match: { prTrigger: { url: 'https://github.com/org/repo/pull/4', change: 'merged' }, prompt: 'Review' },
  })
  const event = { eventId: 'delivery-4', kind: 'pr', source: 'github', payload: { repository: 'org/repo', number: 4, change: 'merged' } }
  const calls = []
  const dispatch = () => scheduler.dispatchEvent(owner, event, nowMs, {
    onTrigger(routine) { calls.push(routine.match.prompt) },
  })
  assert.equal((await dispatch())[0].executed, true)
  assert.equal((await dispatch())[0].skippedReason, 'duplicate_occurrence')
  assert.deepEqual(calls, ['Review'])
  assert.equal(scheduler.listRuns(owner, extension.routineId)[0].state, 'completed')
  assert.deepEqual(scheduler.listRuns('another-owner', extension.routineId), [])
  console.log('PASS extension trigger, duplicate delivery and owner isolation')

  const options = { owner, chiefSpecId: chief.specId, timeZone: 'Asia/Singapore', nowMs }
  const seeded = seedAutomations(scheduler, options)
  assert.deepEqual(seeded.map(r => r.match.builtin), ['briefing', 'look_around', 'dream'])
  assert.ok(seeded.every(r => r.plan.origin === 'builtin' && r.plan.silentWhenIdle &&
    r.agentSpecId === chief.specId && r.plan.instructions && r.match.timeZone === options.timeZone))
  assert.ok(seeded.every(r => r.plan.instructions === builtinInstructions[r.match.builtin]))
  assert.match(seeded[1].plan.instructions, /read-only/)
  const [briefing, look, dream] = seeded
  const ticks = []
  for (let minute = 0; minute < 24 * 60; minute++) {
    const t = Date.parse('2026-12-18T00:00:00+08:00') + minute * 60_000
    for (const r of seeded) {
      if (evaluateCronMatch(r.scheduleExpr, t, r.match.timeZone).matches) ticks.push([minute, r.match.builtin])
    }
  }
  assert.deepEqual(ticks, [[180, 'dream'], [540, 'briefing'], [600, 'look_around'], [810, 'briefing'], [1110, 'briefing']])
  const fold = wall => evaluateCronMatch('01:30,13:30', Date.parse(wall), 'America/New_York').matches
  assert.equal(fold('2026-11-01T01:30:00-04:00'), false)
  assert.equal(fold('2026-11-01T01:30:00-05:00'), true)
  assert.ok(evaluateCronMatch('0 9 * * *', nowMs, options.timeZone).matches)
  assert.ok(evaluateCronMatch('@hourly', nowMs).matches)
  assert.ok(evaluateCronMatch('@every 30m', nowMs).matches)
  const runTick = () => scheduler.runCronTick(owner, nowMs, { onTrigger: () => ({ state: 'idle', result: '' }) })
  await runTick()
  assert.equal((await runTick()).find(r => r.routineId === briefing.routineId).skippedReason, 'duplicate_occurrence')
  assert.equal(scheduler.listRuns(owner, briefing.routineId)[0].state, 'idle')
  assert.equal(scheduler.listRuns(owner, dream.routineId).length, 0)
  const noOutcome = await scheduler.runNow({ owner, routineId: look.routineId, occurrenceKey: 'missing', onTrigger() {} })
  assert.equal(noOutcome.run.state, 'failed')
  const changed = scheduler.updateRoutine(briefing.routineId, {
    state: 'paused', scheduleExpr: '10:05,19:30', plan: { ...briefing.plan, instructions: 'Only new deadlines' },
  })
  scheduler.updateRoutine(look.routineId, { state: 'parked' })
  const secondary = seedChiefSpec(store.harness, 'secondary', '', nowMs)
  const secondOptions = { ...options, owner: secondary.owner, chiefSpecId: secondary.specId, times: ['18:15', '10:05', '10:05'] }
  const second = seedAutomations(scheduler, secondOptions)
  assert.equal(second[0].scheduleExpr, '10:05,18:15')
  assert.notEqual(second[0].routineId, briefing.routineId)
  const competing = seedChiefSpec(store.harness, 'concurrent', '', nowMs)
  const sameOwner = { ...options, owner: competing.owner, chiefSpecId: competing.specId }
  const peer = new Store(db)
  try {
    const firstWriter = openScheduler(peer)
    class InterleavedStartup extends RoutineScheduler {
      createRoutine(input) {
        seedAutomations(firstWriter, { ...sameOwner, times: ['11:15'], dreamEnabled: false })
        return super.createRoutine(input)
      }
    }
    const competingSeed = seedAutomations(new InterleavedStartup(store.rawDb), sameOwner)
    assert.equal(competingSeed[0].scheduleExpr, '11:15')
    assert.equal(competingSeed[2].state, 'paused')
    assert.equal(firstWriter.listRoutines(competing.owner).length, 3)
  } finally {
    peer.close()
  }
  const off = seedChiefSpec(store.harness, 'disabled', '', nowMs)
  const disabled = { ...options, owner: off.owner, chiefSpecId: off.specId, times: [], dreamEnabled: false }
  const paused = seedAutomations(scheduler, disabled)
  assert.deepEqual(paused.map(r => r.state), ['paused', 'active', 'paused'])
  scheduler.updateRoutine(paused[2].routineId, { state: 'active' })
  store.close()
  store = new Store(db)
  const reopened = openScheduler(store)
  assert.equal(seedAutomations(reopened, disabled)[2].state, 'active')
  const again = seedAutomations(reopened, { ...options, nowMs: nowMs + 1000, times: ['11:00'] })
  assert.deepEqual(again[0], changed)
  assert.equal(again[1].state, 'parked')
  assert.equal(reopened.listRoutines(owner, { by: chief.specId }).length, 4)
  assert.equal(reopened.listRoutines(owner, { by: secondary.specId }).length, 0)
  assert.equal(reopened.listRuns(owner, briefing.routineId)[0].state, 'idle')
  console.log('PASS fixed local times, idle and failure states, persisted edits, pause, park and repeated owner seeds')

  const { api, deps, id, assistant } = await apiFixture(store, reopened)
  const target = sessionId => ({ kind: 'session', sessionId })
  const plan = {
    origin: 'owner', instructions: 'Report changes', runsIn: target(id('assistant', 'helper')),
    resultsTo: { session: true, briefing: true, chat: id('person') },
  }
  const foreignChat = (await sessionDirectory(deps, secondary.owner)).list().find(s => s.kind === 'person')
  const payload = { title: 'Morning check', agentSpecId: 'helper', kind: 'cron', scheduleExpr: '09:00,16:30', match: { timeZone: 'Asia/Singapore' }, plan }
  const { routine } = await api('POST', '', payload)
  assert.deepEqual(routine.plan, { ...plan, silentWhenIdle: true })
  const url = '/' + routine.routineId
  assert.deepEqual((await api('GET', '?by=helper')).items, [routine])
  assert.deepEqual((await api('GET', '?by=help')).items, [])
  assert.deepEqual((await api('GET', '?by=' + secondary.specId)).items, [])
  await api('GET', '?by=helper&by=other', undefined, 400)
  await api('GET', '?agent_spec_id=helper', undefined, 400)
  for (const extra of [
    { routineId: 'forged' }, { routine_id: 'forged' }, { owner: 'foreign' }, { agent_spec_id: 'helper' },
    { cron: '@daily' }, { enabled: false }, { schedule_expr: '09:00' }, { action: 'run_now' },
    { timezone: 'UTC' }, { prompt: 'legacy' }, { match: { builtin: 'briefing' } }, { match: { target: 'raw' } },
    { match: { action: 'harness' } }, { match: { timeZone: 'Not/AZone' } }, { scheduleExpr: '09:00,25:70' },
    { plan: { ...plan, origin: 'pack' } }, { plan: { ...plan, origin: 'builtin' } },
    { plan: { ...plan, runsIn: { kind: 'new', sessionId: id('assistant', 'helper') } } },
    { plan: { ...plan, resultsTo: { ...plan.resultsTo, chat: 'ref:slack/local/conversation/dm' } } },
    { plan: { ...plan, resultsTo: { ...plan.resultsTo, chat: foreignChat.id } } },
    { plan: { ...plan, resultsTo: { ...plan.resultsTo, chat: id('assistant') } } },
    { plan: { ...plan, runsIn: target(id('assistant', 'helper-extra')) } },
    { plan: { ...plan, runsIn: target(id('superagent')) } },
    { plan: { ...plan, runsIn: target(id('group')) } },
  ]) await api('POST', '', { ...payload, ...extra }, 400)
  for (const agentSpecId of [secondary.specId, 'disabled', 'deleted', 'missing']) {
    await api('POST', '', { ...payload, agentSpecId }, 404)
    await api('PATCH', url, { agentSpecId }, 404)
  }
  for (const patch of [
    { action: 'pause' }, { enabled: false }, { routineId: 'forged' }, { agentSpecId: 'helper-extra' },
    { plan: { instructions: 'incomplete' } }, { plan: { ...routine.plan, origin: 'builtin' } },
    { match: { target: 'raw' } }, { match: { builtin: 'dream' } }, { match: { timezone: 'UTC' } },
  ]) await api('PATCH', url, patch, 400)
  for (const [method, suffix, data] of [['GET', ''], ['GET', url + '/runs'], ['POST', '', payload], ['PATCH', url, { state: 'paused' }], ['POST', url + '/run', {}], ['DELETE', url]]) {
    await api(method, suffix, data, 403, { sessionToken: true })
  }
  for (const [method, suffix, data] of [['GET', ''], ['GET', '/runs'], ['POST', '/run', {}], ['PATCH', '', { state: 'paused' }], ['DELETE', '']]) {
    await api(method, '/' + second[0].routineId + suffix, data, 404)
  }
  assert.deepEqual((await api('GET', url)).routine, routine)
  store.context.packRegistry.unregister('work')
  deps.onTriggerRoutine = () => assert.fail('An unavailable conversation must not trigger the executor')
  await api('POST', url + '/run', {}, 400)
  assert.deepEqual((await api('GET', url + '/runs')).items, [])
  delete deps.onTriggerRoutine
  store.context.packRegistry.register(workPack)
  const briefUrl = '/' + briefing.routineId
  const briefPlan = { ...changed.plan, runsIn: target(id('superagent')), resultsTo: { session: true, briefing: false, chat: id('group') } }
  const edited = (await api('PATCH', briefUrl, { match: { timeZone: 'UTC' }, plan: briefPlan, state: 'active' })).routine
  assert.deepEqual(edited.match, { builtin: 'briefing', timeZone: 'UTC' })
  assert.deepEqual(edited.plan, briefPlan)
  await api('PATCH', briefUrl, { plan: { ...briefPlan, origin: 'owner' } }, 400)
  await api('PATCH', briefUrl, { agentSpecId: 'helper' }, 400)
  await api('PATCH', briefUrl, { match: { builtin: 'dream' } }, 400)
  await api('PATCH', '/' + look.routineId, { plan: briefPlan }, 400)
  await api('DELETE', briefUrl, undefined, 403)
  await api('DELETE', '/' + extension.routineId, undefined, 403)
  await api('PATCH', '/' + extension.routineId, { plan: routine.plan }, 403)
  const tree = { ...routine.plan, runsIn: target(id('worktree')), resultsTo: { session: false, briefing: false } }
  assert.deepEqual((await api('PATCH', url, { plan: tree })).routine.plan, tree)
  console.log('PASS strict requests, exact filters, owner and spec checks, real session targets and built-in protections')

  const runUrl = url + '/run'
  const history = async () => (await api('GET', url + '/runs')).items
  await api('POST', runUrl, { target: 'raw' }, 400)
  await api('POST', runUrl, {}, 503)
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  deps.onTriggerRoutine = async fired => {
    entered.resolve(fired)
    return finish.promise
  }
  const pending = api('POST', runUrl, {}, 200, { key: 'once' })
  const fired = await entered.promise
  assert.equal(fired.lastOccurrenceKey, 'manual:once')
  assert.equal((await history())[0].state, 'running')
  await api('POST', runUrl, {}, 409, { key: 'other' })
  finish.resolve({ state: 'idle', result: '' })
  const idle = await pending
  assert.equal(idle.triggered_at, nowMs)
  assert.deepEqual(idle.result, { state: 'idle', result: '' })
  await api('POST', runUrl, {}, 409, { key: 'once' })
  for (const outcome of [{ state: 'failed', reason: 'declined' }, { state: 'interrupted', reason: 'stopped' }]) {
    deps.onTriggerRoutine = () => outcome
    assert.equal((await api('POST', runUrl, {}, 500)).error, outcome.reason)
    assert.equal((await history())[0].state, outcome.state)
  }
  deps.onTriggerRoutine = () => { throw new Error('executor unavailable') }
  await api('POST', runUrl, {}, 500)
  deps.onTriggerRoutine = () => ({ state: 'completed' })
  await api('POST', runUrl, {}, 500)
  const completed = { state: 'completed', result: 'Two requests' }
  deps.onTriggerRoutine = () => ({ ...completed, publication: undefined })
  assert.deepEqual((await api('POST', runUrl, {})).result, completed)
  const runs = await history()
  assert.deepEqual(runs.map(r => r.state), ['completed', 'failed', 'failed', 'interrupted', 'failed', 'idle'])
  assert.equal(runs[0].result, completed.result)
  assert.equal(runs[2].reason, 'executor unavailable')
  assert.ok(runs.every(r => r.owner === owner && r.routineId === routine.routineId && r.finishedAt >= r.startedAt))
  const watch = (await api('PATCH', url, {
    kind: 'event', match: { eventKind: 'message.created', sender: 'peer' },
    plan: { ...tree, runsIn: { kind: 'new' }, silentWhenIdle: false },
  })).routine
  assert.equal(watch.scheduleExpr, null)
  const fire = async eventId => (await reopened.dispatchEvent(owner, { kind: 'message.created', sender: 'peer', eventId },
    nowMs, { onTrigger: deps.onTriggerRoutine })).find(r => r.routineId === routine.routineId)
  assert.deepEqual((await fire('event-1')).result, completed)
  deps.onTriggerRoutine = () => ({ state: 'idle', result: '', publication: undefined })
  assert.deepEqual((await fire('event-2')).result, idle.result)
  deps.onTriggerRoutine = () => ({ state: 'failed', reason: 'skipped' })
  assert.equal((await fire('event-3')).skippedReason, 'execution_failed')
  assert.equal((await history())[0].reason, 'skipped')
  assistant('helper', false)
  await api('POST', runUrl, {}, 404)
  await api('POST', '', { ...payload, agentSpecId: 'helper-extra', plan: tree }, 400)
  assert.equal((await fire('event-4')).skippedReason, 'inactive')
  assert.equal((await history()).length, runs.length + 3)
  assistant('helper')
  const pack = reopened.createRoutine({ ...payload, owner, plan: { ...routine.plan, origin: 'pack' } })
  await api('PATCH', '/' + pack.routineId, { plan: routine.plan }, 403)
  await api('DELETE', '/' + pack.routineId, undefined, 403)
  assert.deepEqual(await api('DELETE', url), { deleted: true, routineId: routine.routineId })
  await api('GET', url + '/runs', undefined, 404)
  assert.deepEqual(reopened.listRuns(owner, routine.routineId), [])
  console.log('PASS manual and event outcomes, concurrent claims, history contract, disabled specs and owner-only deletion')

  const create = async (kind, match) => (await api('POST', '', {
    kind, title: kind, agentSpecId: 'helper', plan: watch.plan, match,
  })).routine
  const diff = await create('watch_diff', { paths: ['src'] })
  const due = await create('sla_due', { stream: 'selected' })
  const daily = await create('daily_checkin', { timeZone: 'Asia/Singapore' })
  const invoked = []
  const hooks = { onTrigger(r) { invoked.push(r.routineId); return { state: 'idle', result: '' } } }
  for (const path of ['ignored/file', 'src/file']) {
    await reopened.dispatchEvent(owner, { kind: 'watch_diff', eventId: path, payload: { path } }, nowMs, hooks)
  }
  const extraItems = ['selected', 'ignored'].map(stream => ({
    itemId: stream, source: 'custom', title: 'Deadline', stream, dueAtMs: nowMs,
  }))
  for (let attempt = 0; attempt < 2; attempt++) await reopened.runSlaDueScan(owner, nowMs, { ...hooks, extraItems })
  nowMs += 13 * 3_600_000
  const checkins = await reopened.runDailyCheckinScan(owner, nowMs, {
    ...hooks, evaluateCheckin() { assert.fail('A plan must not call the legacy evaluator') },
  })
  assert.equal(checkins.find(r => r.routineId === daily.routineId).action, 'idle')
  await reopened.runDailyCheckinScan(owner, nowMs, { ...hooks, forceScan: true })
  assert.deepEqual(invoked, [diff.routineId, due.routineId, daily.routineId])
  for (const routineId of invoked) assert.equal(reopened.listRuns(owner, routineId)[0].state, 'idle')
  const followup = { text: 'Please confirm this tomorrow.', stream: 'selected', nowMs }
  assert.equal(detectOutboundFollowupIntent(followup).capsule.confirmAction.endpoint, undefined)
  const { confirmAction } = detectOutboundFollowupIntent({ ...followup, chiefSpecId: chief.specId }).capsule
  assert.equal(confirmAction.endpoint, '/api/routines')
  assert.deepEqual((await api('POST', '', confirmAction.payload)).routine.match, { stream: 'selected' })
  console.log('PASS watch changes, scoped SLA escalations and daily check-ins use the same run ledger')
}

await verifyRoutines()
