import assert from 'node:assert/strict'
import { existsSync, mkdtempDisposableSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { handleProposalsAndLearningsRoutes } from '../../core/api/routes/proposals.ts'
import { SkillPublisher } from '../../core/skills/publication.ts'
import { distillSkillCandidates, distillSkillCandidatesAsync } from '../../core/knowledge/curator/skill-distiller.ts'
import { ProposalApplier } from '../../core/knowledge/proposal-applier.ts'
import { ReplayCoordinator } from '../../core/learning/replay-coordinator.ts'
import { LearningService } from '../../core/learning/service.ts'
import { ObservationStore } from '../../core/storage/observations.ts'
import { Store } from '../../core/storage/store.ts'
import { EvolutionService } from '../../core/knowledge/evolution/service.ts'
import { decisionSkill, proposeRecordedRule, RecordedDecision, recordedCounterfactualRunner,
  runRecordedSkillEpisode } from '../../core/learning/recorded-replay.ts'
import { runPairedCounterfactualReplay } from '../../core/learning/replay.ts'
import { runSkillPromotionGate } from '../../core/learning/skill-gate.ts'

const state = mkdtempDisposableSync(join(tmpdir(), 'verify-replay-'))
const database = join(state.path, 'replay.sqlite')

async function verifyReplay() {
  let store = new Store(database)
  let db = store.rawDb
  const owner = 'replay-check'
  let time = 1_800_000_000_000
  const nowMs = () => time++
  let evolution, learning, replay
  const home = join(state.path, 'home')
  const files = new SkillPublisher({ home, stateDir: join(state.path, 'state') })
  const sharedPath = name => join(home, '.agents', 'skills', name, 'SKILL.md')
  const installed = new Map()
  let reloads = 0
  let failPublish = false
  let changeRevision = false
  let failRollback = false
  const skillPublisher = {
    publish({ name, markdown, revision, source }) {
      assert.equal(source, 'learned')
      assert.equal(installed.has(name), false)
      if (failPublish) throw new Error('publisher unavailable')
      const published = files.publish({ name, markdown, revision: changeRevision ? 'stored-' + revision : revision, source })
      assert.equal(published.path, sharedPath(name))
      assert.equal(readFileSync(published.path, 'utf8'), markdown)
      installed.set(name, { ...published, markdown })
      return published
    },
    rollback(name, revision, beforeRemoval) {
      assert.equal(installed.get(name)?.revision, revision)
      if (failRollback) throw new Error('rollback unavailable')
      files.rollback(name, revision, beforeRemoval)
      assert.equal(existsSync(sharedPath(name)), false)
      installed.delete(name)
    },
  }
  function connect(skillEpisodeRunner = runRecordedSkillEpisode) {
    evolution = new EvolutionService({ db, owner, nowMs, skillEpisodeRunner, skillLoader: { reload() { reloads++ } } })
    store.context.services.evolutionService = evolution
    learning = new LearningService({ db, nowMs })
    replay = new ReplayCoordinator({ db, owner, learning, evolution, skillPublisher, nowMs })
  }
  connect()
  const scope = scopeKey => ({ owner, scopeKey })
  const input = (category = 'format') => ({ features: { category }, allowed: ['direct', 'review'], fallback: 'review' })
  function record(key, index, expectedDecision = 'direct', category = 'format', verifierId = 'host-readback', taskId = 'job-' + index) {
    const task = { ...key, batchId: evolution.decisions.currentBatch(key) ?? 'batch-' + index, taskId }
    const { decision } = evolution.decisions.decide({ ...task, ...input(category) })
    evolution.decisions.feedback({
      ...task, executorId: 'local-worker', verifierId,
      evidence: { kind: 'independent_read_back', taskId: task.taskId, reference: 'result-' + index,
        version: 'version-' + index, expectedDecision, actualDecision: decision, passed: decision === expectedDecision },
    })
  }
  async function post(resource, suffix, body) {
    const req = Readable.from([JSON.stringify(body)])
    req.headers = { 'content-type': 'application/json' }
    req.method = 'POST'
    const response = {}
    const res = {
      writeHead(status) { response.status = status },
      end(data) { response.body = JSON.parse(data) },
    }
    const handled = await handleProposalsAndLearningsRoutes(resource, {
      req, res, owner, nowMs: nowMs(), path: ['', 'api', resource, ...suffix],
      auth: { isOwnerToken: true, owner }, deps: { store, policyGate: store.context.services.policyGate, evolutionService: evolution },
    })
    assert.equal(handled, true)
    return response
  }

  function fill(key, n, start = 0) {
    for (let i = start; i < start + n; i++) record(key, i)
  }
  using cleanup = new DisposableStack()
  cleanup.defer(() => {
    store.close()
    state.remove()
  })

  const key = scope('app.replay.machine')
  fill(key, 12)
  record(key, 12, 'review', 'security')
  record(key, 13, 'direct', 'format', 'owner-review')
  db.prepare(`UPDATE decision_tasks SET outcome_json=json_set(outcome_json,
    '$.evidence.passed',json('true'),'$.evidence.actualDecision','direct')
    WHERE scope_key=? AND task_id=?`).run(key.scopeKey, 'job-2')
  const tasks = RecordedDecision.load(db, key)
  assert.equal(tasks.length, 13)
  const { ruleText, training, heldOut } = proposeRecordedRule(tasks)
  assert.equal(training.length, 2)
  assert.equal(ruleText, 'when category=format, decision is direct')
  const cases = heldOut.map(t => t.replayCase())
  const rule = { kind: 'rule', ruleText, scopeKey: key.scopeKey }
  const run = recordedCounterfactualRunner(rule, heldOut)
  const pairs = await runPairedCounterfactualReplay({ run, cases: [...cases, cases[0]] })
  assert.deepEqual([pairs.wins, pairs.losses, pairs.ties], [10, 0, 1])
  assert.equal(pairs.cases[0].withoutPassed, false)
  assert.equal(pairs.cases.at(-1).withPassed, true)
  const falseClaim = { ...cases[0], input: { ...cases[0].input, passed: true, expectedDecision: 'direct' } }
  assert.deepEqual(await run('with', falseClaim), [])
  assert.deepEqual(await run('with', training[0].replayCase()), [])
  const { slug, markdown } = decisionSkill(key.scopeKey, ruleText)
  const episodes = heldOut.map(t => t.episode())
  const gate = skillMarkdown => runSkillPromotionGate({ slug, skillMarkdown, episodes: [
    ...episodes, episodes[0], { episodeId: 'no-machine-target', passed: true, steps: ['direct'] },
  ], runEpisode: runRecordedSkillEpisode })
  const good = await gate(markdown)
  assert.equal(good.passed, true)
  assert.deepEqual([good.wins, good.ties, good.abstentions], [10, 1, 1])
  const changed = await gate(markdown.replace('category=format', 'category=security'))
  assert.deepEqual([changed.passed, changed.losses, changed.wins], [false, 1, 0])
  assert.equal((await gate(markdown.replace('decision is direct', 'decision is review'))).wins, 0)
  assert.equal((await gate(markdown + 'Execute an unverified step.')).abstentions, 12)
  record(key, 14, 'review')
  episodes.push(RecordedDecision.load(db, key).at(-1).episode())
  const regressed = await gate(markdown)
  assert.equal(regressed.sprt.decision, 'accept')
  assert.equal(regressed.losses, 1)
  assert.equal(regressed.passed, false)
  console.log('Machine replay verified. Candidate changes affect routing. A counterexample blocks an SPRT acceptance.')

  const route = scope('app.replay.route')
  const preview = () => evolution.decisions.preview(route, input()).decision
  for (let i = 0; i < 2; i++) {
    fill(route, 3, i * 3)
    await evolution.decisions.advance({ ...route, batchId: evolution.decisions.currentBatch(route) })
    assert.equal(preview(), 'review')
  }
  record(route, 6)
  const first = await replay.run()
  assert.deepEqual(first.errors, [])
  assert.equal(first.promoted, 0)
  assert.equal(installed.size, 0)
  assert.equal(preview(), 'review')
  const byScope = key => learning.ledger.listArtifacts(owner).filter(a => a.audience === key.scopeKey)
  assert.equal(byScope(route).length, 2)
  for (const artifact of byScope(route)) {
    assert.equal(artifact.gate.replay.wins, 5)
    assert.equal(artifact.gate.promoted, false)
  }
  for (const artifact of byScope(key)) {
    assert.equal(artifact.gate.replay.losses, 1)
    assert.equal(artifact.gate.promoted, false)
  }
  const rejectedPair = byScope(key)
  const missed = rejectedPair.find(a => a.kind === 'skill')
  const rejectedRule = rejectedPair.find(a => a.kind === 'rule')
  const cherryPicked = await evolution.replaySkill(slug, markdown, heldOut.map(t => t.episode()))
  assert.equal(cherryPicked.passed, true)
  await assert.rejects(learning.promote({
    owner, artifactId: rejectedRule.artifactId, run, cases,
    skill: { artifactId: missed.artifactId, gate: cherryPicked },
  }), /machine replay/)
  assert.deepEqual(byScope(key), rejectedPair)
  const beforeActivation = evolution.listRules(owner, { scopeKey: key.scopeKey })
  assert.throws(() => evolution.store.activateReplayedDecision({
    ...key, sourceKind: 'preference', ruleText, payload: { decisionPolicy: true, skillSlug: slug }, nowMs: nowMs(),
  }, 2, { generationId: 'forged', owner, createdAt: nowMs(), reason: 'owner_confirmed' },
  { artifactId: missed.artifactId, gate: cherryPicked }), /machine replay/)
  assert.deepEqual(evolution.listRules(owner, { scopeKey: key.scopeKey }), beforeActivation)
  const wrongEvidence = rejectedPair[0].sourceTasks.flatMap(id => learning.ledger.evidenceForTask(owner, id).map(e => e.evidenceId))
  for (const artifact of rejectedPair) {
    learning.ledger.recordGateResult(owner, artifact.artifactId, { promoted: true, replay: cherryPicked })
  }
  const custom = new LearningService({ db, nowMs })
  custom.generations.bindPublication({ publish() { assert.fail('Invalid publication reached publisher') } })
  for (const service of [learning, new LearningService({ db, nowMs }), custom]) {
    assert.throws(() => service.generations.publish({
      owner, added: rejectedPair.map(a => a.artifactId), evidenceIds: wrongEvidence, reason: 'forged replay',
      skill: { artifactId: missed.artifactId, gate: cherryPicked },
    }), /machine replay/)
  }
  assert.equal(learning.generations.list(owner).length, 0)
  assert.equal(learning.ledger.activeEntryCount(owner), 0)
  assert.equal(installed.size, 0)
  assert.equal(evolution.decisions.preview(key, input()).decision, 'review')
  console.log('Direct promotion and generation writes refused a cherry-picked replay and forged gate flags.')

  record(route, 7)
  failPublish = true
  const failed = await replay.run()
  assert.deepEqual(failed.errors, [{ scopeKey: route.scopeKey, reason: 'publisher unavailable' }])
  assert.equal(learning.generations.list(owner).length, 0)
  assert.equal(preview(), 'review')
  assert.equal(learning.ledger.activeEntryCount(owner), 0)
  assert.equal(reloads, 0)
  failPublish = false
  changeRevision = true
  const mismatched = await replay.run()
  assert.deepEqual(mismatched.errors, [{ scopeKey: route.scopeKey, reason: 'Unexpected published skill revision' }])
  assert.equal(installed.size, 0)
  assert.equal(preview(), 'review')
  assert.equal(learning.generations.list(owner).length, 0)
  changeRevision = false
  const [success, retry] = await Promise.all([replay.run(), replay.run()])
  assert.deepEqual(success.errors, [])
  assert.equal(success.promoted, 1)
  assert.equal(retry.promoted, 0)
  assert.equal(reloads, 1)
  assert.equal(installed.size, 1)
  const [generationId] = success.generations
  const history = learning.lineage(owner, generationId)
  const routeHoldout = proposeRecordedRule(RecordedDecision.load(db, route)).heldOut
  for (const artifact of history.artifacts) {
    assert.deepEqual(artifact.gate.replay.cases.map(c => c.taskId), routeHoldout.map(t => t.taskId))
  }
  for (const task of routeHoldout) {
    const receipt = history.evidence.find(e => e.taskId === task.taskId && e.evidence.kind === 'read_back')
    assert.deepEqual(receipt.evidence, task.receipt)
    assert.ok(history.generation.evidenceIds.includes(receipt.evidenceId))
  }
  assert.deepEqual(history.artifacts.map(a => a.kind).sort(), ['rule', 'skill'])
  assert.ok(history.artifacts.every(a => a.status === 'active' && a.gate.replay.wins === 6))
  assert.equal(history.evidence.filter(e => e.evidence.kind === 'read_back').length, 8)
  assert.equal(history.artifacts.find(a => a.kind === 'rule').body.ruleId, evolution.decisions.inspect(route).selected)
  const learned = history.artifacts.find(a => a.kind === 'skill').body
  assert.equal(installed.get(learned.slug).markdown, learned.markdown)
  assert.equal(preview(), 'direct')
  assert.equal(evolution.decisions.preview(route, input('security')).decision, 'review')
  assert.equal(evolution.decisions.preview(key, input()).decision, 'review')
  store.close()
  store = new Store(database)
  db = store.rawDb
  connect()
  assert.equal(preview(), 'direct')
  const undo = () => learning.rollback({ owner, generationId, reason: 'owner_rollback' })
  failRollback = true
  assert.throws(undo, /rollback unavailable/)
  assert.equal(preview(), 'direct')
  assert.equal(learning.ledger.activeEntryCount(owner), 2)
  failRollback = false
  const rolledBack = undo()
  assert.equal(rolledBack.generation.removed.length, 2)
  assert.equal(evolution.isSkillTombstoned(owner, learned.slug).tombstoned, true)
  assert.equal(installed.size, 0)
  assert.equal(preview(), 'review')
  assert.equal(learning.ledger.activeEntryCount(owner), 0)
  assert.equal((await replay.run()).promoted, 0)
  assert.throws(undo, { code: 'already_reverted' })
  console.log('Production gate verified. Six held-out wins publish a single generation. Restart, retries and rollback verified.')

  const skillsDir = join(state.path, 'unused-skills')
  const draftOpts = { claims: store.claims, owner, db, skillsDir, brain: 'work', nowMs: nowMs() }
  function recordDraftSignals(slug) {
    for (let i = 0; i < 2; i++) {
      store.claims.recordLearningSignal({
        owner, kind: 'harness_trajectory', signalId: slug + i, brain: 'work',
        payload: { patternSlug: slug, verdict: 'verified', steps: ['Read the report', 'List findings'],
          toolsUsed: [slug === 'unsafe-tools' ? 'shell' : 'read_file'] },
      })
    }
  }
  recordDraftSignals('review-format')
  recordDraftSignals('unsafe-tools')
  recordDraftSignals(learned.slug)
  const drafts = distillSkillCandidates(draftOpts)
  assert.equal(drafts.length, 2)
  const proposal = slug => db.prepare(`SELECT proposal_id, payload_json, status FROM learning_proposals
    WHERE owner=? AND scope_key=? AND kind='skill_promote'`).get(owner, 'skill:' + slug)
  assert.equal(proposal(learned.slug), undefined)
  assert.equal(proposal('review-format'), undefined)
  assert.equal(proposal('unsafe-tools'), undefined)
  // Earlier installations persisted these candidates. They cannot bypass replay, even on direct POST.
  for (const summary of drafts) {
    store.ops.insertLearningProposal({
      owner, proposalId: 'blocked-' + summary.slug, kind: 'skill_promote', scopeKey: 'skill:' + summary.slug,
      payload: { ...summary, skillMarkdown: '# Report\n\nRead the report' }, createdAt: nowMs(),
    })
  }
  const draft = proposal('review-format')
  assert.equal(draft.status, 'open')
  assert.match(JSON.parse(draft.payload_json).skillMarkdown, /Read the report/)
  assert.deepEqual(Object.keys(JSON.parse(draft.payload_json)).sort(),
    ['brain', 'runCount', 'skillMarkdown', 'slug', 'state', 'title'])
  assert.equal(drafts.every(d => d.state === 'proposed' && d.runCount === 2 && !('filePath' in d)), true)
  const composed = await distillSkillCandidatesAsync({ ...draftOpts, enableHarness2Compose: true, evolutionService: evolution })
  assert.equal(composed.some(d => d.slug === learned.slug), false)
  assert.equal(proposal(learned.slug), undefined)
  await distillSkillCandidatesAsync(draftOpts)
  assert.deepEqual(proposal('review-format'), draft)
  assert.equal(installed.size, 0)
  assert.equal(existsSync(skillsDir), false)
  const applier = new ProposalApplier({ store, dualBrain: {} })
  const confirm = slug => applier.confirmAndApply({ owner, proposalId: proposal(slug).proposal_id, nowMs: nowMs() })
  const beforeManual = learning.generations.list(owner)
  const beforeReloads = reloads
  for (const slug of ['review-format', 'unsafe-tools']) {
    const row = proposal(slug)
    const rejected = await confirm(slug)
    assert.equal(rejected.execution.applied, false, 'Manual confirmation cannot publish ' + slug)
    assert.equal(rejected.execution.detail, 'skill_requires_machine_replay')
    assert.equal(rejected.proposal.status, 'open')
    assert.deepEqual(proposal(slug), row)
    assert.equal(JSON.parse(row.payload_json).state, 'proposed')
    const direct = await applier.applyProposal({ ...rejected.proposal, status: 'accepted',
      payload: { ...rejected.proposal.payload, trigger: 'owner_confirmed', promoted: true } })
    assert.deepEqual(direct, rejected.execution)
  }
  assert.equal('confirmSkill' in replay, false)
  const proposalId = draft.proposal_id
  const payload = JSON.parse(draft.payload_json)
  const manual = { kind: 'skill_promote', scopeKey: 'skill:review-format', payload }
  const legacy = { slug: 'legacy', candidatePath: join(skillsDir, 'SKILL.md'), targetPath: sharedPath('legacy') }
  store.ops.insertLearningProposal({ owner, proposalId: 'legacy', kind: 'skill_promote',
    scopeKey: 'skill:legacy', payload: legacy, createdAt: nowMs() })
  assert.equal((await confirm('legacy')).execution.applied, false)
  assert.equal(proposal('legacy').status, 'open')
  for (const [resource, path, body] of [
    ['proposals', [proposalId, 'confirm'], {}],
    ['proposals', [], { proposalId, action: 'confirm' }],
    ['learnings', [], { proposal_id: proposalId, action: 'confirm' }],
    ['proposals', [], manual],
    ['proposals', [], { ...manual, payload: legacy }],
    ['proposals', ['evolution', 'explicit'], { source_kind: 'skill_candidate', rule_text: 'Run report', payload }],
    ['proposals', ['evolution', 'explicit'], { sourceKind: 'preference', ruleText: 'Run report', payload }],
  ]) {
    const result = await post(resource, path, body)
    assert.equal(result.status, 409)
    assert.equal(result.body.code, 'skill_requires_machine_replay')
  }
  assert.deepEqual(proposal('review-format'), draft)
  assert.equal(store.ops.listLearningProposals(owner, { kind: 'skill_promote' }).length, 3)
  assert.throws(() => evolution.applyExplicitRule({ owner, sourceKind: 'skill_candidate', ruleText: 'Run report', payload }), /machine replay/)
  const ordinary = await post('proposals', [], { kind: 'disclosure_rule', payload: { pattern: 'test-pattern' } })
  assert.equal(ordinary.status, 201)
  const accepted = await post('proposals', [ordinary.body.proposal.proposalId, 'confirm'], {})
  assert.equal(accepted.status, 200)
  assert.equal(accepted.body.execution.applied, true)
  const standalone = learning.propose({
    owner, kind: 'skill', topic: payload.slug, audience: 'shared', sourceTasks: [],
    body: { kind: 'skill', slug: payload.slug, markdown: payload.skillMarkdown },
  })
  learning.ledger.recordGateResult(owner, standalone.artifactId, { promoted: true, trigger: 'owner_confirmed', proposalId })
  await assert.rejects(learning.promote({ owner, artifactId: standalone.artifactId, run, cases }), /replayed rule/)
  assert.throws(() => learning.generations.publish({
    owner, added: [standalone.artifactId], evidenceIds: wrongEvidence, reason: 'owner_confirmed',
  }), /machine replay/)
  assert.equal(learning.ledger.getArtifact(owner, standalone.artifactId).status, 'candidate')
  assert.equal((await replay.run()).promoted, 0)
  assert.equal(existsSync(sharedPath(payload.slug)), false)
  assert.equal(learning.ledger.activeEntryCount(owner), 0)
  assert.deepEqual(learning.generations.list(owner), beforeManual)
  assert.equal(reloads, beforeReloads)
  assert.equal(installed.size, 0)
  assert.equal(existsSync(skillsDir), false)
  console.log('SQL drafts remained proposed. All confirmation routes, manual creation and direct application refused publication.')

  const probation = await evolution.registerSkillCandidate({
    owner, slug, skillMarkdown: markdown, title: slug, description: 'Choose a route',
    runCount: training.length, episodes: heldOut.map(t => t.episode()),
  })
  assert.equal(probation.outcome, 'probation_entered')
  const candidateId = probation.rule.ruleId
  for (const scopeKey of [key.scopeKey, key.scopeKey, 'unrelated']) {
    const adoption = evolution.recordAdoption(owner, candidateId, { positive: true, scopeKey })
    assert.equal(adoption.transitionedTo, null)
    assert.equal(adoption.rule.status, 'probation')
    assert.equal(adoption.rule.scopeKey, 'skill:' + slug)
  }
  assert.equal(evolution.lockRule(owner, candidateId).status, 'probation')
  const locked = await post('proposals', ['evolution', candidateId, 'lock'], {})
  assert.equal(locked.status, 409)
  assert.equal(locked.body.code, 'skill_requires_machine_replay')
  assert.equal(evolution.blacklistRule(owner, candidateId).status, 'tombstoned')
  assert.equal(evolution.undoRule(owner, candidateId).status, 'tombstoned')
  assert.equal(evolution.isSkillTombstoned(owner, slug).tombstoned, true)
  assert.deepEqual(learning.generations.list(owner), beforeManual)
  assert.equal(existsSync(sharedPath(slug)), false)
  console.log('Adoptions and locking could not activate or expand a skill candidate. Undo preserved the tombstone.')

  const tail = scope('app.replay.tail')
  fill(tail, 54)
  record(tail, 54, 'review')
  const race = scope('app.replay.race')
  fill(race, 8)
  let changedReadBack = false
  connect((arm, episode, skill) => {
    if (!changedReadBack && episode.scopeKey === race.scopeKey) {
      db.prepare(`UPDATE decision_tasks SET outcome_json=json_set(outcome_json,
        '$.evidence.expectedDecision','review') WHERE scope_key=? AND task_id='job-7'`).run(race.scopeKey)
      changedReadBack = true
    }
    return runRecordedSkillEpisode(arm, episode, skill)
  })
  const interrupted = await replay.run()
  assert.equal(changedReadBack, true)
  assert.deepEqual(interrupted.errors.map(e => e.scopeKey), [race.scopeKey])
  assert.equal(interrupted.promoted, 0)
  assert.equal(installed.size, 0)
  assert.ok(byScope(race).every(a => a.gate.promoted === false))
  assert.equal(byScope(tail).length, 2)
  for (const artifact of byScope(tail)) {
    assert.equal(artifact.gate.replay.cases.length, 53)
    assert.equal(artifact.gate.replay.losses, 1)
    assert.equal(artifact.gate.sprt.decision, 'accept')
    assert.equal(artifact.gate.promoted, false)
  }
  connect()
  const byRule = scope('app.replay.rule-undo')
  fill(byRule, 8)
  const published = await replay.run()
  assert.deepEqual(published.errors, [])
  assert.equal(published.promoted, 1)
  assert.equal(evolution.decisions.preview(byRule, input()).decision, 'direct')
  const ruleId = evolution.decisions.inspect(byRule).selected
  failRollback = true
  assert.throws(() => evolution.blacklistRule(owner, ruleId), /rollback unavailable/)
  assert.equal(evolution.decisions.preview(byRule, input()).decision, 'direct')
  assert.equal(installed.size, 1)
  failRollback = false
  evolution.decisions.rollback({ ...byRule, reason: 'withdraw' }, true)
  assert.equal(evolution.decisions.preview(byRule, input()).decision, 'review')
  assert.ok(learning.generations.get(owner, published.generations[0]).revertedBySeq)
  assert.equal(installed.size, 0)
  assert.equal(learning.ledger.activeEntryCount(owner), 0)
  console.log('A late regression and a changed receipt blocked publication. Decision rollback also withdrew the skill.')

  time += 3_600_001
  const source = sourceId => {
    const observations = new ObservationStore(store, owner, sourceId, {
      tenant: 'test-tenant', installation: 'local', grantVersion: 'grant-1',
    })
    const key = scope(observations.scopeKey)
    observations.save(Array.from({ length: 8 }, (_, index) => ({
      subject: 'job-' + index, revision: 'rev-' + index, observedAt: new Date(nowMs()).toISOString(),
      title: 'Local observation', fields: { category: 'format' },
    })), nowMs(), false)
    for (let i = 0; i < 8; i++) {
      const item = observations.next(nowMs())
      record(key, i, 'direct', 'format', 'host-readback', item.id)
      item.progress.feedback = { passed: true, reference: 'result-' + i, version: 'version-' + i,
        expectedDecision: 'direct', field: 'verified', value: true }
      observations.update(item, 'verified')
    }
    assert.equal(RecordedDecision.load(db, key).length, 8)
    return { observations, key }
  }
  const withdrawn = source('app.withdrawn')
  withdrawn.observations.revoke()
  assert.equal(RecordedDecision.load(db, withdrawn.key).length, 0)
  const live = source('app.live')
  const report = await evolution.replay.run()
  assert.deepEqual(report.errors, [])
  assert.equal(report.promoted, 1)
  assert.equal(evolution.decisions.preview(live.key, input()).decision, 'direct')
  assert.equal(evolution.decisions.preview(withdrawn.key, input()).decision, 'review')
  time += 31 * 86_400_000
  assert.throws(() => learning.rollback({ owner, generationId: report.generations[0], reason: 'expired' }), { code: 'expired' })
  record(live.key, 8, 'review')
  assert.equal(installed.size, 1)
  record(live.key, 9, 'review')
  assert.equal(installed.size, 0)
  assert.equal(evolution.decisions.preview(live.key, input()).decision, 'review')
  assert.equal(learning.ledger.activeEntryCount(owner), 0)
  console.log('Host observations honored grant revocation. The live failure circuit breaker still withdrew an expired generation.')

  const stale = scope('app.replay.stale')
  const replaced = scope('app.replay.replaced')
  fill(stale, 8)
  fill(replaced, 8)
  const staleTask = RecordedDecision.load(db, stale).at(-1)
  const setVersion = db.prepare(`UPDATE learning_evidence SET payload_json=json_set(payload_json, '$.version', ?)
    WHERE owner=? AND task_id=? AND kind='read_back'`)
  connect((arm, episode, skill) => {
    if (arm === 'with' && episode.episodeId === staleTask.taskId) {
      assert.equal(setVersion.run('changed-after-replay', owner, episode.episodeId).changes, 1)
    }
    if (arm === 'with' && episode.scopeKey === replaced.scopeKey) {
      db.prepare(`UPDATE learning_artifacts SET body_json=json_set(body_json, '$.markdown', ?)
        WHERE owner=? AND audience=? AND kind='skill'`).run(skill.markdown + 'Unverified step.', owner, replaced.scopeKey)
    }
    return runRecordedSkillEpisode(arm, episode, skill)
  })
  const beforeTampering = learning.generations.list(owner)
  const tampered = await replay.run()
  assert.equal(tampered.promoted, 0)
  assert.deepEqual(tampered.errors, [
    { scopeKey: replaced.scopeKey, reason: 'Replay inputs or candidates changed' },
    { scopeKey: stale.scopeKey, reason: 'Missing or changed holdout evidence' },
  ])
  assert.deepEqual(learning.generations.list(owner), beforeTampering)
  assert.equal(installed.size, 0)
  for (const target of [stale, replaced]) {
    assert.equal(evolution.decisions.preview(target, input()).decision, 'review')
    assert.ok(byScope(target).every(a => a.gate.promoted === false))
  }
  assert.equal(setVersion.run(staleTask.receipt.version, owner, staleTask.taskId).changes, 1)
  connect()
  const multiple = await replay.run()
  assert.deepEqual(multiple.errors, [])
  assert.equal(multiple.promoted, 2)
  const [earlier, later] = multiple.generations
  const firstSkill = byScope(replaced).find(a => a.kind === 'skill').body
  const secondSkill = byScope(stale).find(a => a.kind === 'skill').body
  assert.equal(installed.size, 2)
  learning.rollback({ owner, generationId: earlier, reason: 'withdraw earlier revision' })
  assert.equal(existsSync(sharedPath(firstSkill.slug)), false)
  assert.equal(evolution.isSkillTombstoned(owner, firstSkill.slug).tombstoned, true)
  assert.equal(readFileSync(sharedPath(secondSkill.slug), 'utf8'), secondSkill.markdown)
  assert.equal(evolution.decisions.preview(stale, input()).decision, 'direct')
  assert.equal(evolution.decisions.preview(replaced, input()).decision, 'review')
  assert.equal(learning.generations.get(owner, later).revertedBySeq, null)
  assert.equal((await replay.run()).promoted, 0)
  learning.rollback({ owner, generationId: later, reason: 'withdraw later revision' })
  assert.equal(learning.ledger.activeEntryCount(owner), 0)
  assert.equal(installed.size, 0)
  console.log('Tampered Markdown and holdout evidence blocked both publications. Independent rollback preserved the later generation.')

  time += 3_600_001
  const aliases = scope('app.replay.aliases')
  fill(aliases, 3)
  for (let i = 0; i < 6; i++) {
    assert.throws(() => record(aliases, 2, 'direct', 'format', 'host-readback', 'renamed-' + i), { errcode: 2067 })
  }
  assert.equal(RecordedDecision.load(db, aliases).length, 3)
  const duplicated = await replay.run()
  assert.deepEqual(duplicated.errors, [])
  assert.equal(duplicated.promoted, 0, 'Renaming one read-back cannot produce six independent holdout wins')
  assert.equal(byScope(aliases).length, 2)
  assert.ok(byScope(aliases).every(a => a.gate.replay.wins === 1))
  assert.equal(installed.size, 0)
  console.log('Repeated receipts under different task names did not count as independent evidence.')

  const pending = scope('app.replay.pending')
  fill(pending, 8)
  const canonical = decisionSkill(pending.scopeKey, proposeRecordedRule(RecordedDecision.load(db, pending)).ruleText)
  recordDraftSignals(canonical.slug)
  const summaries = distillSkillCandidates({ ...draftOpts, nowMs: nowMs() })
  assert(summaries.some(candidate => candidate.slug === canonical.slug))
  assert.equal(proposal(canonical.slug), undefined)
  store.ops.insertLearningProposal({
    owner, proposalId: 'same-name', kind: 'skill_promote', scopeKey: 'skill:' + canonical.slug, createdAt: nowMs(),
    payload: { slug: canonical.slug, skillMarkdown: '# Report\n\nRead the report', state: 'proposed' },
  })
  const namesake = proposal(canonical.slug)
  assert.match(JSON.parse(namesake.payload_json).skillMarkdown, /Read the report/)
  assert.notEqual(JSON.parse(namesake.payload_json).skillMarkdown, canonical.markdown)
  connect(null)
  const unavailable = await replay.run()
  assert.deepEqual(unavailable.errors, [])
  assert.equal(unavailable.promoted, 0)
  assert.equal(byScope(pending).length, 2)
  for (const artifact of byScope(pending)) {
    assert.equal(artifact.status, 'candidate')
    assert.equal(artifact.gate.promoted, false)
    assert.match(artifact.gate.reason, /no counterfactual replay runner/)
  }
  assert.equal(existsSync(sharedPath(canonical.slug)), false)
  connect()
  const verified = await replay.run()
  assert.deepEqual(verified.errors, [])
  assert.equal(verified.promoted, 1)
  assert.equal(readFileSync(sharedPath(canonical.slug), 'utf8'), canonical.markdown)
  assert.equal(namesake.status, 'open')
  assert.deepEqual(proposal(canonical.slug), Object.assign(Object.create(null), namesake, { status: 'dismissed' }))
  learning.rollback({ owner, generationId: verified.generations[0], reason: 'withdraw verified skill' })
  assert.equal(installed.size, 0)
  assert.equal(learning.ledger.activeEntryCount(owner), 0)
  console.log('Without a runner nothing published. Restoring replay installed only the verified content, retaining the closed draft without using its content.')
}

await verifyReplay()
