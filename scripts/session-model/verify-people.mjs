import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scratch = mkdtempSync(join(tmpdir(), 'people-session-'))
for (const key of Object.keys(process.env)) if (!['PATH', 'LANG', 'TZ'].includes(key)) delete process.env[key]
process.env.HOME = process.env.TMPDIR = scratch
const { DatabaseSync } = await import('node:sqlite')
const { migrate } = await import('../../core/storage/migrate.ts')
const { MIGRATIONS } = await import('../../core/storage/migrations/index.ts')
const { Store } = await import('../../core/storage/store.ts')
const { DualBrainKB } = await import('../../core/knowledge/dual-brain.ts')
const { createPeopleDirectory } = await import('../../core/bootstrap/people.ts')
const { MemoryRouter } = await import('../../core/knowledge/memory/router.ts')
const { readSharedMatter } = await import('../../core/perception/shared-matter.ts')
const { PerceptionEngine } = await import('../../core/perception/engine.ts')
const { AttentionEngine } = await import('../../core/proactivity/attention.ts')
const { streamSeeds } = await import('../../core/sessions/streams.ts')
const { sessionId } = await import('../../core/sessions/model.ts')
const { workPack } = await import('../../packs/work/index.ts')

// Keep the real page renderer and SQLite indexes, without initializing a Git repository.
class ScratchBrain extends DualBrainKB {
  async init() {
    this.ready ??= Promise.all(['work', 'private'].map(brain => this.adapterFor(brain).init()))
    await this.ready
  }
}

const owner = 'owner-one'
const store = new Store(':memory:')
const db = store.rawDb
const registry = store.context.packRegistry
const dualBrain = new ScratchBrain({ store, baseDir: scratch, preferBunGBrain: false })
const at = Date.UTC(2026, 10, 1)
const time = new Date(at).toISOString()
const peer = 'ref:slack/team/participant/peer-private'
const account = 'ref:slack/team/participant/source-one'
const second = 'ref:slack/team/participant/source-two'
const hidden = 'ref:slack/team/participant/source-private'
function conversation(login, label, streamKey, actor = owner) {
  const stream = 'ref:slack/team/conversation/' + streamKey
  const grant = { connector: 'slack', sessionOwner: login }
  store.directory(stream, { ref: stream, kind: 'dm', title: 'Global', members: [login, peer] }, time)
  store.archive.label(grant, stream, label + ' DM')
  store.archive.label(grant, peer, label)
  function add(id, self, occurred = at) {
    const event = {
      id: 'ref:slack/team/message/' + id, stream, author: self ? login : peer,
      authorKind: 'human', kind: 'message.created', conversationKind: 'dm', isSelf: self,
      occurredAt: new Date(occurred).toISOString(),
      content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: 'private-body' }] }] },
      raw: { secret: 'raw-secret' },
    }
    store.ingest('slack', event, stream, false, time, login)
    store.mailbox.ingestOrGet({ owner: actor, sourceId: 'slack', accountId: login,
      logicalEventKey: event.id, streamRef: stream, nowMs: at })
    return event
  }
  const first = add(streamKey, false)
  return { stream, add, first }
}

