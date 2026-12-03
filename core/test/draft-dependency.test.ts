import assert from 'node:assert/strict'
import { it } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { DraftConflict, DraftRepository, intentMigration, type ManualDraft } from '../intents/drafts.ts'

const manual: ManualDraft = { owner: 'lee', project: 'mosaic', id: 'manual-1', target: 'thread/2', body: 'I will review.',
  knowledgeRefs: ['agreement@1'] }

it('adds the independent migration while preserving existing outbound records', () => {
  const db = new DatabaseSync(':memory:')
  try {
    assert.deepEqual(intentMigration.dependsOn, ['001-core'])
    db.exec("CREATE TABLE outbound_intents (idempotency_key TEXT PRIMARY KEY,state TEXT NOT NULL,data TEXT NOT NULL,occurred_at TEXT NOT NULL,recorded_at TEXT NOT NULL)")
    db.exec("INSERT INTO outbound_intents VALUES ('old','confirmed','{}','before','before')")
    db.exec(intentMigration.sql)
    const repo = new DraftRepository(db)
    repo.recordManual(manual, 1)
    repo.approve(manual.owner, manual.id, 1, 2)
    repo.invalidateKnowledge(manual.owner, manual.project, 'agreement@1', 3)
    assert.deepEqual({ ...db.prepare('SELECT * FROM outbound_intents').get() },
      { idempotency_key: 'old', state: 'confirmed', data: '{}', occurred_at: 'before', recorded_at: 'before' })
  } finally { db.close() }
})

it('revokes only unsubmitted drafts with an exact scoped knowledge dependency and supports a fresh explicit approval', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(intentMigration.sql)
    const repo = new DraftRepository(db)
    for (const d of [manual, { ...manual, id: 'other-project', project: 'another' },
      { ...manual, owner: 'toni' }, { ...manual, id: 'prefix', knowledgeRefs: ['agreement@11'] }]) {
      repo.recordManual(d, 1)
      repo.approve(d.owner, d.id, 1, 2)
    }
    assert.deepEqual(repo.invalidateKnowledge('lee', 'mosaic', 'agreement@1', 4), [manual.id])
    assert.deepEqual(repo.staleAt('lee', 3), [])
    assert.deepEqual(repo.staleAt('lee', 4), [manual.id])
    assert.deepEqual(repo.staleAt('toni', 5), [])
    const stale = repo.getAt('lee', manual.id, 4)!
    assert.deepEqual([stale.state, stale.revision, stale.approvedAt, stale.staleRefs], ['draft', 2, null, ['agreement@1']])
    assert.equal(repo.getAt('lee', manual.id, 3)?.state, 'approved')
    assert.equal(repo.getAt('lee', 'other-project', 6)?.revision, 1)
    assert.equal(repo.getAt('lee', 'prefix', 6)?.approvedAt, 2)
    assert.throws(() => repo.approve('lee', manual.id, 1, 5), DraftConflict)
    assert.throws(() => repo.approve('lee', manual.id, 2, 5), DraftConflict)
    // Replaying the original create cannot restore old approval or resurrect the previous content.
    assert.deepEqual(repo.recordManual(manual, 5), stale)
    assert.throws(() => repo.recordManual({ ...manual, body: 'changed creation' }, 5), DraftConflict)
    assert.deepEqual(repo.invalidateKnowledge('lee', 'mosaic', 'agreement@1', 5), [])
    const v3 = repo.revise('lee', manual.id, 2, { target: 'thread/3', body: 'Now ready', knowledgeRefs: ['agreement@2'] }, 6)
    assert.deepEqual([v3.state, v3.revision, v3.approvedAt, v3.staleRefs], ['draft', 3, null, []])
    assert.deepEqual(repo.staleAt('lee', 6), [])
    assert.throws(() => repo.approve('lee', manual.id, 2, 7), DraftConflict)
    assert.equal(repo.approve('lee', manual.id, 3, 7).approvedAt, 7)
    assert.equal(repo.approve('lee', manual.id, 3, 8).approvedAt, 7)
    const edited = repo.revise('lee', manual.id, 3, { ...v3, body: 'second edit' }, 9)
    assert.deepEqual([edited.state, edited.approvedAt, edited.revision], ['draft', null, 4])
    const late = repo.recordManual({ ...manual, id: 'later-manual' }, 15)
    assert.deepEqual(late.staleRefs, ['agreement@1'])
    assert.throws(() => repo.approve('lee', 'later-manual', 1, 16), DraftConflict)
  } finally { db.close() }
})

