import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { getLearningFeed, undoLearningFeedItem } from '../../core/api/routes/learning-feed.contract.ts'
import { handleLearningFeed } from '../../core/api/routes/learning-feed.ts'
import { VirtualClock } from '../../core/clock.ts'
import { DreamEngine, DREAM_FACT_PROMOTION } from '../../core/knowledge/dream.ts'
import { DualBrainKB } from '../../core/knowledge/dual-brain.ts'
import { EvolutionService } from '../../core/knowledge/evolution/service.ts'
import { MemoryRouter } from '../../core/knowledge/memory/router.ts'
import { PUBLISH_VALVE_WINDOW_MS, ROLLBACK_WINDOW_MS } from '../../core/learning/generations.ts'
import { ReplayCoordinator, runRecordedSkillEpisode } from '../../core/learning/replay-coordinator.ts'
import { LearningService } from '../../core/learning/service.ts'
import { UnifiedPolicyGate } from '../../core/policy/gate.ts'
import { SkillLoader } from '../../core/skills/loader.ts'
import { Store } from '../../core/storage/store.ts'

const home = mkdtempSync(join(tmpdir(), 'learning-feed-'))
process.env.HOME = home
process.env.TMPDIR = home
const stateDir = join(home, 'state')
mkdirSync(join(home, '.claude'))
const owner = 'local-owner'
const start = Date.UTC(2026, 6, 1)
const clock = new VirtualClock(start)
const nowMs = () => clock.now().getTime()
const store = new Store(join(home, 'ledger.sqlite'))
const db = store.rawDb
const dualBrain = new DualBrainKB({ store, baseDir: join(home, 'brains'), nowMs })
const memoryRouter = new MemoryRouter({ store, dualBrain, nowMs })
const policyGate = new UnifiedPolicyGate(db, { nowMs })
const dreamEngine = new DreamEngine({ store, dualBrain, stateDir, nowMs })
const skillLoader = new SkillLoader({ home, stateDir, builtinPlaybooksDir: join(home, 'empty') })
const learning = new LearningService({ db, nowMs })
const evolutionService = new EvolutionService({
  owner, db, nowMs, memoryRouter, dualBrain, skillLoader, skillEpisodeRunner: runRecordedSkillEpisode,
  regressionDir: join(home, 'regressions'), tombstoneFilePath: join(home, 'tombstones.json'),
})
const replay = new ReplayCoordinator({ owner, db, learning, evolution: evolutionService, skillPublisher: skillLoader.publisher, nowMs })
const deps = { owner, store, memoryRouter, policyGate, dreamEngine, evolutionService, learning, skillLoader, clock }

async function request(method, suffix, expected = 200, options = {}) {
  const url = new URL('/api/learning/feed' + suffix, 'http://localhost')
  const req = Readable.from(options.body === undefined ? [] : [JSON.stringify(options.body)])
  req.method = method
  req.headers = { 'content-type': 'application/json', ...options.headers }
  let status, body
  const res = { writeHead(value) { status = value }, end(data) { body = JSON.parse(data) } }
  const principal = options.owner ?? owner
  const auth = { owner: principal, sessionClaims: null, isOwnerToken: !options.session }
  assert.equal(await handleLearningFeed({
    req, res, path: url.pathname.split('/'), url, owner: principal, auth,
    deps: { ...deps, ...options.deps }, nowMs: options.at ?? nowMs(), now: clock.now(),
  }), true)
  assert.ok([expected].flat().includes(status), method + ' ' + suffix + ' ' + status + ' ' + JSON.stringify(body).slice(0, 250))
  if (status === 200) {
    const route = method === 'GET' ? getLearningFeed : undoLearningFeedItem
    assert.deepEqual(route.spec.response.parse(body), body)
  }
  return body
}

const get = (suffix = '', status, options) => request('GET', suffix, status, options)
const undo = (item, status, options) => request('POST', '/' + item.id + '/undo', status, options)
const all = async () => (await get('?limit=200')).items
async function find(source, sourceId) {
  const item = (await all()).find(item => item.source === source && item.sourceId === sourceId)
  assert.ok(item, 'Missing ' + source + ' ' + sourceId)
  return item
}

