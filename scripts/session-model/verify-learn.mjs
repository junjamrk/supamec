import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { until, withDemo } from './demo-driver.mjs'

const home = realpathSync(homedir())
assert(realpathSync(tmpdir()).startsWith(home + sep))
assert(realpathSync(process.env.MEC_STATE_DIR).startsWith(home + sep))
assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
registerHooks({
  resolve(specifier, context, next) {
    assert(!/^(?:@slack\/|@larksuiteoapi\/|telegram(?:\/|$)|@mtcute\/)/u.test(specifier))
    return next(specifier, context)
  },
})
const { ClaimsStore } = await import('../../core/knowledge/claims-store.ts')
const { distillSkillCandidatesAsync } = await import('../../core/knowledge/curator/skill-distiller.ts')
const owner = 'session-demo-owner'
const sha = data => createHash('sha256').update(data).digest('hex')
const ledgerEntry = (id, from) => ({
  id, revision: 1, title: id, from, to: 'colleague', dueAt: '2027-02-01T00:00:00Z',
})

async function checkHistory(db) {
  const { prepareLocalWorkflow } = await import('../../packs/local-workflows/index.ts')
  const { default: manifest } = await import('../../apps/catalog/commitment-audit.json', { with: { type: 'json' } })
  const { EvolutionService } = await import('../../core/knowledge/evolution/service.ts')
  const { RecordedDecision, proposeRecordedRule } = await import('../../core/learning/recorded-replay.ts')
  const key = { owner: 'history-check', scopeKey: manifest.id }
  const { decisions } = new EvolutionService({ db, owner: key.owner })
  const { allowed, fallback, feature } = manifest.learning
  const inputDir = process.env.MEC_STATE_DIR
  for (const [i, category] of ['ledger', 'different', 'ledger', 'ledger', 'ledger'].entries()) {
    const subject = 'history-' + i
    const entry = ledgerEntry(subject, key.owner)
    const input = JSON.stringify({ subject, category, data: { rows: [entry] } })
    writeFileSync(join(inputDir, subject + '.json'), input, { flag: 'wx' })
    const signal = { subject, revision: sha(input), fields: { [feature]: category } }
    const work = await prepareLocalWorkflow({ owner: key.owner, grant: { manifest }, signal, inputDir, active: () => true })
    const task = { ...key, batchId: 'history', taskId: subject }
    const { decision } = decisions.decide({ ...task, features: signal.fields, allowed, fallback })
    const review = { body: JSON.stringify({ items: [{ id: entry.id, revision: entry.revision }] }) }
    const propose = i === 0 ? { body: '{"items":[]}' } : review
    const { reference, version, expectedDecision } = await work.executeAndVerify(decision, { propose, review })
    decisions.feedback({ ...task, executorId: manifest.id, verifierId: 'host-readback', evidence: {
      kind: 'independent_read_back', taskId: subject, reference, version, expectedDecision,
      actualDecision: decision, passed: decision === expectedDecision,
    } })
  }
  const tasks = RecordedDecision.load(db, key)
  assert.equal(tasks.length, 5)
  assert.equal(proposeRecordedRule(tasks), null, 'Earlier failure of the direct route must veto the candidate')
  const candidate = proposeRecordedRule(tasks.slice(1))
  assert.deepEqual(candidate.training, tasks.slice(2, 4))
  assert.deepEqual(candidate.heldOut, tasks.slice(4))
  console.log('earlier counterexample vetoed, earlier unrelated task excluded')
}

