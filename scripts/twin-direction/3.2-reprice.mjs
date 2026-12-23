// 价格是请求发出时的价格。连接授权变化后不再交付旧答案。
import assert from 'node:assert/strict'
import { z } from 'zod'
import { base,lab,realPi,tempSecret } from './key-lab.mjs'
import { peer,model } from './pi-peer.mjs'

async function check(){
  const token=tempSecret(),second=tempSecret()
  let answer=()=> 'OK'
  const service=await peer(()=>answer(),token)
  const core=await lab([service],[second])
  const {api,start,stop,clean}=core
  try{
    realPi(core.bin,process.argv[2])
    const daemon=await start()
    await api('runtimes/programs','POST',{})
    const data={baseUrl:service.baseUrl,name:'计量边界',wireApi:'chat'}
    const {provider}=await api(base+'/connect','POST',{...data,model,secret:token})
    const turn={instructions:'仅限回环。',messages:[{role:'user',content:'确认颜色。'}],tools:[],sensitivity:'normal'}
    const active={kind:'provider',id:provider.id,model}
    await api(base+'/uses','PUT',{purpose:'reading',selected:active})
    let revision=provider.revision
    const update=async change=>{
      const next=await api(base+'/'+provider.id,'PUT',{...data,models:[model],revision,...change})
      assert.notEqual(next.revision,revision)
      revision=next.revision
    }
    const errors=[]
    const hold=async (change,kind)=>{
      const started=Promise.withResolvers(),release=Promise.withResolvers()
      answer=()=>{started.resolve();return release.promise}
      const reading=kind==='reading'
      const request=reading?daemon.readingModels().extract({
        purpose:'pricing',stage:'digest',instruction:'仅限回环',evidence:['核对'],output:z.object({ok:z.literal(true)}),tokens:64,
      },{sensitivity:'normal',source:'loop'}):daemon.roleRouters.chief.turn(turn)
      const result=request.then(value=>({value}),error=>({error}))
      try{
        await Promise.race([started.promise,new Promise((_,fail)=>setTimeout(()=>fail(Error('未抵达程序')),7000).unref())])
        await change()
      }finally{release.resolve(reading?'{"ok":true}':'蓝色')}
      return result
    }
    const price=n=>({costPerMillionInputTokens:n*1000000,costPerMillionOutputTokens:n*1000000})
    await update(price(1))
    for(const [kind,n] of [['chief',2],['reading',3]]){
      const result=await hold(()=>update(price(n)),kind)
      const row=(await api('models/usage')).items[0]
      console.log(kind,'只改价格',result.error?.kind??result.value?.status??result.value?.text,'原用量',row.charged,'原费率乘用量',row.costUsd)
      assert.equal(row.costUsd,56*(n-1))
      try{
        if(kind==='chief')assert.equal(result.value?.text,'蓝色')
        else assert.equal(result.value?.status,'answered')
      }catch(error){errors.push(error)}
    }
    const stale=await hold(async()=>{await update({secret:second});await update({secret:token})},'chief')
    assert(stale.error)
    console.log('同一连接换密钥再换回，也不交付旧答案。')
    const reading=await hold(()=>update({secret:second}),'reading')
    assert.equal(reading.value.status,'unavailable')
    assert.equal(reading.value.reason,'permission')
    assert.equal(service.seen.length,5)
    clean()
    if(errors.length)throw new AggregateError(errors)
    console.log('价格变更、密钥轮换分别复核通过。')
  }finally{await stop();service.close()}
}
await check()
