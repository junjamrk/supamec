import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { fileURLToPath } from 'node:url'
import { demoReading, install } from '../connect-reading/check-wait.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { signature } from '../connect-reading/traffic.mjs'
import { until, withDemo } from '../session-model/demo-driver.mjs'

const demo=new URL('../session-model/demo.mjs',import.meta.url)
assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
const text='北岬码头通航窗口在上午十点。'
const scopeKey='ref:slack/TDEMO/conversation/CLAUNCH'

if (process.argv[1]===fileURLToPath(demo)) {
  // 只换演示配置和模拟模型题目，不接触正式服务与真实账号。
  registerHooks({load(url,context,next){
    const raw=next(url,context)
    if(url!==demo.href)return raw
    const level=process.env.DEMO_READING_LEVEL
    assert(['l4','normal','unknown'].includes(level))
    const policy="...(mixed && { streamSensitivity: { 'ref:slack/TDEMO/conversation/CLAUNCH':'normal' } }),"
    const reply="respond: async (body) => {"
    const file=String(raw.source)
    assert.equal(file.split(policy).length,2)
    assert.equal(file.split(reply).length,2)
    return {...raw,source:file.replace(policy,'streamSensitivity:'+JSON.stringify({[scopeKey]:level})+',')
      .replace(reply,reply+"\n"+[
        "if (body.model==='document-reader'){",
        "  const q=JSON.parse(body.messages.at(-1).content)",
        "  if(q.questions?.supported)return {items:q.items.map(i=>({id:i.id,answers:{supported:true}}))}",
        "  if(q.evidence?.passages){",
        "    const quote="+JSON.stringify(text),
        "    return {claims:[{statement:'上午十点通航。',citations:[{quote,passage:q.evidence.passages.find(p=>p.text.includes(quote)).id}]}]}",
        "  }",
        "}",
      ].join('\n'))}
  }})
} else {
  const spawn=childProcess.spawn
  for (const level of ['l4','unknown','normal']) {
    childProcess.spawn=(file,params,options)=>{
      assert.equal(file,process.execPath)
      assert.equal(params[0],fileURLToPath(demo))
      return spawn(file,['--import',import.meta.url,...params],{
        ...options,env:{...options.env,DEMO_READING_LEVEL:level},
      })
    }
    syncBuiltinESMExports()
    try {
      await withDemo([...demoReading,'--metered'],async ctx=>{
        const {api,command,rows,web,provider}=ctx
        await install(ctx)
        await inject(command,[{room:'group',text:signature}])
        const session=await until(async()=>(await api('sessions')).sessions.find(s=>s.streams?.includes(scopeKey)),'回环群')
        const scope={kind:'session',sessionId:session.id}
        await api('brain/documents','POST',{scope,source:{kind:'note',text}})
        for (const [kind,baseUrl] of [['按量','https://metered.invalid/v1'],['本机',provider]]) {
          const {id}=await api('models/connections','POST',{name:kind,baseUrl,wireApi:'chat',models:['document-reader']})
          await api('models/connections/uses','PUT',{purpose:'reading',selected:{id,kind:'provider',model:'document-reader'}})
          const response=await fetch(web+'/core/api/brain/ask',{method:'POST',headers:{'content-type':'application/json'},
            body:JSON.stringify({scope,query:'北岬码头的通航窗口在什么时候？'}),redirect:'error',signal:AbortSignal.timeout(12000)})
          assert.equal(response.status,200)
          const reply=await response.json()
          const reason=response.headers.get('x-mec-brain-fallback')
          const ledger=rows("SELECT purpose,sourceKind,outcome FROM model_usage WHERE purpose IN ('document_answer','document_support') AND sourceKind=? ORDER BY seq",kind==='按量'?'metered':'local')
          const allowed=kind==='本机'||level==='normal'
          console.log('会话敏感度',level,kind,'两类请求',ledger.length,'答复',reply.answer,'回退',reason)
          assert.equal(ledger.length,allowed?2:0)
          assert(ledger.every(row=>row.outcome==='ok'))
          assert.equal(reply.answer,allowed?'上午十点通航。 [1]':text)
          assert.equal(reason,allowed?null:'privacy')
        }
        assert.equal(rows("SELECT 1 FROM outbound_intents WHERE state IN ('submitted','confirmed')").length,0)
      })
    } finally {
      childProcess.spawn=spawn
      syncBuiltinESMExports()
    }
  }
}
