import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { z } from 'zod'

const root = mkdtempSync(join(tmpdir(), 'grant-policy-'))
const home = join(root, 'home')
const stateDir = join(root, 'state')
const workspaceDir = join(root, 'workspace')
for (const dir of [home, stateDir, workspaceDir]) mkdirSync(dir)
for (const key of Object.keys(process.env)) delete process.env[key]
Object.assign(process.env, { HOME: home, MEC_STATE_DIR: stateDir, TMPDIR: root })
process.on('exit', () => rmSync(root, { recursive: true, force: true }))

const { handleSkills } = await import('../../core/api/routes/skills.ts')
const { wireHarnessAndChief } = await import('../../core/bootstrap/harness-and-chief.ts')
const { AgentSpecSyncService } = await import('../../core/harness/spec-sync.ts')
const { HookBus } = await import('../../core/hooks/bus.ts')
const { EvolutionService } = await import('../../core/knowledge/evolution/service.ts')
const { ReplayCoordinator, runRecordedSkillEpisode } = await import('../../core/learning/replay-coordinator.ts')
const { UnifiedPolicyGate } = await import('../../core/policy/gate.ts')
const { SkillLoader } = await import('../../core/skills/loader.ts')
const { Store } = await import('../../core/storage/store.ts')
const { UnifiedToolPlane } = await import('../../core/tools/registry.ts')

function install(name, allowed, base = home) {
  const dir = join(base, '.agents', 'skills', name)
  mkdirSync(dir, { recursive: true })
  const tools = allowed ? 'allowed-tools: ' + JSON.stringify(allowed) + '\n' : ''
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: ' + name + '\n' + tools + '---\nlocal ' + name)
}
install('notes')
install('limited', ['local_read', 'read_skill'])
install('empty', [])
install('project', ['local_read'], workspaceDir)

const owner = 'policy-owner'
const dbPath = join(stateDir, 'store.sqlite')
const store = new Store(dbPath)
const db = store.rawDb
const specs = store.harness
const agentsDir = join(stateDir, 'agents')
const specSync = process.argv.includes('--headless') ? undefined
  : new AgentSpecSyncService({ store: specs, agentsDir, defaultOwner: owner })
const skillLoader = new SkillLoader({ home, stateDir, workspaceDir, builtinPlaybooksDir: join(root, 'empty') })
const policyGate = new UnifiedPolicyGate(db)
const hookBus = new HookBus()
const toolPlane = new UnifiedToolPlane()
const executed = []
for (const name of ['local_read', 'local_extra', 'local_denied', 'other']) {
  toolPlane.register({
    name, description: name, readOnly: true, inputSchema: z.object({}), source: 'harness',
    execute() { executed.push(name); return { ok: true } },
  })
}
const model = {
  calls: [],
  model: 'local-fixture',
  async turn() {
    const toolCalls = this.calls.splice(0)
    return { text: toolCalls.length ? '' : 'done', toolCalls, model: this.model, latencyMs: 0,
      usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, totalTokens: 2 } }
  },
}
const { harness, learning } = wireHarnessAndChief({
  options: { dbPath, clock: { now: () => new Date() }, security: { enableStdioMcpMount: false } },
  config: { owner, chief: { model } }, store, ownerForKnowledge: owner, policyGate, hookBus, toolPlane,
  memoryRouter: { claims: store.claims }, dualBrain: { writePage() {} }, dreamEngine: { runL0RealtimeChecks() {} },
  specSync, skillLoader, refs: {},
})
const evolution = new EvolutionService({ db, owner, skillLoader, skillEpisodeRunner: runRecordedSkillEpisode })
const replay = new ReplayCoordinator({ db, owner, learning, evolution, skillPublisher: skillLoader.publisher, specSync })
const run = specs.createRun({ owner, title: 'Grant policy', state: 'running' })