function verifySharedMatter(engine, people, first, pid, telegram, counterpart) {
  const scope = { owner, project: 'work' }
  const entityKey = 'ref:work/team/entity/42'
  const receipt = { grant: 'local', contract: 'ticket/v1', fields: [] }
  const read = store.recordPrivateRead(scope, {
    status: 'ok', entityKey, entityType: 'ticket', observedAt: time, source: { capability: 'review', command: 'get', args: [] },
    freshness: { maxAgeSec: 60, swrSec: 30, sieSec: 0 }, fields: {},
  }, time, receipt)
  store.responsibilities.record(scope, read, receipt,
    { phase: 'pending_me', category: 'request', revision: 1, policy: 'review', conclusion: 'Review' },
    store.responsibilities.ticket(scope, 'review', entityKey))
  const obligationId = store.responsibilities.ids(owner, scope.project)[0]
  const stream = 'ref:telegram/team/conversation/local'
  const other = { ...first, stream, id: 'ref:telegram/team/message/local', author: counterpart }
  store.directory(stream, { ref: stream, kind: 'dm', title: 'Telegram' }, time)
  store.ingest('telegram', other, stream, false, time, telegram)
  const grants = new Map()
  const loops = [first, other].map((event, index) => {
    const { stream, id, author } = event
    const accountId = index ? telegram : account
    const audienceScope = 'dm:' + stream
    store.recordCardSignal({ id, events: [id], category: 'request', kind: 'notification', entityKey,
      via: { recognizer: 'card-url-v1' }, occurredAt: time }, time)
    engine.registerStreamRoster({ streamId: stream, audienceScope, memberPersonIds: [owner, pid] })
    grants.set(id, { accountId, connector: index ? 'telegram' : 'slack', sourceRef: id, confirmedBy: owner,
      grantVersion: 'v1', obligationId, revision: 1 })
    return { owner, accountId, state: 'pending_me', sensitivity: 'normal', grantVersion: 'v1',
      streamId: stream, sourceRef: id, counterpartyId: author, audienceScope }
  })
  const approved = (who, event) => who === owner ? grants.get(event) : null
  const shared = () => readSharedMatter(db, owner, approved, loops[0], loops[1], engine.identity)
  assert.equal(shared(), null)
  const original = engine.identity.resolveHandleOrId(counterpart, telegram, owner)
  // Simulate an association imported from the pre-refactor schema, including its provenance.
  const imported = db.prepare('UPDATE kb_person_identities SET person_id=?, verified_source=? WHERE owner=? AND account_id=?')
  imported.run(pid, 'exact_key', owner, telegram)
  assert.equal(shared(), null)
  imported.run(pid, 'owner_confirmed', owner, telegram)
  assert.deepEqual(shared(), { obligationId, revision: 1 })
  assert.equal(readSharedMatter(db, owner, approved, loops[0], loops[1]), null)
  assert.equal(engine.identity.resolveHandleOrId(counterpart, telegram, owner), original)
  assert.equal(people.resolve({ accountId: telegram, participantRef: counterpart }).evidence.length, 0)
  grants.get(other.id).grantVersion = 'expired'
  assert.equal(shared(), null)
  grants.get(other.id).grantVersion = 'v1'
  assert.ok(people.revokeIdentity({ owner, accountId: telegram, participantRef: counterpart, personId: original }))
  assert.equal(shared(), null)
  assert.equal(people.resolve({ accountId: telegram, participantRef: counterpart }), null)
}

