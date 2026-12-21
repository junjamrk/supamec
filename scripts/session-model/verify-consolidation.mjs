import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ClaimsStore } from '../../core/knowledge/claims-store.ts'
import { createLlmDreamConsolidator, DreamEngine, isDreamConsolidationAllowed } from '../../core/knowledge/dream.ts'
import { refreshWorktreeMemoryIndex } from '../../core/knowledge/dream-helpers.ts'
import { retrieveClaimsAndConflicts } from '../../core/knowledge/memory/conflicts.ts'
import { KnowledgeJournal } from '../../core/storage/knowledge-journal.ts'

const day = n => Date.UTC(2026, 0, n)
const iso = n => new Date(day(n)).toISOString()
const owner = 'fixture'
const work = { owner, brain: 'work' }

function verifyHistory() {
  const db = new DatabaseSync(':memory:')
  try {
    const claims = ClaimsStore.open(db, () => day(12))
    const slot = { ...work, subjectId: 'atlas:release', predicate: 'primary_dri' }
    function observe(value, from, recorded, extra = {}) {
      return claims.reconcileClaim({
        ...slot, value, occurredAt: iso(from), recordedAt: iso(recorded),
        trustTag: 'owner_verified', sourceRef: 'receipt/' + recorded, ...extra,
      })
    }
    const at = (valid, known) => claims.queryClaims({
      ...slot, validAtIso: iso(valid), asOfIso: iso(known),
    })
    const values = rows => rows.map(row => row.value)
    const first = observe('Ann', 1, 2).claim
    const change = observe('Cam', 5, 7)
    assert.equal(change.action, 'SUPERSEDE')
    assert.equal(change.claim.supersedesId, first.claimId)
    const previous = claims.getClaim(owner, first.claimId)
    assert.equal(previous.tValidTo, iso(5))
    assert.equal(previous.tExpiredAt, iso(7))
    assert.deepEqual(values(at(1, 1)), [])
    assert.deepEqual(values(at(4, 8)), ['Ann'])
    assert.deepEqual(values(at(5, 7)), ['Cam'])
    assert.deepEqual(values(at(5, 6)), ['Ann'])
    const before = at(5, 6)[0]
    assert.equal(before.tValidTo, null)
    assert.equal(before.tExpiredAt, null)
    assert.equal(before.provenance, undefined)
    assert.equal(before.status, 'active')
    const history = (known, status = 'all') => claims.queryClaims({ ...slot, status, asOfIso: iso(known) })
    assert.deepEqual(history(6), [before])
    assert.deepEqual(history(6, 'superseded'), [])
    console.log('PASS delayed correction, both clocks and half-open intervals')

    const middle = observe('Bea', 3, 8).claim
    assert.equal(middle.tValidTo, iso(5))
    assert.equal(middle.tExpiredAt, iso(8))
    assert.equal(claims.getClaim(owner, first.claimId).tValidTo, iso(3))
    assert.deepEqual(values(at(3, 7)), ['Ann'])
    assert.equal(history(7, 'superseded')[0].tValidTo, iso(5))
    assert.deepEqual(values(at(3, 8)), ['Bea'])
    assert.deepEqual(values(at(5, 8)), ['Cam'])
    assert.equal(observe('Bea', 3, 8).action, 'NOOP')
    assert.deepEqual(values(claims.queryClaims(slot)), ['Cam'])
    function recall(valid, known) {
      const result = retrieveClaimsAndConflicts({
        claimsStore: claims, db, getClaimReliabilities: () => new Map(),
        owner, query: 'atlas', queryTokens: ['atlas'], candidateSubjects: new Set([slot.subjectId]),
        brainsQueried: ['work'], claimStatus: 'open', maxSensitivity: 'normal', isExternal: false,
        allowedTags: null, validAtIso: iso(valid), asOfIso: iso(known),
      })
      assert.deepEqual(result.conflicts, [])
      return result.claimHits
    }
    const historicalHit = recall(5, 6)
    assert.deepEqual(historicalHit.map(hit => hit.claim.value), ['Ann'])
    assert.equal(historicalHit[0].supersededProvenance, undefined)
    assert.equal(recall(5, 7)[0].supersededProvenance.changedAt, iso(5))
    assert.equal(recall(3, 8)[0].supersededProvenance.changedAt, iso(3))
    console.log('PASS retrieval excludes future provenance and dates each replacement correctly')
    const project = { owner, reader: owner, project: 'atlas', subject: 'release', validAt: day(4) }
    assert.deepEqual(values(claims.projectClaims.select({ ...project, asOf: day(7) })), ['Ann'])
    assert.deepEqual(values(claims.projectClaims.select({ ...project, asOf: day(8) })), ['Bea'])
    assert.deepEqual(claims.projectClaims.select({ ...project, reader: 'other', asOf: day(8) }), [])
    console.log('PASS backfill preserves previous snapshots and project access')

    const id = change.claim.claimId
    assert.equal(claims.retractClaim('other', id), null)
    const closed = claims.retractClaim(owner, id, { atIso: iso(9) })
    assert.equal(closed.tValidTo, iso(9))
    assert.equal(closed.status, 'retracted')
    assert.deepEqual(claims.retractClaim(owner, id), closed)
    assert.equal(claims.resolveContested(owner, id), null)
    assert.deepEqual(values(at(8, 8)), ['Cam'])
    assert.deepEqual(history(8, 'retracted'), [])
    assert.equal(history(8).find(row => row.claimId === id).readdBlockedUntil, null)
    assert.deepEqual(values(history(9, 'retracted')), ['Cam'])
    assert.deepEqual(values(at(9, 9)), [])
    assert.deepEqual(recall(9, 9), [])
    assert.deepEqual(values(claims.queryActiveClaims(slot)), [])
    assert.equal(observe('Cam', 10, 10).action, 'NOOP')
    assert.deepEqual(values(claims.queryClaims({ ...slot, status: 'all' })).sort(), ['Ann', 'Bea', 'Cam'])
    assert.equal(claims.listClaimSources(id)[0].sourceRef, 'receipt/7')
    const late = observe('Dee', 6, 10)
    assert.equal(late.claim.tValidTo, iso(9))
    assert.deepEqual(values(at(7, 10)), ['Dee'])
    assert.deepEqual(values(claims.queryClaims(slot)), [])
    console.log('PASS retraction, cooldown, replay and history after withdrawal')

    const temporary = observe('Em', 10, 10, { tValidTo: iso(11) })
    assert.deepEqual(values(at(10, 10)), ['Em'])
    assert.deepEqual(values(claims.queryClaims(slot)), [])
    assert.equal(claims.expireStaleClaims(owner, 'work', iso(12)), 1)
    assert.equal(claims.getClaim(owner, temporary.claim.claimId).tValidTo, iso(11))
    assert.deepEqual(values(at(11, 11)), [])
    assert.equal(claims.expireStaleClaims(owner, 'work', iso(12)), 0)
    assert.throws(() => observe('Fake', 11, 12, { tValidTo: iso(10) }), RangeError)
    console.log('PASS expiry and invalid interval rejection')

    const original = observe('Fin', 12, 12)
    const disputed = observe('Gia', 13, 13, { trustTag: 'agent_dreamed', effect: 'contradicts' })
    assert.equal(disputed.action, 'CONTEST')
    assert.equal(claims.resolveContested(owner, original.claim.claimId, { atIso: iso(14) }).status, 'active')
    assert.equal(claims.getClaim(owner, disputed.claim.claimId).tValidTo, iso(14))
    assert.deepEqual(values(at(14, 14)), ['Fin'])
    const ended = observe('Fin', 15, 17, { effect: 'ends' })
    assert.deepEqual(ended.supersededIds, [original.claim.claimId])
    assert.deepEqual(values(at(15, 16)), ['Fin'])
    assert.deepEqual(values(at(15, 17)), [])
    console.log('PASS contest resolution and explicit end events')

    const entry = { id: 'release-note', revision: 1, supersedes: null, owner, project: 'atlas',
      subject: 'rollout', readers: [owner, 'team'], validFrom: day(1), validTo: null, status: 'accepted',
      value: 'canary', authority: 'owner', source: { kind: 'document', ref: 'manual', version: '1', anchor: 'line' } }
    claims.projectClaims.append(entry, day(1))
    claims.projectClaims.append({ ...entry, revision: 2, supersedes: 1, validFrom: day(5), value: 'stable' }, day(7))
    assert.equal(claims.getClaim(owner, 'release-note@r1').tValidTo, iso(5))
    const read = { ...project, subject: 'rollout', reader: 'team', validAt: day(6) }
    assert.deepEqual(values(claims.projectClaims.select({ ...read, asOf: day(6) })), ['canary'])
    assert.deepEqual(values(claims.projectClaims.select({ ...read, asOf: day(7) })), ['stable'])
    console.log('PASS project revision validity, readers and receipt times')
  } finally {
    db.close()
  }
}

