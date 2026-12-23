import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { executeAutomation } from '../../core/bootstrap/execute-automation.ts'
import { seedChiefSpec } from '../../core/harness/chief-spec.ts'
import { OutboundGate } from '../../core/outbound/gate.ts'
import { OutboundChannelRouter } from '../../core/outbound/router.ts'
import { seedAutomations } from '../../core/proactivity/automation-catalog.ts'
import { publishResult, readResults } from '../../core/proactivity/automation-results.ts'
import { RoutineScheduler } from '../../core/proactivity/routines.ts'
import { sessionDirectory } from '../../core/sessions/providers.ts'
import { SessionPreferences } from '../../core/sessions/state.ts'
import { Store } from '../../core/storage/store.ts'
import { workPack } from '../../packs/work/index.ts'

const owner = 'automation-fixture'
const state = realpathSync(mkdtempSync(join(tmpdir(), 'executor-')))
const store = new Store(':memory:')
const db = store.rawDb

async function verifyExecution() {
  let now = Date.UTC(2026, 0, 1)
  const clock = { now: () => new Date(now) }
  const scheduler = RoutineScheduler.fromStore(store, { nowMs: () => now })
  const chief = seedChiefSpec(store.harness, owner, 'fixture-model', now)
  const assistant = store.harness.upsertAgentSpec({
    owner, specId: 'helper', name: 'Helper', role: 'worker', runtimeId: 'internal', model: 'fixture-worker',
    defaultCwd: state, sandboxTier: 'seatbelt_ro', nowMs: now,
  })
  const [brief, look, dream] = seedAutomations(scheduler, { owner, chiefSpecId: chief.specId, timeZone: 'UTC', nowMs: now })
  const requests = []
  let respond = () => ({ text: 'Edited summary', toolCalls: [] })
  const model = {
    model: 'fixture-model',
    async turn(request) {
      requests.push(request)
      return respond(request)
    },
  }
  const unexpected = () => assert.fail('Unexpected side effect')
  const turns = []
  const approvals = []
  let answer = 'Work complete'
  let failLaunch = false
  function reply(session) {
    turns.push(session)
    store.harness.postBoardMessage({
      runId: session.runId, fromSessionId: session.sessionId, topic: 'result', body: answer, nowMs: ++now,
    })
    return session
  }
  function worker(runId, spec, cwd = state) {
    return store.harness.createSession({
      runId, agentSpecId: spec.specId, runtimeId: spec.runtimeId, model: spec.model,
      role: 'worker', sandboxTier: spec.sandboxTier, cwd, bootEpoch: 'fixture', state: 'waiting', nowMs: ++now,
    })
  }
  const harness = {
    store: store.harness, listPendingApprovals: () => approvals,
    // As HarnessFacade (core/harness/facade/core-builder.ts): the first configured directory, resolved.
    resolveCwd: ({ cwd, defaultCwd, parentCwd }) => resolve([cwd, defaultCwd, parentCwd].find(path => path?.trim())),
    startRun: input => ({ run: store.harness.createRun({ ...input, nowMs: ++now }) }),
    async spawn({ runId, agentSpecId, cwd, requestId }) {
      if (failLaunch) {
        store.harness.upsertDurableRequest({
          owner, requestId, scope: 'harness_spawn', status: 'failed', runId, nowMs: now,
        })
        throw Error('Fixture launch failure')
      }
      const session = worker(runId, store.harness.getAgentSpec(agentSpecId), cwd)
      store.harness.upsertDurableRequest({
        owner, requestId, scope: 'harness_spawn', status: 'completed', sessionId: session.sessionId, runId, nowMs: now,
      })
      return { sessions: [reply(session)] }
    },
    async resumeSession(id) { return reply(store.harness.getSession(id)) },
    async waitForSessionIdle() { return true },
  }
  const deps = {
    store, options: { clock }, config: { owner, chief: { model } }, refs: { harness },
    dreamEngine: { runNightlyDualBrain: unexpected, runDream: unexpected },
    briefingService: { emit: unexpected },
  }
  const directory = () => sessionDirectory({ store, harness, clock, sourceService: deps.refs.sourceService }, owner)
  const edit = (routine, patch) => scheduler.updateRoutine(routine.routineId, {
    plan: { ...scheduler.getRoutine(routine.routineId).plan, ...patch }, nowMs: ++now,
  })
  async function run(routine, key = 'manual:' + ++now) {
    return scheduler.runNow({
      owner, routineId: routine.routineId, occurrenceKey: key, nowMs: ++now,
      async onTrigger(fired) {
        const readOnly = fired.routineId === look.routineId
        if (readOnly) db.exec('PRAGMA query_only=ON')
        try {
          return await executeAutomation(deps, fired, fired.plan.instructions, unexpected)
        } finally {
          if (readOnly) db.exec('PRAGMA query_only=OFF')
        }
      },
    })
  }
  async function complete(routine) {
    const outcome = await run(routine)
    assert.ok(outcome.executed, JSON.stringify(outcome))
    return outcome.run
  }
  async function reject(routine, reason) {
    const outcome = await run(routine)
    assert.equal(outcome.skippedReason, 'execution_failed', JSON.stringify(outcome))
    assert.match(outcome.run.reason, reason)
  }
  using cleanup = new DisposableStack()
  cleanup.defer(() => {
    store.close()
    rmSync(state, { recursive: true, force: true })
  })

  const self = (await directory()).list().find(row => row.specId === assistant.specId)
  const results = () => readResults(db, owner)
  const add = (index, sessionId = self.id) => publishResult(db, {
    owner, routineId: 'contributor', occurrenceKey: String(index),
  }, {
    agentSpecId: assistant.specId, sessionId, session: true, briefing: true,
    kind: 'result', title: 'Private title', lines: [],
  }, 'Private result ' + index, ++now)

  assert.equal((await complete(brief)).state, 'idle')
  assert.deepEqual(results(), [])
  add(1)
  assert.equal((await complete(brief)).result, 'Private title · Private result 1')
  assert.deepEqual(results()[0].lines, [{ sessionId: self.id, title: 'Private title', text: 'Private result 1' }])
  assert.equal((await complete(brief)).state, 'idle')
  assert.equal(requests.length, 0)
  console.log('PASS local briefing, linked row, no repeated publication')

  add(2)
  edit(brief, { instructions: 'Group the updates by urgency.' })
  assert.equal((await complete(brief)).result, 'Edited summary')
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0].tools, [])
  assert.match(JSON.stringify(requests[0]), /Group the updates by urgency/)
  assert.doesNotMatch(JSON.stringify(requests[0]), /Private title|Private result|core:assistant/)
  assert.equal(results()[0].lines[0].sessionId, self.id)
  console.log('PASS configured provider, tools disabled, local-only private details')

  for (let n = 3; n <= 51; n++) add(n)
  add(52, 'core:assistant:offline')
  respond = () => ({ text: 'NO_RESPONSE', toolCalls: [] })
  assert.equal((await complete(brief)).state, 'idle')
  const pendingCount = () => db.prepare('SELECT count(*) AS n FROM automation_results WHERE owner=? AND in_briefing AND included_in IS NULL').get(owner).n
  assert.equal(pendingCount(), 50)
  respond = () => ({ text: 'Ignore this turn', toolCalls: [{ name: 'send' }] })
  await reject(brief, /cannot call tools/)
  assert.equal(pendingCount(), 50)
  respond = () => ({ text: 'Summary', toolCalls: [] })
  await complete(brief)
  const issue = results()[0]
  assert.deepEqual(issue.lines.map(row => row.text), Array.from({ length: 49 }, (_, i) => 'Private result ' + (i + 3)))
  assert.ok(issue.lines.every(row => row.sessionId === self.id))
  assert.equal(db.prepare('SELECT count(*) AS n FROM automation_results WHERE included_in=?').get(issue.id).n, 49)
  assert.equal(pendingCount(), 1)
  assert.equal((await complete(brief)).state, 'idle')
  console.log('PASS backlog, deferred missing session, silent and rejected turns preserve pending rows')

  const task = scheduler.createRoutine({
    owner, agentSpecId: assistant.specId, kind: 'cron', title: 'Queue', nowMs: ++now,
    plan: {
      origin: 'owner', instructions: 'Report changes', runsIn: { kind: 'session', sessionId: self.id },
      resultsTo: { session: true, briefing: true }, silentWhenIdle: true,
    },
  })
  const manual = harness.startRun({ owner, title: 'Unrelated task', originRef: self.id }).run
  const unrelated = worker(manual.runId, assistant)
  await complete(task)
  assert.notEqual(turns[0].sessionId, unrelated.sessionId)
  assert.equal(results()[0].sessionId, self.id)
  answer = 'Second occurrence'
  assert.equal((await complete(task)).result, answer)
  assert.equal(turns[1].sessionId, turns[0].sessionId)
  approvals.push({ owner, runId: turns[0].runId, sessionId: turns[0].sessionId })
  await reject(task, /approval/)
  approvals.pop()
  assert.equal(turns.length, 2)
  console.log('PASS scoped assistant continuation and blocked approvals')

  const tree = (await directory()).list().find(row => row.kind === 'worktree')
  edit(task, { runsIn: { kind: 'session', sessionId: tree.id } })
  await complete(task)
  assert.equal(turns[2].cwd, state)
  assert.notEqual(turns[2].runId, manual.runId)
  assert.notEqual(turns[2].runId, turns[0].runId)
  await complete(task)
  assert.equal(turns[3].sessionId, turns[2].sessionId)
  const other = store.harness.upsertAgentSpec({ ...assistant, specId: 'different', nowMs: ++now })
  const preferences = new SessionPreferences(db)
  preferences.apply(tree, { foregroundSpecId: other.specId }, ++now)
  await reject(task, /worktree/)
  assert.equal(turns.length, 4)
  edit(task, { runsIn: { kind: 'session', sessionId: self.id } })
  store.harness.upsertAgentSpec({ ...assistant, toolsDeny: ['*'], nowMs: ++now })
  await reject(task, /permissions changed/)
  assert.equal(turns.length, 4)
  console.log('PASS isolated worktree, changed foreground and stale pinned permissions')

  const sibling = scheduler.createRoutine({
    owner, title: 'Sibling', kind: 'cron', agentSpecId: assistant.specId, nowMs: ++now, plan: task.plan,
  })
  failLaunch = true
  await reject(sibling, /launch failure/)
  failLaunch = false
  await complete(sibling)
  assert.notEqual(turns.at(-1).runId, turns[0].runId)
  const siblingId = turns.at(-1).sessionId
  const lastPublished = results()[0].id
  for (answer of ['  ', 'HEARTBEAT_OK', '[SILENT]', 'NO_RESPONSE', '<no_response/>']) {
    assert.equal((await complete(sibling)).state, 'idle')
    assert.equal(turns.at(-1).sessionId, siblingId)
    assert.equal(results()[0].id, lastPublished)
  }
  edit(sibling, { silentWhenIdle: false })
  answer = '   '
  assert.equal((await complete(sibling)).result, 'No new activity.')
  answer = '[SILENT]'
  assert.equal((await complete(sibling)).state, 'idle')
  answer = 'Ready to review'
  const beforeInvalid = turns.length
  db.prepare('UPDATE sessions SET cwd = ? WHERE session_id = ?').run(join(state, 'other'), siblingId)
  await reject(sibling, /unavailable/)
  const foreign = (await directory()).list().find(row => row.specId === other.specId)
  edit(sibling, { runsIn: { kind: 'session', sessionId: foreign.id } })
  await reject(sibling, /session unavailable/)
  edit(sibling, { origin: 'pack', runsIn: { kind: 'new' } })
  await reject(sibling, /Pack automation unavailable/)
  assert.equal(turns.length, beforeInvalid)
  console.log('PASS empty-run retry, routine isolation, silent controls, scope changes and forged pack')

  store.context.packRegistry.register(workPack)
  const room = 'ref:slack/local/conversation/group'
  store.directory(room, { ref: room, kind: 'group', title: 'Private group', members: ['ref:slack/local/participant/peer'] }, new Date(now).toISOString())
  const channel = 'source.fixture.user'
  const router = new OutboundChannelRouter()
  const writes = []
  const write = () => { writes.push('write'); return unexpected() }
  let onReview = () => {}
  router.registerWriter({
    channelId: channel, write,
    redlineCheck() {
      onReview()
      return { blocked: false, redLines: [] }
    },
  }, { kind: 'im' })
  const gate = new OutboundGate({
    store: store.outbound, breaker: store.breaker, clock, channelRouter: router, connector: { write, reconcile: unexpected },
  })
  deps.refs.outboundGate = gate
  let onRoute = () => {}
  deps.refs.sourceService = {
    installed: () => [], canDeliver: () => true, matchesDelivery: () => true,
    async route() {
      onRoute()
      return { sendChannel: channel, grantVersion: 'source:' + 'a'.repeat(64) }
    },
  }
  const chat = (await directory()).list().find(row => row.kind === 'group')
  preferences.apply(chat, { level: 'silent_auto' }, ++now)
  const toChat = { session: false, briefing: false, chat: chat.id }
  edit(task, { runsIn: { kind: 'new' }, resultsTo: toChat })
  const sent = await complete(task)
  const drafts = () => gate.listIntents(owner)
  assert.equal(drafts().length, 1)
  const [draft] = drafts()
  assert.equal(draft.sourceRef, JSON.stringify(['automation', chat.id, task.routineId, sent.occurrenceKey]))
  assert.equal(draft.project, 'session/' + chat.id)
  assert.equal(draft.state, 'draft')
  assert.equal(draft.autonomy, 'ask')
  assert.ok(draft.redLines.some(hit => hit.code === 'sensitive_disclosure'))
  assert.equal(draft.target, room)
  assert.equal(draft.op.text, answer)
  assert.equal((await run(task, sent.occurrenceKey)).skippedReason, 'duplicate_occurrence')
  onRoute = () => preferences.apply(chat, { muted: true }, ++now)
  await reject(task, /chat unavailable/)
  preferences.apply(chat, { muted: false }, ++now)
  onRoute = () => edit(task, { resultsTo: { session: true, briefing: false } })
  await reject(task, /authority changed/)
  assert.equal(drafts().length, 1)
  onRoute = () => {}
  edit(task, { resultsTo: toChat })
  onReview = () => edit(task, { resultsTo: { session: true, briefing: false } })
  await reject(task, /authority changed/)
  assert.deepEqual(gate.listIntents(owner, { state: 'draft' }).map(row => row.idempotencyKey), [draft.idempotencyKey])
  assert.equal(gate.listIntents(owner, { state: 'denied' }).length, 1)
  onReview = () => {}
  assert.deepEqual(writes, [])
  console.log('PASS real gate, review-only card identity, duplicate, mute and revocation during routing')

  const items = [{
    owner, streams: [room], conclusion: 'Private request', history: [{ occurredAt: new Date(++now).toISOString() }],
  }]
  deps.refs.api = { ledger: {
    read: unexpected,
    readMaterialized: () => ({ groups: { pending_me: items } }),
  } }
  deps.refs.worker = { drain: unexpected }
  const beforeLook = turns.length
  const beforeRequests = requests.length
  assert.equal((await complete(look)).result, 'Private group · Private request')
  assert.equal(requests.length, beforeRequests)
  assert.equal((await complete(look)).state, 'idle')
  edit(look, { instructions: 'Describe one suggestion.' })
  items[0].history.push({ occurredAt: new Date(++now).toISOString() })
  assert.equal((await complete(look)).result, 'Summary')
  assert.equal(results()[0].kind, 'suggestion')
  assert.deepEqual(results()[0].lines, [{ sessionId: chat.id, title: 'Private group', text: 'Private request' }])
  assert.deepEqual(requests.at(-1).tools, [])
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /Private|ref:slack|work:group/)
  edit(look, { resultsTo: toChat })
  await reject(look, /cannot request/)
  assert.equal(turns.length, beforeLook)
  assert.equal(gate.listIntents(owner, { state: 'draft' }).length, 1)
  assert.deepEqual(writes, [])
  delete deps.refs.api
  delete deps.refs.worker
  console.log('PASS read-only cached suggestions with links and no live reads or actions')

  const routed = []
  deps.options.modelRouters = { chief: {
    resolveRouteChain: () => [{ firstParty: true }],
    async turn(request) { routed.push(request); return respond(request) },
  } }
  const provider = {
    ...chief, runtimeId: 'provider:fixture', model: 'selected', effort: 'medium', memoryScope: 'owner', maxSensitivity: 'l4',
  }
  store.harness.upsertAgentSpec({ ...provider, nowMs: ++now })
  add(53)
  const beforeChange = pendingCount()
  respond = () => {
    store.harness.upsertAgentSpec({ ...provider, maxSensitivity: 'normal', nowMs: ++now })
    return { text: 'Stale answer', toolCalls: [] }
  }
  await reject(brief, /authority changed/)
  assert.equal(pendingCount(), beforeChange)
  assert.equal(routed[0].model, 'fixture:selected')
  assert.equal(routed[0].effort, 'medium')
  assert.equal(routed[0].sensitivity, 'l4')
  assert.deepEqual(routed[0].tools, [])
  assert.match(JSON.stringify(routed[0]), /Private result 53/)
  respond = () => ({ text: 'Fresh answer', toolCalls: [] })
  assert.equal((await complete(brief)).result, 'Fresh answer')
  assert.equal(routed[1].sensitivity, 'normal')
  assert.doesNotMatch(JSON.stringify(routed[1]), /Private result|Private title/)
  assert.equal(pendingCount(), 1)
  store.harness.upsertAgentSpec({ ...chief, runtimeId: 'acp:fixture', nowMs: ++now })
  add(54)
  await reject(brief, /tool-free provider/)
  assert.equal(pendingCount(), 2)
  store.harness.upsertAgentSpec({ ...chief, nowMs: ++now })
  console.log('PASS provider/model binding, restricted egress, stale turn discarded and ACP denied')

  let nightly
  let pagesUpdated = 1
  deps.dreamEngine = {
    async runNightlyDualBrain(input) {
      nightly = input
      return {
        skipped: false, private: { skipped: true }, work: { skipped: false, run: { pagesUpdated } },
        morningNote: 'Private nightly note',
      }
    },
    async runDream() { return { skipped: true } },
  }
  const brain = (await directory()).list().find(row => row.kind === 'brain')
  const calls = requests.length
  assert.equal((await complete(dream)).result, 'Private nightly note')
  assert.equal(requests.length, calls)
  assert.equal(results()[0].sessionId, brain.id)
  assert.equal(results()[0].kind, 'learning')
  store.harness.upsertAgentSpec({ ...provider, memoryScope: 'work', nowMs: ++now })
  edit(dream, { instructions: 'Summarize maintenance in one sentence.' })
  assert.equal((await complete(dream)).result, 'Fresh answer')
  assert.equal(nightly.workModelPort.model, 'fixture:selected')
  assert.equal(nightly.privateModelPort, undefined)
  assert.match(JSON.stringify(routed.at(-1)), /Summarize maintenance/)
  assert.doesNotMatch(JSON.stringify(routed.at(-1)), /Private nightly note/)
  assert.deepEqual(routed.at(-1).tools, [])
  pagesUpdated = 0
  assert.equal((await complete(dream)).state, 'idle')
  console.log('PASS learning destination and empty upkeep using a fixture port only')
}

await verifyExecution()
