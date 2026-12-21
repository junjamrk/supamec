import assert from 'node:assert/strict'
import {setTimeout as delay} from 'node:timers/promises'
import {withDemo, until} from '../session-model/demo-driver.mjs'
import {demoReading, install, addReader} from './check-wait.mjs'
import {inject} from './inject.mjs'
import {signature, direct, day} from './traffic.mjs'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
for(const stage of ['queued','judge','digest']) {
  const args = [...demoReading, '--replay-edits']
  if(stage!=='queued')args.push('--hold-reading='+stage)
  await withDemo(args,async ctx=>{
    const {rows,command,api}=ctx
    await install(ctx)
    const edit=(text,advance=300000)=>command('traffic ' + Buffer.from(JSON.stringify({rows:[],edit:text,advance})).toString('base64url'))
    const state=()=>rows(`SELECT rules,revision,occurred,judge_wait,judged_at,deep_at,digest_wait,digest_at,projected_at,
      judge_call,deep_call,digest_call,draft IS NOT NULL AS draft FROM reading_items WHERE source='slack' ORDER BY occurred`)
    const calls=()=>rows("SELECT id,stage,outcome FROM model_usage WHERE origin='reading' ORDER BY seq")
    const note=()=>console.log('Revision state',stage,JSON.stringify(state()),JSON.stringify(calls()))
    const wait=(query,label)=>until(query,label,11000).catch(error=>{note();throw error})
    if(stage!=='queued')await addReader(ctx)
    await inject(command,[{room:'dm',text:stage==='digest'?day[0].rows[0].text:signature}])
    try{
      if(stage==='queued')await wait(()=>state()[0]?.judge_wait==='no_reading_source','original held')
      else await wait(()=>calls().some(c=>c.stage===stage && c.outcome==='pending'),'held '+stage)
      await edit(day[0].rows[1].text)
      await wait(()=>state().length===2,'first edit on socket')
      await edit(direct)
      await wait(()=>state().length===3,'second edit on socket')
      assert(state().slice(0,2).every(r=>r.rules==='withdrawn'))
      assert(!state()[2].rules && state()[2].revision)
      assert(Date.parse(state()[2].occurred)-Date.parse(state()[0].occurred)>=600000)
      if(stage==='queued') {
        assert.equal(calls().length,0)
        await addReader(ctx)
      }
    }finally{if(stage!=='queued')await command('release-reading')}
    await wait(()=>state()[2].judged_at && state()[2].projected_at && state()[2].digest_at && state()[2].deep_at,'latest revision processed')
    const current=state()[2]
    assert.equal(current.judge_wait,null)
    assert.equal(current.digest_wait,null)
    const billed=calls()
    for(const name of ['judge','digest','deep']){
      assert.equal(billed.filter(c=>c.id===current[name+'_call'] && c.stage===name && c.outcome==='ok').length,1)
    }
    assert.equal(billed.filter(c=>c.stage==='judge').length,stage==='queued'?1:2)
    assert(state().slice(0,2).every(r=>!r.draft))
    const tasks=async()=> (await api('ledger')).pending_me.filter(t=>t.systemOfRecord==='chat').map(t=>t.conclusion)
    const expected=['确认发布说明链接']
    assert.deepEqual(await tasks(),expected)
    assert.equal(rows("SELECT COUNT(*) n FROM reading_findings WHERE kind='task' AND summary LIKE '%签%'")[0].n,0)
    await command('restart')
    await delay(900)
    assert.deepEqual(await tasks(),expected)
    assert.deepEqual(calls(),billed)
    assert.equal(rows("SELECT count(*) n FROM outbound_intents WHERE state<>'draft'")[0].n,0)
    console.log('PASS',stage,'two five-minute edits, original and intermediate retired, one current task, stable on restart, no sends',billed.map(c=>c.stage))
  })
}

// A published task must leave the active ledger after its wording is replaced.
await withDemo([...demoReading,'--replay-edits'],async ctx=>{
  const {rows,command,api}=ctx
  await install(ctx)
  await addReader(ctx)
  const tasks=async()=> (await api('ledger')).pending_me.filter(t=>t.systemOfRecord==='chat').map(t=>t.conclusion)
  const settled=()=>rows("SELECT event FROM reading_items WHERE rules IS NULL AND digest_at IS NOT NULL AND deep_at IS NOT NULL")
  const meter=()=>rows("SELECT id,stage,outcome FROM model_usage WHERE origin='reading' ORDER BY seq")
  await inject(command,[{room:'dm',text:signature}])
  await until(()=>settled().length===1,'original published')
  const original=settled()[0].event
  assert.deepEqual(await tasks(),['签署远航发布单'])
  const before=meter()
  await command('traffic '+Buffer.from(JSON.stringify({rows:[],advance:300000,edit:direct})).toString('base64url'))
  await until(()=>settled().length===1 && settled()[0].event!==original,'later revision published')
  assert.deepEqual(await tasks(),['确认发布说明链接'])
  const after=meter()
  assert.deepEqual(after.slice(0,before.length),before)
  assert.deepEqual(after.slice(before.length).map(row=>row.stage).sort(),['deep','digest','judge'])
  assert.equal(rows("SELECT count(*) n FROM reading_items WHERE rules='withdrawn' AND draft IS NULL")[0].n,1)
  await command('restart')
  await delay(1100)
  assert.deepEqual(await tasks(),['确认发布说明链接'])
  assert.deepEqual(meter(),after)
  assert.equal(rows("SELECT count(*) n FROM outbound_intents WHERE state<>'draft'")[0].n,0)
  console.log('PASS published original replaced on the live ledger, retained charges, no repeats or sends')
})
