// 前一条本人发送没有经过伪时钟快进。让真实连接器执行同会话的先后两次写入。
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { until } from '../session-model/demo-driver.mjs'
import { ClaimsStore } from '../../core/knowledge/claims-store.ts'
import { demo,known,owner } from './fixture.mjs'
const mode=process.argv[2]??'send'
assert(['send','mute','level','reply','label','memory'].includes(mode))
await demo(async ctx=>{
  const {api,incoming,work,configure,deliveries,receipts,rows}=ctx
  await incoming('你好。')
  await until(()=>work()[0]?.deep_at,'第一条私聊')
  const url=await known(ctx)
  const prev=Number((await receipts())[0].ts)*1000
  const reply='蓝色的。'
  if(mode==='memory') {
    const remembered = new ClaimsStore(ctx.db,()=>prev).reconcileClaim({owner,brain:'work',subjectId:'global',
      predicate:'invariant',qualifier:'墙面',value:reply,trustTag:'owner_verified',sensitivity:'normal',
      sourceRef:'owner:local',tValidTo:new Date(prev+800).toISOString()})
    assert.equal(remembered.claim.status,'active')
  }
  configure({reply})
  await api(url,'PATCH',{level:'silent_auto'})
  await incoming('展厅的墙面是什么颜色？','dm',0)
  const all=()=>rows("select state,data->>'createdAt' as created_at,submitted_at,resolved_at from personal_outbound_intents where data->>'originalBody'=?",reply)
  const row=await until(()=>all()[0],'本轮自动回复')
  console.log('首次看到回复，距上次写入',row.created_at-prev,row.state)
  assert(row.created_at-prev>=0&&row.created_at-prev<1000)
  if(mode==='send'||mode==='label'){
    if(mode==='label'){
      assert.equal(row.state,'draft')
      await api(url,'PATCH',{aiLabel:false})
    }
    const done=await until(()=>{const r=all()[0];return ['denied','confirmed','unknown'].includes(r.state)&&r},'结果')
    const results=await receipts()
    console.log('第一次回执',prev,'第二次提交',done,'结果',results.map(r=>r.text))
    assert.equal(done.state,'confirmed')
    assert.equal(results.length,2)
    assert(Number(results[1].ts)*1000-prev>=1000)
    assert(results[1].text.includes(reply))
    assert.equal(results[1].text,mode==='label'?reply:reply+' 〔AI分身 · h1〕')
    const posts=(await deliveries()).filter(d=>d.text.includes(reply))
    assert.equal(posts.length,1)
    assert.equal(posts[0].state,'confirmed')
    assert.equal(posts[0].level,'silent_auto')
  }else{
    assert.equal(row.state,'draft')
    assert.equal(row.submitted_at,null)
    if(mode==='memory'){
      assert(row.created_at-prev<800)
      assert(ctx.history().some(row=>row.evidence?.twin?.aboutYou.facts.some(f=>f.value===reply)))
    }else if(mode==='reply'){
      configure({labels:{should_speak:false}})
      await incoming('不用回复了。','dm',0)
    }else{
      await api(url,'PATCH',mode==='mute'?{muted:true}:{level:'observe'})
    }
    await delay(1500)
    console.log('等候期间变更',mode,all())
    assert.equal(all().length,1)
    assert.equal(all()[0].submitted_at,null)
    assert.equal((await receipts()).length,1)
  }
  await ctx.command('restart')
  await delay(500)
  assert.equal((await receipts()).length,mode==='send'||mode==='label'?2:1)
  console.log('重启后回执没有增加。')
},['--standard-briefing'])
