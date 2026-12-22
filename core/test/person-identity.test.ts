import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { formatRef } from '../domain.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { MemoryRouter } from '../knowledge/memory/router.ts'
import { PeopleIndex } from '../../packs/work/people-index.ts'
import { publishPerson } from '../../packs/work/people-projection.ts'
import { PerceptionEngine } from '../perception/engine.ts'
import { IdentityMatcher } from '../../packs/work/identity-matcher.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { sessionId } from '../sessions/model.ts'
import { migrate } from '../storage/migrate.ts'
import { MIGRATIONS } from '../storage/migrations/index.ts'
import { peopleStorage } from '../storage/people-storage.ts'
import { Store } from '../storage/store.ts'

const owner = 'alice'
const participant = (platform: string, tenant: string, nativeId: string) =>
  formatRef({ platform, tenant, kind: 'participant', nativeId })
const a = participant('slack', 'T1', 'U123456')
const b = participant('slack', 'T2', 'U123456')
const c = participant('telegram', 'bot1', '12345')

function scratchBrain(t: TestContext, store?: Store) {
  const baseDir = mkdtempSync(join(tmpdir(), 'person-links-'))
  const dualBrain = new DualBrainKB({ baseDir, store })
  t.after(async () => {
    await dualBrain.flushBrainWrites()
    dualBrain.close()
    store?.close()
    rmSync(baseDir, {recursive: true, force: true})
  })
  return dualBrain
}

function fixture(t: TestContext) {
  const store = new Store(':memory:')
  const dualBrain = scratchBrain(t, store)
  const host = { owner, store, dualBrain, nowMs: Date.now, sessions: () => [] }
  const people = new PeopleIndex(host)
  const router = new MemoryRouter({store, dualBrain, people})
  const db = store.rawDb
  return {router, people, db, store, host, attention: new AttentionEngine(db, {people})}
}

test('052 preserves legacy links without assuming tenant, separates owners, and 060 folds the roster into the people view', t => {
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db, MIGRATIONS.filter(m => Number(m.id.slice(0,3)) < 52))
    db.exec(`
      INSERT INTO kb_people_v2 VALUES ('a','alice','Lin',NULL,3.0,'people/ou_lin','2026');
      INSERT INTO kb_people_v2 VALUES ('b','bob','Lin',NULL,1.0,'people/ou_lin','2026');
      INSERT INTO kb_person_identities VALUES ('im','ou_lin','a','api_exact');
      CREATE TABLE actors (
        person_id TEXT PRIMARY KEY, owner TEXT NOT NULL, canonical_name TEXT NOT NULL,
        aliases_json TEXT NOT NULL DEFAULT '[]', handles_json TEXT NOT NULL DEFAULT '[]',
        email TEXT, pinyin TEXT, surname TEXT, team TEXT, vip_weight REAL NOT NULL DEFAULT 1.0,
        is_owner INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
      ) STRICT;
      INSERT INTO actors(person_id,owner,canonical_name,handles_json,email,is_owner,updated_at)
        VALUES ('shared','alice','A','["al"]','A@Example.com',1,1);
    `)
    migrate(db, MIGRATIONS)
    migrate(db, MIGRATIONS)
    const row = db.prepare('SELECT * FROM kb_person_identities').get()!
    assert.equal(row.owner, owner)
    assert.equal(row.account_id, '')
    assert.equal(row.person_id, 'a')
    const people = new PeopleIndex({ owner, store: { peopleStorage: peopleStorage(db) }, dualBrain: scratchBrain(t) })
    const attention = new AttentionEngine(db, { people })
    assert.equal(new AttentionEngine(db).lookupVipWeight(owner,{senderId:'ou_lin'}),1)
    assert.equal(attention.lookupVipWeight(owner,{senderId:'ou_lin'}),3)
    assert.equal(attention.lookupVipWeight(owner,{senderId:participant('im','other','ou_lin')}),1)
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('actors','kb_person_merge_suggestions')").get(), undefined)
    const alice = new IdentityMatcher(db,owner)
    assert.equal(alice.getActor('shared')?.canonicalName,'A')
    assert.equal(alice.getActor('shared')?.isOwner,true)
    assert.equal(alice.resolveHandleOrId('al'),'shared')
    assert.equal(alice.resolveHandleOrId('a@example.com'),'shared')
    // A person id is never shared across owners: another owner cannot overwrite it.
    const bob = new IdentityMatcher(db,'bob')
    assert.throws(() => bob.registerActor('bob',{personId:'shared', canonicalName:'B'}), /owner mismatch/)
    assert.equal(bob.getActor('shared'),undefined)
    assert.equal(alice.getActor('shared')?.canonicalName,'A')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
  } finally { db.close() }
})

