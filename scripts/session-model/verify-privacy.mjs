import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { registerHooks } from 'node:module'
import { Socket } from 'node:net'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { withDemo } from './demo-driver.mjs'

const correction = { kind: 'verbal_correction', brain: 'private', sensitivity: 'l4', payload: { message: 'Prefer concise replies' } }
const { stateDir, workspace, room, other } = await withDemo([], async ({ api, stateDir, workspace }) => {
  const { sessions } = await api('sessions')
  const [room, other] = sessions.filter(s => s.kind === 'person' || s.kind === 'group')
  const assistant = sessions.find(s => s.kind === 'assistant')
  for (const [scope, marker] of [
    [{ kind: 'session', sessionId: room.id }, 'VisibleRoom'],
    [{ kind: 'session', sessionId: other.id }, 'OtherRoom'],
    [{ kind: 'assistant', specId: assistant.specId }, 'AssistantOnly'],
  ]) {
    await api('brain/documents', 'POST', { scope, source: { kind: 'note', text: 'orion ' + marker } })
  }
  const { signalId } = await api('learnings', 'POST', correction)
  assert.ok(signalId && (await api('learnings')).signals.some(s => s.signalId === signalId))
  return { stateDir, workspace, room, other }
})

// Reopen the demo only after its daemon has stopped. No more sockets or transports.
Socket.prototype.connect = () => assert.fail('Network disabled')
registerHooks({
  resolve(specifier, context, next) {
    assert.doesNotMatch(specifier, /^(?:@slack\/|@larksuiteoapi\/|telegram(?:\/|$)|@mtcute\/)/u)
    return next(specifier, context)
  },
})
const { Store } = await import('../../core/storage/store.ts')
const { MemoryRouter } = await import('../../core/knowledge/memory/router.ts')
const { createDeskChiefTools } = await import('../../core/chief/tools/desk-tools.ts')
const { loadIntakeMemoryContext, requestOf } = await import('../../core/derive/chat-intake.ts')
const { recallForIntake } = await import('../../core/derive/chat-intake-memory.ts')
const { handleSuperAgentRoute } = await import('../../core/api/agent-routes.ts')
const { UnifiedPolicyGate } = await import('../../core/policy/gate.ts')
const { signSessionToken } = await import('../../core/security/session-token.ts')

const { owner } = room
const clock = { now: () => new Date() }
const store = new Store(join(stateDir, 'super-agent.sqlite'))
const memoryRouter = new MemoryRouter({ store, dualBrainOptions: { baseDir: join(stateDir, 'brains'), versionPages: false } })
const failures = []
function check(label, ok) {
  if (!ok) failures.push(label)
}

function session(memoryScope) {
  const runtimeId = 'internal'
  const sandboxTier = 'seatbelt_ro'
  const maxSensitivity = 'l4'
  const spec = store.harness.upsertAgentSpec({
    owner, name: memoryScope, role: 'worker', memoryScope, maxSensitivity, runtimeId, sandboxTier, tools: ['manage_memory'],
  })
  const { runId } = store.harness.createRun({ owner, title: memoryScope })
  const { sessionId } = store.harness.createSession({
    runId, agentSpecId: spec.specId, role: 'worker', runtimeId, sandboxTier, maxSensitivity,
    providerCeiling: 'l4', cwd: workspace, bootEpoch: 'privacy',
  })
  return { runId, sessionId, owner, store, memoryRouter, clock, origin: 'owner_local', maxSensitivity }
}

const tool = createDeskChiefTools().find(t => t.name === 'manage_memory')
const manage = (ctx, input) => tool.execute(tool.inputSchema.parse(input), ctx)
const write = (section, key, value, project) => ({ action: 'write', section, key, value, project })
const undo = memoryId => ({ action: 'undo', memoryId })
const active = id => store.ownerMemory.getMemory(owner, id)?.status === 'active'