function tree(dir) {
  return new Map(readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter(entry => entry.isFile())
    .map(entry => {
      const path = join(entry.parentPath, entry.name)
      return [path.slice(dir.length + 1), readFileSync(path, 'utf8')]
    }))
}

function verifyOutOfOrder() {
  const db = new DatabaseSync(':memory:')
  try {
    const claims = ClaimsStore.open(db, () => day(20))
    const slot = { ...work, predicate: 'current_role', subjectId: 'release' }
    const order = [1, 7, 3, 5, 2, 4, 6]
    for (const [i, from] of order.entries()) {
      claims.reconcileClaim({ ...slot, value: from, sourceRef: 'receipt/' + i,
        occurredAt: iso(from), recordedAt: iso(10 + i) })
    }
    for (const i of order.keys()) {
      for (const valid of order) {
        const expected = Math.max(...order.slice(0, i + 1).filter(from => from <= valid))
        const result = claims.queryClaims({ ...slot, asOfIso: iso(10 + i), validAtIso: iso(valid) })
        assert.deepEqual(result.map(c => c.value), [expected], `valid on ${valid}, known on ${10 + i}`)
      }
    }
    assert.equal(claims.queryClaims({ ...slot, status: 'all' }).length, order.length)
    console.log('PASS every pair of valid and recorded dates after out-of-order corrections')
  } finally {
    db.close()
  }
}

