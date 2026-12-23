import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { answerFromDocuments } from '../../core/knowledge/document-answer.ts'
import { isolate } from '../connect-reading/core.mjs'
import { startFixture } from '../connect-reading/fixture-server.mjs'

const north = '北岬码头的交接窗口在周四上午九点开启。'
const rule = '北岬码头的放行条件是负责人和检验员共同签名。'
const south = '南湾码头在周五上午九点交接，只需检验员签名。'
const seal = '工具箱中应携带石墨密封环。'
const secret = '私有记录编号冰砾，交接窗口在下月。'
const outside = '异域标志只属于另一会话。'
const single = '北岬码头的交接窗口是什么时候？'
const cross = '北岬码头什么时间交接，放行又需要什么条件？'
const compare = '北岬码头和南湾码头的交接日期与签名要求有何不同？'
const missing = '北岬码头交接时的气温是多少？'
const chapter = '火山考察的补给清单要求带什么？'
const mixed = '核对北岬码头的交接日期，混合证据。'
const none = '核对北岬码头交接窗口，不可核实。'
const locked = '私有记录编号是什么？'
const filler = '例行记录由当班人员整理，所有材料依次归入对应箱柜。\n'
const tasks = [
  [single,[['北岬在周四上午九点交接。',[north]]]],
  [cross,[['交接在周四上午九点开始，放行要两人共同签名。',[north,rule]]]],
  [compare,[['南湾比北岬晚一天交接。',[north,south]],['北岬要求两人签名，南湾只要求检验员签名。',[rule,south]]]],
  [missing,[]],
  [chapter,[['应带上石墨密封环。',[seal]]]],
  [locked,[['记录编号是冰砾。',[secret]]]],
]

function candidates(query,passages) {
  const citation = quote=>({passage:passages.find(p=>p.text.includes(quote))?.id ?? '不可用', quote})
  const fact = (statement,quotes)=>({statement,citations:quotes.map(citation)})
  const wrong = [
    fact('编造的周末交接。',['周末办理。']),
    {statement:'空白引用。',citations:[{...citation(north),quote:' '}]},
    {statement:'没有引用。',citations:[]},
    {statement:'冒用别段。',citations:[{...citation(north),passage:citation(south).passage}]},
    {statement:'错段号。',citations:[{...citation(north),passage:'未知编号'}]},
    fact('证据有一半不实。',[north,'材料存放在山顶。']),
    fact('下周一才开门。',[north]),
    fact('伪造索引 [88]。',[north]),
  ]
  if (query===mixed || query===none) return {claims:query===mixed ? [wrong[0],fact('开放时间为周四上午九点。',[north]),...wrong.slice(1)] : wrong}
  const task = tasks.find(([q])=>q===query)
  if (!task) return {claims:[]}
  return {claims: task[1].map(([statement,quotes])=>fact(statement,quotes))}
}

