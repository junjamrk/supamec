import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { test } from 'node:test'
import { isolate } from '../connect-reading/core.mjs'

test('固定入库时间，保留大脑问答的原始 HTTP 正文',async t=>{
  const output=resolve(process.argv[2])
  const compare=process.argv[3]&&resolve(process.argv[3])
  assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
  mkdirSync(output,{recursive:true})
  const fixtureTime=Date.parse('2026-12-09T09:30:00+08:00')
  t.mock.timers.enable({apis:['Date'],now:fixtureTime})
  const core=await isolate()
  const network=globalThis.fetch
  try {
    await core.start()
    const page=(await core.api('sessions')).sessions.find(s=>s.kind==='brain')
    const scope={kind:'session',sessionId:page.id}
    async function upload(path,text){
      const doc=await core.api('brain/documents','POST',{scope,source:{
        kind:'file',path,mediaType:'text/plain',data:Buffer.from(text).toString('base64'),
      }})
      assert.equal(doc.page.updatedAt,fixtureTime)
    }
    await upload('北岬.md','# 调度通知\n## 交接\n北岬码头周四交接。\n'+'需要核对人员名单。\n'.repeat(500)+'## 凭证\n北岬码头要求两个人签字。')
    await upload('南湾.md','南湾码头的交接日在周五，上午九点。')
    await upload('Tide.md','The forecast high tide is at 08:45 tomorrow.')
    const samples=[
      '北岬码头的交接日在哪天？',
      '两个码头的交接日和放行条件是什么？',
      '北岬码头交接日的气温是多少？',
      'When is high tide tomorrow?',
      'Tungsten? Wolfram?',
    ]
    let index=0
    globalThis.fetch=async(input,init)=>{
      assert(new URL(input).pathname==='/api/brain/ask')
      const response=await network(input,init)
      const data=Buffer.from(await response.clone().arrayBuffer())
      const name=String(++index)+'.json'
      writeFileSync(join(output,name),data,{flag:'wx',mode:0o600})
      const digest=createHash('sha256').update(data).digest('hex')
      console.log('样本',index,'字节',data.byteLength,'摘要',digest,'说明',response.headers.get('x-mec-brain-fallback'))
      if(compare){
        assert(data.equals(readFileSync(join(compare,name))),name+' 原始正文有变化')
        assert.equal(response.headers.get('x-mec-brain-fallback'),'no_reading_source')
      }
      return response
    }
    for(const query of samples){
      const answer=await core.api('brain/ask','POST',{scope,query})
      console.log(query,answer.answer,'引文数',answer.citations.length)
    }
    assert.equal(index,samples.length)
    assert.equal(core.rows('SELECT count(*) n FROM model_usage')[0].n,0)
    assert.equal(core.rows('SELECT count(*) n FROM outbound_intents')[0].n,0)
    console.log('样本',index,compare?'全部逐字节相同':'原响应已保存','模型请求和外发均为 0')
  } finally {
    globalThis.fetch=network
    await core.stop()
  }
})
