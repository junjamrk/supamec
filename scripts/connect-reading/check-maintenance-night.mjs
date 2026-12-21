import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isolate } from './core.mjs'
import { startFixture } from './fixture-server.mjs'
import { installPrograms } from './fixture-program.mjs'

async function checkMaintenanceNight() {
  assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
  const owner = 'reading-test'
  const inputs = []
  const requests = []
  let valid = true
  let duringRequest
  const fixture = await startFixture({
    respond(body) {
      inputs.push(body.messages.at(-1).content)
      requests.push(JSON.stringify(body))
      const arrived = duringRequest
      duringRequest = undefined
      arrived?.()
      if (JSON.stringify(body).includes('kebab-case task pattern')) return {text:'local-page-review'}
      return valid ? {deltas:[]} : {wrong:true}
    },
  })
  const core = await isolate({allow:[fixture.url]})
  const { Store } = await import('../../core/storage/store.ts')
  const { ReadingDepth } = await import('../../core/reading/depth.ts')
  const { ReadingWork } = await import('../../core/reading/work.ts')
  const { SessionPreferences } = await import('../../core/sessions/state.ts')
  const member = 'ref:slack/lab/participant/self'
  const sensitive = 'ref:slack/lab/conversation/hidden'
  const ordinaryRoom = 'ref:slack/lab/conversation/ordinary'
  installPrograms(core.bin, {programs:['codex'], adapter:false})
  // Model and index reads use the daemon. This source-control fixture copies only temporary
  // brain trees and rejects any request to commit. No Git command is executed.
  writeFileSync(join(core.bin,'git'), `#!/bin/sh
set -eu
[ "$1" = "-C" ] || exit 1
case "$2" in "${core.root}"/*) ;; *) exit 1 ;; esac
case "$3" in
  config) [ "$4" = "--get-regexp" ] || exit 1; echo 'user.name fixture'; echo 'user.email demo@example.invalid' ;;
  rev-parse) if [ "$4" = "--abbrev-ref" ]; then echo main; else echo fixture-base; fi ;;
  worktree)
    if [ "$4" = add ]; then
      case "$7" in "${core.root}"/*/dream-worktrees/dream_*) ;; *) exit 1 ;; esac
      /bin/cp -R "$2" "$7"
    fi ;;
  add|status|branch) ;;
  *) exit 1 ;;
esac
`, {mode:0o700})
  const path = 'models/connections'
  const select = selected => core.api(path+'/uses','PUT',{purpose:'reading',selected,subscriptionAcknowledged:true})
  const limits = patch => core.api('models/reading/limits','PATCH',patch)
  const receipt = (brain='work') => core.rows('SELECT reason,fingerprint FROM reading_maintenance WHERE owner=? AND job=?',
    owner,'nightly:'+brain)[0]
  const attempts = () => core.rows("SELECT stage,origin,model,routineRun,outcome FROM model_usage WHERE source='nightly' ORDER BY seq")
  let now = Date.UTC(2026, 0, 2)
  let callsToChief = 0
  const ordinary = {model:'fixture-permitted', firstParty:true, async turn() {
    callsToChief++
    throw Error('Unexpected attempt to use a non-reading model')
  }}
  let daemon
  const start = async () => {
    daemon = await core.start({config:{knowledge:{dreamIntervalMs:0,streamSensitivity:{[sensitive]:'l4',[ordinaryRoom]:'normal'}}}})
  }
  function receive(stream, id, text, author='ref:slack/lab/participant/other') {
    const store = new Store(daemon.dbPath)
    try {
      const row = {
        id:'ref:slack/lab/message/'+id,stream,author,authorKind:'human',isSelf:false,
        kind:'message.created',occurredAt:new Date(now).toISOString(),
        content:{blocks:[{type:'text',spans:[{type:'text',text}]}]},
      }
      store.ingest('maintenance',row,stream,true,row.occurredAt,member)
      assert.equal(core.rows('SELECT plain_text FROM events WHERE id=?',row.id)[0].plain_text,text)
      return row
    } finally {
      store.close()
    }
  }
  function queueBoundaries() {
    const store = new Store(daemon.dbPath)
    const work = new ReadingWork(store.rawDb)
    const preferences = new SessionPreferences(store.rawDb)
    const depth = new ReadingDepth(store.rawDb)
    try {
      for (const type of ['muted','stream','permission','rules','history','ordinary']) {
        const stream = 'ref:slack/lab/conversation/' + type + '-queued'
        const session = 'session-' + type
        const row = receive(stream, type, 'Queue-only marker ' + type)
        const lane = {key:'scope-' + type,scope:{owner,connector:'maintenance',sessionOwner:member,stream,session}}
        const key = {scope:lane.key,version:'v1'}
        work.put(lane, key.version, row.id, '', row.occurredAt, now, type!=='history', false)
        if (type==='muted') preferences.apply({owner,id:session,kind:'group'},{muted:true},now)
        if (type==='stream') store.funnel.addMute(owner,'stream',stream,'Silent',now)
        if (type==='muted' || type==='stream') work.exclude(key,row.id,'muted')
        if (type==='rules') depth.pin(owner,session,'rules',900_000,now)
        if (type==='permission' || type==='rules') {
          work.wait({...key,ids:[row.id],stage:'judge',lane:'live',priority:0,due:now},type==='rules'?'depth':'permission')
        }
        store.claims.recordLearningSignal({
          owner, signalId:'trajectory-'+type, kind:'harness_trajectory', brain:'work',
          scopeKey:type==='rules' ? session : type==='history' ? row.id : stream,
          payload:{goal:'Queue-only marker ' + type,steps:['Inspect the page', 'Compare the evidence']},
          createdAt:new Date(now).toISOString(),
        })
      }
      const sender = 'ref:slack/lab/participant/silent'
      store.funnel.addMute(owner,'sender',sender,'Silent',now)
      receive(ordinaryRoom,'sender','Queue-only marker sender',sender)
      const alias = 'ref:slack/lab/conversation/alternate'
      store.directory(alias,{ref:sensitive,title:'Alternate room',kind:'group'},new Date(now).toISOString())
      receive(alias,'alias','Queue-only marker alternate room')
    } finally {
      store.close()
    }
  }
  const write = (compiledTruth, brain='work') => daemon.dualBrain().writePage({
    brain, slug:'pages/review', title:'Review', compiledTruth, nowMs:now,
  })
  const nightly = (brain='work', extra={}) => {
    now += 24 * 3_600_000
    return daemon.dreamEngine().runDream({
      triggerKind:'nightly', owner, brain, modelPort:ordinary, nowMs:now, minIntervalMs:8*3_600_000,
      routineRun:'fixture-run', ...extra,
    })
  }
  try {
    await start()
    await write('Version one for review.')
    await nightly()
    assert.equal(receipt().reason,'no_reading_source')
    assert.equal(callsToChief,0)
    assert.equal(inputs.length,0)
    const {id} = await core.api(path,'POST',{name:'Fixture',baseUrl:fixture.url,wireApi:'chat',models:['fixture-a','fixture-b']})
    const reader = {id,kind:'provider',model:'fixture-a'}
    await limits({paused:true})
    await select(reader)
    await nightly()
    assert.equal(receipt().reason,'paused')
    await limits({paused:false,subscriptionPercent:0})
    await select({id:'codex',kind:'program',model:'fixture-a'})
    await nightly()
    assert.equal(receipt().reason,'limit')
    await write('Local private material.', 'private')
    await nightly('private')
    assert.equal(receipt('private').reason,'privacy')
    assert.equal(attempts().length,0)
    assert.equal(inputs.length,0)
    console.log('PASS no source, pause, subscription ceiling and private data stop review before any attempt')
    await select(reader)
    await nightly()
    assert.equal(receipt().reason,null)
    assert.equal(inputs.length,1)
    assert.match(inputs[0], /Version one for review/)
    assert.doesNotMatch(inputs[0], /Local private material/)
    assert.deepEqual({...attempts()[0]}, {stage:'digest',origin:'reading',model:'fixture-a',routineRun:'fixture-run',outcome:'ok'})
    await nightly()
    assert.equal(inputs.length,1)
    await core.stop()
    await start()
    await nightly()
    assert.equal(inputs.length,1)
    assert.equal(attempts().length,1)
    console.log('PASS changed page read once by the selected source. The next night and a restart leave usage unchanged.')
    await write('Version two for review.')
    await nightly('work',{stillAllowed:()=>false})
    assert.equal(receipt().reason,'permission')
    assert.equal(inputs.length,1)
    valid = false
    await nightly()
    assert.equal(receipt().reason,'invalid_response')
    assert.equal(inputs.length,2)
    await nightly()
    assert.equal(inputs.length,2)
    valid = true
    await select({...reader,model:'fixture-b'})
    await nightly()
    assert.equal(receipt().reason,null)
    assert.equal(inputs.length,3)
    assert.match(inputs.at(-1),/Version two for review/)
    await nightly()
    assert.equal(inputs.length,3)
    assert.equal(callsToChief,0)
    console.log('PASS changed permissions and malformed answers never consume the new input. Replacement reader resumes once.')
    receive(sensitive,1,'Protected conversation marker.')
    await nightly()
    assert.equal(inputs.length,3)
    receive(ordinaryRoom,2,'Ordinary conversation marker.')
    await nightly()
    assert.equal(inputs.length,4)
    assert.match(inputs.at(-1),/Ordinary conversation marker/)
    assert.doesNotMatch(inputs.at(-1),/Protected conversation marker/)
    await nightly()
    assert.equal(inputs.length,4)
    console.log('PASS a sensitive session does not wake work-brain review. A normal change wakes it once without disclosing the protected event.')
    queueBoundaries()
    await nightly()
    assert.equal(inputs.length,4)
    const queued = () => core.rows('SELECT event,lane,rules,judge_wait,judged_at FROM reading_items ORDER BY event')
    const before = queued()
    assert.equal(before.length,6)
    assert.equal(before.filter(row=>row.rules==='muted').length,2)
    assert.equal(before.filter(row=>row.judge_wait==='permission').length,1)
    assert.equal(before.filter(row=>row.judge_wait==='depth').length,1)
    assert.equal(before.filter(row=>row.lane==='history').length,1)
    await write('A distinct local page update.')
    duringRequest = () => receive(ordinaryRoom,'late','Local event arriving during review.')
    await nightly()
    assert.equal(inputs.length,5)
    assert.match(inputs.at(-1), /A distinct local page update/)
    assert.doesNotMatch(inputs.at(-1), /Local event arriving/)
    await nightly()
    assert.equal(inputs.length,6)
    assert.match(inputs.at(-1), /Local event arriving/)
    await nightly()
    assert.equal(inputs.length,6)
    assert.equal(attempts().length,6)
    assert.equal(callsToChief,0)
    assert.equal(requests.some(body=>body.includes('Queue-only marker')),false)
    assert.deepEqual(queued(),before)
    assert.equal(core.rows("SELECT count(*) n FROM learning_signals WHERE signal_id LIKE 'trajectory-%' AND processed_by_dream_id IS NULL")[0].n,6)
    console.log('PASS muted sessions, streams, senders, room aliases, withheld access, pins, history, queued data and derived trajectories cannot wake or enter nightly review.')
    console.log('PASS a local change arriving during review is picked up once on the next night.')
    const store = new Store(daemon.dbPath)
    try {
      for (let i=0; i<3; i++) store.claims.recordLearningSignal({
        owner, signalId:'local-'+i, kind:'harness_trajectory', brain:'work',
        payload:{goal:'Local workflow ' + i},createdAt:new Date(now).toISOString(),
      })
    } finally {
      store.close()
    }
    await nightly()
    const patterns = requests.filter(body=>body.includes('kebab-case task pattern'))
    assert.equal(patterns.length,3)
    assert.equal(patterns.every(body=>body.includes('Local workflow')),true)
    assert.equal(requests.some(body=>body.includes('Queue-only marker')),false)
    assert.equal(attempts().length,10)
    assert.equal(attempts().slice(-4).every(row=>row.model==='fixture-b' && row.outcome==='ok'),true)
    await nightly()
    assert.equal(attempts().length,10)
    assert.equal(callsToChief,0)
    console.log('PASS all three permitted trajectories still reach skill review. The six queued trajectories remain excluded, with no repeat on the next night.')
  } finally {
    await core.stop()
    await fixture.close()
  }
}

if (import.meta.main) await checkMaintenanceNight()