async function withDreamFixture(verify) {
  const baseDir = mkdtempSync(join(tmpdir(), 'dream-fixture-'))
  const db = new DatabaseSync(':memory:')
  const exec = childProcess.execFileSync
  const path = process.env.PATH
  const nowMs = () => day(40)
  const claims = ClaimsStore.open(db, nowMs)
  const journal = new KnowledgeJournal(db)
  const store = {
    rawDb: db, claims, knowledgeJournal: journal, context: { services: {}, packRegistry: { allFirstPartyModelPrefixes: () => [] } },
    personal: { rules: { list: () => [] } }, ledger: () => ({ pending_me: [], waiting_other: [] }),
    ownerMemory: { listMemory: () => [] }, funnel: { listCandidates: () => [] },
  }
  const docs = []
  const dualBrain = {
    baseDir, init() {}, flushBrainWrites() {}, reindexBrain() {},
    repoDirFor: brain => join(baseDir, brain), adapterFor: () => ({ listDocuments: () => docs }),
    getHeadSha: () => 'fixture-base', getCurrentBranch: () => 'main',
    memfs: { gitLocks: { run: (_brain, fn) => fn() } },
  }
  let original
  let changed
  let dir
  try {
    process.env.PATH = ''
    childProcess.execFileSync = (file, [flag, cwd, op, ...args]) => {
      assert.equal(file, 'git')
      assert.equal(flag, '-C')
      assert.ok(cwd.startsWith(baseDir + '/'))
      if (op === 'worktree' && args[0] === 'add') {
        dir = args[3]
        assert.ok(dir.startsWith(baseDir + '/dream-worktrees/'))
        original = tree(cwd)
        cpSync(cwd, dir, { recursive: true })
      } else if (op === 'status') {
        const next = tree(cwd)
        changed = [...new Set([...original.keys(), ...next.keys()])].filter(key => original.get(key) !== next.get(key))
        return changed.join('\n')
      } else if (op === 'diff' && args[0] === '--name-only') {
        return changed.join('\n')
      } else if (op === 'rev-parse') {
        return 'fixture-updated'
      } else if (op === 'merge') {
        cpSync(dir, cwd, { recursive: true })
      } else if (!['commit', 'diff', 'add', 'branch', 'worktree'].includes(op)) {
        assert.fail('Unexpected Git operation in fixture: ' + op)
      }
      return ''
    }
    syncBuiltinESMExports()
    for (const brain of ['work', 'private']) {
      const repo = dualBrain.repoDirFor(brain)
      mkdirSync(repo)
      refreshWorktreeMemoryIndex(repo, brain)
    }
    const engine = new DreamEngine({ store, dualBrain, nowMs, skillsDir: join(baseDir, 'skills') })
    await verify({ claims, engine, journal, dualBrain, docs, store })
  } finally {
    childProcess.execFileSync = exec
    syncBuiltinESMExports()
    process.env.PATH = path
    db.close()
    rmSync(baseDir, { recursive: true, force: true })
  }
}

