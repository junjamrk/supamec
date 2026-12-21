// A host-mounted, non-market connector can be explicitly observed without a ChatWorker lane.
import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { isolate } from './core.mjs'
import { startFixture } from './fixture-server.mjs'

async function checkAmbientDepth() {
  assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
  const seen = []
  let writes = 0
  const fixture = await startFixture({ respond(body) {
    const request = JSON.parse(body.messages.findLast(m => m.role === 'user').content)
    return { items: request.items.map(({id, evidence}) => {
      seen.push(JSON.parse(evidence).text)
      return {id, answers: { needs_owner:false, commitment:false, worth_knowing:false,
        urgency:'normal', same_matter:'none', answered:false, should_speak:false }}
    }) }
  } })
  const core = await isolate({allow:[fixture.url]})
  const {Store} = await import('../../core/storage/store.ts')
  const {workPack} = await import('../../packs/work/index.ts')
  const {SessionPreferences} = await import('../../core/sessions/state.ts')
  const {ReadingWork} = await import('../../core/reading/work.ts')
  const {sessionId} = await import('../../core/sessions/model.ts')
  const owner = 'reading-test'
  const ref = (kind, name) => 'ref:slack/lab/' + kind + '/' + name
  const room = name => ref('conversation', name)
  const member = ref('participant', owner)
  const author = ref('participant', 'sample')
  const source = 'slack'
  const version = 'demo-one'
  const history = room('history')
  const grant = {connector:source,member,version}
  let archived = false
  let current = version
  const session = stream => sessionId({scenario:'work',kind:'group',key:[owner,source,member,stream]})
  const pin = (stream, level) => core.api('models/reading/depth','PATCH',{session:session(stream),level})
  function event(name, at) {
    return {
      id:ref('message',name), stream:room(name), author, authorKind:'human', isSelf:false, kind:'message.created',
      conversationKind:'group', occurredAt:new Date(at).toISOString(),
      content:{blocks:[{type:'text',spans:[{type:'text',text:'marker-'+name}]}]},
    }
  }
  const old = event('history', Date.now()-5*86_400_000)
  const client = {
    deliveryMode:'poll', pollIntervalMs:60_000,
    async me() { return {owner:member,grantVersion:current} },
    async resolve(v) { return v },
    async status() { return {link:'online'} },
    async streams() { return {items:archived ? [history] : [],gaps:[]} },
    async backfill(stream) { return {items:stream===history ? [old] : [],gaps:[]} },
    async probe(stream) { return stream===room('no-access') ? {live:'none',history:'none',actions:{}}
      : {live:'poll',history:'range',actions:{}} },
    async conversation(stream) { return {ref:stream,kind:'group',title:'Isolated group',members:[member,author]} },
    async confirmMessages(user, rows) {
      return new Set(user===member ? rows.filter(row=>row.stream!==room('revoked')).map(row=>row.id) : [])
    },
    async *watch() {},
    async write() { writes++; throw Error('Unexpected send') },
  }
  const start = () => core.start({
    profile:'full', packs:[workPack], connectors:{[source]:client},
    config:{packs:{enabled:[workPack.id]},proactivity:{briefingEnabled:false,initialSyncMode:'backfill'}},
  })
  const evaluate = (ambient, stream) => ambient.evaluateRoom(owner, stream, {force:true})
  const usage = () => core.rows("SELECT session,lane,stage FROM model_usage WHERE source=? ORDER BY seq",source)
  try {
    let daemon = await start()
    const {id} = await core.api('models/connections','POST',{name:'Fixture',baseUrl:fixture.url,wireApi:'chat',models:['fixture-a']})
    await core.api('models/connections/uses','PUT',{purpose:'reading',selected:{id,kind:'provider',model:'fixture-a'}})
    let ambient = daemon.ambientEngagement()
    const store = new Store(daemon.dbPath)
    const preferences = new SessionPreferences(store.rawDb)
    try {
      for (const mode of ['visible','pin','other','muted','revoked','stream','policy','no-access','edited','queued','grant']) {
        const now = Date.now(), at = new Date(now).toISOString(), stream = room(mode)
        const row = event(mode, now)
        store.directory(stream,await client.conversation(stream),at)
        assert(store.ingest(source,row,stream,true,at,member))
        const {items} = await core.api('models/reading/depth')
        assert(items.some(i=>i.session===session(stream)))
        ambient.setGroupPolicy(owner,stream,{groupPolicy:'every_message',nowMs:now})
        const observed = ambient.observeMessage({owner,stream,eventId:row.id,senderId:author,
          authorKind:'human',text:'marker-'+mode,mentions:[],nowMs:now,grant})
        assert(observed.accepted)
        if (mode==='pin' || mode==='other') assert.equal((await pin(stream,'rules')).pinned,true)
        if (mode==='muted') preferences.apply({owner,id:session(stream),kind:'group'},{muted:true},now)
        if (mode==='stream') store.funnel.addMute(owner,'stream',stream,'Silent',now)
        if (mode==='policy') ambient.setGroupPolicy(owner,stream,{groupPolicy:'mentions_only',nowMs:now})
        if (mode==='edited') {
          const edit = {...event('new-text',now+1),stream,kind:'message.edited',target:row.id}
          assert(store.ingest(source,edit,stream,true,edit.occurredAt,member))
        }
        if (mode==='queued') {
          const lane = {key:'prior',scope:{owner,connector:source,sessionOwner:member,stream,session:session(stream)}}
          new ReadingWork(store.rawDb).put(lane,version,row.id,'',at,now,false,false)
        }
        if (mode==='grant') current = 'replaced'
        const decision = await evaluate(ambient,stream)
        current = version
        assert.equal(decision.engaged,false)
        assert.equal(decision.reason, mode==='visible' ? 'conversation' : mode==='pin'||mode==='other' ? 'waiting_for_depth'
          : mode==='muted'||mode==='stream' ? 'muted' : mode==='policy' ? 'waiting_for_policy' : 'waiting_for_reader')
        assert.deepEqual(seen,['marker-visible'])
      }
    } finally {
      store.close()
    }
    assert.deepEqual(usage().map(r=>({...r})),[{session:session(room('visible')),lane:'live',stage:'judge'}])
    console.log('PASS only an authorized live room reaches the reader. Session mute, stream mute, depth, observation policy, message visibility and grant changes hold.')
    ambient.setGroupPolicy(owner,history,{groupPolicy:'every_message'})
    await core.stop()
    archived = true
    daemon = await start()
    ambient = daemon.ambientEngagement()
    for (let i=0; i<180; i++) {
      if (core.rows('SELECT id FROM events WHERE id=?', old.id).length &&
        !core.rows('SELECT event FROM pending_inbound_projections WHERE event=?', old.id).length) break
      await pause(50)
    }
    assert.equal(core.rows('SELECT id FROM events WHERE id=?',old.id).length,1)
    assert.equal(core.rows('SELECT event FROM pending_inbound_projections WHERE event=?',old.id).length,0)
    assert.equal(ambient.getObservation(owner,history,old.id),null)
    assert.equal((await evaluate(ambient,history)).reason,'empty_batch')
    assert.deepEqual(seen,['marker-visible'])
    console.log('PASS a real SourceRunner initial backfill is archived without creating a live ambient observation or charge.')
    assert.equal((await evaluate(ambient,room('pin'))).reason,'empty_batch')
    assert.equal((await pin(room('pin'),null)).pinned,false)
    assert.equal((await evaluate(ambient,room('other'))).reason,'empty_batch')
    assert.equal((await evaluate(ambient,room('pin'))).reason,'conversation')
    assert.equal((await evaluate(ambient,room('pin'))).reason,'empty_batch')
    assert.deepEqual(seen,['marker-visible','marker-pin'])
    assert.equal(usage().length,2)
    assert.equal(writes,0)
    console.log('PASS restart preserves held rooms. Unpin wakes only its own room, once. No write was attempted.')
    assert.equal((await evaluate(ambient,room('policy'))).reason,'empty_batch')
    ambient.setGroupPolicy(owner,room('policy'),{groupPolicy:'every_message'})
    assert.equal((await evaluate(ambient,room('policy'))).reason,'conversation')
    assert.equal((await evaluate(ambient,room('policy'))).reason,'empty_batch')
    assert.deepEqual(seen,['marker-visible','marker-pin','marker-policy'])
    assert.equal(usage().length,3)
    assert.equal(writes,0)
    console.log('PASS renewed listening permission releases just its session. Edited text and archived queue items never enter the host fallback.')
  } finally {
    await core.stop()
    await fixture.close()
  }
}

if (import.meta.main) await checkAmbientDepth()