test('same native id is isolated by tenant, account, and owner through memory, attention and buffered chat', async t => {
  const { router, people, attention, db, host } = fixture(t)
  await router.init(owner)
  const input = {owner, participantRef:a, accountId:'session1', canonicalName:'Lin', sourceRef:'roster', vipWeight:3}
  const one = await people.upsertPerson(input)
  const two = await people.upsertPerson({...input, participantRef:b, vipWeight:2})
  const three = await people.upsertPerson({...input, accountId:'session2', vipWeight:1.4})
  const bob = new PeopleIndex({...host, owner:'bob'})
  await assert.rejects(people.upsertPerson({...input, owner:'bob'}), /directory owner/)
  const four = await bob.upsertPerson({...input, owner:'bob', vipWeight:1.2})
  assert.equal(new Set([one,two,three,four].map(p => p.pageSlug)).size,4)
  assert.equal(people.getVipWeight(owner,a,'session1'),3)
  assert.equal(people.getVipWeight(owner,a,'session2'),1.4)
  assert.equal(bob.getVipWeight('bob',a,'session1'),1.2)
  assert.equal(people.getVipWeight('bob',a,'session1'),1)
  assert.equal(people.getVipWeight(owner,b,'session1'),2)
  assert.equal(people.getVipWeight(owner,a),1)
  assert.equal(people.getVipWeight(owner,'U123456'),1)
  assert.equal(attention.lookupVipWeight(owner,{senderId:a,accountId:'session1'}),3)
  assert.equal(attention.lookupVipWeight(owner,{senderId:a,accountId:'session3'}),1)
  assert.equal(people.scanQuery(owner,'Lin').length,3)
  assert.equal(people.scanQuery(owner,'Lin','session2').length,1)
  assert.equal(people.scanQuery(owner, a.toLowerCase(), 'session1').length,0)
  const query = {owner,caller:'owner' as const,query:a,mode:'fast' as const}
  assert.deepEqual((await router.retrieve({...query,accountId:'session1'})).matchedPeople, [])
  const scopes = []
  for (const [accountId, person] of [['session1',one],['session2',three]] as const) {
    const scope = sessionId({scenario:'work',kind:'person',key:[owner,'slack',accountId,a]})
    const card = people.resolve({accountId,participantRef:a})
    assert.ok(card)
    await publishPerson(host, person, card, people.pageScope(scope))
    scopes.push(scope)
  }
  const [firstScope, secondScope] = scopes
  assert.ok(firstScope && secondScope)
  assert.deepEqual((await router.retrieve({...query,accountId:'session1',appliesTo:[secondScope]})).matchedPeople, [])
  assert.equal((await router.retrieve({...query,accountId:'session1',appliesTo:[firstScope]})).matchedPeople[0]?.personId, one.personId)
  assert.equal((await router.retrieve({...query,accountId:'session2',appliesTo:[secondScope]})).matchedPeople[0]?.personId, three.personId)
  assert.equal((await router.retrieve({...query,accountId:'session3',appliesTo:scopes})).matchedPeople.length,0)
  assert.equal((await router.retrieve({...query,accountId:'session1',caller:'external',appliesTo:[firstScope]})).matchedPeople.length,0)

  const engine = new PerceptionEngine({db, defaultOwner:owner, people})
  try {
    for (const accountId of ['session1','session2']) {
      await engine.ingest({owner, accountId, kind:'chat', eventId:'shared', streamId:'same-room',
        audienceScope:'dm:same-room', senderId:a, text:'请检查方案并准备周报', isSelf:false, timestampMs:1})
    }
    assert.equal(engine.getRawChatCacheSize(),2)
    const episodes = await engine.disentangler.flushAll()
    assert.deepEqual(episodes.map(e => e.participantIds), [[one.personId],[three.personId]])
    assert.notEqual(episodes[0]?.episodeId,episodes[1]?.episodeId)
  } finally { engine.close() }
})

