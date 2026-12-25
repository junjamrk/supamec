import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { it } from 'node:test'
import { ClaimsStore } from '../knowledge/claims-store.ts'
import { knowledgeMigration } from '../storage/migrations/index.ts'
import type { Claim, Query } from '../knowledge/select.ts'
import { migrate } from '../storage/migrate.ts'

const base: Omit<Claim, 'recordedAt'> = {
  id: 'test-policy', revision: 1, supersedes: null, owner: 'alice', project: 'example', subject: 'release-window', readers: ['alice'],
  status: 'accepted', authority: 'project_decider', value: '48h', validFrom: 0, validTo: null,
  source: { kind: 'document', ref: 'doc/example', version: 'v1', anchor: 'decision' },
}
const query: Query = { owner: 'alice', reader: 'alice', project: 'example', subject: 'release-window', validAt: 50, asOf: 50 }

it('keeps the original knowledge receipt time across duplicate ingestion, correction and process restart', t => {
  const dir = mkdtempSync(join(tmpdir(), 'scoped-knowledge-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const filename = join(dir, 'app.sqlite')
  const first = new DatabaseSync(filename)
  try {
    migrate(first, [knowledgeMigration]); const repo = new ClaimsStore(first).projectClaims
    assert.equal(repo.append(base, 49).added, true)
    assert.deepEqual(repo.append(base, 53), { added: false, claim: { ...base, recordedAt: 49 } })
    assert.throws(() => repo.append({ ...base, value: '96h' }, 54), /collision/)
    assert.throws(() => repo.append({ ...base, revision: 4, supersedes: 3 }, 54), /extend/)
    repo.append({ ...base, revision: 2, supersedes: 1, source: { ...base.source, version: 'v2' }, value: '72h' }, 51)
    assert.deepEqual(repo.select(query).map(c => c.value), ['48h'])
  } finally { first.close() }
  const reopened = new DatabaseSync(filename)
  try {
    migrate(reopened, [knowledgeMigration]); const repo = new ClaimsStore(reopened).projectClaims
    assert.deepEqual(repo.select({ ...query, asOf: 51 }).map(c => [c.value, c.source.version]), [['72h', 'v2']])
    assert.deepEqual(repo.select({ ...query, owner: 'bob' }), [])
    assert.deepEqual(repo.select({ ...query, reader: 'bob' }), [])
    assert.deepEqual(repo.select({ ...query, asOf: 48 }), [])
  } finally { reopened.close() }
})

it('rolls knowledge back with the outer transaction and keeps inferred preferences out of accepted decisions', () => {
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db, [knowledgeMigration]); const repo = new ClaimsStore(db).projectClaims
    db.exec('BEGIN IMMEDIATE')
    repo.append(base, 4)
    db.exec('ROLLBACK')
    assert.deepEqual(repo.select(query), [])
    assert.throws(() => repo.append({ ...base, authority: 'assistant_delegated' }, 5), /confirmation/)
    repo.append({ ...base, authority: 'inferred', status: 'candidate' }, 5)
    assert.deepEqual(repo.select(query), [])
  } finally { db.close() }
})

it('migrates every project revision, extra citation and reader withdrawal into the canonical store', async () => {
  const { migrateProjectClaims } = await import('../storage/migrations/050-project-claims.ts')
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db, [knowledgeMigration])
    const store = new ClaimsStore(db)
    const first = { ...base, readers: ['alice','bob'], recordedAt: 40 }
    const second = { ...base, revision: 2, supersedes: 1, recordedAt: 50, validFrom: 45, value: '72h' }
    const withdrawn = { ...second, revision: 3, supersedes: 2, recordedAt: 60, validFrom: 55, status: 'withdrawn', value: '' }
    const save = db.prepare('INSERT INTO knowledge_claims VALUES(?,?,?,?,?,?,?)')
    for (const rev of [first, second, withdrawn]) {
      save.run(rev.id, rev.revision, rev.owner, rev.project, rev.subject, rev.recordedAt, JSON.stringify(rev))
    }
    db.prepare('INSERT INTO claim_sources VALUES(?,?,?,?,?)').run(base.id,1,'second-doc','a0','L4')
    // A canonical copy can already exist after a partial deployment.
    const { recordedAt, ...edition } = first
    store.projectClaims.append(edition, recordedAt)
    const shadow = store.reconcileClaim({ owner: base.owner, brain: 'work', subjectId: base.project, predicate: 'decision',
      qualifier: base.subject, value: second.value, sourceRef: base.source.ref, trustTag: 'owner_verified',
      recordedAt: new Date(second.recordedAt).toISOString(), occurredAt: new Date(second.validFrom).toISOString() })
    db.exec('BEGIN')
    migrateProjectClaims(db)
    db.exec('COMMIT')
    migrateProjectClaims(db)
    assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('knowledge_claims','claim_sources')").get(), undefined)
    assert.equal(store.projectClaims.revision('alice',base.id,49)?.value,'48h')
    assert.equal(store.projectClaims.revision('eve',base.id,55),null)
    assert.deepEqual(store.projectClaims.select({...query,reader:'bob',asOf:49}).map(row=>row.value),['48h'])
    assert.deepEqual(store.projectClaims.select({...query,reader:'bob',asOf:50}),[])
    assert.deepEqual(store.projectClaims.select({...query,asOf:60,validAt:54}).map(row=>row.value),['72h'])
    assert.deepEqual(store.projectClaims.select({...query,asOf:60,validAt:55}),[])
    assert.equal(db.prepare('SELECT 1 AS ok FROM kb_claim_sources WHERE claim_id=? AND source_ref=?').get(base.id+'@r1','second-doc@a0#L4')?.ok,1)
    assert.equal(store.getClaim('alice',base.id+'@r2')?.brain,'private')
    assert.equal(store.getClaim('alice',base.id+'@r3')?.status,'retracted')
    assert.equal(store.getClaim('alice', shadow.claim!.claimId)?.brain,'private')
    assert.deepEqual(store.queryClaims({ owner: 'alice', isExternalCaller: true, status: 'all' }), [])
  } finally { db.close() }
})

it('opening standalone personal claims preserves application tables and existing records', async () => {
  const { PersonalAgent } = await import('../personal/agent.ts')
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db, [knowledgeMigration])
    db.exec("INSERT INTO rules VALUES ('policy-1', '{}', 'old', 'old')")
    new PersonalAgent(db).knowledge.append(base, 40)
    assert.equal(new PersonalAgent(db).knowledge.revision('alice', base.id, 40)?.value, '48h')
    assert.equal(db.prepare('SELECT id FROM rules').get()?.id, 'policy-1')
  } finally { db.close() }
})