function define(specId, overrides = {}) {
  return harness.defineAgent({
    specId, owner, name: specId, role: 'analyst', model: model.model, runtimeId: 'internal',
    sandboxTier: 'seatbelt_ro', memoryScope: 'none', tools: [], ...overrides,
  })
}
function session(spec, overrides = {}) {
  return specs.createSession({
    runId: run.runId, agentSpecId: spec.specId, bootEpoch: harness.bootEpoch, cwd: workspaceDir,
    role: spec.role, model: spec.model, runtimeId: spec.runtimeId, sandboxTier: spec.sandboxTier, ...overrides,
  })
}
const revision = specId => specs.specRevisions.latest(owner, specId).revision
async function grant(specId, name, expectedRevision = revision(specId), skillRevision = skillLoader.getSkill(name).revision) {
  const req = Readable.from([JSON.stringify({ specId, enabled: true, expectedRevision, skillRevision })])
  req.method = 'PATCH'
  req.headers = { 'content-type': 'application/json' }
  let response
  await handleSkills({
    auth: { isOwnerToken: true }, owner, path: ['', 'api', 'skills', name], deps: { harness, skillLoader }, req,
    res: { writeHead(code) { assert.equal(code, 200) }, end(body) { response = JSON.parse(body) } },
  })
  return response
}
async function execute(s, ...names) {
  executed.length = 0
  model.calls = names.map(name => ({ name, callId: s.sessionId + name, argumentsJson: '{}' }))
  await harness.launchSession(s.sessionId, { prompt: 'Local checks', postResultToBoard: false })
  assert.ok(await harness.waitForSessionIdle(s.sessionId, 5000))
  assert.equal(model.calls.length, 0)
  return executed.slice().sort()
}

async function permissions() {
  const spec = define('inherited')
  const before = session(spec)
  assert.deepEqual(await execute(before, 'local_read', 'local_extra'), ['local_extra', 'local_read'])
  const original = revision(spec.specId)
  await grant(spec.specId, 'notes')
  await assert.rejects(grant(spec.specId, 'limited', original), { status: 409 })
  await assert.rejects(grant(spec.specId, 'limited', revision(spec.specId), 'stale'), { status: 409 })
  assert.throws(() => specs.executionSpec(before))
  const current = session(spec)
  assert.ok(harness.resolveSessionAllowedTools(current, ['local_read']).has('local_read'))
  const actual = await execute(current, 'local_read', 'local_extra')
  console.log('inherited after grant', JSON.stringify(actual))
  assert.deepEqual(actual, ['local_extra', 'local_read'])
}

async function restrictions() {
  const candidates = ['local_read', 'local_extra', 'local_denied', 'other']
  const parent = session(define('parent', { tools: ['local_*'], toolsDeny: ['local_extra'] }))
  const child = session(define('child', { tools: ['*'], toolsDeny: ['local_den*'], skills: ['notes'] }),
    { parentSessionId: parent.sessionId })
  assert.deepEqual(await execute(child, ...candidates), ['local_read'])
  assert.equal(harness.resolveSessionAllowedTools(child, candidates, []).size, 0)
  assert.equal(skillLoader.isToolAllowed('local_read', ['notes'], []), false)
  const raw = (s, toolName, overrides) => hookBus.emitBeforeToolCall({
    owner, runId: s.runId, sessionId: s.sessionId, toolName, args: {}, ...overrides,
  }).then(result => result.blocked)
  assert.equal(await raw(child, 'local_read', { owner: 'other' }), true)
  assert.equal(await raw(child, 'local_read', { runId: 'wrong-run' }), true)
  assert.equal(await raw(child, 'local_read'), false)
  const direct = await Promise.all(candidates.map(name => raw(child, name)))
  const limited = session(define('limited-parent', { tools: ['*'], skills: ['limited'] }))
  const delegated = session(define('delegated', { tools: ['*'], skills: ['notes'] }),
    { parentSessionId: limited.sessionId })
  const delegatedTools = await execute(delegated, ...candidates)
  console.log('hook blocked', JSON.stringify(direct), 'delegated', JSON.stringify(delegatedTools))
  assert.deepEqual(direct, [false, true, true, true])
  assert.deepEqual(delegatedTools, ['local_read'])
  assert.deepEqual(await execute(session(define('allow', { skills: ['limited'] })), ...candidates), ['local_read'])
  assert.deepEqual(await execute(session(define('deny', { skills: ['empty'] })), ...candidates), [])
  assert.deepEqual(await execute(session(define('all', { skills: ['notes'], toolsDeny: ['*'] })), ...candidates), [])
  const outside = session(define('outside', { skills: ['project'] }), { cwd: home })
  assert.deepEqual(await execute(outside, ...candidates), ['local_read'])
  await assert.rejects(toolPlane.invoke('read_skill', { name: 'project' }, {
    owner, runId: outside.runId, sessionId: outside.sessionId,
  }), { code: 'policy_denied' })
  const live = specs.getAgentSpec('parent')
  harness.defineAgent({ ...live, tools: ['*'], toolsDeny: ['local_read'] })
  assert.deepEqual([...harness.resolveSessionAllowedTools(child, candidates)], [])
  assert.equal(await raw(child, 'local_read'), true)
}

