// 用真实 Pi 跑同一组服务端用量。显式零、未给值和可推得的总数不得混淆。
import assert from 'node:assert/strict'
import { base,lab,realPi,tempSecret } from './key-lab.mjs'
import { peer,model } from './pi-peer.mjs'

async function main(){
  const token=tempSecret()
  const reply='工程图已经送达。'
  const samples=[
    ['推回输入',{completion_tokens:3,total_tokens:13},10,3],
    ['推回输出',{prompt_tokens:10,total_tokens:13},10,3],
    ['零输入',{prompt_tokens:0,completion_tokens:3},0,3],
    ['零输出',{prompt_tokens:10,completion_tokens:0},10,0],
    ['无输入',{completion_tokens:3},null,3],
    ['无输出',{prompt_tokens:10,completion_tokens:null},10,null],
    ['两项空缺',{},null,null],
    ['缓存计入输入',{prompt_tokens:10,completion_tokens:3,prompt_tokens_details:{cached_tokens:4}},10,3,4],
    ['总数不够',{total_tokens:2,completion_tokens:3},null,3],
    ['非计数资料',{prompt_tokens:8,completion_tokens:3,unrelated:token},8,3],
  ]
  let sample
  const service=await peer(()=>sample?reply:'OK',token,
    {report:()=>sample?sample[1]:{prompt_tokens:47,completion_tokens:9,total_tokens:56}})
  const core=await lab([service])
  const {api,start,stop,clean}=core
  try{
    realPi(core.bin,process.argv[2])
    const {roleRouters}=await start()
    await api('runtimes/programs','POST',{})
    const {provider}=await api(base+'/connect','POST',{baseUrl:service.baseUrl,name:'用量分项',wireApi:'chat',model,secret:token})
    const turn={instructions:'只读。',messages:[{role:'user',content:'工程图送到了吗？'}],tools:[],sensitivity:'normal'}
    const errors=[]
    for(const row of samples){
      sample=row
      const [name,,input,output,cached=0]=row
      const result=await roleRouters.chief.turn(turn)
      assert.equal(result.text,reply)
      const report=await api('models/usage')
      const calls=report.items.filter(r=>r.provider===provider.id)
      assert.equal(calls.length,service.seen.length)
      const r=calls[0]
      console.log(name,r.measurement,r.input,r.output,r.cached)
      try{
        assert.equal(r.measurement,input==null||output==null?'estimated':'measured',name)
        if(input==null)assert(r.input>0,name)
        else assert.equal(r.input,input,name)
        assert.equal(r.output,output??Math.ceil(Buffer.byteLength(reply)/3),name)
        assert.equal(r.cached,cached,name)
        assert.equal(r.charged,r.input+r.output,name)
        assert.equal(result.usage.inputTokens,r.input,name)
        assert.equal(result.usage.totalTokens,r.charged,name)
      }catch(e){errors.push(e)}
    }
    assert.equal(service.seen.length,samples.length+1)
    const before=await api('models/usage')
    await stop()
    await start()
    assert.deepEqual((await api('models/usage')).items,before.items)
    clean()
    if(errors.length)throw new AggregateError(errors,'提供方原始分项到用量账本')
    console.log('同一真实 Pi 逐次提交，试答加十轮，重启回读一致。')
  }finally{await stop();await service.close()}
}
await main()