async function verifyDirectory() {
  const previous = new DatabaseSync(':memory:')
  try {
    migrate(previous, MIGRATIONS.filter(m => parseInt(m.id, 10) < 75))
    previous.exec("INSERT INTO kb_people_v2(person_id,owner,display_name,vip_weight,page_slug,updated_at) VALUES('p','owner','Before',1,'people/old','2026')")
    migrate(previous, MIGRATIONS)
    migrate(previous, MIGRATIONS)
    assert.equal(previous.prepare('SELECT display_name FROM kb_people_v2').get().display_name, 'Before')
    assert.equal(previous.prepare('SELECT count(*) AS n FROM work_person_evidence').get().n, 0)
    assert.deepEqual(previous.prepare('PRAGMA foreign_key_check').all(), [])
  } finally { previous.close() }
  store.protectArchive()
  assert.equal(registry.peopleCapability(), undefined)
  registry.register(workPack)
  registry.register({ ...workPack, manifest: undefined, id: 'zz-provider' })
  assert.equal(registry.peopleCapability(), workPack)
  registry.unregister('zz-provider')
  store.participant({ ref: peer, displayName: 'private-global-name', kind: 'human', keys: { email: 'private@example.org' } }, time)
  const one = conversation(account, 'Lin', 'first')
  one.add('sent', true)
  const two = conversation(second, 'Rae', 'second')
  conversation(hidden, 'Other owner', 'hidden', 'owner-two')
  const seeds = streamSeeds(store, owner)
  assert.deepEqual(seeds.map(seed => seed.title).sort(), ['Lin', 'Rae'])
  const first = seeds.find(seed => seed.title === 'Lin')
  const other = seeds.find(seed => seed.title === 'Rae')
  assert.notEqual(sessionId(first), sessionId(other))
  assert.throws(() => store.peopleStorage.prepare('SELECT * FROM participants'))
  assert.throws(() => store.peopleStorage.prepare('DELETE FROM work_person_evidence'))
  const absent = new MemoryRouter({ store, dualBrain })
  assert.equal(absent.people.forSession(owner, first), null)
  assert.equal(absent.people.context({ accountId: account, participantRef: peer }, 10), '')
  assert.deepEqual(absent.people.scanQuery(owner, 'Lin'), [])
  assert.equal(new AttentionEngine(db).lookupVipWeight(owner, { senderId: peer, accountId: account, isVip: true }), 2)
  const people = createPeopleDirectory({ owner, store, dualBrain, nowMs: () => at })
  const router = new MemoryRouter({ store, dualBrain, people })
  const engine = new PerceptionEngine({ db, defaultOwner: owner, people })
  const attention = new AttentionEngine(db, { people })
  try {
    await router.init(owner)
    await people.project()
    const card = people.forSession(owner, first)
    assert.equal(card?.displayName, 'Lin')
    assert.equal(people.forSession(owner, other)?.displayName, 'Rae')
    assert.deepEqual(card.evidence.map(e => e.direction).sort(), ['inbound', 'outbound'])
    assert.equal(people.forSession(owner, other).evidence.length, 1)
    assert.equal(people.forSession('owner-two', first), null)
    const handle = { accountId: account, participantRef: peer }
    const otherHandle = { accountId: second, participantRef: peer }
    assert.equal(people.resolve({ accountId: hidden, participantRef: peer }), null)
    const foreign = 'ref:slack/foreign/participant/peer-private'
    assert.equal(people.resolve({ accountId: account, participantRef: foreign }), null)
    assert.equal(engine.identity.resolveHandleOrId(foreign, account, owner), foreign)
    assert.equal(people.forSession(owner, { ...first, kind: 'group' }), null)
    assert.equal(people.forSession(owner, { ...first, key: ['owner-two', ...first.key.slice(1)] }), null)
    assert.deepEqual(people.rank([otherHandle, handle]), [handle, otherHandle])
    assert.equal(people.context(handle, 0), '')
    assert.match(people.context(handle, 128), /Lin/)
    assert.ok(attention.lookupVipWeight(owner, { senderId: peer, accountId: account }) > 1)
    const pid = engine.identity.resolveHandleOrId(peer, account, owner)
    const secondPid = engine.identity.resolveHandleOrId(peer, second, owner)
    assert.ok(pid && pid !== peer && pid !== secondPid)
    const hit = people.scanQuery(owner, 'Lin', account)[0]
    assert.equal(hit.personId, pid)
    const page = dualBrain.readPage('work', hit.pageSlug, 'owner')
    assert.ok(page.compiledTruth.includes(card.summary))
    for (const item of card.evidence) assert.ok(page.timeline.includes(item.id))
    assert.equal(page.frontmatter.session_id, people.pageScope(sessionId(first)))
    assert.doesNotMatch(JSON.stringify({ page, card, hit }), /ref:|peer-private|private-body|raw-secret|private-global-name|private@example|source-one|Other owner/u)
    const version = people.version()
    assert.throws(() => db.prepare('UPDATE work_person_evidence SET at=1').run(), /append-only/)
    assert.throws(() => db.prepare('DELETE FROM work_person_evidence').run(), /append-only/)
    db.prepare('INSERT OR REPLACE INTO work_person_evidence(owner, person_id, event_key, at, direction) VALUES (?, ?, ?, ?, ?)')
      .run(owner, pid, card.evidence[0].id, 1, 'outbound')
    assert.deepEqual(people.forSession(owner, first), card)
    await Promise.all([people.project(), people.project()])
    assert.equal(people.version(), version)
    assert.deepEqual(people.forSession(owner, first), card)
    assert.equal(dualBrain.readPage('work', hit.pageSlug, 'owner').timeline, page.timeline)
    const foreignDirectory = createPeopleDirectory({ owner: 'owner-two', store, dualBrain, nowMs: () => at })
    try {
      await foreignDirectory.project()
      assert.equal(foreignDirectory.resolve({ accountId: hidden, participantRef: peer }).displayName, 'Other owner')
      assert.equal(foreignDirectory.resolve(handle), null)
      assert.equal(foreignDirectory.ownsPage(hit.pageSlug), false)
      assert.equal(people.version(), version)
    } finally { await foreignDirectory.stop() }
    const query = { owner, query: 'Lin', caller: 'owner', mode: 'fast', brains: ['work'],
      accountId: account, appliesTo: [sessionId(first)] }
    const found = await router.retrieve(query)
    assert.equal(found.matchedPeople[0]?.personId, pid)
    assert.ok(found.sections.some(s => s.slug === hit.pageSlug))
    for (const overrides of [{ caller: 'external' }, { owner: 'owner-two' }, { appliesTo: [sessionId(other)] },
      { accountId: second }, { appliesTo: [] }]) {
      const restricted = await router.retrieve({ ...query, ...overrides })
      assert.deepEqual(restricted.matchedPeople, [])
      assert.ok(!restricted.sections.some(s => s.slug === hit.pageSlug))
    }
    const restored = await absent.retrieve(query)
    assert.deepEqual(restored.matchedPeople, [])
    assert.ok(!restored.sections.some(s => s.slug === hit.pageSlug))
    assert.equal(router.directory.readPage('work', hit.pageSlug, { caller: 'external', maxSensitivity: 'normal' }), null)

    for (const [id, who, login, state] of [['a', owner, account, 'pending_me'], ['b', owner, second, 'waiting_other'],
      ['c', 'owner-two', account, 'pending_me'], ['d', owner, account, 'done']]) {
      store.openLoops.upsertLoop({ dedupeKey: id, owner: who, state, title: 'private loop', counterparty: peer,
        direction: state === 'waiting_other' ? 'waiting_on' : 'i_owe', metadata: { accountId: login } })
    }
    assert.deepEqual(people.openWith(handle), { waitingOnMe: 1, waitingOnThem: 0 })
    assert.deepEqual(people.openWith(otherHandle), { waitingOnMe: 0, waitingOnThem: 1 })
    const roster = { streamId: one.stream, audienceScope: 'dm:' + one.stream, memberPersonIds: [owner, pid] }
    engine.registerStreamRoster(roster)
    assert.deepEqual(engine.identity.sharedIdentity(owner, handle, one.stream, roster.audienceScope), { personId: pid, confirmed: false })
    assert.equal(engine.identity.sharedIdentity(owner, otherHandle, one.stream, roster.audienceScope), null)
    engine.registerStreamRoster({ ...roster, externalMemberIds: ['outsider'] })
    assert.equal(engine.identity.sharedIdentity(owner, handle, one.stream, roster.audienceScope), null)

    const key = { email: 'same@example.invalid', phone: '12345678', union_id: 'same' }
    const participant = { displayName: 'Lin', ref: peer, kind: 'human', keys: key }
    people.observe(account, participant)
    const counterpart = 'ref:telegram/team/participant/peer-private'
    const telegram = 'ref:telegram/team/participant/telegram-local'
    people.observe(telegram, { ...participant, ref: counterpart })
    assert.notEqual(engine.identity.resolveHandleOrId(counterpart, telegram, owner), pid)
    assert.equal(people.scanQuery(owner, 'Lin', account).length, 1)
    assert.deepEqual(people.scanQuery('owner-two', 'Lin'), [])
    assert.throws(() => people.linkIdentity({ owner, ...otherHandle, personId: pid, verifiedSource: 'owner_confirmed' }))
    assert.equal(people.resolve(otherHandle).displayName, 'Rae')

    store.archive.label({ connector: 'slack', sessionOwner: account }, peer, 'Lina')
    one.add('older-arrival', false, at - 5000)
    db.prepare("UPDATE kb_people_v2 SET page_slug='people/peer-private' WHERE owner=? AND person_id=?").run(owner, pid)
    two.add('other-update', true, at - 200)
    const writePage = dualBrain.writePage
    let failed = false
    dualBrain.writePage = async input => {
      if (!failed && input.slug === hit.pageSlug) {
        failed = true
        throw new Error('Interrupted publication')
      }
      return writePage(input)
    }
    await assert.rejects(people.project(), /Interrupted publication/)
    assert.equal(people.forSession(owner, other).evidence.length, 2)
    await people.project()
    const changed = people.forSession(owner, first)
    assert.equal(changed.displayName, 'Lina')
    assert.deepEqual(changed.aliases, ['Lin'])
    assert.equal(people.scanQuery(owner, 'Lina', account)[0].pageSlug, hit.pageSlug)
    assert.doesNotMatch(JSON.stringify(people.scanQuery(owner, 'Lina', account)), /ref:|peer-private|source-one/u)
    assert.equal(changed.evidence.length, 3)
    const updated = dualBrain.readPage('work', hit.pageSlug, 'owner')
    assert.ok(updated.timeline.startsWith(page.timeline))
    for (const item of changed.evidence) assert.equal(updated.timeline.split(item.id).length, 2)
    assert.notEqual(people.version(), version)
    assert.equal((await router.retrieve(query)).matchedPeople[0].canonicalName, 'Lina')
    for (let i = 1; i <= 130; i++) one.add('late-' + i, false, at + i)
    people.start()
    await people.project()
    const history = people.forSession(owner, first).evidence
    assert.equal(history.length, 133)
    assert.equal(history[0].at, at + 130)
    assert.equal(history.at(-1).at, at - 5000)
    const main = dualBrain.readPage('work', hit.pageSlug, 'owner')
    const continued = dualBrain.readPage('work', hit.pageSlug + '-evidence-2', 'owner')
    assert.ok(main.timeline.startsWith(updated.timeline))
    assert.equal(continued.frontmatter.session_id, main.frontmatter.session_id)
    for (const entry of history) assert.equal((main.timeline + continued.timeline).split(entry.id).length, 2)
    const stamp = people.version()
    await people.project()
    assert.equal(people.version(), stamp)
    assert.equal(dualBrain.readPage('work', hit.pageSlug + '-evidence-2', 'owner').timeline, continued.timeline)
    verifySharedMatter(engine, people, one.first, pid, telegram, counterpart)
    assert.ok(engine.identity.getActor(pid))
    assert.equal(engine.identity.getActor(pid, 'owner-two'), undefined)
    assert.equal(engine.identity.getActor(pid, owner, second), undefined)
    assert.equal(engine.identity.getRoster(one.stream, 'owner-two'), undefined)
    assert.ok(registry.unregister(workPack.id))
    assert.equal(people.forSession(owner, first), null)
    assert.equal(engine.identity.getActor(pid), undefined)
    assert.equal(engine.identity.getRoster(one.stream), undefined)
    assert.equal(engine.identity.resolveHandleOrId(peer, account, owner), peer)
    assert.deepEqual(engine.identity.scanText('Lina'), [])
    assert.deepEqual((await router.retrieve(query)).matchedPeople, [])
    const missing = createPeopleDirectory({ owner, store, dualBrain, nowMs: () => at })
    assert.equal(missing.forSession(owner, first), null)
    assert.deepEqual(missing.rank([otherHandle, handle]), [otherHandle, handle])
    console.log('Verified paged logs, approved historical associations, revocation and provider retirement.')
    console.log('Verified scoped retrieval, disabled fallback, roster checks, aliases and interrupted publication.')
    console.log('Verified account and owner separation, evidence, projection replay, actor and attention lookup.')
  } finally {
    await people.stop()
    engine.close()
  }
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  console.log('Verified migration replay, source visibility, distinct sessions and archive isolation.')
}

try {
  await verifyDirectory()
} finally {
  await dualBrain.flushBrainWrites()
  dualBrain.close()
  store.close()
  rmSync(scratch, { recursive: true, force: true })
}
