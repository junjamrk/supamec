import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { formatRef } from '../domain.ts'
import { MemoryRouter } from '../knowledge/memory/router.ts'
import { PeopleIndex } from '../knowledge/people-index.ts'
import { PerceptionEngine } from '../perception/engine.ts'
import { IdentityMatcher } from '../perception/indexing/identity-matcher.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { migrate } from '../storage/migrate.ts'
import { MIGRATIONS } from '../storage/migrations/index.ts'
import { Store } from '../storage/store.ts'

const owner = 'alice'
const participant = (platform: string, tenant: string, nativeId: string) =>
  formatRef({ platform, tenant, kind: 'participant', nativeId })
const a = participant('slack', 'T1', 'U123456')
const b = participant('slack', 'T2', 'U123456')
const c = participant('telegram', 'bot1', '12345')

function fixture(t: TestContext) {
  const baseDir = mkdtempSync(join(tmpdir(), 'person-links-'))
  const store = new Store(':memory:')
  const router = new MemoryRouter({store, dualBrainOptions: {baseDir}})
  const db = store.rawDb
  t.after(() => {
    router.dualBrain.close()
    store.close()
    rmSync(baseDir, {recursive: true, force: true})
  })
  return {router, people: router.people, db, store, attention: new AttentionEngine(db)}
}

test('052 preserves legacy links without assuming tenant, separates owners, and migrates the roster idempotently', () => {
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db, MIGRATIONS.filter(m => Number(m.id.slice(0,3)) < 52))
    db.exec(`
      INSERT INTO kb_people_v2 VALUES ('a','alice','Lin',NULL,3.0,'people/ou_lin','2026');
      INSERT INTO kb_people_v2 VALUES ('b','bob','Lin',NULL,1.0,'people/ou_lin','2026');
      INSERT INTO kb_person_identities VALUES ('im','ou_lin','a','api_exact');
      INSERT INTO actors(person_id,owner,canonical_name,updated_at) VALUES ('shared','alice','A',1);
    `)
    migrate(db, MIGRATIONS)
    migrate(db, MIGRATIONS)
    const row = db.prepare('SELECT * FROM kb_person_identities').get()!
    assert.equal(row.owner, owner)
    assert.equal(row.account_id, '')
    assert.equal(row.person_id, 'a')
    const attention = new AttentionEngine(db)
    assert.equal(attention.lookupVipWeight(owner,{senderId:'ou_lin'}),3)
    assert.equal(attention.lookupVipWeight(owner,{senderId:participant('im','other','ou_lin')}),1)
    const bob = new IdentityMatcher(db,'bob')
    bob.registerActor('bob',{personId:'shared', canonicalName:'B'})
    assert.equal(new IdentityMatcher(db,owner).getActor('shared')?.canonicalName,'A')
    assert.equal(bob.getActor('shared')?.canonicalName,'B')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
  } finally { db.close() }
})