// An owner-filed proposal is the one row left that waits on the owner.
function propose(key, at = nowMs()) {
  const proposalId = 'proposal-' + key
  store.ops.insertLearningProposal({ owner, proposalId, kind: 'disclosure_rule', scopeKey: 'project', payload: { title: key }, createdAt: at })
  return { id: proposalId }
}

function feedback(index) {
  store.claims.recordLearningSignal({
    owner, kind: 'funnel_feedback', createdAt: clock.now().toISOString(),
    payload: { action: 'promote', candidateId: 'change-' + index, sender: 'sender' },
  })
}

function seedDecisions() {
  const scope = { owner, scopeKey: 'feed.routing' }
  const input = { features: { urgency: 'high' }, fallback: 'queue', allowed: ['queue', 'route'] }
  for (let i = 0; i < 12; i++) {
    const task = { ...scope, batchId: 'batch', taskId: 'receipt-' + i }
    const { decision } = evolutionService.decisions.decide({ ...task, ...input })
    assert.equal(decision, 'queue')
    evolutionService.decisions.feedback({
      ...task, executorId: 'local-executor', verifierId: 'host-readback',
      evidence: {
        kind: 'independent_read_back', taskId: task.taskId, reference: 'record-' + i, version: '1',
        expectedDecision: 'route', actualDecision: decision, passed: false,
      },
    })
  }
  return () => evolutionService.decisions.preview(scope, input).decision
}

async function verifyReplay() {
  const preview = seedDecisions()
  const report = await replay.run()
  assert.deepEqual(report.errors, [])
  assert.equal(report.promoted, 1)
  const generationId = report.generations[0]
  const item = await find('generation', generationId)
  assert.equal(item.kind, 'skill')
  assert.equal(item.undo, 'rollback')
  assert.equal(item.state, 'applied')
  assert.equal(item.canUndo, true)
  assert.deepEqual(item.artifacts.map(a => a.kind).sort(), ['rule', 'skill'])
  assert.equal((await all()).filter(row => row.ruleId === item.ruleId).length, 1)
  assert.equal(preview(), 'route')
  const canonical = join(home, '.agents', 'skills', item.skillSlug, 'SKILL.md')
  const cli = join(home, '.claude', 'skills', item.skillSlug, 'SKILL.md')
  const markdown = readFileSync(canonical, 'utf8')
  assert.equal(readFileSync(cli, 'utf8'), markdown)
  assert.equal(skillLoader.readSkill(item.skillSlug).revision, generationId)
  const rule = () => evolutionService.store.getRule(owner, item.ruleId)
  const generation = () => learning.generations.get(owner, generationId)
  const states = () => item.artifacts.map(a => learning.ledger.getArtifact(owner, a.artifactId).status)

  await undo(item, 409, { at: nowMs() + ROLLBACK_WINDOW_MS + 1 })
  await undo(item, 409, { deps: { learning: undefined } })
  await undo(item, 404, { owner: 'another-owner' })
  assert.equal(generation().revertedBySeq, null)
  writeFileSync(canonical, markdown + 'Local change')
  assert.equal((await find('generation', generationId)).canUndo, false)
  await undo(item, 409)
  assert.equal(readFileSync(canonical, 'utf8'), markdown + 'Local change')
  writeFileSync(canonical, markdown)
  skillLoader.publisher.publish({ name: item.skillSlug, markdown, revision: 'newer', source: 'learned' })
  await undo(item, 409)
  assert.equal(rule().status, 'active')
  assert.equal(generation().revertedBySeq, null)
  assert.deepEqual(states(), ['active', 'active'])
  assert.equal(store.packKv.list(owner, 'kb', 'learning_feed_undo:generation:').length, 0)
  skillLoader.publisher.rollback(item.skillSlug, 'newer')
  await clock.advanceBy(1)
  assert.deepEqual(await undo(item), { ok: true, id: item.id })
  await undo(item, 409)
  assert.deepEqual(states(), ['retired', 'retired'])
  assert.equal(rule().status, 'tombstoned')
  assert.equal(preview(), 'queue')
  assert.equal(existsSync(canonical), false)
  assert.equal(existsSync(cli), false)
  assert.equal(skillLoader.readSkill(item.skillSlug), null)
  const rollbacks = learning.generations.list(owner).filter(g => g.revertsSeq === generation().seq)
  assert.equal(rollbacks.length, 1)
  assert.equal(rollbacks[0].reason, 'learning_feed_undo')
  assert.equal(generation().revertedBySeq, rollbacks[0].seq)
  assert.equal((await find('generation', generationId)).state, 'undone')
  assert.equal((await replay.run()).promoted, 0)
}