async function approvals() {
  const spec = define('approved', { skills: ['notes'] })
  const rule = policyGate.upsertToolRule({ owner, scopeLevel: 'tool', targetPattern: 'local_read', effect: 'require_approval' })
  const deny = policyGate.upsertToolRule({ owner, scopeLevel: 'tool', targetPattern: 'local_denied', effect: 'deny' })
  const approved = session(spec)
  const blocked = session(define('disallowed', { skills: ['notes'] }))
  for (const s of [approved, blocked]) {
    const { sessionId, runId } = s
    specs.approvals.create({ approvalId: sessionId, sessionId, runId, owner, source: 'loop',
      toolName: 'local_read', args: {}, reason: 'local', createdAt: Date.now() })
    specs.approvals.decide(sessionId, 'approved', Date.now())
  }
  harness.defineAgent({ ...specs.getAgentSpec('disallowed'), toolsDeny: ['local_read'] })
  assert.deepEqual(await execute(approved, 'local_read', 'local_denied'), ['local_read'])
  assert.deepEqual(await execute(blocked, 'local_read'), [])
  assert.equal(specs.approvals.consumeGrant(approved.sessionId, 'local_read', Date.now()), false)
  assert.equal(specs.approvals.consumeGrant(blocked.sessionId, 'local_read', Date.now()), true)
  policyGate.deleteToolRule(owner, rule.ruleId)
  policyGate.deleteToolRule(owner, deny.ruleId)
}

async function namedSkill() {
  const s = session(define('mixed', { skills: ['limited', 'empty'] }))
  const read = name => toolPlane.invoke('read_skill', { name }, {
    owner, runId: s.runId, sessionId: s.sessionId, policyGate, hookBus,
  })
  assert.equal((await read('limited')).ok, true)
  await assert.rejects(read('empty'), { code: 'policy_denied' })
}

function feedback(scopeKey, i, expectedDecision) {
  const task = { owner, scopeKey, batchId: 'one', taskId: scopeKey + '-' + i }
  const { decision } = evolution.decisions.decide({
    ...task, features: { kind: 'review' }, fallback: 'general', allowed: ['general', 'reviewer'],
  })
  return evolution.decisions.feedback({
    ...task, executorId: 'classifier', verifierId: 'host-readback',
    evidence: { kind: 'independent_read_back', taskId: task.taskId, reference: task.taskId, version: '1',
      actualDecision: decision, expectedDecision, passed: decision === expectedDecision },
  })
}
async function promote(scopeKey) {
  for (let i = 0; i < 8; i++) feedback(scopeKey, i, 'reviewer')
  const report = await replay.run()
  assert.deepEqual(report.errors, [])
  assert.equal(report.promoted, 1)
  const [generationId] = report.generations
  const skill = skillLoader.reload().find(s => s.revision === generationId)
  assert.equal(skill.source, 'learned')
  return skill
}

