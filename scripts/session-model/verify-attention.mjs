import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { mock } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { loadBootstrap } from '../../clients/supamec-web/public/data/bootstrap.js'
import { until, withDemo } from './demo-driver.mjs'

registerHooks({
  resolve(specifier, context, next) {
    assert.doesNotMatch(specifier, /^(?:@slack\/|@larksuiteoapi\/|telegram(?:\/|$)|@mtcute\/)/)
    return next(specifier, context)
  },
})
const { Store } = await import('../../core/storage/store.ts')
const { workPack } = await import('../../packs/work/index.ts')
const { sessionDirectory } = await import('../../core/sessions/providers.ts')
const { SessionPreferences } = await import('../../core/sessions/state.ts')
const { AttentionEngine } = await import('../../core/proactivity/attention.ts')
const { UnifiedPolicyGate } = await import('../../core/policy/gate.ts')
const { ProactiveDecisionDispatcher } = await import('../../core/proactivity/live.ts')
const { handleInbound } = await import('../../core/sessions/inbound.ts')
const { notifyReadOnlyRequest } = await import('../../core/bootstrap/session-alerts.ts')
const { SessionEvents } = await import('../../core/api/session-events.ts')
const { RoutineScheduler } = await import('../../core/proactivity/routines.ts')
const { buildPersonalWorkerConfig } = await import('../../core/bootstrap/main-worker.ts')
const { startEngineBackgroundTimers } = await import('../../core/bootstrap/timers-and-routines.ts')

await withDemo(['--verify-sources', '--cards'], async ({ api, command, rows, root, stateDir }) => {
  const core = { get: (path, query) => api(path.slice('/api/'.length) + (query ? '?' + new URLSearchParams(query) : '')) }
  const list = async () => (await api('sessions')).sessions
  const ledger = await api('ledger')
  const pending = ledger.pending_me.map(item => item.id).sort()
  assert.equal(pending.length, 5)
  assert.equal((await api('harness/approvals')).approvals.length, 0)
  const needs = row => row.attention === 'needs' ? row.attentionCount : 0
  assert.equal(needs((await list()).find(row => row.kind === 'superagent')), 5)
  await api('sources/slack.user/install', 'POST', {})
  const dm = await until(async () => (await list()).find(row => row.source?.id === 'slack' && row.kind === 'person'), 'DM')
  const path = 'sessions/' + encodeURIComponent(dm.id)
  const detail = () => api(path)
  await until(async () => (await detail()).delivery?.channel === 'needs', 'direct request')

  async function check(label, count, suggested, attention, roomCount, muted = false) {
    const records = await list()
    const chief = records.find(row => row.kind === 'superagent')
    const room = records.find(row => row.id === dm.id)
    const { workspace, episodes } = await loadBootstrap(core, { mode: 'local' })
    assert(workspace.sessionsAvailable)
    const webRoom = workspace.sessions.find(row => row.id === dm.id)
    const observed = [needs(chief), workspace.chief.needs, workspace.chief.suggested,
      room.attention, room.attentionCount, room.muted, webRoom.attention, webRoom.count, webRoom.muted]
    console.log(label, JSON.stringify(observed))
    assert.deepEqual(observed, [count, count, suggested, attention, roomCount, muted, attention, roomCount, muted])
    assert.deepEqual(episodes.filter(row => row.status === 'pending').flatMap(row => row.memberIds).sort(), pending)
    assert.deepEqual(room.episodeIds ?? [], [])
  }

  await check('direct', 6, 0, 'needs', 1)
  const snapshot = join(root, 'attention.sqlite')
  const db = new DatabaseSync(join(stateDir, 'super-agent.sqlite'), { readOnly: true })
  try { await backup(db, snapshot) } finally { db.close() }
  await api(path, 'PATCH', { muted: true })
  await check('muted', 5, 0, 'quiet', 0, true)
  assert.equal((await detail()).delivery.channel, 'needs')
  await api(path, 'PATCH', { muted: false })
  await check('restored', 6, 0, 'needs', 1)

  async function next(message) {
    const last = (await detail()).messages.at(-1).id
    await command(message)
    await until(async () => (await detail()).messages.at(-1).id !== last &&
      !rows('SELECT 1 FROM pending_inbound_projections WHERE live = 1').length, message)
  }
  await next('suggest')
  assert.equal((await detail()).delivery.channel, 'suggest')
  await check('suggest', 5, 1, 'suggest', 1)
  await api(path, 'PATCH', { muted: true })
  await check('muted suggestion', 5, 0, 'quiet', 0, true)
  await next('dm')
  await check('muted arrival', 5, 0, 'quiet', 0, true)
  await api(path, 'PATCH', { muted: false })
  await next('quiet')
  await check('no response', 5, 0, 'quiet', 0)
  await api(path, 'PATCH', { level: 'auto_undo' })
  await next('dm')
  await check('undo', 5, 0, 'undoable', 1)

  const store = new Store(snapshot)
  try {
    store.context.packRegistry.register(workPack)
    await verifySnapshot(store, dm, ledger.pending_me[0])
  } finally { store.close() }
})