async function verifyDream() {
  const brain = 'work'
  const dreamId = 'dream_facts'
  const promotion = { owner, brain, dreamId, nowMs: nowMs(), ...DREAM_FACT_PROMOTION }
  const at = clock.now().toISOString()
  const claim = { owner, brain, subjectId: 'project', predicate: 'status_note', qualifier: 'state', value: 'ready',
    effect: 'changes', trustTag: 'owner_verified', sensitivity: 'normal', decayTier: 'event_1w', confidence: 0.95,
    recordedAt: at, occurredAt: at }
  const claimId = store.claims.reconcileClaim({ ...claim, sourceRef: 'source_a' }).claim.claimId
  store.claims.reconcileClaim({ ...claim, sourceRef: 'source_b' })
  assert.deepEqual(store.claims.promoteVerifiedFacts(promotion, [claimId]), [claimId])
  const runs = store.knowledgeJournal
  const base = {
    owner, dreamId, triggerKind: 'nightly', branchName: 'dream/work/' + dreamId, layer: 'L2_nightly',
    baseSha: 'a'.repeat(40), headSha: 'a'.repeat(40), status: 'committed', worktreePath: home,
    diffSummary: 'One fact promoted', createdAt: nowMs(),
  }
  runs.insertDreamRun(base)
  runs.insertDreamRun({ ...base, dreamId: 'dream_empty', diffSummary: 'No changes' })
  runs.insertDreamRun({
    ...base, dreamId: 'dream_old', headSha: 'b'.repeat(40), filesChanged: ['pages/report.md'],
    pagesUpdated: 1, diffSummary: 'One page edited',
  })
  const old = await find('dream', 'dream_old')
  assert.equal(old.canUndo, false)
  assert.deepEqual(old.filesChanged, ['pages/report.md'])
  assert.equal(old.summary, 'One page edited')
  await undo(old, 409)
  assert.equal((await find('dream', 'dream_empty')).canUndo, false)

  const item = await find('dream', dreamId)
  assert.equal(item.diff, '')
  assert.equal(item.canUndo, true)
  await undo(item, 409, { deps: { dreamEngine: undefined } })
  assert.equal(store.claims.getClaim(owner, claimId).decayTier, 'durable_1y')
  const outcomes = await Promise.all([undo(item, [200, 409]), undo(item, [200, 409])])
  assert.equal(outcomes.filter(result => result.ok).length, 1)
  assert.equal(outcomes.filter(result => result.code === 'conflict').length, 1)
  assert.equal(store.claims.getClaim(owner, claimId).decayTier, 'event_1w')
  const reverted = runs.getDreamRun(owner, dreamId)
  assert.equal(reverted.status, 'manual_reverted')
  assert.equal(JSON.parse(readFileSync(reverted.regressionSamplePath)).reason, 'learning_feed_undo')
  assert.equal(store.claims.queryLearningSignals({ owner, kind: 'dream_reverted' }).length, 1)
  assert.equal((await find('dream', dreamId)).canUndo, false)

  const newer = { ...claim, subjectId: 'other-project' }
  const protectedId = store.claims.reconcileClaim({ ...newer, sourceRef: 'report_a' }).claim.claimId
  store.claims.reconcileClaim({ ...newer, sourceRef: 'report_b' })
  const next = 'dream_reinforced'
  assert.deepEqual(store.claims.promoteVerifiedFacts({ ...promotion, dreamId: next }, [protectedId]), [protectedId])
  runs.insertDreamRun({ ...base, dreamId: next, branchName: 'dream/work/' + next })
  const stale = await find('dream', next)
  assert.equal(stale.canUndo, true)
  await clock.advanceBy(1)
  store.claims.upvoteClaim(owner, protectedId, clock.now().toISOString())
  await undo(stale, 409)
  assert.equal(store.claims.getClaim(owner, protectedId).decayTier, 'durable_1y')
  assert.equal(runs.getDreamRun(owner, next).status, 'committed')
}

