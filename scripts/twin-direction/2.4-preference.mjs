import assert from 'node:assert/strict'
import { demo } from './fixture.mjs'
await demo(async({api,rows,incoming,command,history})=>{
  const tell=async(question)=> (await api('chief/ask','POST',{question,requestId:crypto.randomUUID(),mainConversation:true})).answer
  const pref=()=>rows("SELECT * FROM policy_dials WHERE field='alertFrequency'").map(row=>JSON.parse(row.value_json))
  const other=()=>rows("SELECT * FROM policy_dials WHERE field!='alertFrequency' ORDER BY owner,scope_key,field")
  const initial=other()
  assert.deepEqual(pref(),[])
  console.log(await tell('少说点'))
  assert.deepEqual(pref(),['less'])
  await command('restart')
  await incoming('多说一点')
  assert.deepEqual(pref(),['less'])
  console.log(await tell('多说一点'))
  assert.deepEqual(pref(),['more'])
  console.log(await tell('恢复默认提醒'))
  assert.deepEqual(pref(),[])
  assert.deepEqual(other(),initial)
  console.log('本人指令跨重启保存，外来消息无权改变频率，其他授权不动。')
})