function fact(claims, subjectId, extra = {}, second = {}) {
  const input = {
    ...work, subjectId, predicate: 'status_note', trustTag: 'owner_verified',
    occurredAt: iso(38), recordedAt: iso(38), sourceRef: 'owner:first', value: 'confirmed',
    ...extra,
  }
  const original = claims.reconcileClaim(input).claim
  if (second) claims.reconcileClaim({ ...input, sourceRef: 'owner:second', ...second })
  return original.claimId
}

async function verifyPromotion({ claims, engine, journal }) {
  const eligible = fact(claims, 'delivery', { confidence: 0.87 })
  const weak = [
    fact(claims, 'low-confidence', { confidence: 0.86 }),
    fact(claims, 'one-source', {}, null),
    fact(claims, 'duplicate', {}, { sourceRef: 'owner:first' }),
    fact(claims, 'inferred', { trustTag: 'agent_dreamed', confidence: 1 }),
    fact(claims, 'unverified-support', {}, { trustTag: 'third_party_untrusted' }),
    fact(claims, 'held', { holderId: 'third-party' }),
    fact(claims, 'expired', { occurredAt: iso(33) }),
    fact(claims, 'scheduled', { occurredAt: iso(41) }),
    fact(claims, 'scoped/session/imported'),
    fact(claims, 'private-note', { sourceRef: 'work:scoped/assistant/note' }),
  ]
  const stale = fact(claims, 'stale', { predicate: 'commitment', occurredAt: iso(1), recordedAt: iso(1) })
  const repeated = fact(claims, 'low-confidence', { confidence: 0.86 })
  assert.equal(repeated, weak[0])
  assert.equal(claims.listClaimSources(repeated).length, 2)
  assert.equal(claims.reconcileClaim({
    ...work, subjectId: 'low-confidence', predicate: 'status_note', effect: 'repeats',
    value: 'different fact', sourceRef: 'owner:third',
  }).action, 'NOOP')
  const other = fact(claims, 'other', { owner: 'other' })
  const privateId = fact(claims, 'private', { brain: 'private' })
  const contested = fact(claims, 'contested', { cardinality: 'single' })
  claims.reconcileClaim({ ...work, subjectId: 'contested', predicate: 'status_note', cardinality: 'single',
    value: 'other', trustTag: 'agent_dreamed', sourceRef: 'model', effect: 'contradicts' })
  const withdrawn = fact(claims, 'withdrawn')
  claims.retractClaim(owner, withdrawn)
  const nightly = options => engine.runDream({ ...work, triggerKind: 'nightly', ...options })
  const refused = await nightly({ evalRunner: ({ phase }) => phase === 'before' ? 1 : 0 })
  assert.equal(refused.run.status, 'auto_reverted')
  assert.equal(claims.getClaim(owner, eligible).decayTier, 'event_1w')
  assert.equal((await engine.runDream({ ...work, triggerKind: 'idle' })).skipped, true)
  const run = await nightly()
  assert.equal(run.shadowGate.passed, true)
  assert.equal(run.skipped, false)
  assert.deepEqual(run.promotedClaimIds, [eligible])
  assert.equal(run.run.pagesUpdated, 0)
  assert.equal(journal.getDreamRun(owner, run.run.dreamId).status, 'committed')
  assert.equal(claims.getClaim(owner, eligible).decayTier, 'durable_1y')
  assert.equal(claims.getClaim(owner, eligible).tRecordedAt, iso(38))
  assert.equal(claims.getClaim(owner, eligible).trustTag, 'owner_verified')
  for (const id of [...weak, privateId, contested, withdrawn]) assert.equal(claims.getClaim(owner, id).decayTier, 'event_1w')
  assert.equal(claims.getClaim('other', other).decayTier, 'event_1w')
  assert.equal(claims.getClaim(owner, stale).decayTier, 'commitment_3m')
  assert.equal((await nightly()).reason, 'no_changes')
  claims.expireStaleClaims(owner, 'work', iso(48))
  assert.equal(claims.getClaim(owner, eligible).status, 'active')
  console.log('PASS real nightly gate, evidence thresholds, isolation, durability and idempotence')

  const reverted = await engine.revertDreamRun(owner, run.run.dreamId, { nowMs: day(49) })
  assert.equal(reverted.run.status, 'manual_reverted')
  assert.equal(claims.getClaim(owner, eligible).decayTier, 'event_1w')
  assert.equal((await nightly()).reason, 'no_changes')
  assert.equal(claims.listClaimSources(eligible).filter(s => s.trustTag === 'owner_verified').length, 2)
  console.log('PASS promotion-only rollback without duplicating facts')
}