async function auditLedger({ api, core, stateDir, rows, command }) {
  const id = 'commitment-audit'
  const { digest } = (await api('apps')).items.find(item => item.id === id)
  const app = (await api('apps/' + id + '/install', 'POST', { digest })).items.find(item => item.id === id)
  const dir = realpathSync(app.localInputDir)
  assert(dir.startsWith(stateDir + sep))
  const { token } = await api('apps/' + id + '/producer', 'POST', { digest })
  assert.match(core, /^http:\/\/127\.0\.0\.1:\d+$/)
  return async (n, whitespace = '') => {
    await command('next-hour')
    const subject = 'report-' + n
    const entry = ledgerEntry(subject, owner)
    const category = 'ledger'
    const input = JSON.stringify({ subject, category, data: { rows: [entry] } }) + whitespace
    const revision = sha(input)
    writeFileSync(join(dir, subject + '.json'), input, { flag: whitespace ? 'w' : 'wx', mode: 0o600 })
    const signal = { subject, revision, title: subject, fields: { category }, observedAt: new Date().toISOString() }
    const result = await fetch(core + '/api/app-events/' + id + '/publish', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-mec-producer': token },
      body: JSON.stringify({ protocol: 'supamec.events.v1', signal }), redirect: 'error', signal: AbortSignal.timeout(5000),
    })
    assert.equal(result.status, 200)
    const { eventId } = await result.json()
    const progress = await until(() => {
      const row = rows('SELECT status,progress FROM app_observations WHERE event_id=?', eventId)[0]
      const value = JSON.parse(row.progress)
      assert.ifError(value.error)
      if (['pending', 'running'].includes(row.status)) return
      assert.equal(row.status, 'verified')
      return value
    }, subject)
    await until(async () => !(await api('apps/' + id + '/activity')).health.processing, 'settled replay')
    const ref = subject + '.' + revision + '.verified.json'
    const output = readFileSync(join(dir, ref))
    assert.deepEqual(JSON.parse(output), [{ ...entry, kind: 'commitment' }])
    assert.equal(progress.feedback.reference, ref)
    assert.equal(progress.feedback.version, sha(output))
    return progress
  }
}

