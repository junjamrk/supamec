// 已经拟好的回复到倒计时结束时，仍需使用有效的工作事实。
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { ClaimsStore } from '../../core/knowledge/claims-store.ts'
import { until } from '../session-model/demo-driver.mjs'
import { startAt } from '../connect-reading/traffic.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { demo, owner, known, decide } from './fixture.mjs'

const mode = process.argv[2] ?? 'expire'
assert(['expire','valid','supersede','restart','pause'].includes(mode))
await demo(async ctx=>{
  const {api,incoming,work,db,rows,receipts,deliveries,command,history} = ctx
  await incoming('我是苏晴')
  await until(()=>work()[0]?.deep_at,'首次来信')
  const url = await known(ctx)
  await api(url,'PATCH',{level:'auto_undo'})
  const next = 6*3600000
  const fact = '青舟'+randomUUID().replaceAll(/[0-9-]/gu,'').slice(0,4)
  const expiry = startAt+next+(mode==='valid'||mode==='supersede'||mode==='pause'?3600000:35000)
  let at = startAt+1000
  const store = new ClaimsStore(db,()=>at)
  const remember = value=>store.reconcileClaim({owner,brain:'work',subjectId:'global',predicate:'invariant',qualifier:'代号',
    value,trustTag:'owner_verified',sensitivity:'normal',sourceRef:'owner:local',effect:'changes',
    tValidTo:new Date(expiry).toISOString(),...(mode==='supersede'&&{cardinality:'single'})}).claim
  const claim = remember(fact)
  assert.equal(claim.status,'active')
  await incoming('说明书的代号是什么？','dm',next)
  const draft = await until(async()=>(await deliveries()).find(i=>i.messageId),'待撤回')
  assert.equal(draft.level,'auto_undo')
  assert.equal(draft.text,fact+' 〔AI分身 · h1〕')
  assert.equal(draft.text.split(' 〔AI分身')[0],fact)
  assert(draft.createdAt<expiry)
  const current = async()=>(await deliveries()).find(i=>i.id===draft.id)
  assert.equal((await receipts()).length,1)
  assert(history().some(p=>p.evidence?.twin?.aboutYou?.facts.some(f=>f.value===fact)))
  if(mode==='supersede'){
    at=draft.createdAt+100
    assert.notEqual(remember('冬青').claimId,claim.claimId)
  }
  if(mode==='pause')await api('memory/pause','POST',{paused:true})
  if(mode==='restart'){
    await command('restart')
    await until(async()=>(await api('sources')).items.some(s=>s.id==='slack.user'&&s.phase==='connected'),'来源重连')
  }
  const latest = startAt + next + 61000
  const inDate = store.queryActiveClaims({owner,subjectId:'global',status:'active',isExternalCaller:true,
    asOfIso:new Date(latest).toISOString()}).some(c=>c.claimId===claim.claimId)
  assert.equal(inDate,mode==='valid'||mode==='pause')
  const live = inDate && mode!=='pause'
  assert.equal(live,mode==='valid')
  console.log('到期前',mode,{draftAt:draft.createdAt,expiry,liveAtSend:live,storedStatus:store.getClaim(owner,claim.claimId).status})
  await inject(command,[],61000)
  const done = await until(async()=>{
    const d = await current()
    return d && (d.level==='ask' || d.state==='confirmed' || d.state==='denied') && d
  },'倒计时后已有处置',21000)
  const written = (await receipts()).length-1
  console.log('到期处置',{level:done.level,state:done.state,written})
  assert.equal(written,Number(live))
  if(live)assert.equal(done.state,'confirmed')
  else {
    assert.equal(done.level,'ask')
    assert.equal(done.state,'draft')
    await decide(ctx,done,'approve',true,409)
    assert.equal((await receipts()).length,1)
  }
  assert.equal(rows("SELECT count(*) n FROM model_usage WHERE stage='deep'")[0].n,2)
})
