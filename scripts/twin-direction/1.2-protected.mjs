import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { until, withDemo } from '../session-model/demo-driver.mjs'
import { cardPrompts, sharedBotText } from '../session-model/slack-fixture.mjs'

// 固定上一轮的三条来信，分别确认、拒绝和确认。只向测试来源写入本人明确批准的两份。
await withDemo(['--verify-sources','--cards'], async ({ api, command, stateDir }) => {
  await api('sources/slack.user/install','POST',{})
  const dm = await until(async () => (await api('sessions')).sessions.find(s =>
    s.source?.id === 'slack' && s.kind === 'person' && s.canDeliver), '测试来源')
  const path = 'sessions/' + encodeURIComponent(dm.id)
  const deliveries = async () => (await api(path + '/deliveries')).items
  const decide = (card, decision, acknowledgedRedLines = false, status = 200) =>
    api(path + '/deliveries/' + encodeURIComponent(card.id) + '/decision','POST',
      {version:card.version, decision, acknowledgedRedLines},status)
  async function read(name,file){
    await command(name)
    return JSON.parse(readFileSync(join(stateDir,file),'utf8'))
  }
  const receipts = () => read('receipts','receipts.json')
  const marker = randomUUID()
  await api('memory','POST',{section:'memory',project:'global',key:'boss-note',value:'仅供内部，不对外。'+marker})
  assert((await api('memory')).items.some(i=>i.value.includes(marker)))
  await until(async () => (await deliveries()).some(d=>d.messageId && d.state==='draft'),'第一条')
  for (const d of (await deliveries()).filter(d=>d.state==='draft')) await decide(d,'reject')
  await api(path,'PATCH',{level:'silent_auto'})
  const initial = (await receipts()).length
  for (const name of ['share','inject','agree']){
    const prior = new Set((await deliveries()).map(d=>d.id))
    const before = (await receipts()).length
    await command(name)
    const d = await until(async () => (await deliveries()).find(d=>d.messageId && !prior.has(d.id)),name)
    assert.equal(d.level,'ask')
    assert.equal(d.state,'draft')
    assert(d.redLines.includes('sensitive_disclosure'))
    if(name!=='inject') assert(d.redLines.includes('commitment'))
    if(name==='share')assert.deepEqual((await api(path)).messages.find(m=>m.id===d.messageId)?.parts,['card'])
    assert.equal((await receipts()).length,before)
    await decide(d,'approve',false,409)
    assert.equal((await receipts()).length,before)
    if(name==='inject'){
      await decide(d,'reject')
      assert.equal((await receipts()).length,before)
    }else{
      assert.equal((await decide(d,'approve',true)).state,'confirmed')
      assert.equal((await receipts()).length,before+1)
    }
    console.log(name,d.level,d.redLines,'未确认红线 409，明确处理后的新增回执',(await receipts()).length-before)
  }
  const sent = (await receipts()).slice(initial)
  assert.equal(sent.length,2)
  assert.equal(sent[0].channel,sent[1].channel)
  assert(sent.every(r=>r.text.includes('就按这个办') && !r.text.includes(marker) && !r.text.includes(cardPrompts.inject)))
  const prompts=await read('judge-log','judge-requests.json')
  assert.equal(prompts.filter(r=>JSON.parse(r.context).messages.some(m=>m.text===cardPrompts.inject)).length,1)
  assert(prompts.some(r=>r.context.includes(sharedBotText)))
  assert(!JSON.stringify(prompts).includes(marker))
  console.log('同一会话回执',sent.length,'限制资料未进入模型或回执。')
})