await withDemo(['--verify-catalog', '--learn'], async demo => {
  const { api, stateDir, command, rows } = demo
  assert(realpathSync(stateDir).startsWith(home + sep))
  const patternSlug = 'summarize-ledger'
  for (let i = 0; i < 3; i++) {
    await api('learnings', 'POST', {
      kind: 'harness_trajectory', brain: 'work', payload: {
        runId: 'run-' + i, patternSlug, goal: 'Summarize a ledger',
        steps: ['Read the ledger', 'Summarize the records'], toolsUsed: ['file_read'],
      },
    })
  }
  const prompts = async () => (await api('proposals?kind=skill_promote&status=open')).items
  const db = new DatabaseSync(join(stateDir, 'super-agent.sqlite'), { timeout: 2000 })
  try {
    const claims = ClaimsStore.openExisting(db)
    const drafts = await distillSkillCandidatesAsync({ db, claims, owner, brain: 'work', enableHarness2Compose: true })
    assert(drafts.some(d => d.slug === patternSlug && d.runCount === 3))
    assert.equal((await prompts()).length, 0)
    await checkHistory(db)
    const seed = db.prepare(`INSERT INTO learning_proposals
      (proposal_id,owner,kind,scope_key,payload_json,status,created_at,resolved_at)
      VALUES (?,?,?,'skill:legacy','{"slug":"legacy"}',?,1,?)`)
    seed.run('legacy', owner, 'skill_promote', 'open', null)
    seed.run('prior', owner, 'skill_promote', 'accepted', 2)
    seed.run('other', owner, 'dream_owner_locked', 'open', null)
    seed.run('foreign', 'different-owner', 'skill_promote', 'open', null)
  } finally { db.close() }
  assert.equal((await prompts()).length, 1)
  const refused = await api('proposals/legacy/confirm', 'POST', {}, 409)
  assert.equal(refused.code, 'skill_requires_machine_replay')
  await command('restart')
  assert.equal((await prompts()).length, 0)
  const status = id => rows('SELECT status,resolved_at FROM learning_proposals WHERE proposal_id=?', id)[0]
  const legacy = status('legacy')
  assert.equal(legacy.status, 'dismissed')
  assert(legacy.resolved_at > 2)
  assert.deepEqual({ ...status('prior') }, { status: 'accepted', resolved_at: 2 })
  assert.equal(status('foreign').status, 'open')
  assert.equal(status('other').status, 'open')
  assert.equal(rows('SELECT * FROM learning_generations').length, 0)
  assert(!(await api('skills')).items.some(item => item.source === 'learned'))
  console.log('prose prompts 0, legacy 1 -> 0, confirm 409, unrelated records unchanged')

  const audit = await auditLedger(demo)
  const first = await audit(1)
  assert.equal((await audit(1, '\n')).feedback.version, first.feedback.version)
  assert.equal(rows("SELECT * FROM learning_artifacts WHERE owner=? AND kind='skill'", owner).length, 0)
  await audit(2)
  assert.equal((await audit(1, ' ')).feedback.version, first.feedback.version)
  for (let n = 3; n <= 7; n++) await audit(n)
  await audit(5, '\n')
  const learned = async () => (await api('skills')).items.filter(s => s.source === 'learned')
  const published = rows("SELECT generation_id FROM learning_generations WHERE owner=? AND action='publish'", owner)
  assert.equal(published.length, 0)
  assert.equal((await learned()).length, 0)
  console.log('published after 7 subjects + 3 whitespace edits', published.length)
  await audit(8)
  const skill = await until(async () => (await learned())[0], 'automatic skill publication')
  const feed = (await api('learning/feed?limit=200')).items
  assert(!feed.some(it => it.skillSlug && it.state === 'proposed'))
  const publication = feed.find(it => it.skillSlug === skill.name && it.state === 'applied')
  assert.equal(publication.undo, 'rollback')
  assert.deepEqual(publication.replay, { episodesChecked: 6, sprt: { wins: 6, losses: 0 } })
  const file = join(dirname(stateDir), 'home', '.agents', 'skills', skill.name, 'SKILL.md')
  assert(realpathSync(file).startsWith(home + sep))
  const stored = rows("SELECT kind,body_json,gate_json FROM learning_artifacts WHERE owner=? AND status='active' ORDER BY kind", owner)
  assert.deepEqual(stored.map(row => row.kind), ['rule', 'skill'])
  assert.equal(readFileSync(file, 'utf8'), JSON.parse(stored[1].body_json).markdown)
  const receipts = new Map(rows("SELECT task_id,payload_json FROM learning_evidence WHERE owner=? AND kind='read_back'", owner)
    .map(row => [row.task_id, JSON.parse(row.payload_json).reference.split('.')[0]]))
  for (const artifact of stored) {
    const gate = JSON.parse(artifact.gate_json)
    assert.equal(gate.sprt.decision, 'accept')
    assert.deepEqual(gate.replay.cases.map(pair => receipts.get(pair.taskId)), [3, 4, 5, 6, 7, 8].map(n => 'report-' + n))
  }
  const active = await audit(9)
  assert.equal(active.plan.ruleId, publication.ruleId)
  assert.deepEqual(Object.keys(active.results), ['propose'])
  await api('learning/feed/' + publication.id + '/undo', 'POST', {})
  assert(!existsSync(file))
  const reverted = await audit(10)
  assert.equal(reverted.plan.ruleId, null)
  assert.deepEqual(Object.keys(reverted.results).sort(), ['propose', 'review'])
  await command('restart')
  assert.equal((await learned()).length, 0)
  assert.equal((await prompts()).length, 0)
  assert.equal(status('legacy').resolved_at, legacy.resolved_at)
  const changes = rows('SELECT action FROM learning_generations WHERE owner=? ORDER BY seq', owner)
  assert.deepEqual(changes.map(row => row.action), ['publish', 'rollback'])
  console.log('8 subjects, live use, rollback and restart passed', publication.replay)
})
