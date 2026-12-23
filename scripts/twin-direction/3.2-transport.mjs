import assert from 'node:assert/strict'
import { z } from 'zod'
import { base,lab,realPi,tempSecret } from './key-lab.mjs'
import { peer,model } from './pi-peer.mjs'

async function main(){
  let answer=()=> 'OK'
  const token=tempSecret()
  const service=await peer(body=>answer(body),token)
  const core=await lab([service])
  const {api,start,stop,clean}=core
  try{
    realPi(core.bin,process.argv[2])
    const {roleRouters}=await start()
    await api('runtimes/programs','POST',{})
    const meta={baseUrl:service.baseUrl,name:'传输核对',wireApi:'chat'}
    const {provider}=await api(base+'/connect','POST',{...meta,model,secret:token})
    const chief=roleRouters.chief
    const turn={instructions:'只在回环回答。',messages:[{role:'user',content:'确认时间。'}],sensitivity:'normal',tools:[]}
    assert.throws(()=>chief.resolveSdkModel(provider.id,model))
    answer=()=>JSON.stringify({ready:true})
    assert.deepEqual(await roleRouters.triage.generateStructured({
      instructions:'只返回结果。',context:'请判断',promptVersion:'1',purpose:'classify',schemaName:'status',sensitivity:'normal',
      output:z.object({ready:z.boolean()}).strict(),
    }),{ready:true})
    answer=()=> '已看到'
    const chunks=await Array.fromAsync(chief.streamTurn(turn))
    assert.deepEqual(chunks.map(c=>c.type),['text_delta','usage','done'])
    assert.equal(chunks[0].delta,'已看到')
    assert.equal(chunks[2].response.usage.totalTokens,56)
    const select=name=>body=>{
      const instruction=JSON.stringify(body.messages).replaceAll('\\"','"')
      const request=/"request":"([a-f\d-]+)"/u.exec(instruction)?.[1]
      assert(request)
      return JSON.stringify({request,name,arguments:{note:'本地'}})
    }
    const withTool={...turn,tools:[{name:'read_note',description:'读便笺',parameters:{type:'object'}}]}
    answer=select('read_note')
    const suggested=await chief.turn(withTool)
    assert.equal(suggested.toolCalls[0]?.name,'read_note')
    assert.equal(suggested.toolCalls.length,1)
    assert.deepEqual(JSON.parse(suggested.toolCalls[0].argumentsJson),{note:'本地'})
    answer=select('write_note')
    await assert.rejects(()=>chief.turn(withTool))
    answer=()=>token
    const leaked=[]
    await assert.rejects(async()=>{for await(const frame of chief.streamTurn(turn))leaked.push(frame)})
    assert.deepEqual(leaked,[])
    const controller=new AbortController()
    controller.abort()
    await assert.rejects(()=>chief.turn({...turn,signal:controller.signal}))
    assert.equal(service.seen.length,6)
    console.log('结构化、流式、仅本轮工具、未列工具、回显、预先中止和禁止 SDK 旁路已核对。')
    const arrived=Promise.withResolvers(),reply=Promise.withResolvers()
    answer=()=>{arrived.resolve();return reply.promise}
    const late=chief.turn(turn)
    await Promise.race([arrived.promise,new Promise((_,fail)=>setTimeout(()=>fail(Error('无回环请求')),6000).unref())])
    await api(base+'/'+provider.id+'?revision='+provider.revision,'DELETE')
    reply.resolve('已删除的连接不得提交答案')
    await assert.rejects(late)
    console.log('在途移除凭据之后，旧回合的回答没有交给上层。')
    clean()
  }finally{await stop();service.close()}
}
await main()