async function verifyScope({ claims, engine, dualBrain, docs, store }) {
  const repo = dualBrain.repoDirFor('work')
  const hidden = 'scoped/session-import'
  const privateNote = 'scoped/assistant-note'
  const raw = '---\nuntil: 2026-01-01\n---\n# Hidden\n\n## Compiled Truth\n- [score:0] restricted-phrase\n'
  mkdirSync(join(repo, 'scoped'))
  for (const slug of [hidden, privateNote]) {
    writeFileSync(join(repo, slug + '.md'), raw)
    docs.push({ slug, title: 'private', compiledTruth: 'restricted-phrase', trustTag: 'owner_verified' })
    assert.equal(isDreamConsolidationAllowed('work', { slug }).allowed, false)
    assert.equal(isDreamConsolidationAllowed('private', { slug }).allowed, false)
  }
  const allowed = { slug: 'pages/public', title: 'Public', compiledTruth: 'public-phrase', trustTag: 'owner_verified' }
  docs.push(allowed)
  assert.equal(isDreamConsolidationAllowed('work', allowed).allowed, true)
  assert.equal(isDreamConsolidationAllowed('work', { slug: 'notes/x', wikilinks: [hidden] }).allowed, false)
  store.ownerMemory.listMemory = () => [{ project: hidden, key: 'k', value: 'restricted-phrase', sourceRef: 'owner:local' }]
  claims.recordLearningSignal({ ...work, kind: 'claim_corrected', scopeKey: privateNote,
    payload: { correctValue: 'restricted-phrase', slug: privateNote } })
  refreshWorktreeMemoryIndex(repo, 'work')
  assert.doesNotMatch(readFileSync(join(repo, 'MEMORY.md'), 'utf8'), /scoped|restricted-phrase/)
  const original = tree(repo)
  const week = await engine.runDream({ ...work, triggerKind: 'manual', layer: 'L3_weekly', truthLossCap: 1 })
  assert.equal(week.weeklySummary.archivedEntriesCount, 0)
  assert.equal(week.weeklySummary.orcaReport.totalTruthLinesBefore, 0)
  assert.deepEqual(tree(repo), original)
  const id = fact(claims, 'shared', { predicate: 'commitment' })
  let prompt
  const modelPort = {
    model: 'fixture',
    turn(request) {
      prompt = request.messages[0].content
      return { text: JSON.stringify({ deltas: [
        { op: 'ADD_BULLET', slug: '/' + hidden, text: 'forbidden' },
        { op: 'ADD_BULLET', slug: 'notes/general', text: 'public-summary' },
      ] }) }
    },
  }
  const result = await engine.runDream({ ...work, triggerKind: 'nightly', modelPort })
  assert.match(prompt, /public-phrase/)
  assert.doesNotMatch(prompt, /scoped|restricted-phrase/)
  assert.equal(result.aceResult.blockedCount, 1)
  assert.equal(result.aceResult.appliedCount, 1)
  assert.deepEqual(result.promotedClaimIds, [id])
  assert.equal(result.shadowGate.passed, true)
  assert.equal(result.run.pagesUpdated, 1)
  assert.equal(readFileSync(join(repo, hidden + '.md'), 'utf8'), raw)
  assert.match(readFileSync(join(repo, 'notes/general.md'), 'utf8'), /public-summary/)
  assert.doesNotMatch(readFileSync(join(repo, 'MEMORY.md'), 'utf8'), /scoped|restricted-phrase/)
  assert.equal(claims.queryLearningSignals({ owner, scopeKey: privateNote, unprocessedOnly: true }).length, 1)
  console.log('PASS scoped imports and private notes excluded from prompts, writes, weekly tidy, archive and index')
}

