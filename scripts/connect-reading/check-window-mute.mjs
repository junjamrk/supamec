// Change the owner's actual session preference, with no intervening room traffic.
import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { withDemo, until } from '../session-model/demo-driver.mjs'
import { demoReading, install, addReader } from './check-wait.mjs'
import { inject } from './inject.mjs'
import { moved, link, direct } from './traffic.mjs'
assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
for (const stage of ['queued','judge','digest','deep']) {
  await withDemo(stage === 'queued' ? demoReading : [...demoReading,'--hold-reading='+stage], async ctx => {
    const {api, rows, command} = ctx
    await install(ctx)
    await addReader(ctx)
    const state = () => rows('SELECT rules,judged_at,digest_at,deep_at,judge_wait,digest_wait,deep_wait,pending_call,draft,session FROM reading_items ORDER BY received')[0]
    const receipt = () => rows("SELECT id,stage,outcome FROM model_usage WHERE origin='reading' ORDER BY seq")
    const switchMute = muted => api('sessions/' + encodeURIComponent(state().session), 'PATCH', {muted})
    const room = stage === 'deep' ? 'dm' : 'group'
    await inject(command,[{room, text: room === 'dm' ? direct : moved}])
    await until(() => stage === 'queued' ? !!state()?.judged_at :
      receipt().some(r=>r.stage===stage && r.outcome==='pending'), stage)
    const dispatched = receipt()
    const charged = dispatched.length
    assert(!state().digest_at)
    await switchMute(true)
    if (stage !== 'queued') await command('release-reading')
    await until(() => {
      const item = state()
      assert.equal(item.judge_wait,null)
      assert.equal(item.digest_wait,null)
      assert.equal(item.deep_wait,null)
      return item.rules === 'muted'
    }, 'muted while ' + stage)
    const status = () => {
      const {rules,judge_wait,digest_wait,deep_wait,digest_at,pending_call} = state()
      return {rules,judge_wait,digest_wait,deep_wait,digest_at, pending:Boolean(pending_call),charged:receipt().length}
    }
    console.log('While muted',stage,JSON.stringify(status()))
    assert.equal(receipt().length,charged)
    await switchMute(false)
    await pause(2000)
    console.log('After unmute',stage,JSON.stringify(status()))
    assert.equal(state().rules,'muted')
    assert.equal(state().digest_wait,null)
    assert.equal(state().judge_wait,null)
    assert.equal(state().digest_at,null)
    assert.equal(state().deep_wait,null)
    assert.equal(state().deep_at,null)
    assert.equal(state().draft,null)
    assert.equal(Boolean(state().judged_at), stage !== 'judge')
    assert.deepEqual(receipt().map(r=>r.id), dispatched.map(r=>r.id))
    assert(receipt().every(r=>r.outcome==='ok'))
    assert.equal(state().pending_call,null)
    assert.equal(receipt().length,charged)
    assert.equal(rows("SELECT 1 FROM reading_findings WHERE kind='change'").length,0)
    assert.equal(rows('SELECT 1 FROM outbound_intents').length,0)
    console.log('PASS',stage,'session mute stopped this window without a false permission hold or new call')
    await inject(command,[{room, text:link}])
    await until(() => rows('SELECT 1 FROM reading_items WHERE rules IS NULL AND digest_at IS NOT NULL').length === 1,'fresh digest')
    assert.equal(rows("SELECT 1 FROM reading_items WHERE rules='muted'").length,1)
    assert.equal(rows("SELECT 1 FROM reading_findings WHERE kind='change' AND quote=?",link).length,1)
    const [old, fresh] = rows('SELECT rules,direct,judge_call,deep_call,digest_call FROM reading_items ORDER BY received')
    assert.equal(old.rules,'muted')
    assert.equal(old.deep_call,null)
    assert.equal(old.digest_call,null)
    assert.equal(old.judge_call,stage === 'judge' ? null : dispatched[0].id)
    assert.equal(fresh.rules,null)
    assert.equal(fresh.direct, Number(room === 'dm'))
    const stages = room === 'dm' ? ['judge','deep','digest'] : ['judge','digest']
    assert.deepEqual(receipt().slice(charged).map(r=>[r.stage,r.id]), stages.map(stage=>[stage,fresh[stage+'_call']]))
    assert.deepEqual(receipt().slice(0, charged).map(r=>r.id),dispatched.map(r=>r.id))
    assert.equal(rows('SELECT 1 FROM outbound_intents').length,0)
    const paid = receipt()
    await command('restart')
    await pause(1900)
    assert.deepEqual(receipt(),paid)
    assert.equal(rows('SELECT 1 FROM outbound_intents').length,0)
    console.log('PASS',stage,'new message read once before restarting, no additional call after restart')
  })
}