async function verifySnapshot(store, dm, item) {
  const { owner } = dm
  const [draft] = store.outbound.listIntents(owner, { state: 'draft', project: 'session/' + dm.id })
  const message = JSON.parse(draft.sourceRef)[2]
  const sourceService = {
    installed: () => [], canDeliver: () => true,
    matchesDelivery: (readers, member, target, channel, version) => readers.includes('slack') &&
      target === draft.target && channel === draft.sendChannel && version === draft.grantVersion,
  }
  let now = draft.createdAt - 1
  const clock = { now: () => new Date(now) }
  const other = item.streams[0]
  const linked = { ...item, streams: [draft.target, other], evidence: [{ kind: 'event', ref: message }] }
  const different = { ...item, id: 'different', streams: [draft.target] }
  const orphan = { ...item, id: 'orphan', streams: [] }
  const ledger = { read: async () => ({ groups: { pending_me: [linked, { ...linked }, different, orphan] } }) }
  const harness = { store: { listAgentSpecs: () => [] }, listPendingApprovals: () => [{ owner }, { owner: 'elsewhere' }] }
  const directory = () => sessionDirectory({ store, clock, sourceService, ledger, harness }, owner)
  const prefs = new SessionPreferences(store.rawDb)
  const records = await directory()
  const peer = records.get(records.attribute({ stream: other })[0]).record
  const counts = async () => {
    const index = await directory()
    return [index.list().find(row => row.kind === 'superagent'), index.get(dm.id).record, index.get(peer.id).record]
      .map(row => row.attentionCount)
  }
  assert.deepEqual(await counts(), [4, 2, 1])
  prefs.apply(peer, { muted: true }, now)
  assert.deepEqual(await counts(), [4, 2, 0])
  prefs.apply(dm, { muted: true }, now)
  assert.deepEqual(await counts(), [2, 0, 0])
  prefs.apply(dm, { muted: false }, now)
  console.log('PASS shared obligation, duplicate evidence, distinct request, orphan and owner approval')

  const attention = new AttentionEngine(store.rawDb, { timeZone: 'UTC' })
  const policy = store.context.services.policyGate = new UnifiedPolicyGate(store.rawDb)
  for (let i = 0; i < 10; i++) attention.recordCalibrationSample(owner, true, { nowMs: now })
  const notices = []
  const native = []
  const events = new SessionEvents({ store, clock, sourceService }, owner)
  const socket = new EventEmitter()
  const frames = []
  socket.write = data => { if (data.startsWith('event: session.alert\n')) frames.push(data); return true }
  events.subscribe(socket)
  const dispatcher = new ProactiveDecisionDispatcher({ macosNotifications: true, notifier: (...args) => notices.push(args) })
  const escalations = []
  const errors = []
  const refs = { sourceService, api: {
    inboxEvents: { changed() {} },
    sessionAlert(actor, data) {
      assert.equal(actor, owner)
      assert.match(data.id, /^[0-9a-f]{64}$/)
      assert.equal(data.at, now)
      assert.deepEqual(Object.keys(data).sort(), data.sessionId ? ['at', 'id', 'kind', 'sessionId'] : ['at', 'id', 'kind'])
      events.alert('different-owner', data)
      assert.equal(frames.length, native.length)
      events.alert(actor, data)
      assert.equal(frames.length, native.length + 1)
      assert.deepEqual(JSON.parse(frames.at(-1).split('data: ')[1]), data)
      native.push(data)
    },
    publishCustom: (type, data) => { if (type === 'routine.sla_escalated') escalations.push(data.itemId) },
  } }
  const worker = (proactiveDispatcher, options = {}) => buildPersonalWorkerConfig({
    cfg: { profile: 'full', owner, timeZone: 'UTC', proactivity: { quietHours: '00:00-00:00', burstCooldownMs: 1000 } },
    clock, proactiveDispatcher, options, sensitivityPolicy: {}, frontAppTracker: { current: () => undefined },
  })
  assert.equal(worker(dispatcher).proactivity.alertDelivery, undefined)
  assert.equal(worker(dispatcher, {liveCliMode:true,notifier:()=>true}).proactivity.alertDelivery, 'host')
  const config = worker(dispatcher, {liveCliMode: true})
  assert.equal(config.proactivity.alertDelivery, 'native')
  config.proactivity.routineIntervalMs = 5000
  config.onError = error => errors.push(error)
  const routineScheduler = new RoutineScheduler(store.rawDb, { loops: store.openLoops, nowMs: () => now })
  const add = (id, extra = {}) => store.openLoops.upsertRecord({
    loopId: id, dedupeKey: id, owner, title: 'Private text ' + id, kind: 'commitment',
    state: 'pending_me', direction: 'i_owe', dueAt: now, nowMs: now, ...extra,
  })
  async function tick(canNotify = true) {
    now += 5000
    attention.recordPresenceSnapshot(owner, { canNotify, source: 'manual' }, now)
    mock.timers.tick(5000)
    await setImmediate()
    assert.deepEqual(errors, [])
  }
  mock.timers.enable({ apis: ['setInterval'] })
  try {
    startEngineBackgroundTimers({
      store, config, refs, ownerForKnowledge: owner, routineScheduler, options: { clock, dbPath: ':memory:' },
      memoryRouter: { people: { start() {} } }, ambientEngagement: { flushReadyRooms: async () => [] },
      triggerRoutineExecution: async () => ({ state: 'idle', result: '' }),
    })
    add('due')
    add('derived', { dueAt: null, openedAt: now - 2 * 86400000 })
    add('waiting', { state: 'waiting_other', direction: 'waiting_on' })
    add('paused', { state: 'snoozed' })
    add('hidden', { stream: other })
    add('idle', { kind: 'routine' })
    add('soft', { dueAt: now + 3600000 })
    add('low', { confidence: 'low' })
    add('expiry', { kind: 'deferred_card', dueAt: null, slaDueAt: now })
    await tick()
    assert(escalations.includes('due') && escalations.includes('derived') && escalations.includes('idle'))
    console.log('native', notices.length, 'for a direct request and one explicit deadline')
    assert.equal(notices.length, 2)
    assert.deepEqual(dispatcher.recent().map(record => record.ref).sort(), [message, 'due'].sort())
    assert(!JSON.stringify(notices).includes('Private text'))
    assert.deepEqual(native.map(item => item.kind).sort(), ['deadline', 'waiting'])
    assert.equal(native.find(item => item.kind === 'waiting').sessionId, dm.id)
    assert(!JSON.stringify(native).includes('Private text'))
    assert(!JSON.stringify(native).includes(draft.op.text))
    assert(dispatcher.recent().every(record => !record.deliveredMacOs))
    const legacy = {action: 'notify_now', attention: {delivery: 'mac'}, level: 2}
    for (const context of [{kind:'receipt', alert:'deadline'}, {kind:'candidate'}]) {
      dispatcher.handle(legacy, {...context, title:'Forbidden', ref:'other'})
    }
    console.log('PASS owner-scoped native alerts, private text omitted, unconfirmed delivery and old Watch silent')
    await tick()
    const draftFor = (key, autonomy, origin) => store.outbound.saveDraftIntent({
      ...draft, idempotencyKey: key, draftId: undefined, autonomy, sourceRef: JSON.stringify(origin),
    }, now)
    draftFor('silent', 'silent_auto', ['inbound', dm.id, message, 'needs'])
    draftFor('undo', 'auto_undo', ['inbound', dm.id, message, 'needs'])
    draftFor('suggest', 'ask', ['inbound', dm.id, message, 'suggest'])
    draftFor('review', 'ask', ['automation', dm.id, 'task', 'occurrence'])
    await tick()
    assert.equal(notices.length, 2, 'Only a fresh direct request may notify')
    store.funnel.addMute(owner, 'template', 'muted-template', 'Muted', now)
    const candidate = (id, template, sourceKind = 'recognized_card') => store.funnel.upsertCandidate({
      owner, id, project: draft.project, stream: draft.target, tier: 'L1', confidence: 'high',
      template, sourceKind, title: 'Private', urgency: 'immediate',
      reason: '', quote: '', anchor: null, entityKey: null, sender: null, evidence: [],
      dueAt: clock.now().toISOString(), occurredAt: clock.now().toISOString(), updatedAt: now,
    })
    candidate('by-template', 'muted-template')
    candidate('broadcast', null, 'broadcast')
    await tick()
    assert(escalations.includes('fc:by-template') && escalations.includes('fc:broadcast'))
    assert.equal(notices.length, 2, 'Muted deadline template and broadcast')
    add('disabled')
    await tick(false)
    policy.setDial(owner, 'scoped', 'initiative', 0, now)
    add('scoped')
    await tick()
    config.proactivity.quietHours = '00:00-24:00'
    add('quiet')
    await tick()
    assert.equal(notices.length, 2)
    config.proactivity.quietHours = '00:00-00:00'
    assert.equal(native.length, 2)
    config.proactivity.alertDelivery = undefined
    const disabled = new ProactiveDecisionDispatcher({ macosNotifications: false, notifier: () => assert.fail('Disabled') })
    config.onProactiveDecision = worker(disabled).onProactiveDecision
    candidate('config-off', 'recognized')
    await tick()
    assert.equal(native.length, 2)
    assert.deepEqual(disabled.recent(), [])
    assert.equal(disabled.handle(legacy, {kind:'candidate',alert:'waiting',ref:'off', title:'off'}).deliveredMacOs, false)
    console.log('PASS repeats, derived dates, waiting, snooze, mute, idle, soft, low, expiry, non-actionable drafts, permission, initiative, quiet hours and disabled notifications')
    config.proactivity.alertDelivery = 'native'
    config.onProactiveDecision = worker(dispatcher).onProactiveDecision
    const member = records.get(dm.id).seed.key[2]
    const row = store.archive.forProjection(message, {connector: 'slack', sessionOwner: member})
    assert.equal(row.id, message)
    let verified = 0, judged = 0, waiting = 0
    const inbound = {
      owner, row, member, version: 'test', source: 'slack', store, clock, policyGate: policy,
      sourceService: { ...sourceService, canDeliver: () => false, matchesDelivery: () => false },
      gate: { listIntents: () => [], executeAutoSend: () => assert.fail('Read-only channel must not deliver') },
      model: {model:'fixture'}, verify: async () => { verified++; return true },
      at: now, sensitivity: 'normal', changed: () => assert.fail('Read-only should never create or dismiss a draft'),
      judge: { evaluate: async () => {
        judged++
        return { ambient: { engage: true, triggerEventId: row.id, attention: 'needs', replyText: 'Sample' } }
      } },
      waiting: id => {
        waiting++
        notifyReadOnlyRequest({store, config, ownerForKnowledge: owner, refs: {...refs, sourceService: inbound.sourceService}}, id, message, now)
      },
    }
    await handleInbound({...inbound, waiting: undefined})
    await handleInbound({...inbound, verify: async () => false})
    await handleInbound({...inbound, row: { ...row, authorKind: 'bot' }})
    assert.equal(judged, 0)
    await handleInbound(inbound)
    assert.deepEqual([verified, judged, waiting], [2, 1, 1])
    assert.equal(native.length, 3)
    assert.equal(native.at(-1).id, native.find(item => item.kind === 'waiting').id)
    await handleInbound(inbound)
    assert.deepEqual([verified, judged, waiting], [4, 2, 2])
    assert.equal(native.length, 3, 'Replay during the cooldown must not raise another alert')
    console.log('PASS read-only, twice verified, waiting without write, exact SSE envelope and stable replay key')
  } finally { mock.timers.reset(); socket.emit('close') }
}
