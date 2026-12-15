import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { it } from 'node:test'
import { decideWatch, type SourceSnapshot, type Watch, type WatchClaim, type WatchInput } from '../watch/decide.ts'
import { WatchRepository, watchMigration } from '../watch/repository.ts'

const minute = 60_000
const watch: Watch = { id: 'w', owner: 'dev', project: 'nightly', entity: 'roll/77', subject: 'observation period', goalRef: 'dm/me/7',
  predicate: { kind: 'elapsed', anchor: 'tracking.started' }, requires: { 'tracking.ready': true } }
const agreement: WatchClaim = { revisionRef: 'doc/r1#time', owner: 'dev', project: 'nightly', subject: 'observation period',
  recordedAt: minute, validFrom: 0, validTo: null, value: 7 * minute }
const source: SourceSnapshot = { owner: 'dev', project: 'nightly', entity: 'roll/77', ref: 'source/11',
  observedAt: 2 * minute, recordedAt: 2 * minute, freshUntil: 100 * minute, checkedAt: null,
  closed: false, measures: { 'tracking.started': 2 * minute, 'tracking.ready': true } }
function input(minutes: number, data: Partial<WatchInput> = {}): WatchInput {
  return { asOf: minutes * minute, policy: { version: 'policy/r3', privateEnabled: true }, claims: [agreement], observation: source,
    retryAfterMs: minute, ...data }
}
function run(minutes: number, data: Partial<WatchInput> = {}) {
  return decideWatch(watch, input(minutes, data), { kind: 'change', ref: 'chat/thread/8', at: minutes * minute })
}

it('computes the due instant from current scoped evidence and the authorized duration', () => {
  const d = run(5)
  assert.deepEqual([d.choice, d.nextCheckAt, d.triggerRef, d.policyVersion], ['wait', 9 * minute, 'chat/thread/8', 'policy/r3'])
  assert.deepEqual(d.evidenceRefs, ['dm/me/7', 'source/11'])
  assert.deepEqual(d.knowledgeRefs, ['doc/r1#time'])
  assert.equal(run(9).choice, 'remind_owner')
  assert.equal(run(9, { policy: { privateEnabled: false, version: 'p' } }).choice, 'silent')
  assert.equal(run(9, { policy: { privateEnabled: true, version: 'p', quietUntil: 15 * minute } }).nextCheckAt, 15 * minute)
  assert.equal(run(9, { policy: { privateEnabled: true, version: 'p', digestOnly: true } }).choice, 'digest')
})

it('removes unavailable, conflicting, cross-owner or expired knowledge and checks source scope and freshness', () => {
  for (const patch of [{ project: 'other' }, { owner: 'other' }, { subject: 'another' }, { validFrom: 14 * minute },
    { recordedAt: 11 * minute }, { validTo: 10 * minute }]) {
    const d = run(10, { claims: [{ ...agreement, ...patch }] })
    assert.deepEqual([d.choice, d.knowledgeRefs], ['silent', []])
  }
  assert.equal(run(10, { claims: [agreement, { ...agreement, revisionRef: 'other', value: minute }] }).choice, 'silent')
  for (const change of [{ owner: 'other' }, { entity: 'other' }, { project: 'other' }, { recordedAt: 11 * minute }]) {
    const d = run(10, { observation: { ...source, ...change } })
    assert.equal(d.choice, 'verify')
    assert.ok(!d.evidenceRefs.includes(source.ref))
  }
  assert.equal(run(10, { observation: { ...source, freshUntil: 10 * minute } }).choice, 'verify')
  assert.equal(run(10, { observation: { ...source, freshUntil: NaN } }).choice, 'verify')
  assert.equal(run(10, { observation: { ...source, closed: true } }).choice, 'silent')
  assert.equal(run(10, { observation: { ...source, measures: {} } }).choice, 'verify')
  assert.equal(run(10, { observation: { ...source, measures: { ...source.measures, 'tracking.ready': false } } }).choice, 'silent')
})

it('uses a named responsibility agreement and independently verified signature and signer role', () => {
  const handoff: Watch = { ...watch, subject: 'next recipient', predicate: { kind: 'assignee' },
    requires: { 'review.signed': true, 'review.role': 'supervisor' } }
  const claim = { ...agreement, subject: handoff.subject, value: watch.owner }
  const signed = { ...source, measures: { 'review.signed': true, 'review.role': 'supervisor' } }
  const judge = (value: string, s: SourceSnapshot) => decideWatch(handoff, input(10, { claims: [{ ...claim, value }], observation: s }),
    { kind: 'change', ref: 'signed/34', at: 10 * minute })
  assert.equal(judge('dev', signed).choice, 'remind_owner')
  assert.deepEqual([judge('lead', signed).choice, judge('lead', signed).knowledgeRefs], ['silent', [claim.revisionRef]])
  assert.equal(judge('dev', { ...signed, measures: { 'review.signed': true, 'review.role': 'trainee' } }).choice, 'silent')
  assert.equal(judge('dev', { ...signed, measures: { 'review.role': 'supervisor' } }).choice, 'verify')
})

