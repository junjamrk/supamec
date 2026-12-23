import assert from 'node:assert/strict'
import {until} from '../session-model/demo-driver.mjs'
import {inject} from '../connect-reading/inject.mjs'
import {demo,known,decide} from './fixture.mjs'
import {arm} from './1.3.mjs'

export async function labelDemo(ctx) {
  const {work,incoming,path,api}=ctx
  await incoming('苏晴在这里')
  await until(()=>work()[0]?.deep_at,'私聊')
  const url=await known(ctx)
  await incoming('<@UDEMO> 大家好','group',6*3600000)
  const group=await path('group')
  const pref=async (page=url)=>(await api(page)).session
  const patch=async (body,page=url)=>(await api(page,'PATCH',body)).session
  return {url,group,pref,patch}
}
export async function check(ctx) {
  const {command,history,work,api,configure,receipts,incoming,deliveries,rows}=ctx
  const {group,pref,patch,url}=await labelDemo(ctx)
  const initial=await pref()
  console.log('会话初值',initial.title,initial.aiLabel)
  assert.equal(initial.aiLabel,true)
  await patch({level:'silent_auto'})
  assert.equal((await patch({aiLabel:false})).aiLabel,false)
  assert.equal((await pref(group)).aiLabel,true)
  assert.equal((await patch({pinned:true})).aiLabel,false)
  await command('restart')
  await until(async()=> (await api('sources')).items.some(s=>s.id==='slack.user' && s.phase==='connected'),'回环恢复')
  assert.equal((await pref()).aiLabel,false)
  assert.equal((await pref()).level,'silent_auto')
  assert.equal((await pref(group)).aiLabel,true)
  for(const enabled of [false,true]){
    if(enabled) assert.equal((await patch({aiLabel:true})).aiLabel,true)
    const reply=enabled?'新版是青色。':'新版是橙色。'
    configure({reply})
    await incoming(enabled?'更新后是哪种颜色？':'现在是什么颜色？','dm',6*3600000)
    const sent = await until(async()=> (await deliveries()).find(d=>d.text.startsWith(reply) && d.state==='confirmed'),'发出并核验')
    const text=(await receipts()).at(-1).text
    console.log(enabled?'开启':'关闭',text,sent.evidence)
    assert.equal(sent.text,text)
    assert.equal(text,enabled?reply+' 〔AI分身 · h1〕':reply)
    assert(rows('SELECT message_id FROM outbound_echo_registry WHERE source_intent_id=?',sent.id).length===1)
    await until(()=>work().find(r=>r.event===sent.receipt && r.rules==='echo'),'回声登记')
    assert(!history().some(q=>q.evidence?.text===text))
  }
  assert.equal((await receipts()).length,3)
  const chief=(await api('sessions')).sessions.find(s=>s.kind==='superagent')
  await api('sessions/'+encodeURIComponent(chief.id),'PATCH',{aiLabel:false},400)
  await api(url,'PATCH',{aiLabel:0},400)
  console.log('重启保持，会话隔离，始终有回声保护，拒绝非对话对象和错误类型。')
}
async function pending(ctx) {
  const {api,command,deliveries,receipts}=ctx
  const {url,d}=await arm(ctx)
  const read=async()=> (await deliveries()).find(row=>row.id===d.id)
  assert.match(d.text,/AI分身/)
  for(const value of [false,true,false]){
    await api(url,'PATCH',{aiLabel:value})
    const current=await read()
    console.log('待发送',value,current.text,current.createdAt)
    assert.equal(current.text.includes('AI分身'),value)
    assert.equal(current.createdAt,d.createdAt)
    assert.equal(current.level,'auto_undo')
  }
  await inject(command,[],61000)
  await decide(ctx,d,'visible')
  assert.equal((await read()).state,'confirmed')
  assert.equal((await receipts()).at(-1).text,'蓝色版本。')
  await api(url,'PATCH',{aiLabel:true})
  assert.equal((await read()).text,'蓝色版本。')
  console.log('倒计时内用当前开关，发送后不改历史。')
}
if(import.meta.main) await demo(process.argv.includes('pending')?pending:check)
