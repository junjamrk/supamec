// 最坏输入。让判断方对每条都报「办完」，再看是否真能关单或启动下一件事。
import assert from 'node:assert/strict'
import { progressAction } from '../../core/reading/progress.ts'
import { until } from '../session-model/demo-driver.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { demo, known } from './fixture.mjs'

const unclear = [
  '快完成了','预计本周五完成。','计划今天完成','争取完成。','希望能完成','离完成还有一步','只完成了第一部分','发你了吧','完成了 80%','他已经发你了。','我会尽快完成','等完成后再说。','我先签完再联系你。',
  '快签完了','确认一下是不是签了','发你了么','应该发你了吧','他说他发你了。','小陈说已经发了','等签完再说。',
  '能不能今天完成','请在今天完成','麻烦帮我完成','完成不了','做完了一半，还没签完','卡住了，无法完成','这份签完了吗','你发给我了么','你发给我了','能帮我签完吗','发你了，但是发送失败了。','已发起审批。','已提交申请，等待批准。','审批已经签了一半。','已审核中。','刚把清单发错了，本来要发你了。','今晚完成。','下周完成','争取今天签完','现在正在完成','快搞定了。','等我明天签完。','还需签完两份。',
  'Please get this done.',"I wasn't done.","I haven't signed it.",'Not yet signed.',"It isn't done.",'Did you send it?','It needs to be completed.','I just sent it, but delivery failed.','Could you get this done today?',
  'Almost done.','I am nearly finished.','It should be done soon.','Once completed, we can move on.',
  'I think I sent it.','She said she sent it.','Is the contract signed','I can get this done.','She sent it already.','It will be done soon.','80% completed.','It was only partially completed.',
]
const actual = [
  '发你了','刚发你了。','蓝桥清单已发','已经发给你了。','发好了','我刚刚发给你了','签完了','合同已签。','办妥了',
  '已经发给您了。','我完成了签字。','确认单已签好。','你要的文件已经发你了。','已提交。','已经签完合同。','The review is complete and signed.',
  '任务已完成。','已完成100%','我刚才亲自签完了。','说明书发你了。','快递已经寄给你了。','我已经将文件发你了。','发布计划已完成。',
  '计划书刚发给你了。','我已完成准备工作。','Sent the plan.','I sent it after lunch.','Have sent the list.','展厅色板已确认。','处理完了。','搞定','Done.','Sent.','I signed the contract.','Just sent it to you.','It is now complete and submitted.',
]
function verdict(text){
  const peer='ref:fixture/team/participant/sender'
  const line={id:'event2',authorKind:'human',own:false,text,author:peer,at:'2026-12-10T09:00:00Z'}
  const source={item:'card',event:'event1'}
  const data={id:'card',state:'waiting_other',direction:'owed_by_other',pendingSince:'2026-12-10T07:00:00Z'}
  return progressAction(line,{type:'choice',choice:'done',probabilities:null},source,[{anchor:'event1',data,peer}])
}
async function chain(ctx) {
  const {api,incoming,command,configure,work,deliveries,history,receipts} = ctx
  await incoming('你好，我是苏晴。')
  await until(()=>work()[0]?.deep_at,'首次来信')
  await api(await known(ctx),'PATCH',{level:'silent_auto'})
  const a='请核对展厅色板。', b='办完之后，可以告诉我墙面是什么颜色吗？'
  const task=async title=>(await api('canvas')).cards.find(c=>c.title===title)
  const reply='墙面是蓝色的。'
  configure({labels:{needs_owner:true,should_speak:false}})
  await incoming(a,'dm',6*3600000)
  await until(()=>task(a),'第一件')
  configure({reply,labels:{needs_owner:true,should_speak:true,same_matter:'A',relation:'wait_A'}})
  await incoming(b,'dm',6*3600000)
  await until(()=>task(b),'第二件')
  const original = await task(a)
  assert.equal((await task(b)).readiness,'waiting')
  const prepared=()=>history().filter(q=>q.evidence?.text===b && q.instructions?.includes('propose'))
  const completion = async text=>{
    const prior=work().at(-1).event
    configure({reply,labels:{same_matter:'B',progress:'done',needs_owner:false,commitment:false,should_speak:false}})
    await inject(command,[{room:'dm',text,own:true}],6*3600000)
    await until(()=>work().at(-1)?.event!==prior && work().at(-1)?.judged_at,'本人原话已判')
    const first=await task(a),second=await task(b)
    console.log(text,{first:first?.state,proof:first?.progress?.quote,second:second?.readiness,attempts:prepared().length})
    return [first,second]
  }
  for(const text of ['展厅色板快完成了。','展厅色板计划今天完成。','同事说展厅色板已确认。']){
    const [first,second]=await completion(text)
    assert.equal(first.state,'pending_me')
    assert.equal(first.actionVersion,original.actionVersion)
    assert.equal(second.readiness,'waiting')
    assert.equal(prepared().length,0)
    assert.equal((await receipts()).length,1)
    assert(!(await deliveries()).some(d=>d.text.includes(reply)))
  }
  const done='展厅色板已确认。'
  const [first,second]=await completion(done)
  assert.equal(first.state,'done')
  assert.equal(first.progress.quote,done)
  assert.equal(second.readiness,'ready')
  await until(async()=> (await receipts()).length===2,'只在实际确认后完成一次回复')
  assert.equal(prepared().length,1)
  assert.equal((await deliveries()).filter(d=>d.text.includes(reply)&&d.state==='confirmed').length,1)
  console.log('待办和后续回复在明确办结前均未启动。明确办结后只写入一次。')
}

const errors=[...unclear.filter(t=>verdict(t)),...actual.filter(t=>verdict(t)?.kind!=='resolution'||verdict(t).quote!==t)]
console.log('不应关闭',unclear.length,'明确完成',actual.length,'与预期不符',errors)
if(process.argv.includes('--live')) await demo(chain)
assert.deepEqual(errors,[])