it('keeps immutable real receipts across corrections and cannot confirm an unrelated current draft revision', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(intentMigration.sql)
    const repo = new DraftRepository(db)
    repo.recordManual(manual, 1)
    repo.approve('lee', manual.id, 1, 2)
    const historical = { owner: 'lee', project: 'mosaic', id: 'old-action', receipt: 'platform/77' }
    repo.recordConfirmed(historical, 3)
    assert.equal(repo.recordConfirmed(historical, 8).recordedAt, 3)
    assert.throws(() => repo.recordConfirmed({ ...historical, receipt: 'elsewhere' }, 8), DraftConflict)
    assert.deepEqual(repo.invalidateKnowledge('lee', 'mosaic', 'agreement@1', 4), [manual.id])
    repo.recordConfirmed({ ...historical, id: 'old-draft-action', receipt: 'platform/88', draftId: manual.id, draftRevision: 1 }, 5)
    assert.deepEqual(repo.confirmedAt('lee', 2), [])
    assert.deepEqual(repo.confirmedAt('lee', 3), ['old-action'])
    assert.deepEqual(repo.confirmedAt('lee', 5), ['old-action', 'old-draft-action'])
    assert.deepEqual(repo.confirmedAt('toni', 5), [])
    assert.deepEqual([repo.getAt('lee', manual.id, 5)?.revision, repo.staleAt('lee', 5)], [2, [manual.id]])
    const revised = { ...manual, target: 'thread/4', knowledgeRefs: ['agreement@2'] }
    repo.revise('lee', manual.id, 2, revised, 6)
    repo.approve('lee', manual.id, 3, 7)
    repo.recordConfirmed({ ...historical, id: 'current-action', receipt: 'platform/99', draftId: manual.id, draftRevision: 3 }, 8)
    assert.equal(repo.getAt('lee', manual.id, 8)?.state, 'confirmed')
    assert.deepEqual(repo.invalidateKnowledge('lee', 'mosaic', 'agreement@2', 9), [])
    assert.throws(() => repo.revise('lee', manual.id, 3, revised, 10), DraftConflict)
    assert.deepEqual(repo.confirmedAt('lee', 10), ['current-action', 'old-action', 'old-draft-action'])
  } finally { db.close() }
})

it('joins the knowledge write transaction and rechecks an approval pinned before correction across two connections and restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'draft-dependency-'))
  const path = join(dir, 'db')
  const db = new DatabaseSync(path)
  const other = new DatabaseSync(path)
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON')
    db.exec(intentMigration.sql)
    const live = new DraftRepository(db), reviewer = new DraftRepository(other)
    live.recordManual(manual, 1)
    live.approve('lee', manual.id, 1, 2)
    const pinned = reviewer.getAt('lee', manual.id, 2)!.revision
    db.exec('BEGIN')
    live.invalidateKnowledge('lee','mosaic','agreement@1',3)
    assert.deepEqual(live.staleAt('lee', 3), [manual.id])
    assert.deepEqual(reviewer.staleAt('lee', 3), [])
    db.exec('ROLLBACK')
    assert.equal(live.getAt('lee', manual.id, 3)?.state, 'approved')
    db.exec('BEGIN')
    live.invalidateKnowledge('lee','mosaic','agreement@1',4)
    db.exec('COMMIT')
    assert.throws(() => reviewer.approve('lee', manual.id, pinned, 5), DraftConflict)
    const reopened = new DatabaseSync(path)
    try {
      const repo = new DraftRepository(reopened)
      assert.equal(repo.getAt('lee', manual.id, 3)?.state, 'approved')
      assert.deepEqual(repo.staleAt('lee', 4), [manual.id])
      assert.deepEqual(repo.invalidateKnowledge('lee', 'mosaic', 'agreement@1', 6), [])
      assert.equal(repo.getAt('lee', manual.id, 6)?.revision, 2)
    } finally { reopened.close() }
  } finally { other.close(); db.close(); rmSync(dir, { recursive: true, force: true }) }
})
