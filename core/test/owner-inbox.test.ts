import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { it } from 'node:test'
import { OwnerInbox, notificationMigration } from '../notifications/inbox.ts'
import type { Watch } from '../watch/decide.ts'
import { WatchRepository, watchMigration } from '../watch/repository.ts'

function database(path = ':memory:'): DatabaseSync {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL')
  return db
}

function schedule(db: DatabaseSync, owner: string, identity: string, at: number) {
  const repo = new WatchRepository(db)
  const watch: Watch = { id: identity, owner, project: 'demo', entity: 'check-1', subject: 'handoff', goalRef: 'message/shared',
    predicate: { kind: 'assignee' }, requires: { 'check.finished': true } }
  repo.create(watch)
  repo.enqueue(identity, 'approval/1', at)
  const job = repo.ready(at).find(j => j.watchId === identity)!
  const decision = repo.commit(job, { asOf: at, retryAfterMs: 1, policy: { version: 'v1', privateEnabled: true },
    claims: [{ revisionRef: 'doc/private/' + owner, value: owner, owner, project: watch.project, subject: watch.subject,
      validFrom: 0, validTo: null, recordedAt: 1 }], observation: { owner, project: watch.project, entity: watch.entity,
      ref: 'source/' + owner, observedAt: at, recordedAt: at, freshUntil: at + 5, closed: false,
      checkedAt: null, measures: { 'check.finished': true } } })
  assert.equal(decision?.choice, 'remind_owner')
  return repo.pendingOwnerNotifications().find(n => n.watchId === identity)!
}

function schema(db: DatabaseSync) { db.exec(notificationMigration.sql); db.exec(watchMigration.sql) }

it('opens the separate 006 schema without 009 and pages an empty owner inbox', () => {
  const db = database()
  try {
    assert.deepEqual(notificationMigration.dependsOn, ['001-core'])
    db.exec(notificationMigration.sql)
    assert.deepEqual(new OwnerInbox(db).page('owner'), { items: [], hasMore: false, nextCursor: null })
  } finally { db.close() }
})

it('rechecks generation, recipient and current eligibility and rolls back receipt when insertion fails', () => {
  const db = database()
  try {
    schema(db)
    const inbox = new OwnerInbox(db), repo = new WatchRepository(db)
    const first = schedule(db, 'alice', 'watch-1', 10)
    assert.equal(inbox.deliver('bob', first, 11, () => true), null)
    assert.equal(inbox.deliver('bob', { ...first, owner: 'bob' }, 11, () => true), null)
    assert.equal(inbox.deliver('alice', first, 9, () => true), null)
    assert.equal(inbox.deliver('alice', first, 11, () => false), null)
    assert.deepEqual(repo.pendingOwnerNotifications(), [first])
    assert.throws(() => inbox.deliver('alice', first, 11, () => { throw Error('policy unavailable') }), /policy unavailable/)
    db.exec("CREATE TEMP TRIGGER reject_inbox BEFORE INSERT ON push_log BEGIN SELECT RAISE(ABORT,'disk injection'); END")
    assert.throws(() => inbox.deliver('alice', first, 11, () => true), /disk injection/)
    assert.deepEqual(repo.pendingOwnerNotifications(), [first])
    assert.deepEqual(inbox.page('alice').items, [])
    db.exec('DROP TRIGGER reject_inbox')
    const notice = inbox.deliver('alice', first, 11, d => d.knowledgeRefs.includes('doc/private/alice'))!
    assert.deepEqual([notice.owner, notice.decisionId, notice.knowledgeRefs, notice.evidenceRefs, notice.obligationId],
      ['alice', first.decisionId, ['doc/private/alice'], ['message/shared', 'source/alice'], null])
    assert.deepEqual(inbox.page('alice').items, [notice])
    assert.equal(inbox.deliver('alice', first, 12, () => true), null)
    const next = schedule(db, 'alice', 'watch-2', 12)
    repo.enqueue(next.watchId, 'corrected/2', 13, 'correction')
    assert.equal(inbox.deliver('alice', next, 13, () => true), null)
    assert.deepEqual(inbox.page('alice').items, [notice])
    assert.deepEqual(inbox.page('bob').items, [])
  } finally { db.close() }
})

