import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { it } from 'node:test'
import { KnowledgeRepository, knowledgeMigration } from '../knowledge/repository.ts'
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
    migrate(first, [knowledgeMigration]); const repo = new KnowledgeRepository(first)
    assert.equal(repo.append(base, 49).added, true)
    assert.deepEqual(repo.append(base, 53), { added: false, claim: { ...base, recordedAt: 49 } })
    assert.throws(() => repo.append({ ...base, value: '96h' }, 54), /collision/)
    assert.throws(() => repo.append({ ...base, revision: 4, supersedes: 3 }, 54), /extend/)
    repo.append({ ...base, revision: 2, supersedes: 1, source: { ...base.source, version: 'v2' }, value: '72h' }, 51)
    assert.deepEqual(repo.select(query).map(c => c.value), ['48h'])
  } finally { first.close() }
  const reopened = new DatabaseSync(filename)
  try {
    migrate(reopened, [knowledgeMigration]); const repo = new KnowledgeRepository(reopened)
    assert.deepEqual(repo.select({ ...query, asOf: 51 }).map(c => [c.value, c.source.version]), [['72h', 'v2']])
    assert.deepEqual(repo.select({ ...query, owner: 'bob' }), [])
    assert.deepEqual(repo.select({ ...query, reader: 'bob' }), [])
    assert.deepEqual(repo.select({ ...query, asOf: 48 }), [])
  } finally { reopened.close() }
})

it('rolls knowledge back with the outer transaction and keeps inferred preferences out of accepted decisions', () => {
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db, [knowledgeMigration]); const repo = new KnowledgeRepository(db)
    db.exec('BEGIN IMMEDIATE')
    repo.append(base, 4)
    db.exec('ROLLBACK')
    assert.deepEqual(repo.select(query), [])
    assert.throws(() => repo.append({ ...base, authority: 'assistant_delegated' }, 5), /confirmation/)
    repo.append({ ...base, authority: 'inferred', status: 'candidate' }, 5)
    assert.deepEqual(repo.select(query), [])
  } finally { db.close() }
})