test('G14 在实际大脑接口和阅读路由上追溯每一段依据', async t=>{
  assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
  const requests=[], replies=[]
  const remote='https://metered.invalid/v1'
  const fixture=await startFixture({respond:async body=>{
    const prompt=JSON.parse(body.messages.at(-1).content)
    assert(!body.tools?.length)
    assert(!JSON.stringify(body).includes(outside),'另一个会话的内容外泄')
    if(prompt.evidence) {
      const {query,passages}=prompt.evidence
      requests.push({kind:'精读',query,passages,model:body.model})
      if(body.model==='bad')return '格式损坏'
      if(body.model==='hold')await pending()
      return candidates(query,passages)
    }
    const items=prompt.items.map(row=>({...row,record:JSON.parse(row.evidence)}))
    requests.push({kind:'判断',items,model:body.model})
    return {items:items.map(({id,record})=>({id,answers:{supported:record.statement!=='下周一才开门。'}}))}
  }})
  const core=await isolate({allow:[fixture.url]})
  const http=globalThis.fetch
  let pending=async()=>{}
  let untrusted=false
  globalThis.fetch=async(input,init)=>{
    const url=String(input)
    if(url.startsWith(remote+'/'))return http(fixture.url+url.slice(remote.length),init)
    if(!url.endsWith('/api/brain/ask'))return http(input,init)
    if(untrusted)init={...init,headers:{...init.headers,'X-Mec-Untrusted':'true'}}
    const response=await http(input,init)
    replies.push({body:await response.clone().text(),reason:response.headers.get('X-Mec-Brain-Fallback')})
    return response
  }
  try{
    const daemon=await core.start()
    const {api,rows}=core
    const catalog=(await api('sessions')).sessions
    const chief=catalog.find(s=>s.kind==='superagent')
    const scope={kind:'session',sessionId:chief.id}
    const other={kind:'session',sessionId:catalog.find(s=>s.kind==='brain').id}
    const vault={kind:'assistant',specId:'g14-vault'}
    const specs=daemon.harness().store
    specs.upsertAgentSpec({...specs.getAgentSpec(chief.specId),specId:vault.specId,name:'私有助手',maxSensitivity:'l4',nowMs:Date.now()})
    const upload=async(path,content)=> (await api('brain/documents','POST',{scope,source:{kind:'file',path,
      data:Buffer.from(content).toString('base64'),mediaType:'text/plain'}})).page
    const add=(scope,text)=>api('brain/documents','POST',{scope,source:{kind:'note',text}})
    const root='# 港务通知\n## 日程\n'+north+'\n'+filler.repeat(42)+'## 通关\n'+rule
    const first=await upload('north.md',root)
    assert(first.parts>=2)
    await upload('south.md','# 南湾码头\n'+south)
    const field=await upload('field.md','# 行程附件\n'+filler.repeat(380)+'\n## 火山考察\n### 补给清单\n'+filler.repeat(33)+seal+'\n## 已废止\n不再提供旧分类。')
    assert(field.parts>10)
    await add(other,outside+north)
    await add(vault,secret)
    const link=async(name,baseUrl,models)=>{
      const {id}=await api('models/connections','POST',{name,baseUrl,wireApi:'chat',models})
      return model=>({id,kind:'provider',model})
    }
    const local=await link('本机',fixture.url,['fixture-a','bad','hold'])
    const metered=await link('按量',remote,['fixture-b'])
    const use=selected=>api('models/connections/uses','PUT',{purpose:'reading',selected})
    const limits=settings=>api('models/reading/limits','PATCH',settings)
    const ask=async(query,target=scope)=>api('brain/ask','POST',{scope:target,query})
    const before=(query,target=scope)=>answerFromDocuments(query,daemon.memoryRouter().searchDocuments(chief.owner,target,query,10))
    const fallback=async(query,reason,target=scope)=>{
      const body=JSON.stringify(before(query,target))
      await ask(query,target)
      const got=replies.at(-1)
      console.log('抽取',query,'原响应字节',Buffer.byteLength(body),'现响应字节',Buffer.byteLength(got.body),
        '同文',body===got.body,'说明',got.reason,'摘要',createHash('sha256').update(got.body).digest('hex').slice(0,16))
      assert.equal(got.body,body)
      assert.equal(got.reason,reason)
    }
    async function check(answer,claims,target=scope) {
      let serial=0
      const expected=[]
      for (const [statement,quotes] of claims) {
        const marks=[]
        for(const quote of quotes){
          const ref=answer.citations[serial]
          assert(ref,'缺引用 '+quote)
          assert.equal(ref.text,quote)
          const {id,revision,part}=ref
          const {excerpt}=await api('brain/excerpt','POST',{scope:target,id,revision,part})
          assert(excerpt.text.includes(quote))
          const from=excerpt.startLine+excerpt.text.slice(0,excerpt.text.indexOf(quote)).split('\n').length-1
          assert.deepEqual([ref.startLine,ref.endLine],[from,from+quote.split('\n').length-1])
          marks.push('['+(++serial)+']')
        }
        expected.push(statement+' '+marks.join(''))
      }
      assert.equal(answer.citations.length,serial)
      assert.equal(answer.answer,expected.join('\n')||'没有找到')
    }
    console.log('文档分段',first.parts,field.parts,'原检索能否找到无词面重叠的章节正文',
      daemon.memoryRouter().searchDocuments(chief.owner,scope,chapter,10).some(p=>p.text.includes(seal)))
    await t.test('没有阅读来源，正文与抽取逐字相同，响应头明确原因',async()=>{
      await fallback(single,'no_reading_source')
      assert.equal(fixture.calls.length,0)
    })
    await use(local('fixture-a'))
    for(const [query,claims] of tasks.slice(0,5))await t.test(query,async()=>{
      const start=requests.length
      const result=await ask(query)
      console.log(query,'收到',result.answer,'引文',result.citations.map(c=>[c.path,c.part,c.startLine,c.endLine]),'调用',requests.slice(start).map(i=>i.kind))
      await check(result,claims)
      assert.deepEqual(requests.slice(start).map(i=>i.kind),claims.length?['精读','判断']:['精读'])
      if(query===cross)assert.equal(new Set(result.citations.map(c=>c.part)).size,2)
      if(query===compare)assert.equal(new Set(result.citations.map(c=>c.id)).size,2)
      const input=requests[start].passages
      assert(input.length<=10 && input.length>0)
      assert(!JSON.stringify(input).includes('sessionId') && !JSON.stringify(input).includes(secret))
      if(query===chapter) {
        assert(input.some(p=>p.text.includes(seal)))
        assert(!before(query).citations.some(p=>p.text.includes(seal)))
      }
    })
    await t.test('逐条拒绝伪造、错配、引用标记注入和引文不支持的候选',async()=>{
      const result=await ask(mixed)
      console.log('混合候选保留',result.answer)
      await check(result,[['开放时间为周四上午九点。',[north]]])
      assert.deepEqual(requests.at(-1).items.map(i=>i.record.statement),['开放时间为周四上午九点。','下周一才开门。'])
      await check(await ask(none),[])
    })
    await t.test('整批无效回复回到原文，标记失败，账本保留一次尝试',async()=>{
      await use(local('bad'))
      await fallback(single,'invalid_response')
      assert.equal(rows("SELECT outcome FROM model_usage WHERE model='bad'").at(-1).outcome,'invalid')
    })
    await t.test('暂停、耗尽、非本人操作和私有助手都不能把原文交给按量来源',async()=>{
      await use(metered('fixture-b'))
      const calls=fixture.calls.length
      try{
        await limits({paused:true})
        await fallback(single,'paused')
        await limits({paused:false,dailyTokens:0})
        await fallback(single,'limit')
        await limits({dailyTokens:500000})
        untrusted=true
        await fallback(single,'permission')
        untrusted=false
        await fallback(locked,'privacy',vault)
        assert.equal(fixture.calls.length,calls)
        await check(await ask(single),tasks[0][1])
        assert.equal(fixture.calls.length,calls+2)
        assert(!JSON.stringify(requests.filter(r=>r.model==='fixture-b')).includes(secret))
        await use(local('fixture-a'))
        await check(await ask(locked,vault),tasks.at(-1)[1],vault)
      }finally{untrusted=false;await limits({paused:false,dailyTokens:500000})}
    })
    await t.test('用量收据用途与逐次模型请求一致',async()=>{
      const ledger=rows('SELECT origin,stage,purpose,model,measurement,outcome FROM model_usage ORDER BY seq')
      assert(ledger.some(r=>r.purpose==='document_answer' && r.stage==='deep'))
      assert(ledger.some(r=>r.purpose==='document_support' && r.stage==='judge'))
      assert(ledger.every(r=>r.origin==='reading' && r.measurement==='measured'))
      assert.equal(ledger.length,fixture.calls.length)
      assert.equal(ledger.length,requests.length)
      const receipt=await api('models/usage')
      assert.equal(receipt.totals.calls,ledger.length)
      assert.deepEqual(receipt.items.map(i=>i.purpose),ledger.map(i=>i.purpose).reverse())
      console.log('用量按用途',rows('SELECT stage,purpose,outcome,count(*) n FROM model_usage GROUP BY stage,purpose,outcome'))
    })
    await t.test('模型未返回时替换文档，旧版本不可再引用，也不再送判',async()=>{
      await use(local('hold'))
      const pause=Promise.withResolvers(), arrived=Promise.withResolvers()
      pending=async()=>{arrived.resolve();await pause.promise}
      const start=requests.length
      const answer=ask(single)
      try {
        assert.equal(await Promise.race([arrived.promise.then(()=>true),answer.then(()=>false)]),true,'未进入模型')
        const replaced=await upload('north.md','# 港务通知\n北岬码头的交接窗口已经关闭。')
        assert.notEqual(replaced.revision,first.revision)
      }finally{pause.resolve()}
      const result=await answer
      assert.equal(JSON.stringify(result),JSON.stringify(before(single)))
      assert(!JSON.stringify(result).includes(north))
      assert.equal(requests.length,start+1)
      assert.equal(replies.at(-1).reason,'permission')
      console.log('原版本失效，返回',result.answer)
    })
    assert.equal(rows('SELECT count(*) n FROM outbound_intents')[0].n,0)
    console.log('真实服务只连回环，无外发。')
  }finally{
    globalThis.fetch=http
    await core.stop()
    await fixture.close()
  }
})
