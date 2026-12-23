import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { proxyToCore } from '../../clients/supamec-web/core-proxy.ts'
import { isolate } from '../connect-reading/core.mjs'
import { startFixture } from '../connect-reading/fixture-server.mjs'

test('G14 网页回退说明、范围及两次计费之间的边界',async t=>{
  assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
  const source='交接需要两种凭证。\n一张船票和一张通行卡。'
  const query='交接需要什么凭证？'
  const statement='交接时需要船票和通行卡。'
  const original=globalThis.fetch
  const remote='https://only-local.invalid/v1'
  const calls=[]
  let target, change, phase
  const web=createServer((req,res)=>{
    assert.equal(req.headers.authorization,undefined)
    if (!target || req.url!=='/core/api/brain/ask') return res.writeHead(404).end()
    return proxyToCore(req,res,target,'/api/brain/ask')
  })
  web.listen(0,'127.0.0.1')
  await once(web,'listening')
  const base='http://127.0.0.1:'+web.address().port
  const fixture=await startFixture({respond:async body=>{
    const prompt=JSON.parse(body.messages.at(-1).content)
    const kind=prompt.evidence?'精读':'判断'
    calls.push([kind,body.model])
    if(kind===phase) await change()
    if(kind==='判断') {
      if(body.model==='broken-judge')return {items:[]}
      return {items:prompt.items.map(item=>({id:item.id,answers:{supported:true}}))}
    }
    const passage=prompt.evidence.passages.find(p=>p.text.includes(source))?.id
    const citations=[{passage,quote:source}]
    return {claims:[
      {statement,citations},
      {statement:'缺少原文。',citations:[{passage}]},
      {statement:'有两种。还有第三种。',citations},
      {statement:'重复伪标 [ 19 ]。',citations},
      {statement:'缺少段号。',citations:[{quote:source}]},
      {statement:'含额外元数据。',citations:[{passage,quote:source,path:'意外文件.md'}]},
    ]}
  }})
  const core=await isolate({allow:[base,fixture.url]})
  try {
    const daemon=await core.start()
    globalThis.fetch=(input,init)=>{
      const url=new URL(input)
      if(url.pathname==='/api/sessions' && url.hostname==='127.0.0.1')target={url:new URL(url.origin),token:()=>daemon.token}
      if(url.href.startsWith(remote+'/'))return original(fixture.url+url.href.slice(remote.length),init)
      return original(input,init)
    }
    const {api,rows}=core
    const chief=(await api('sessions')).sessions.find(s=>s.kind==='superagent')
    const ordinary={kind:'session',sessionId:chief.id}
    const notebook={kind:'assistant',specId:chief.specId}
    const add=scope=>api('brain/documents','POST',{source:{kind:'note',text:source},scope})
    const ask=async(scope=ordinary,question=query)=>{
      const res=await fetch(base+'/core/api/brain/ask',{method:'POST',body:JSON.stringify({scope,query:question}),
        headers:{'content-type':'application/json'},redirect:'error',signal:AbortSignal.timeout(15000)})
      assert.equal(res.status,200)
      assert.equal(res.headers.get('cache-control'),'no-store')
      const reason=res.headers.get('X-Mec-Brain-Fallback')
      const reply=await res.json()
      assert(!JSON.stringify([reply,[...res.headers]]).includes(daemon.token))
      console.log('网页',scope.kind,'答复',reply.answer,'引文行号',reply.citations.map(c=>[c.startLine,c.endLine]),'说明',reason)
      return {reply,reason}
    }
    const link=async(name,baseUrl,models)=>{
      const {id}=await api('models/connections','POST',{name,baseUrl,wireApi:'chat',models})
      return model=>({id,kind:'provider',model})
    }
    const use=selected=>api('models/connections/uses','PUT',{purpose:'reading',selected})
    const limits=settings=>api('models/reading/limits','PATCH',settings)
    await add(ordinary)
    await add(notebook)
    const {reply:fallback,reason}=await ask()
    await t.test('网页代理保留原抽取并转发说明',async()=>{
      assert.equal(reason,'no_reading_source')
      assert.equal(fallback.answer,'交接需要两种凭证。')
      assert.equal(calls.length,0)
    })
    const local=await link('本机',fixture.url,['fixture-a','broken-judge'])
    const metered=await link('按量',remote,['fixture-b'])
    await use(metered('fixture-b'))
    await t.test('07 助手笔记独立于普通会话，普通助手的笔记也不发往远端',async()=>{
      assert.equal(daemon.harness().store.getAgentSpec(notebook.specId).maxSensitivity,'normal')
      const start=calls.length
      const result=await ask(notebook)
      console.log('笔记远端新增请求',calls.length-start)
      assert.equal(calls.length,start)
      assert.equal(result.reason,'privacy')
    })
    await t.test('含凭证格式的提问不发送',async()=>{
      const start=calls.length
      const result=await ask(ordinary,query+' api_key=fixture_00000000')
      assert.equal(calls.length,start)
      assert.equal(result.reason,'privacy')
    })
    await use(local('fixture-a'))
    await t.test('可用项不受混入的坏结构影响，跨行引文保留换行和行号',async()=>{
      const start=calls.length
      const {reason,reply}=await ask(notebook)
      assert.equal(reason,null)
      assert.equal(reply.answer,statement+' [1]')
      assert.equal(reply.citations.length,1)
      const [ref]=reply.citations
      assert.equal(ref.text,source)
      assert.deepEqual([ref.startLine,ref.endLine],[1,2])
      assert.equal(calls.length,start+2)
    })
    await t.test('判断端漏答时不能放行候选',async()=>{
      await use(local('broken-judge'))
      const {reason,reply}=await ask()
      assert.deepEqual(reply,fallback)
      assert.equal(reason,'invalid_response')
      assert.equal(rows("SELECT outcome FROM model_usage WHERE model='broken-judge' AND stage='judge'").at(-1).outcome,'invalid')
    })
    for(const [name,stage,action,expected] of [
      ['精读中更换阅读来源','精读',()=>use(metered('fixture-b')),'permission'],
      ['精读中暂停阅读','精读',()=>limits({paused:true}),'paused'],
      ['判断中更换阅读来源','判断',()=>use(metered('fixture-b')),'permission'],
      ['判断中暂停阅读','判断',()=>limits({paused:true}),'paused'],
    ]) await t.test(name,async()=>{
      await use(local('fixture-a'))
      const start=calls.length
      try {
        change=action
        phase=stage
        const {reply,reason}=await ask()
        const sent=calls.slice(start)
        console.log(name,sent)
        assert.deepEqual(sent,stage==='精读'?[['精读','fixture-a']]:[['精读','fixture-a'],['判断','fixture-a']])
        assert.deepEqual(reply,fallback)
        assert.equal(reason,expected)
      } finally {phase=undefined;await limits({paused:false})}
    })
    assert.equal(rows("SELECT count(*) n FROM model_usage WHERE purpose IN ('document_answer','document_support')")[0].n,calls.length)
    assert.equal(rows('SELECT count(*) n FROM outbound_intents')[0].n,0)
    console.log('实际调用和收据相等',calls.length,'外发 0')
  } finally {
    globalThis.fetch=original
    await core.stop()
    await fixture.close()
    web.close()
  }
})