it('supersedes in-flight jobs and uncommitted effects, then survives SQLite WAL restart, duplicate inputs and concurrent reads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'personal-watch-'))
  const path = join(dir, 'db')
  const open = () => { const db = new DatabaseSync(path); db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL'); return db }
  let db = open()
  try {
    db.exec(watchMigration.sql)
    let repo = new WatchRepository(db)
    repo.create(watch)
    repo.create(watch)
    assert.deepEqual(repo.affected('dev', 'nightly', 'subject', watch.subject), [watch.id])
    assert.deepEqual(repo.affected('dev', 'other', 'subject', watch.subject), [])
    assert.throws(() => repo.create({ ...watch, goalRef: 'different' }), /different goal/)
    repo.enqueue(watch.id, 'watch/request', 5 * minute)
    const first = repo.commit(repo.ready(5 * minute)[0]!, input(5))!
    assert.equal(first.nextCheckAt, 9 * minute)
    const inFlight = repo.ready(9 * minute)[0]!
    assert.equal(inFlight.kind, 'due')
    const revised = { ...agreement, value: 15 * minute, revisionRef: 'doc/r2#time', recordedAt: 9 * minute }
    const correction = 'revision/2'
    db.exec('BEGIN')
    repo.enqueue(watch.id, correction, 9 * minute, 'correction')
    db.exec('ROLLBACK')
    assert.deepEqual(repo.ready(9 * minute), [inFlight])
    repo.enqueue(watch.id, correction, 9 * minute, 'correction')
    db.close(); db = open(); repo = new WatchRepository(db)
    assert.equal(repo.enqueue(watch.id, correction, 10 * minute, 'correction'), false)
    assert.equal(repo.commit(inFlight, input(10, { observation: { ...source, checkedAt: 10 * minute } })), null)
    const newJob = repo.ready(10 * minute)[0]!
    const wait = repo.commit(newJob, input(10, { claims: [revised] }))!
    assert.equal(wait.nextCheckAt, 17 * minute)
    assert.equal(repo.commit(newJob, input(10, { claims: [revised] })), null)
    assert.throws(() => repo.enqueue(watch.id, 'late/host-clock', 9 * minute), /host receipt time/)
    assert.equal(repo.nextCheckAt(watch.id, 8 * minute), 9 * minute)
    assert.equal(repo.nextCheckAt(watch.id, 10 * minute), 17 * minute)
    assert.deepEqual(repo.ready(16 * minute), [])
    assert.deepEqual(repo.pendingOwnerNotifications(), [])
    assert.equal(repo.decisionAt(watch.id, 8 * minute)?.id, first.id)
    const due = repo.ready(17 * minute)[0]!
    const cache = repo.commit(due, input(17, { claims: [revised] }))!
    assert.deepEqual([cache.choice, cache.nextCheckAt], ['verify', 18 * minute])
    const verified = input(18, { claims: [revised], observation: { ...source, ref: 'source/check', checkedAt: 18 * minute } })
    const ready = repo.ready(18 * minute)[0]!
    const contender = open()
    try {
      const other = new WatchRepository(contender)
      assert.deepEqual(other.ready(18 * minute), [ready])
      assert.equal(other.commit(ready, verified)?.choice, 'remind_owner')
      assert.equal(repo.commit(ready, verified), null)
    } finally { contender.close() }
    const obsolete = repo.pendingOwnerNotifications()[0]!
    assert.equal(obsolete.owner, 'dev')
    // A correction after the earlier effect was queued cancels it before E2 records receipt.
    repo.enqueue(watch.id, 'revision/3', 19 * minute, 'correction')
    assert.deepEqual(repo.pendingOwnerNotifications(), [])
    assert.equal(repo.recordOwnerReceipt(obsolete, 'receipt/old'), false)
    assert.equal(repo.commit(repo.ready(19 * minute)[0]!, input(19, { claims: [revised] }))?.choice, 'remind_owner')
    const active = repo.pendingOwnerNotifications()[0]!
    assert.equal(repo.recordOwnerReceipt({ ...active, owner: 'other' }, 'receipt/wrong'), false)
    assert.equal(repo.recordOwnerReceipt(active, 'receipt/ok'), true)
    db.close(); db = open(); repo = new WatchRepository(db)
    assert.equal(repo.recordOwnerReceipt(active, 'receipt/ok'), false)
    repo.enqueue(watch.id, 'source/new', 20 * minute)
    assert.equal(repo.commit(repo.ready(20 * minute)[0]!, input(20, { claims: [revised] }))?.choice, 'silent')
    assert.deepEqual(repo.pendingOwnerNotifications(), [])
    assert.equal(repo.decisionAt(watch.id, 18 * minute)?.id, obsolete.decisionId)
    assert.equal(repo.nextCheckAt(watch.id, 20 * minute), null)
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }) }
})

it('cancels the scheduled check on a confirmed closure and keeps the earlier timer replayable', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(watchMigration.sql)
    const repo = new WatchRepository(db)
    repo.create(watch)
    repo.enqueue(watch.id, 'start', 6 * minute)
    repo.commit(repo.ready(6 * minute)[0]!, input(6))
    repo.enqueue(watch.id, 'source/closed', 8 * minute)
    const closed = { ...source, ref: 'close/17', recordedAt: 8 * minute, observedAt: 8 * minute, closed: true }
    const d = repo.commit(repo.ready(8 * minute)[0]!, input(8, { observation: closed }))!
    assert.deepEqual([d.choice, d.knowledgeRefs, d.evidenceRefs], ['silent', [], [watch.goalRef, closed.ref]])
    assert.equal(repo.nextCheckAt(watch.id, 7 * minute), 9 * minute)
    assert.deepEqual(repo.ready(9 * minute), [])
    assert.deepEqual(repo.pendingOwnerNotifications(), [])
  } finally { db.close() }
})
