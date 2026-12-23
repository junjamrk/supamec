import assert from 'node:assert/strict'
import { until } from '../session-model/demo-driver.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { demo } from './fixture.mjs'
const done={progress:'done',same_matter:'A'}
const commit={commitment:true}
const sixHours=6*3600*1000
function tools({api,command,configure,work}) {
  return {
    say:async (text,labels,own=false,advance=2000)=>{
      const index=work().length
      configure({labels})
      await inject(command,[{room:'dm',text,own}],index>0 && index%2===0 ? sixHours:advance)
      await until(()=>work()[index]?.deep_at || work()[index]?.resolved_at,'等待送判 '+ text)
      return work()[index].event
    },
    items:async group=>(await api('ledger'))[group].filter(i=>i.systemOfRecord==='chat'),
  }
}
const scenario = run=>demo(async ctx => {await run({...ctx,...tools(ctx)}); assert.equal((await ctx.receipts()).length,0)},['--standard-briefing'])
await scenario(async ({say,items,history}) => {
  await say('我会把绿洲合同发给你。',commit)
  await say('我会把蓝桥清单发给你。',commit)
  await say('我会把白鹭地图发给你。',commit)
  await say('发你了',done)
  assert.equal((await items('waiting_other')).length,3)
  assert.equal((await items('done_today')).length,0)
  console.log('同人三项，只有两项进判断，强行选 A 也没有关闭')
  await say('蓝桥清单发你了',{...done,same_matter:'B'},false,sixHours)
  const closed=await items('done_today')
  assert.equal(closed.length,1)
  assert.match(closed[0].conclusion,/蓝桥/u)
  assert.equal((await items('waiting_other')).length,2)
  const line=JSON.parse(history().findLast(p=>p.items).items[0].evidence)
  console.log('点名蓝桥的原话',line.text,'选中 B',line.B,'剩余', (await items('waiting_other')).map(r=>r.conclusion))
})
await scenario(async ({say,items,api}) => {
  await say('我会在今天中午前把蓝桥清单发给你。',commit)
  const [first]=await items('waiting_other')
  assert(first.dueAt)
  const url='obligations/'+first.id
  for(const text of ['还没有发你。','发你了吗？','他转述“发你了”','收到']) {
    await say(text,done,false,2000)
    assert.equal((await api(url)).actionVersion,first.actionVersion,text)
  }
  const [incoming]=await items('pending_me')
  assert.equal(incoming.conclusion,'发你了吗？')
  await say('我已经整理了一半',{same_matter:'B',progress:'progress'})
  const half=await api(url)
  assert.equal(half.state,'waiting_other')
  assert.equal(half.dueAt,first.dueAt)
  assert.equal(half.progress.kind,'progress')
  await say('今天的午饭如何',{...done,progress:'unrelated'})
  assert.equal((await api(url)).actionVersion,half.actionVersion)
  await say('交付延后到明天下午三点前',{same_matter:'B',progress:'rescheduled'},false,sixHours)
  const moved=await api(url)
  assert.equal(moved.progress.kind,'rescheduled')
  assert.equal(moved.state,'waiting_other')
  const when = new Date(moved.history.at(-1).occurredAt)
  const tomorrow = new Date(when.getTime()+8*3600*1000)
  tomorrow.setUTCDate(tomorrow.getUTCDate()+1)
  tomorrow.setUTCHours(7,0,0,0)
  assert.equal(moved.dueAt,tomorrow.toISOString())
  assert.notEqual(moved.dueAt,first.dueAt)
  const undo=p=>({action:'undo_progress',event:p.progress.event,baseVersion:p.actionVersion,requestId:crypto.randomUUID()})
  await api(url+'/actions','POST',undo(half),409)
  const prior=await api(url+'/actions','POST',undo(moved))
  assert.equal((await api('obligations/'+incoming.id)).actionVersion,incoming.actionVersion)
  assert.deepEqual(prior.progress,half.progress)
  assert.equal(prior.dueAt,half.dueAt)
  console.log('否定、疑问、转述、收到、无关均未关项。半程与改期可区分，撤回改期回到',prior.dueAt)
})
await scenario(async ({say,items})=>{
  await say('请你把灰鲸统计发给我。',{needs_owner:true})
  const [one]=await items('pending_me')
  await say('发你了',done)
  assert.equal((await items('pending_me'))[0].id,one.id)
  const event=await say('灰鲸统计发你了',done,true)
  const [closed]=await items('done_today')
  assert.equal(closed.id,one.id)
  assert.equal(closed.resolution.ref,event)
  console.log('等本人办的事只有本人发言可办结',closed.progress.quote)
})
