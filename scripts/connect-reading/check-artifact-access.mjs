// Isolated storage and authorization cases complement the real daemon journey.
import assert from 'node:assert/strict'
import { VirtualClock } from '../../core/clock.ts'
import { SourceRunner } from '../../core/connectors/source-runner.ts'
import { ChatWorker } from '../../core/derive/chat-worker.ts'
import { Store } from '../../core/storage/store.ts'
import { eraseSourceEvents } from '../../core/storage/source-erasure.ts'
import { ReadingWork } from '../../core/reading/work.ts'
import {
  artifactSensitivity, confirmReading, mountedArtifacts, readingEvidence, readingLine,
  readingSensitivity, replaceRevision, seedArtifacts,
} from '../../core/reading/artifacts.ts'

async function checkArtifactAccess() {
  const store = new Store(':memory:')
  const db = store.rawDb
  const work = new ReadingWork(db)
  const stream = 'ref:fixture/team/conversation/room'
  const member = 'ref:fixture/team/participant/owner'
  const scope = { owner: 'fixture', stream, connector: 'journal', sessionOwner: member, sensitivity: 'normal' }
  const at = new Date().toISOString()
  const text = message => ({ blocks: [{ type: 'text', spans: [{ type: 'text', text: message }] }] })
  function event(id, kind, body = {}) {
    return {
      id: 'ref:fixture/team/message/' + id, stream, author: 'ref:fixture/team/participant/reviewer',
      occurredAt: at, isSelf: false, authorKind: 'human', content: text('Archive only'), kind, ...body,
    }
  }
  const original = event('post', 'message.created')
  const updated = event('updated', 'message.edited', { target: original.id, content: text('Current'), rev: '1' })
  const second = event('latest', 'message.edited', { target: original.id, content: text('Latest'), rev: '2' })
  const artifact = event('private', 'source.observed')
  const unmapped = event('unmapped', 'source.observed')
  let history = [artifact, original, updated]
  const channel = {
    projectPerception(row) {
      return row.id === artifact.id ? {
        kind: 'artifact', artifactKey: 'case:7', artifactKind: 'ticket', title: 'Case 7',
        audienceScope: 'local_private', state: 'updated', attributes: { hidden: 'Archive only' },
      } : null
    },
    async backfill() { return { items: history, gaps: [] } },
  }
  const lane = { scope, key: 'journal', client: channel }
  const unexpectedPage = async () => assert.fail('Only one confirmation page was requested')
  const live = mountedArtifacts({ journal: channel })
  const ingest = (source, row) => store.ingest(source, row, stream, false, at, member)
  try {
    assert(live('journal', channel))
    assert(!live('unmounted', channel))
    assert(!live('journal', { ...channel }))
    store.directory(stream, { ref: stream, title: 'Fixture', kind: 'group' }, at)
    for (const row of [original, artifact, unmapped]) ingest('journal', row)
    assert.equal(readingLine(lane, original), null)
    assert.equal(readingLine(lane, unmapped), null)
    assert.equal(readingLine(lane, artifact).text, 'Case 7\nupdated')
    assert.equal(artifactSensitivity(store, lane, [artifact.id]), 'l4')
    assert.equal(readingSensitivity({ ...channel, archiveAccess: 'private' }, 'normal'), 'l4')
    assert.equal(readingSensitivity(channel, 'l4'), 'l4')
    for (let i = 0; i < 2; i++) {
      seedArtifacts(store, lane, 'v1', Date.now())
      work.register(lane, 'v1')
    }
    assert.deepEqual(db.prepare('SELECT event FROM reading_items').all().map(row => row.event), [artifact.id])
    assert.equal(readingEvidence(store, { ...lane, scope: { ...scope, connector: 'other' } }, artifact.id), null)
    assert((await confirmReading(lane, [artifact], unexpectedPage)).has(artifact.id))
    for (const changed of [{ rev: 'other' }, { content: text('Changed') }, { stream: 'other' }, { author: member }]) {
      history = [{ ...artifact, ...changed }]
      assert.equal((await confirmReading(lane, [artifact], unexpectedPage)).size, 0)
    }
    const chat = { ...lane, client: {
      async confirmMessages() { return new Set() },
      async backfill() { assert.fail('An ordinary denial must not fall back to history') },
    } }
    assert.equal((await confirmReading(chat, [original], unexpectedPage)).size, 0)
    console.log('PASS explicit mounts only, no raw or unmapped payloads, private projections local, changed evidence and denied messages inaccessible.')

    const job = { scope: lane.key, version: 'v1', ids: [artifact.id] }
    work.wait({ ...job, stage: 'judge' }, 'permission')
    work.wait({ ...job, stage: 'digest' }, 'limit')
    for (const args of [['other', member, 'v1'], ['journal', member, 'v2'], ['journal', 'other', 'v1']]) {
      assert(!work.grantRestored(scope.owner, ...args))
    }
    assert(work.grantRestored(scope.owner, 'journal', member, 'v1'))
    assert(!work.grantRestored(scope.owner, 'journal', member, 'v1'))
    assert.equal(db.prepare('SELECT digest_wait FROM reading_items').get().digest_wait, 'limit')
    console.log('PASS restored permission is idempotent, keyed by source, account and version. Limit waits stay set.')

    ingest('shared', original)
    ingest('journal', updated)
    assert.equal(readingEvidence(store, chat, original.id), null)
    assert.equal(readingEvidence(store, chat, updated.id)?.id, updated.id)
    work.put(lane, 'v1', updated.id, updated.rev, at, Date.now(), false, false)
    ingest('journal', second)
    assert.equal(replaceRevision(store, work, lane, 'v1', original.id, second.id)?.id, second.id)
    assert.equal(readingEvidence(store, chat, updated.id), null)
    assert.equal(db.prepare('SELECT rules FROM reading_items WHERE event=?').get(updated.id).rules, 'withdrawn')
    eraseSourceEvents(db, 'journal', { owner: scope.owner, member })
    const other = { ...chat, scope: { ...scope, connector: 'shared' } }
    assert.equal(readingEvidence(store, other, second.id)?.id, second.id)
    assert.equal(readingEvidence(store, chat, second.id), null)
    assert.equal(db.prepare('SELECT count(*) AS n FROM events').get().n, 3)
    eraseSourceEvents(db, 'shared', { owner: scope.owner, member })
    assert.equal(db.prepare('SELECT count(*) AS n FROM events').get().n, 0)
    console.log('PASS latest revision only. Shared receipts preserve the original and edits until the last account disconnects.')
  } finally {
    store.close()
  }

  // A single connector sends an initial revision, a later edit, then a recall.
  // Let the actual runner classify the input as backfill or live.
  const opened = new Store(':memory:')
  const now = Date.parse(at)
  const clock = new VirtualClock(now)
  const stamp = ms => new Date(now + ms).toISOString()
  const feed = [{ ...original, occurredAt: stamp(-5000) }, { ...updated, occurredAt: stamp(-3000) }]
  let polls = 0
  const source = {
    deliveryMode: 'poll', pollIntervalMs: 60000, readsConversation: true,
    async me() { return { owner: member, grantVersion: 'v1' } },
    async streams() { return { items: [stream], gaps: [] } },
    async resolve(alias) { return alias },
    async probe() { return { history: 'range', live: 'poll', actions: {} } },
    async conversation() { return { ref: stream, kind: 'group', title: 'Review' } },
    async status() { return { link: 'online' } },
    projectPerception() { return null },
    async backfill(_, from, to) {
      polls++
      return { items: feed.filter(row => row.occurredAt >= from && row.occurredAt <= to), gaps: [] }
    },
  }
  const worker = new ChatWorker(opened, clock, { scopeFor: () => scope, idleFlushMs: 10 }, { journal: source }, () => true)
  const runner = new SourceRunner({
    name: 'journal', connector: source, clock, store: opened, publish() {},
    onRegistered: (...args) => worker.registered(...args),
    onArchived: (...args) => worker.ingest(...args),
    privateEvents: { withdrawn: (...args) => worker.withdrawn(...args), ready: (...args) => worker.ready(...args) },
  })
  const read = id => opened.rawDb.prepare('SELECT lane,rules,judge_wait FROM reading_items WHERE event=?').get(id)
  try {
    await runner.start()
    worker.start()
    await clock.advanceBy(100)
    assert.equal(read(original.id).rules, 'withdrawn')
    assert.equal(read(updated.id).lane, 'history')
    assert.equal(read(updated.id).judge_wait, 'no_reading_source')
    feed.push({ ...second, occurredAt: stamp(200) })
    await clock.advanceBy(500)
    await runner.refresh()
    await clock.advanceBy(100)
    assert.equal(read(updated.id).rules, 'withdrawn')
    assert.equal(read(second.id).lane, 'live')
    assert.equal(read(second.id).judge_wait, 'no_reading_source')
    const before = polls
    await runner.refresh()
    await clock.advanceBy(100)
    assert.equal(polls, before + 1, 'An ordinary repeated poll must not wake the reader')
    feed.push(event('recall', 'message.recalled', { target: original.id, occurredAt: stamp(900) }))
    await clock.advanceBy(200)
    await runner.refresh()
    assert.equal(read(second.id).rules, 'withdrawn')
    assert.equal(opened.rawDb.prepare('SELECT count(*) AS n FROM reading_items WHERE rules IS NULL').get().n, 0)
    console.log('PASS actual SourceRunner and ChatWorker. Initial edits use history, live edits use live, duplicate polls do not retry, recall withdraws the latest revision.')
  } finally {
    await runner.stop()
    await worker.stop()
    opened.close()
  }
}

if (import.meta.main) await checkArtifactAccess()