async function verifyRule() {
  const ruleText = 'Prefer short release summaries'
  const scopeKey = 'release'
  const observed = await evolutionService.observeImplicit({ owner, scopeKey, ruleText, sourceKind: 'preference', occurrenceCount: 2 })
  assert.equal(observed.outcome, 'probation_entered')
  const ruleId = observed.rule.ruleId
  assert.equal((await find('rule', ruleId)).state, 'candidate')
  for (let i = 0; i < 3; i++) {
    const taskId = 'summary-' + i
    assert.equal(evolutionService.recordVerifiedOutcome({
      owner, scopeKey, ruleId, ruleText, taskId, decision: 'short',
      evidence: { kind: 'independent_read_back', taskId, reference: taskId, version: '1',
        expectedDecision: 'short', actualDecision: 'short', passed: true },
    }).credited, true)
  }
  const active = await find('rule', ruleId)
  assert.equal(active.state, 'applied')
  await undo(active)
  assert.equal(evolutionService.store.getRule(owner, ruleId).status, 'tombstoned')
  await undo(active, 409)
  assert.equal(evolutionService.listEvents(owner, ruleId).filter(event => event.eventKind === 'undone').length, 1)
  const explicit = evolutionService.applyExplicitRule({ owner, ruleText: 'User preference' })
  const stale = await find('rule', explicit.ruleId)
  evolutionService.lockRule(owner, explicit.ruleId, nowMs())
  await undo(stale, 409)
  assert.equal(evolutionService.store.getRule(owner, explicit.ruleId).status, 'owner_locked')
}

async function verifyPages() {
  const pending = propose('pending')
  const sharedId = 'same/id:naïve'
  const proposal = { owner, proposalId: sharedId, kind: 'disclosure_rule', scopeKey: 'local',
    payload: { title: 'Proposed change', pattern: 'raw-input-private' }, createdAt: nowMs() }
  store.ops.insertLearningProposal(proposal)
  store.ops.insertLearningProposal({ ...proposal, owner: 'another-owner', proposalId: 'other-secret' })
  learning.ledger.recordTask({ owner, taskId: sharedId, taskKind: 'verify', audience: 'work', input: { text: 'raw-input-private' } })
  const candidate = learning.propose({ owner, kind: 'skill', body: { kind: 'skill', slug: 'draft', markdown: 'raw-input-private' },
    topic: 'draft', audience: 'work', sourceTasks: [] })
  feedback(1)
  feedback(2)
  store.preferences.rebuild(owner, nowMs())
  const items = await all()
  assert.equal(items.length, 5)
  assert.equal(items.filter(item => item.sourceId === sharedId).length, 2)
  assert.doesNotMatch(JSON.stringify(items), /raw-input-private|other-secret/)
  const skill = await find('artifact', candidate.artifactId)
  assert.equal(skill.state, 'candidate')
  assert.equal(skill.kind, 'skill')
  assert.equal(skill.canUndo, false)
  await undo(skill, 409)
  const target = await find('proposal', sharedId)
  assert.equal(target.undo, 'dismiss')
  for (const opts of [{ session: true }, { headers: { 'x-mec-untrusted': '1' } },
    { headers: { 'x-mec-agent-session': 'run' } }, { headers: { 'x-mec-provenance': 'bad-json' } }]) {
    await get('', 403, opts)
    await undo(target, 403, opts)
  }
  await undo(target, 404, { owner: 'another-owner' })
  await undo(target, 400, { body: { owner: 'another-owner', action: 'confirm' } })
  await undo(target, 409, { deps: { policyGate: undefined } })
  assert.equal(store.ops.getLearningProposal(sharedId).status, 'open')
  for (const query of ['?limit=0', '?limit=201', '?cursor=bogus', '?owner=another-owner']) await get(query, 400)
  await undo({ id: 'invalid' }, 400)
  const first = await get('?limit=2')
  await clock.advanceBy(1)
  propose('newer', nowMs())
  const second = await get('?limit=2&cursor=' + first.nextCursor)
  const third = await get('?limit=2&cursor=' + second.nextCursor)
  assert.equal(third.nextCursor, null)
  assert.deepEqual([...first.items, ...second.items, ...third.items], items)
  const waiting = await find('proposal', pending.id)
  await undo(waiting)
  assert.equal(store.ops.getLearningProposal(pending.id).status, 'dismissed')
  await undo(target)
  await undo(target, 409)
  assert.equal(store.ops.getLearningProposal(sharedId).status, 'dismissed')
  assert.equal(store.ops.getLearningProposal('other-secret').status, 'open')

  const pref = items.find(item => item.source === 'preference')
  feedback(3)
  store.preferences.rebuild(owner, nowMs())
  await undo(pref, 409)
  const current = await find('preference', pref.sourceId)
  assert.equal(store.preferences.get(owner, pref.sourceId).retractedAt, null)
  await undo(current)
  store.preferences.rebuild(owner, nowMs())
  assert.equal(store.preferences.list(owner).length, 0)
  assert.equal((await find('preference', pref.sourceId)).state, 'undone')
  store.preferences.restore(owner, pref.sourceId)
  await undo(current, 409)
  assert.equal(store.preferences.list(owner).length, 1)
  await undo(await find('preference', pref.sourceId))
  assert.equal(store.packKv.list(owner, 'kb', 'learning_feed_undo:preference:').length, 2)
}

