import assert from 'node:assert/strict'
import { until } from '../session-model/demo-driver.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { demo, known } from './fixture.mjs'

const ambiguous=process.argv.includes('--ambiguous')
const pay=process.argv.includes('--money')
await demo(async ctx=>{
  const {api,incoming,command,configure,work,deliveries,history,receipts}=ctx
  await incoming('你好，我是苏晴。')
  await until(()=>work()[0]?.deep_at,'首次来信')
  await api(await known(ctx),'PATCH',{level:'silent_auto'})
  const a=pay?'请签署蓝桥合同。':'请核对展厅色板。'
  const b=pay?'签完之后，可以安排付款吗？':(ambiguous?'确认之后':'办完之后')+'，可以说一下墙面是蓝色的吗？'
  const c=pay?'蓝桥合同已签。':'展厅色板已确认。'
  const reply=pay?'请核对付款信息。':'墙面是蓝色的。'
  const task=async title=>(await api('canvas')).cards.find(r=>r.title===title)
  configure({labels:{needs_owner:true,should_speak:false}})
  await incoming(a,'dm',6*3600000)
  await until(()=>task(a),'第一张')
  assert.equal((await task(a)).state,'pending_me')
  configure({reply,labels:{needs_owner:true,should_speak:true,same_matter:'A',relation:'wait_A'}})
  await incoming(b,'dm',6*3600000)
  await until(()=>task(b),'第二张')
  const original=work().at(-1).event
  assert.equal((await task(b)).readiness,'waiting')
  assert.equal((await receipts()).length,1)
  configure({reply,labels:{same_matter:'B',progress:'done',needs_owner:false,commitment:false,should_speak:false}})
  await inject(command,[{room:'dm',text:c,own:true}],6*3600000)
  if(ambiguous){
    await until(()=>work().at(-1)?.event!==original&&work().at(-1)?.judged_at,'本人证据已判')
    assert.equal((await task(b)).readiness,'waiting')
    assert.equal((await task(a)).state,'pending_me')
    assert.equal((await receipts()).length,1)
    console.log('“确认”同样出现在后件，仍保留等待。')
    return
  }
  const done=await until(async()=>{const t=await task(a);return t?.state==='done'&&t},'本人完成前件')
  const fresh=await task(b)
  assert.equal(fresh.readiness,'ready')
  assert.equal(done.progress.quote,c)
  console.log('本人完成前件',done.progress,'后件',fresh.readiness)
  await until(()=>history().some(q=>q.evidence?.text===b && q.instructions.includes('propose')),'拟稿')
  const d=await until(async()=> (await deliveries()).find(x=>x.text.includes(reply)&&x.state!=='submitted'),'按等级行动')
  console.log('原始请求',original,'最新消息',d.messageId,'动作',d.level,d.state,d.redLines)
  assert.equal(d.messageId,done.progress.event)
  assert.equal(d.level,pay?'ask':'silent_auto')
  assert.equal(d.state,pay?'draft':'confirmed')
  if(pay)assert(d.redLines.includes('commitment'))
  assert.equal((await receipts()).length,pay?1:2)
},['--standard-briefing'])