async function intake() {
  const lines = [{ id: 'message', author: 'peer', mentions: [], text: 'orion', own: false, at: new Date().toISOString() }]
  for (const [id, sensitivity, expected] of [
    [room.id, 'normal', 'VisibleRoom'], [other.id, 'unknown', 'OtherRoom'], [room.id, 'l4'], [undefined, 'normal'], [null, 'normal'],
  ]) {
    const scope = { owner, sessionOwner: 'me', project: 'atlas', stream: 'room', sensitivity, aliases: [] }
    const knowledge = id === null ? undefined : await recallForIntake(memoryRouter, scope, lines, id)
    const memory = loadIntakeMemoryContext(store, scope, lines, { knowledge })
    const { context } = requestOf(scope, 'group', lines, [], [], new Map(), memory)
    if (expected) assert.ok(context.includes(expected), 'Missing scoped evidence ' + expected)
    check('intake ' + (id ? sensitivity : id === null ? 'without recall' : 'without focus'),
      !/PrivateAlias|PrivateTone|PrivateNote|PrivatePreference|AssistantOnly|UnrelatedFact/u.test(context)
      && ['VisibleRoom', 'OtherRoom'].every(k => context.includes(k) === (k === expected)))
  }
}

async function learning(work, none) {
  const policyGate = new UnifiedPolicyGate(store.rawDb)
  const deps = { owner, store, memoryRouter, clock, policyGate, authToken: randomUUID(), sessionTokenSecret: randomUUID() }
  const local = { 'x-mec-token': deps.authToken }
  const token = ({ owner, sessionId, runId, maxSensitivity }) => ({
    'x-mec-session-token': signSessionToken({ owner, sessionId, runId, maxSensitivity, allowedTools: ['*'] }, deps.sessionTokenSecret),
  })
  const route = async (resource, headers, body) => {
    const url = new URL('/api/' + resource, 'http://127.0.0.1')
    const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), {
      method: body ? 'POST' : 'GET', socket: {}, headers: { host: url.host, 'content-type': 'application/json', ...headers },
    })
    const res = { writeHead(status) { this.status = status }, end(text) { this.data = JSON.parse(text) } }
    assert.ok(await handleSuperAgentRoute(req, res, url.pathname.split('/'), url, undefined, deps))
    return res
  }
  const noted = manage({ ...work, origin: 'agent_inferred' }, write('fact', 'handoff', 'Tuesday'))
  assert.equal(noted.mode, 'assistant_note')
  assert.equal((await route('memory', token(work))).status, 200)
  const { data: { proposal } } = await route('proposals', local, { kind: 'dream_owner_locked' })
  const dismiss = { proposalId: proposal.proposalId, action: 'dismiss' }
  const before = policyGate.listLearningSignals(owner)
  for (const [name, headers] of [
    ['work', token(work)], ['none', token(none)], ['untrusted', { ...local, 'x-mec-untrusted': '1' }],
    ['agent', { ...local, 'x-mec-agent-session': work.sessionId }],
    ['invalid provenance', { ...local, 'x-mec-provenance': '{' }],
  ]) {
    for (const [resource, body] of [
      ['learnings'], ['learnings', correction], ['learnings', dismiss], ['proposals'], ['proposals', dismiss],
    ]) {
      const { status, data } = await route(resource, headers, body)
      check(name + ' ' + resource + (body ? ' POST' : ' GET'), status === 403 && data.code === 'owner_token_required')
    }
  }
  check('no correction persisted', policyGate.listLearningSignals(owner).length === before.length)
  assert.equal(store.ops.getLearningProposal(proposal.proposalId).status, 'open')
  assert.equal((await route('learnings', local, dismiss)).data.proposal.status, 'dismissed')
  assert.equal((await route('proposals', local)).status, 200)
}