async function verifyIndependentGenerations() {
  await clock.advanceBy(PUBLISH_VALVE_WINDOW_MS + 1)
  const sourceTasks = ['signal-a', 'signal-b']
  for (const taskId of sourceTasks) {
    learning.ledger.recordTask({ owner, taskId, audience: 'work', taskKind: 'draft', input: {} })
    learning.recordEvidence(owner, taskId, [{ kind: 'read_back', subject: taskId, observedAt: nowMs(),
      source: taskId, reference: taskId, version: '1' }])
  }
  async function publish(topic) {
    const { artifactId } = learning.propose({ owner, topic, kind: 'preference', audience: 'work', sourceTasks,
      body: { kind: 'preference', scopeKey: 'feed', text: topic } })
    const { generation } = await learning.promote({ owner, artifactId })
    assert.ok(generation)
    return { artifactId, item: await find('generation', generation.generationId) }
  }
  const a = await publish('summary')
  const b = await publish('notes')
  assert.equal(b.item.canUndo, true)
  learning.generations.publish({ owner, added: [b.artifactId], reason: 'Later publication touching the same artifact' })
  await undo(b.item, 409)
  await undo(a.item)
  assert.equal(learning.ledger.getArtifact(owner, a.artifactId).status, 'retired')
  assert.equal(learning.ledger.getArtifact(owner, b.artifactId).status, 'active')
}

async function verifyDeepPaging() {
  const ids = new Set()
  for (let i = 0; i < 211; i++) ids.add(propose('deep-' + i, start - 1).id)
  const seen = new Set()
  let cursor = null
  let at = Infinity
  do {
    const page = await get('?limit=37' + (cursor ? '&cursor=' + cursor : ''))
    for (const item of page.items) {
      assert.ok(item.at <= at)
      at = item.at
      assert.equal(seen.has(item.id), false)
      seen.add(item.id)
      ids.delete(item.sourceId)
    }
    cursor = page.nextCursor
  } while (cursor)
  assert.equal(ids.size, 0)
}

try {
  assert.deepEqual(await get(), { items: [], nextCursor: null })
  await verifyPages()
  await verifyRule()
  await verifyDream()
  await verifyReplay()
  await verifyIndependentGenerations()
  await verifyDeepPaging()
  console.log('Learning feed verified: paging, ownership, stale edits, audited undo, dream retention, replay and CLI rollback.')
} finally {
  skillLoader.close()
  dualBrain.close()
  store.close()
  rmSync(home, { recursive: true, force: true })
}