test('same native id is isolated by tenant, account, and owner through memory, attention and buffered chat', async t => {
  const { router, people, attention, db } = fixture(t)
  await router.init(owner)
  const input = {owner, participantRef:a, accountId:'session1', canonicalName:'Lin', sourceRef:'roster', vipWeight:3}
  const one = await people.upsertPerson(input)
  const two = await people.upsertPerson({...input, participantRef:b, vipWeight:2})
  const three = await people.upsertPerson({...input, accountId:'session2', vipWeight:1.4})
  const four = await people.upsertPerson({...input, owner:'bob', vipWeight:1.2})
  assert.equal(new Set([one,two,three,four].map(p => p.pageSlug)).size,4)
  assert.equal(people.getVipWeight(owner,a,'session1'),3)
  assert.equal(people.getVipWeight(owner,a,'session2'),1.4)
  assert.equal(people.getVipWeight('bob',a,'session1'),1.2)
  assert.equal(people.getVipWeight(owner,b,'session1'),2)
  assert.equal(people.getVipWeight(owner,a),1)
  assert.equal(people.getVipWeight(owner,'U123456'),1)
  assert.equal(attention.lookupVipWeight(owner,{senderId:a,accountId:'session1'}),3)
  assert.equal(attention.lookupVipWeight(owner,{senderId:a,accountId:'session3'}),1)
  assert.equal(people.scanQuery(owner,'Lin').length,3)
  assert.equal(people.scanQuery(owner,'Lin','session2').length,1)
  assert.equal(people.scanQuery(owner, a.toLowerCase(), 'session1').length,0)
  const query = {owner,caller:'owner' as const,query:a,mode:'fast' as const}
  assert.equal((await router.retrieve({...query,accountId:'session1'})).matchedPeople[0]?.personId, one.personId)
  assert.equal((await router.retrieve({...query,accountId:'session2'})).matchedPeople[0]?.personId, three.personId)
  assert.equal((await router.retrieve({...query,accountId:'session3'})).matchedPeople.length,0)
  assert.equal((await router.retrieve({...query,accountId:'session1',caller:'external'})).matchedPeople.length,0)

  const engine = new PerceptionEngine({db, defaultOwner:owner})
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

test('confirmed cross-channel identity links follow aliases and can be withdrawn without reviving stale weights', async t => {
  const {people,db,router,store,attention} = fixture(t)
  const first = await people.upsertPerson({owner, participantRef:a, canonicalName:'Lin', sourceRef:a, vipWeight:3})
  const other = await people.upsertPerson({owner, participantRef:c, canonicalName:'Lin', aliases:['Zorro'], sourceRef:c})
  const observer = new PeopleIndex({store,dualBrain:router.dualBrain})
  const matcher = new IdentityMatcher(db,owner)
  assert.equal(observer.scanQuery(owner,'Zorro')[0]?.personId,other.personId)
  assert.throws(() => people.linkIdentity({owner,personId:first.personId,participantRef:c,verifiedSource:'api_exact'}))
  assert.throws(() => people.linkIdentity({owner:'bob',personId:first.personId,participantRef:c,verifiedSource:'owner_confirmed'}))
  const suggestion = people.detectAmbiguousPersonMerges(owner)[0]!
  assert.equal(people.resolveMergeSuggestion(suggestion.id,'merged','bob'),null)
  assert.ok(people.resolveMergeSuggestion(suggestion.id,'merged',owner))
  const dest = suggestion.personA
  const source = dest === first.personId ? c : a
  people.setVipWeight(owner,dest,3)
  assert.equal(observer.scanQuery(owner,'Zorro')[0]?.personId,dest)
  assert.equal(observer.scanQuery(owner,'Lin').length,1)
  assert.equal(matcher.resolveHandleOrId(source),dest)
  assert.equal(attention.lookupVipWeight(owner,{senderId:source}),3)
  assert.equal((await people.upsertPerson({owner,participantRef:source,canonicalName:'Refresh',sourceRef:source})).personId,dest)
  assert.equal(people.getPersonV2(owner,dest)?.displayName,'Lin')
  const binding = {owner,participantRef:source,personId:dest}
  assert.equal(people.revokeIdentity({...binding,owner:'bob'}),false)
  assert.equal(people.revokeIdentity(binding),true)
  assert.equal(people.revokeIdentity(binding),false)
  assert.equal(observer.scanQuery(owner,source).length,0)
  assert.equal(matcher.resolveHandleOrId(source),source)
  assert.equal(attention.lookupVipWeight(owner,{senderId:source}),1)
  assert.equal(people.listIdentitiesForPerson(dest).length,1)
  await assert.rejects(people.upsertPerson({owner,participantRef:source,canonicalName:'Refresh',sourceRef:source}),/confirmation/)
  people.linkIdentity({...binding,personId:suggestion.personB,verifiedSource:'owner_confirmed'})
  assert.equal(observer.scanQuery(owner,'Lin').length,2)
})

test('same-name matching abstains in both registration orders and bare cross-network ids cannot decide VIP', async t => {
  const {people,db,attention} = fixture(t)
  for (const ids of [['one','two'],['two','one']]) {
    const scope = ids.join('-')
    const matcher = new IdentityMatcher(db,scope)
    for (const personId of ids) matcher.registerActor(scope,{personId,canonicalName:'李明',aliases:['同名']})
    assert.equal(matcher.resolveHandleOrId('李明'),null)
    assert.equal(matcher.resolveHandleOrId('同名'),null)
    assert.deepEqual(matcher.scanText('李明').map(m => m.ambiguous),[true,true])
  }
  const one = await people.upsertPerson({owner,network:'slack',openId:'U123456',canonicalName:'A',sourceRef:a,vipWeight:3})
  const two = await people.upsertPerson({owner,participantRef:b,canonicalName:'B',sourceRef:b,vipWeight:2})
  for (const person of [one,two]) {
    people.linkIdentity({owner, network:person===one?'telegram':'dingtalk',externalId:'12345',
      personId:person.personId,verifiedSource:'owner_confirmed'})
  }
  assert.equal(attention.lookupVipWeight(owner,{senderId:'12345'}),1)
  assert.equal(people.resolveByIdentity(owner,'telegram','12345')?.personId,one.personId)
  assert.equal(people.resolveByIdentity(owner,'dingtalk','12345')?.personId,two.personId)
  await assert.rejects(people.upsertPerson({owner,participantRef:'ref:slack/T1/message/wrong',canonicalName:'C',sourceRef:a}))
})