try {
  await memoryRouter.init(owner)
  store.ownerMemory.attachMemoryRouter(memoryRouter)
  const [full, work, none, run, project] = ['owner', 'work', 'none', 'run', 'project:atlas'].map(session)
  const restricted = { ...full, maxSensitivity: 'normal' }
  const profile = write('user', 'nickname', 'PrivateAlias')
  const preference = write('soul', 'voice', 'PrivateTone')
  const note = write('memory', 'details', 'PrivateNote salary')
  const seeded = [profile, preference, note].map(input => manage(full, input).record)
  assert.ok(seeded.every(r => r.brain === 'private' && active(r.id)))
  const { claim } = store.claims.reconcileClaim({
    owner, brain: 'private', sensitivity: 'normal', predicate: 'preference', subjectId: 'global',
    value: 'PrivatePreference', sourceRef: 'owner:http',
  })
  assert.ok(manage(full, { action: 'list' }).items.some(r => r.id === claim.claimId))
  check('private preference list', !manage(work, { action: 'list' }).items.some(r => r.id === claim.claimId))
  check('private preference undo', manage(work, undo(claim.claimId)).blocked && active(claim.claimId))
  const fact = manage(work, write('fact', 'release', 'UnrelatedFact', 'other')).record
  assert.ok(active(fact.id) && manage(work, { action: 'list' }).items.some(r => r.id === fact.id))
  const global = manage(work, write('memory', 'status', 'UnrelatedFact')).record
  assert.equal(global.project, 'global')
  await intake()
  await learning(work, none)
  check('project cannot default to global', manage(project, write('fact', 'handoff', 'Thursday')).blocked)
  const scoped = manage(project, write('fact', 'handoff', 'Wednesday', 'atlas')).record
  assert.equal(scoped.project, 'atlas')
  assert.ok(manage(project, undo(scoped.id)).ok && !active(scoped.id))
  const original = store.ownerMemory.listMemory(owner)
  check('invalid profile field', manage(full, write('user', 'bad**key', 'invalid')).blocked)
  check('inferred identity', manage({ ...full, origin: 'system_observation', firstPartyModel: true }, profile).blocked)
  for (const [name, ctx] of Object.entries({ work, none, run, restricted, inferred: { ...work, origin: 'agent_inferred' } })) {
    for (const input of [profile, preference, note]) {
      const result = manage(ctx, { ...input, key: name + input.key })
      check(name + ' write ' + input.section, result.blocked && !result.record && !result.note)
    }
  }
  assert.deepEqual(store.ownerMemory.listMemory(owner), original)
  check('project write', manage(project, write('fact', 'outside', 'outside', 'other')).blocked)
  check('project undo', manage(project, undo(fact.id)).blocked && active(fact.id))
  check('global undo', manage(project, undo(global.id)).blocked && active(global.id))
  for (const ctx of [none, run]) {
    assert.ok(manage(ctx, { action: 'list' }).blocked && manage(ctx, undo(fact.id)).blocked)
    assert.ok(manage(ctx, write('fact', 'test', 'test')).blocked)
  }
  for (const { id, section } of seeded) {
    for (const ctx of [work, none, run, restricted]) {
      const denied = manage(ctx, undo(id))
      check('undo ' + section, denied.blocked && !denied.record && active(id))
    }
    check('owner undo ' + section, manage(full, undo(id)).ok && !active(id))
  }
  assert.ok(manage(work, undo(fact.id)).ok && !active(fact.id))
  store.transaction(() => {
    for (let i = 0; i < 501; i++) manage(work, write('fact', 'later-' + i, 'later'))
  })
  assert.ok(!manage(work, { action: 'list' }).items.some(r => r.id === global.id))
  check('older work undo', manage(work, undo(global.id)).ok && store.claims.getClaim(owner, global.id).status === 'retracted')
  assert.equal(failures.length, 0, failures.join(', '))
  console.log('PASS scoped intake, trusted learning routes, memory reads, writes, undo and owner controls')
} finally {
  memoryRouter.dualBrain.close()
  store.close()
}