async function rollback() {
  const skill = await promote('grant.policy')
  const generationId = skill.revision
  const spec = define('learner', { skills: ['notes'], tools: ['read_skill'], toolsDeny: ['local_denied'] })
  const approved = await grant(spec.specId, skill.name)
  const disabled = define('inactive', { enabled: false, skills: [skill.name, 'notes'] })
  const unrelated = define('unrelated', { owner: 'another-owner', skills: [skill.name] })
  const pinned = session(spec)
  const read = s => toolPlane.invoke('read_skill', { name: skill.name }, {
    owner, runId: s.runId, sessionId: s.sessionId, hookBus, policyGate,
  })
  assert.equal((await read(pinned)).skill.revision, generationId)
  const newer = { name: skill.name, markdown: 'Updated content', revision: 'newer', source: 'learned' }
  skillLoader.publisher.publish(newer)
  assert.throws(() => learning.rollback({ owner, generationId, reason: 'stale' }), /revision is not active/)
  assert.equal(revision(spec.specId), approved.revision)
  assert.deepEqual(specs.getAgentSpec(spec.specId).skills, approved.skills)
  assert.equal(learning.generations.get(owner, generationId).revertedBySeq, null)
  skillLoader.publisher.rollback(newer.name, newer.revision)
  const before = spec.sourcePath && readFileSync(spec.sourcePath, 'utf8')
  const unsafe = join(skill.dir, 'unsafe')
  symlinkSync('SKILL.md', unsafe)
  assert.throws(() => learning.rollback({ owner, generationId, reason: 'conflict' }), /Unsafe skill file/)
  unlinkSync(unsafe)
  assert.deepEqual(specs.getAgentSpec(spec.specId).skills, approved.skills)
  if (specSync) assert.equal(readFileSync(spec.sourcePath, 'utf8'), before)
  learning.rollback({ owner, generationId, reason: 'undo' })
  assert.ok(!skillLoader.reload().some(s => s.name === skill.name))
  install(skill.name)
  assert.equal(skillLoader.reload().find(s => s.name === skill.name).source, 'shared')
  const current = specs.getAgentSpec(spec.specId)
  await assert.rejects(read(session(current)), { code: 'policy_denied' })
  await assert.rejects(read(pinned), { code: 'hook_blocked' })
  console.log('rollback grants', JSON.stringify(current.skills), 'replacement readable false')
  assert.deepEqual(current.skills, ['notes'])
  assert.deepEqual(current.toolsDeny, ['local_denied'])
  assert.deepEqual(specs.getAgentSpec(disabled.specId).skills, ['notes'])
  assert.equal(specs.getAgentSpec(disabled.specId).enabled, false)
  assert.deepEqual(specs.getAgentSpec(unrelated.specId).skills, [skill.name])
  assert.ok(revision(spec.specId) > approved.revision)
  assert.throws(() => specs.executionSpec(pinned))
  await assert.rejects(grant(spec.specId, skill.name, approved.revision), { status: 409 })
  if (specSync) assert.ok(!readFileSync(current.sourcePath, 'utf8').includes(skill.name))
  await assert.rejects(grant(spec.specId, skill.name, revision(spec.specId), generationId), { status: 409 })
  await grant(spec.specId, skill.name)
  assert.equal((await read(session(spec))).skill.source, 'shared')
  await assert.rejects(read(pinned), { code: 'hook_blocked' })
}

async function prior() {
  const { decisionSkill } = await import('../../core/learning/recorded-replay.ts')
  const scope = 'grant.previous'
  const { slug, markdown } = decisionSkill(scope, 'when kind=review, decision is general')
  skillLoader.publisher.publish({ name: slug, source: 'learned', revision: 'prior', markdown })
  skillLoader.reload()
  const spec = define('existing')
  const approval = await grant(spec.specId, slug)
  const skill = await promote(scope)
  assert.equal(skill.name, slug)
  learning.rollback({ owner, generationId: skill.revision, reason: 'restore' })
  skillLoader.reload()
  assert.equal(skillLoader.readSkill(slug).content, markdown)
  assert.deepEqual(specs.getAgentSpec(spec.specId).skills, [slug])
  assert.equal(revision(spec.specId), approval.revision)
}

async function automatic() {
  const scope = 'grant.automatic'
  const skill = await promote(scope)
  const spec = define('automatic', { skills: ['notes'] })
  const approved = await grant(spec.specId, skill.name)
  assert.equal(feedback(scope, 8, 'general').transitionedTo, null)
  assert.equal(revision(spec.specId), approved.revision)
  assert.equal(feedback(scope, 9, 'general').transitionedTo, 'tombstoned')
  assert.deepEqual(specs.getAgentSpec(spec.specId).skills, ['notes'])
  assert.ok(learning.generations.get(owner, skill.revision).revertedBySeq)
  const restarted = new Store(dbPath)
  const sync = new AgentSpecSyncService({ store: restarted.harness, agentsDir, defaultOwner: owner })
  try {
    assert.deepEqual(sync.syncAll().errors, [])
    assert.deepEqual(restarted.harness.getAgentSpec(spec.specId).skills, ['notes'])
  } finally {
    sync.close()
    restarted.close()
  }
}

try {
  for (const check of [permissions, restrictions, approvals, namedSkill, rollback, prior, automatic]) {
    try {
      await check()
      console.log(check.name, 'PASS')
    } catch (error) {
      console.error(check.name, error)
      process.exitCode = 1
    }
  }
} finally {
  await harness.shutdownActiveExecutions()
  await evolution.flush()
  specSync?.close()
  skillLoader.close()
  store.close()
}