test('an exact shared email keeps platform identities separate, follows aliases, and can be withdrawn without reviving stale weights', async t => {
  const {people,db,host,attention} = fixture(t)
  const first = await people.upsertPerson({owner, participantRef:a, canonicalName:'Lin', sourceRef:a, vipWeight:3, email:'lin@example.com'})
  const other = await people.upsertPerson({owner, participantRef:c, canonicalName:'Lin', aliases:['Zorro'], sourceRef:c})
  const observer = new PeopleIndex(host)
  const matcher = new IdentityMatcher(db,owner)
  assert.equal(observer.scanQuery(owner,'Zorro')[0]?.personId,other.personId)
  assert.throws(() => people.linkIdentity({owner,personId:first.personId,participantRef:c,verifiedSource:'api_exact'}))
  assert.throws(() => people.linkIdentity({owner:'bob',personId:first.personId,participantRef:c,verifiedSource:'owner_confirmed'}))
  // Same display name alone never merges.
  assert.equal(observer.scanQuery(owner,'Lin').length,2)
  // 07 Q3：同邮箱也不能把一个平台的名片和权重带进另一个平台。
  const refreshed = await people.upsertPerson({owner, participantRef:c, canonicalName:'Lin', aliases:['Zorro'], sourceRef:c, email:' LIN@example.com'})
  assert.notEqual(refreshed.personId,first.personId)
  assert.equal(refreshed.personId,other.personId)
  const dest = other.personId
  const source = c
  assert.equal(people.listIdentitiesForPerson(dest).find(i => i.externalId === other.openId)?.verifiedSource,'api_exact')
  assert.equal(attention.lookupVipWeight(owner,{senderId:source}),1)
  assert.equal(attention.lookupVipWeight(owner,{senderId:a}),3)
  people.setVipWeight(owner,dest,3)
  assert.equal(observer.scanQuery(owner,'Zorro')[0]?.personId,dest)
  assert.equal(observer.scanQuery(owner,'Lin').length,2)
  assert.equal(matcher.resolveHandleOrId(source),dest)
  assert.equal(attention.lookupVipWeight(owner,{senderId:source}),3)
  assert.equal((await people.upsertPerson({owner,participantRef:source,canonicalName:'Refresh',sourceRef:source})).personId,dest)
  assert.equal(people.getPersonV2(owner,dest)?.displayName,'Refresh')
  assert.equal(people.getPersonV2(owner,first.personId)?.displayName,'Lin')
  assert.equal(observer.scanQuery(owner,'Lin').length,2)
  const binding = {owner,participantRef:source,personId:dest}
  assert.equal(people.revokeIdentity({...binding,owner:'bob'}),false)
  assert.equal(people.revokeIdentity(binding),true)
  assert.equal(people.revokeIdentity(binding),false)
  assert.equal(observer.scanQuery(owner,source).length,0)
  assert.equal(matcher.resolveHandleOrId(source),source)
  assert.equal(attention.lookupVipWeight(owner,{senderId:source}),1)
  assert.deepEqual(people.listIdentitiesForPerson(dest),[])
  assert.deepEqual(people.listIdentitiesForPerson(first.personId).map(i => i.network),['slack'])
  await assert.rejects(people.upsertPerson({owner,participantRef:source,canonicalName:'Refresh',sourceRef:source}),/revoked/)
  assert.throws(() => people.linkIdentity({...binding,personId:first.personId,verifiedSource:'owner_confirmed'}))
  people.linkIdentity({...binding,personId:other.personId,verifiedSource:'owner_confirmed'})
  assert.equal(observer.scanQuery(owner,'Lin').length,2)
})

test('same-name matching abstains in both registration orders and bare cross-network ids cannot decide VIP', async t => {
  const {people,db,attention} = fixture(t)
  for (const ids of [['one','two'],['two','one']]) {
    const scope = ids.join('-')
    const matcher = new IdentityMatcher(db,scope)
    for (const id of ids) matcher.registerActor(scope,{personId:`${scope}:${id}`,canonicalName:'李明',aliases:['同名']})
    assert.equal(matcher.resolveHandleOrId('李明'),null)
    assert.equal(matcher.resolveHandleOrId('同名'),null)
    assert.deepEqual(matcher.scanText('李明').map(m => m.ambiguous),[true,true])
  }
  const slack = await people.upsertPerson({owner,network:'slack',openId:'U123456',canonicalName:'A',sourceRef:a,vipWeight:3})
  const other = await people.upsertPerson({owner,participantRef:b,canonicalName:'B',sourceRef:b,vipWeight:2})
  assert.notEqual(slack.personId,other.personId)
  const one = {personId:'telegram-peer',canonicalName:'A',vipWeight:3}
  const two = {personId:'dingtalk-peer',canonicalName:'B',vipWeight:2}
  for (const person of [one,two]) {
    people.identity.registerActor(owner, person)
    assert.throws(() => people.linkIdentity({owner, network:person===one?'telegram':'dingtalk',externalId:'12345',
      personId:person===one?slack.personId:other.personId,verifiedSource:'owner_confirmed'}))
    people.linkIdentity({owner, network:person===one?'telegram':'dingtalk',externalId:'12345',
      personId:person.personId,verifiedSource:'owner_confirmed'})
  }
  assert.equal(attention.lookupVipWeight(owner,{senderId:'12345'}),1)
  assert.equal(people.resolveByIdentity(owner,'telegram','12345')?.personId,one.personId)
  assert.equal(people.resolveByIdentity(owner,'dingtalk','12345')?.personId,two.personId)
  await assert.rejects(people.upsertPerson({owner,participantRef:'ref:slack/T1/message/wrong',canonicalName:'C',sourceRef:a}))
})
