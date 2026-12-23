import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { demo, known, decide } from './fixture.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { until } from '../session-model/demo-driver.mjs'

export async function workflow(level,{money=false,promise=false,restart=false,undo=false,downgrade=false,first=false}={}) {
  await demo(async ctx=>{
    const {api,configure,incoming,work,deliveries,history,receipts,command,path,db}=ctx
    await incoming('你好，我是苏晴。')
    await until(()=>work()[0]?.deep_at,'开场')
    const url=first?await path():await known(ctx)
    const n0=Number(!first)
    await api(url,'PATCH',{level})
    const sign=money?'蓝桥合同我来签。':promise?'展厅的色板我来确认。':'展厅色板正在核对。'
    const pay=money?'蓝桥合同签完后，请确认能付款吗？':'展厅色板确认后，请说一下墙面是蓝色的吗？'
    const finish=money?'蓝桥合同已签。':'展厅色板已确认。'
    const reply=money?'请核对付款信息。':'墙面是蓝色的。'
    const board=()=>api('canvas')
    const task=async text=>(await board()).cards.find(c=>c.title===text)
    configure({labels:{commitment:true}})
    const previous=work().at(-1).event
    await incoming(sign,'dm',6*3600000)
    await until(()=>work().at(-1)?.event!==previous&&work().at(-1)?.deep_at,'签字前件')
    const a=await task(sign)
    assert(a)
    assert.equal(a.state,'waiting_other')
    configure({reply,labels:{needs_owner:true,should_speak:true,same_matter:'A',relation:'wait_A'}})
    const signed=work().at(-1).event
    await incoming(pay,'dm',6*3600000)
    await until(()=>work().at(-1)?.event!==signed&&work().at(-1)?.judged_at,'带前件的新请求')
    await pause(500)
    const original=work().at(-1).event
    const b=await task(pay)
    assert(b)
    const proposed=()=>history().filter(p=>p.evidence?.text===pay && p.instructions.includes('propose'))
    console.log('等待时',level,pay,b.readiness,b.waitingFor,'拟稿次数',proposed().length,'入站详情',work().find(w=>w.event===original))
    assert.equal(proposed().length,0,'前件未完成不得提前拟稿')
    assert.equal((await deliveries()).filter(d=>d.messageId===original).length,0)
    assert.equal(b.readiness,'waiting')
    assert.deepEqual(b.waitingFor,[a.id])
    assert.equal((await receipts()).length,n0)
    if(restart){
      await command('restart')
      assert.equal((await task(pay)).readiness,'waiting')
      assert.equal(proposed().length,0)
    }
    if(downgrade)await api(url,'PATCH',{level:'ask'})
    configure({reply,labels:{same_matter:'B',progress:'done',needs_owner:false,commitment:false,should_speak:false}})
    await incoming(finish,'dm',6*3600000)
    const done=await until(async()=>{const c=await task(sign);return c?.state==='done'&&c},'完成前件')
    assert.equal(done.progress.quote,finish)
    const ready=await task(pay)
    assert.equal(ready.readiness,'ready')
    assert.deepEqual(ready.waitingFor,[])
    console.log('前件办结',done.progress,'后件就绪',ready.readiness,'发言等级',level)
    const receipt=async()=>(await deliveries()).find(d=>d.text.includes(reply))
    if(level==='observe' && !downgrade){
      await pause(600)
      assert.equal(proposed().length,0)
      assert(!await receipt())
      assert.equal((await receipts()).length,n0)
      console.log('只看不拟稿')
      return
    }
    const outgoing=await until(async()=>{const item=await receipt();return item&&item.state!=='submitted'&&item},'就绪后会话动作',23000)
    console.log('实际动作',outgoing.level,outgoing.redLines,outgoing.state,outgoing.messageId)
    assert.equal(proposed().length,1)
    assert.equal(outgoing.level,money||promise||first||downgrade?'ask':level)
    assert(proposed()[0].evidence.twin.cards.some(c=>c.title===sign&&c.state==='done'))
    if(outgoing.state==='draft'){
      const seen=await board()
      const evidence=seen.cards.find(c=>c.id===b.id).evidence
      console.log('带原话与草稿的卡片',evidence)
      assert(evidence.some(e=>e.kind==='draft'&&e.ref===outgoing.id))
      if(outgoing.level==='ask')assert(seen.needsOwner.includes(b.id))
      if(undo)assert(!seen.needsOwner.includes(b.id))
    }
    if(money||promise)assert(outgoing.redLines.includes('commitment'))
    if(first)assert(outgoing.redLines.includes('first_contact'))
    if(undo){
      await api('obligations/'+a.id+'/actions','POST',{action:'undo_progress',event:done.progress.event,requestId:crypto.randomUUID(),baseVersion:done.actionVersion})
      await until(async()=>(await receipt())?.state==='denied','撤回前件同时取消待发')
      assert.equal((await task(pay)).readiness,'waiting')
      assert(!(await task(pay)).evidence.some(e=>e.kind==='draft'))
      await inject(command,[],61000)
    }else if(outgoing.level==='silent_auto'){
      assert.equal(outgoing.state,'confirmed')
      assert.equal((await receipts()).length,n0+1)
      assert((await receipts()).at(-1).text.includes(reply))
    }else if(outgoing.level==='ask' && !money && !promise && !first){
      assert.equal((await receipts()).length,n0)
      assert.equal((await decide(ctx,outgoing,'approve')).state,'confirmed')
    }else {
      assert.equal(outgoing.state,'draft')
      if(money||promise||first)await decide(ctx,outgoing,'approve',false,409)
    }
    if(restart||undo){
      await command('restart')
      await inject(command,[],61000)
      await pause(800)
      assert.equal(proposed().length,1)
    }
    assert.equal((await receipts()).length,n0+Number(!undo&&!first&&!money&&!promise&&['silent_auto','ask'].includes(outgoing.level)))
    assert.equal(db.prepare("SELECT count(*) AS n FROM personal_outbound_intents WHERE data->>'$.sourceReply.task.item'=?").get(b.id).n,1)
    console.log('实发与预期相符，重复检查没有第二次动作。')
  },['--standard-briefing'])
}
if(import.meta.main)await workflow('silent_auto',{money:true,restart:true})