async function verifyDualBrain({ claims, store, dualBrain }) {
  const workId = fact(claims, 'release', { predicate: 'commitment', occurredAt: iso(10), recordedAt: iso(10) })
  const personalId = fact(claims, 'appointment', { brain: 'private' })
  const revoked = fact(claims, 'withdraw-during-review')
  let requests = 0
  const workModelPort = {
    model: 'work-fixture', firstParty: false,
    turn() {
      requests++
      return { text: '{"deltas":[]}' }
    },
  }
  const engine = new DreamEngine({
    store, dualBrain, nowMs: () => day(40),
    defaultConsolidate: createLlmDreamConsolidator({ store, owner, dualBrain, modelPort: workModelPort }),
  })
  const nightly = await engine.runNightlyDualBrain({
    owner, workModelPort, privateModelPort: undefined,
    evalRunner({ phase, brain }) {
      if (phase === 'after' && brain === 'work') claims.retractClaim(owner, revoked)
      return 1
    },
  })
  assert.equal(requests, 1)
  assert.deepEqual(nightly.work.promotedClaimIds, [workId])
  assert.deepEqual(nightly.private.promotedClaimIds, [personalId])
  assert.equal(claims.getClaim(owner, revoked).status, 'retracted')
  assert.equal(claims.getClaim(owner, revoked).decayTier, 'event_1w')
  assert.equal(claims.queryClaims({ ...work, isExternalCaller: true, brains: ['private'] })
    .some(row => row.claimId === personalId), false)
  await engine.revertDreamRun(owner, nightly.work.run.dreamId)
  assert.equal(claims.getClaim(owner, workId).decayTier, 'commitment_3m')
  assert.equal(claims.getClaim(owner, personalId).decayTier, 'durable_1y')
  console.log('PASS dual-brain model isolation, withdrawal during review and independent undo')
}

async function verifyAtomicPromotion({ claims, store, engine, journal }) {
  const id = fact(claims, 'retry')
  const options = { ...work, triggerKind: 'nightly' }
  journal.setMemoryPaused(owner, true, day(39))
  assert.equal((await engine.runDream(options)).reason, 'memory_paused')
  journal.setMemoryPaused(owner, false, day(40))
  store.rawDb.exec(`CREATE TEMP TRIGGER fail_journal BEFORE UPDATE OF status ON kb_dream_runs
    WHEN NEW.status = 'committed' BEGIN SELECT RAISE(ABORT, 'fixture journal failure'); END`)
  await assert.rejects(engine.runDream(options), /fixture journal failure/)
  assert.equal(claims.getClaim(owner, id).decayTier, 'event_1w')
  assert.equal(claims.listClaimSources(id).length, 2)
  store.rawDb.exec('DROP TRIGGER fail_journal')
  assert.deepEqual((await engine.runDream(options)).promotedClaimIds, [id])
  assert.equal((await engine.runDream(options)).reason, 'no_changes')
  console.log('PASS journal failure rolls back retention and provenance, retry applies once')
}

async function verifyBatchOrder({ claims, engine }) {
  const expected = []
  for (let i = 50; i >= 0; i--) {
    expected.unshift(fact(claims, 'fact-' + String(i).padStart(2, '0')))
  }
  const first = await engine.runDream({ ...work, triggerKind: 'nightly' })
  assert.deepEqual(first.promotedClaimIds, expected.slice(0, 50))
  const second = await engine.runDream({ ...work, triggerKind: 'nightly' })
  assert.deepEqual(second.promotedClaimIds, expected.slice(50))
  console.log('PASS deterministic batch order, nightly limit and remaining candidate')
}

verifyHistory()
verifyOutOfOrder()
await withDreamFixture(verifyPromotion)
await withDreamFixture(verifyScope)
await withDreamFixture(verifyDualBrain)
await withDreamFixture(verifyAtomicPromotion)
await withDreamFixture(verifyBatchOrder)
