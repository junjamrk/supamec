import assert from 'node:assert/strict'
import { until } from '../session-model/demo-driver.mjs'
import { demo,known } from './fixture.mjs'
import { inject } from '../connect-reading/inject.mjs'

for(const promise of [false,true]) await demo(async ctx=>{
  const {api,work,incoming,configure,command,receipts,deliveries}=ctx
  await incoming('早上好')
  await until(()=>work()[0]?.deep_at,'安排行前回执')
  const url=await known(ctx)
  await api(url,'PATCH',{level:'auto_undo'})
  configure({labels:promise?{commitment:true}:{needs_owner:true}})
  await incoming(promise?'我会在明天中午前发会议纪要':'请记一下明天中午的纪要讨论会。','dm',6*3600000)
  await until(()=>work().at(-1)?.deep_at,'会议纪要')
  const first=(await api('ledger'))[promise?'waiting_other':'pending_me'].find(i=>i.conclusion.includes('纪要'))
  const card='obligations/'+first.id
  const input=promise?'会议纪要改到明天下午四点半。':'纪要讨论会改到明天下午四点半。'
  configure({reply:input.slice(0,-1)+'，对吗？',labels:{progress:'rescheduled',same_matter:'A'}})
  await incoming(input)
  const moved=await until(async()=>{const row=await api(card);return row.progress && row},'纪要改期')
  console.log('到期时间',first.dueAt,moved.dueAt,'证据',moved.progress)
  assert.equal(Date.parse(moved.dueAt)-Date.parse(first.dueAt),4.5*3600000)
  const read=async()=> (await deliveries()).find(d=>d.messageId===moved.progress.event)
  const draft=await until(async()=> {const d=await read();return d?.state==='draft' && d},'发出前的确认',22000)
  assert.match(draft.text,/四点半/u)
  if(promise){
    assert.equal(draft.level,'ask')
    assert(draft.redLines.includes('commitment'))
  }else{
    assert.equal(draft.level,'auto_undo')
    assert.deepEqual(draft.redLines,[])
  }
  const state=await api(card+'/actions','POST',{action:'undo_progress',event:moved.progress.event,requestId:crypto.randomUUID(),baseVersion:moved.actionVersion})
  assert.equal(state.dueAt,first.dueAt)
  await inject(command,[],61000)
  await until(async()=> (await read())?.state==='denied','撤回改期后不能再确认',19000)
  assert.equal((await receipts()).length,1)
  console.log(draft.level,draft.redLines,'改期可触发确认。撤回判断后恢复旧时间，取消待发，回执只含最初的本人发言。')
},['--standard-briefing'])