it('composes with an outer transaction and resumes owner-bound cursors after a restart with simultaneous timestamps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owner-cursor-'))
  const path = join(dir, 'local.db')
  let db = database(path)
  try {
    schema(db)
    let inbox = new OwnerInbox(db)
    const a = schedule(db, 'alice', 'account-A/task-1', 10)
    const b = schedule(db, 'bob', 'account-B/task-1', 10)
    db.exec('BEGIN')
    const rolledBack = inbox.deliver('alice', a, 10, () => true)!
    db.exec('ROLLBACK')
    assert.deepEqual(inbox.page('alice').items, [])
    const one = inbox.deliver('alice', a, 10, () => true)!
    assert.equal(one.id, rolledBack.id)
    const other = inbox.deliver('bob', b, 10, () => true)!
    assert.notEqual(other.id, one.id)
    assert.throws(() => inbox.page('alice', other.id), /Unknown notification cursor/)
    assert.throws(() => inbox.page('bob', one.id), /Unknown notification cursor/)
    const two = inbox.deliver('alice', schedule(db, 'alice', 'account-A/task-2', 10), 10, () => true)!
    const firstPage = inbox.page('alice', null, 1)
    assert.deepEqual(firstPage, { items: [one], hasMore: true, nextCursor: one.id })
    db.close(); db = database(path); inbox = new OwnerInbox(db)
    const three = inbox.deliver('alice', schedule(db, 'alice', 'account-A/task-3', 10), 10, () => true)!
    const secondPage = inbox.page('alice', firstPage.nextCursor, 2)
    assert.deepEqual(secondPage, { items: [two, three], hasMore: false, nextCursor: three.id })
    assert.deepEqual(inbox.page('alice', secondPage.nextCursor), { items: [], hasMore: false, nextCursor: three.id })
    assert.deepEqual(inbox.page('bob').items, [other])
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }) }
})

const inboxModule = new URL('../notifications/inbox.ts', import.meta.url).href
const watchModule = new URL('../watch/repository.ts', import.meta.url).href
const worker = `
  import { once } from 'node:events'
  import { DatabaseSync } from 'node:sqlite'
  import { OwnerInbox } from ${JSON.stringify(inboxModule)}
  import { WatchRepository } from ${JSON.stringify(watchModule)}
  const db = new DatabaseSync(process.argv[1])
  db.exec('PRAGMA busy_timeout=5000')
  const task = new WatchRepository(db).pendingOwnerNotifications()[0]
  const release = once(process, 'message')
  process.send({ captured: task.decisionId })
  await release
  const inserted = new OwnerInbox(db).deliver(task.owner,task,11,() => true)
  db.close()
  process.send({ id: inserted?.id ?? null }, () => process.disconnect())
`

function message(child: ChildProcess): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const cleanup = () => { child.off('message', receive); child.off('exit', exit); child.off('error', error) }
    const receive = (value: unknown) => { cleanup(); resolve(value) }
    const error = (e: Error) => { cleanup(); reject(e) }
    const exit = (code: number | null) => error(Error('inbox worker exited before replying: ' + code))
    child.once('message', receive); child.once('exit', exit); child.once('error', error)
  })
}

it('two processes read the same pending task before either delivers and publish exactly one receipt', { timeout: 15_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'owner-race-'))
  const path = join(dir, 'local.db')
  const db = database(path)
  const children: ChildProcess[] = []
  try {
    schema(db)
    const task = schedule(db, 'alice', 'shared-watch', 10)
    for (let i = 0; i < 2; i++) children.push(spawn(process.execPath, ['--input-type=module', '-e', worker, path], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }))
    const captured = await Promise.all(children.map(message))
    assert.deepEqual(captured, [{ captured: task.decisionId }, { captured: task.decisionId }])
    const replies = Promise.all(children.map(message))
    for (const child of children) child.send('deliver')
    const rows = await replies
    const items = new OwnerInbox(db).page('alice').items
    assert.equal(items.length, 1)
    assert.deepEqual(new Set(rows.map(row => (row as { id: string | null }).id)), new Set([items[0]!.id, null]))
    assert.deepEqual(new WatchRepository(db).pendingOwnerNotifications(), [])
  } finally {
    for (const child of children) if (child.connected) child.kill()
    db.close(); rmSync(dir, { recursive: true, force: true })
  }
})
