import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { OutboundEchoRegistry } from '../../core/outbound/echo.ts'
import { parseRef } from '../../core/domain.ts'
import { install } from '../connect-reading/check-wait.mjs'
import { direct, startAt } from '../connect-reading/traffic.mjs'
import { until } from '../session-model/demo-driver.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { withReplies } from './G12-fixture.mjs'

await withReplies(['--verify-sources','--cards','--reading-lab','--at='+startAt], async ctx=>{
  await install(ctx)
  const {api,command,rows,stateDir}=ctx
  const decisions=()=>rows('SELECT event,reply FROM session_missed_replies ORDER BY rowid').map(r=>[r.event,r.reply])
  const events=()=>rows("SELECT id, stream, data FROM events WHERE kind='message.created' AND stream LIKE 'ref:slack/TDEMO/%' ORDER BY rowid")
  const finished=()=>!rows('SELECT 1 FROM pending_inbound_projections WHERE live=1').length
  async function injectLine(text) {
    const size=events().length
    await inject(command,[{room:'dm',text}],1000)
    return until(()=>events().length===size+1&&finished()&&events().at(-1),'真实入站投影')
  }
  const quiet=()=>injectLine('收到，谢谢。')
  const answer=async(text,ref)=>{
    const reply=ref&&parseRef(ref).nativeId.split('/').at(-1)
    const row=await injectLine('G12/'+JSON.stringify({text,reply}))
    assert.equal(JSON.parse(row.data).replyTo,ref)
    return row.id
  }
  const first=await quiet()
  const dm=(await api('sessions')).sessions.find(s=>s.kind==='person'&&s.source?.id==='slack')
  const route='sessions/'+encodeURIComponent(dm.id)
  const message=await injectLine(direct)
  const card=(await api(route)).delivery
  assert.equal(card.state,'draft')
  await api(route+'/deliveries/'+encodeURIComponent(card.id)+'/decision','POST',{version:card.version,decision:'reject'})
  await answer('这份我自己回。',message.id)
  assert.deepEqual(decisions(),[])
  const own=await answer('之前那条的回应。',first.id)
  const expected=[[first.id,own]]
  await answer('同一个问题再说一次。',first.id)
  assert.deepEqual(decisions(),expected)
  console.log('已出过的草稿被拒后不记。跨过中间消息显式回复第一条可记且只记一次。')
  const db=new DatabaseSync(join(stateDir,'super-agent.sqlite'),{timeout:2500})
  const echo='已经核对文件。'
  try {
    new OutboundEchoRegistry(db).record({owner:dm.owner,stream:first.stream,text:echo,sendChannel:'source.slack.user',
      messageId:'g12echo',createdAt:Date.parse(JSON.parse(first.data).occurredAt)})
  } finally { db.close() }
  await quiet()
  await answer(echo)
  assert.deepEqual(decisions(),expected)
  console.log('无分身文字标记，但属于已有外发回执的回声不记。')
  const before=await quiet()
  await command('edit')
  await until(()=>finished()&&rows('SELECT 1 FROM message_withdrawals WHERE target=?',before.id).length,'被编辑的旧版')
  await answer('这次答的是更新过的问题。')
  assert.deepEqual(decisions(),expected)
  console.log('编辑替换掉的问题不沿用原判断。')
  await api(route,'PATCH',{level:'observe'})
  const seen=await quiet()
  await api(route,'PATCH',{level:null})
  assert.equal(rows('SELECT 1 FROM perception_judgments WHERE event_id=?',seen.id).length,0)
  await answer('没有做过评估。')
  assert.deepEqual(decisions(),expected)
  console.log('本人切回总表后，此前没有评估的旧来信不计。')
  await command('receipts')
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir,'receipts.json'),'utf8')),[])
  console.log('外发 0。')
})
