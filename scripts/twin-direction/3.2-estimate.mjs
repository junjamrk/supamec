import assert from 'node:assert/strict'
import { base,lab,realPi,tempSecret } from './key-lab.mjs'
import { peer,model } from './pi-peer.mjs'
import { installLoopbackPi } from './loopback-pi.mjs'
import { startFixture } from '../connect-reading/fixture-server.mjs'

async function missing(){
  const secret=tempSecret()
  const reply='图纸没有变化。'
  const respond=body=>{
    const content=body.messages.at(-1).content
    const text=Array.isArray(content)?content.map(x=>x.text).join(''):content
    assert(text.includes('图纸变了吗')||text.trim()==='OK')
    return text.includes('图纸变了吗')?reply:'OK'
  }
  const actual=!!process.argv[2]
  const backend=actual?await peer(respond,secret,{report:false}):
    await startFixture({respond,report:false,authorize:req=>req.headers.authorization==='Bearer '+secret})
  const baseUrl=backend.baseUrl??backend.url
  const core=await lab([{token:secret}])
  const {api,start,stop,clean}=core
  try {
    if(actual)realPi(core.bin,process.argv[2])
    else installLoopbackPi(core.bin,[baseUrl])
    const {roleRouters}=await start()
    await api('runtimes/programs','POST',{})
    const link=await api(base+'/connect','POST',{baseUrl,name:'用量未返回',wireApi:'chat',model,secret})
    const turn={instructions:'只读。',messages:[{role:'user',content:'图纸变了吗？'}],tools:[],sensitivity:'normal'}
    const result=await roleRouters.chief.turn(turn)
    const report=await api('models/usage')
    const calls=report.items.filter(r=>r.provider===link.provider.id)
    assert.equal(result.text,reply)
    assert.equal(calls.length,2)
    console.log(actual?'实际 Pi':'Pi 协议替身','提供方未给用量，返回值和数据库',result.usage,calls.map(({measurement,input,output,cached,charged,costUsd})=>({measurement,input,output,cached,charged,costUsd})))
    assert(calls.every(r=>r.measurement==='estimated'&&r.input>0&&r.output>0&&r.charged===r.input+r.output))
    assert.equal(calls[0].output,Math.ceil(Buffer.byteLength(reply)/3))
    assert.equal(result.usage.totalTokens,calls[0].charged)
    assert.equal(report.totals.measured,0)
    assert.equal(report.totals.estimated,2)
    await stop()
    await start()
    assert.deepEqual((await api('models/usage')).items,report.items)
    clean()
  }finally{await stop();await backend.close()}
}
await missing()
