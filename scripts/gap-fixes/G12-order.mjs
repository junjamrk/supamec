import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { until } from '../session-model/demo-driver.mjs'
import { startAt } from '../connect-reading/traffic.mjs'
import { install } from '../connect-reading/check-wait.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { withReplies } from './G12-fixture.mjs'

await withReplies(['--verify-sources', '--cards', '--reading-lab', '--at='+startAt], async ctx => {
  const {command,stateDir,rows,api}=ctx
  await install(ctx)
  const pending=()=>rows('SELECT event FROM pending_inbound_projections WHERE live=1').length
  const events=()=>rows("SELECT id FROM events WHERE kind='message.created' AND stream LIKE 'ref:slack/TDEMO/%' ORDER BY rowid")
  const records=()=>rows('SELECT event,reply,at FROM session_missed_replies').map(r=>({...r}))
  const verdict=event=>rows('SELECT verdict FROM perception_judgments WHERE event_id=?',event)[0]?.verdict
  const send=async text=>inject(command,[{room:'dm',text}],1000)
  const own=text=>send('G12/'+JSON.stringify({text}))
  async function start() {
    const offset=events().length
    await send('G12-等我')
    await until(async()=>{
      await command('judge-log')
      return JSON.parse(readFileSync(join(stateDir,'judge-requests.json'),'utf8')).length===offset/2+1
    },'模型收到问题并等待放行')
    const id=events()[offset].id
    assert(!verdict(id))
    return id
  }
  const first=await start()
  await own('先自己回答')
  await until(()=>events().length===2,'本人已回，模型还未完成')
  assert(!verdict(first))
  assert.deepEqual(records(),[])
  await send('G12-放行')
  await until(()=>!pending() && verdict(first),'先回复后判断完成')
  console.log('本人先答，随后才收到不答复判断。已记',records())
  const early=records()
  const second=await start()
  await send('G12-放行')
  await until(()=>!pending() && verdict(second),'先判断完成')
  await own('判断后回答')
  await until(()=>events().length===4&&!pending(),'本人随后回复')
  console.log('先完成判断再由本人作答。已记',records())
  assert.equal(JSON.parse(verdict(first)).ambient.engage,false)
  assert.equal(JSON.parse(verdict(second)).ambient.engage,false)
  assert.deepEqual(early,[],'判断到达前已经回复，不是漏接')
  assert.deepEqual(records().map(({event,reply})=>[event,reply]),[[second,events()[3].id]])
  const {sessions}=await api('sessions')
  const dm=sessions.find(i=>i.kind==='person'&&i.source?.id==='slack')
  assert.equal(dm.attentionCount,0)
  assert.equal(dm.level,null)
  await command('receipts')
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir,'receipts.json'),'utf8')),[])
})
