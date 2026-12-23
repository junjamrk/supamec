import assert from 'node:assert/strict'
import { existsSync, readdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { ProviderKeychain } from '../../core/model/provider-keychain.ts'
import { peer,model } from './pi-peer.mjs'
import { base,lab,realPi,tempSecret } from './key-lab.mjs'

async function main(){
  const token=tempSecret(),replacement=tempSecret()
  let response='OK'
  const service=await peer(()=>response,token)
  const other=await peer('OK',replacement)
  const core=await lab([service,other])
  const {api,home,bin,start,stop,stateDir,temporaryKeychain,clean,config}=core
  const vault=new ProviderKeychain(stateDir,temporaryKeychain)
  const file=join(stateDir,'providers.json')
  const path=base+'/connect'
  const input={name:'回环',baseUrl:service.baseUrl,wireApi:'chat',secret:token}
  const {secret,...meta}=input
  try{
    await start()
    const noAgent=await api(path,'POST',input,409)
    assert.equal(noAgent.code,'program_unavailable')
    assert.equal(service.queries.length+service.seen.length,0)
    assert(!existsSync(file))
    realPi(bin,process.argv[2])
    await api('runtimes/programs','POST',{})
    for(const patch of [{name:token},{baseUrl:service.baseUrl+'/'+token},{model:token},
      {baseUrl:'https://bad.example?api_key='+token},{baseUrl:'http://10.0.0.1/v1'},
      {model:'-bad-option'},{secret:replacement}]){
      const result=await api(path,'POST',{...input,...patch},400)
      core.scan.clean(JSON.stringify(result))
    }
    for(const unsupported of ['demo-embedding','demo-tiny','sample-3b','a-mini','text-tts']){
      assert.equal((await api(path,'POST',{...input,model:unsupported},409)).code,'model_unavailable')
    }
    assert.equal(service.seen.length+service.queries.length,0)
    assert(!existsSync(file))
    console.log('缺程序、密钥混入元数据、坏地址、坏密钥和不合格模型均未触发推理或写配置。')
    for(const answer of ['不承认',token,token.slice(0,4)+'\\u00'+token.charCodeAt(4).toString(16)+token.slice(5)]){
      response=answer
      const result=await api(path,'POST',{...input,model},502)
      assert.equal(result.code,'provider_invalid')
      assert(!existsSync(file))
      assert.equal((await api(base)).thinking,null)
      clean()
    }
    response='OK'
    const {provider}=await api(path,'POST',{...input,model})
    const {id,revision}=provider
    const read=()=>config().customProviders[0].authCommand.args[0]
    const old=read()
    assert(vault.get(old)===token)
    const state=await api(base)
    const bad=await api(path,'POST',{...input,secret:replacement},400)
    assert.equal(bad.code,'key_rejected')
    assert.deepEqual(await api(base),state)
    assert(vault.get(old)===token)
    const otherInput={baseUrl:other.baseUrl,model,wireApi:'chat',name:input.name,secret:replacement}
    const updated=await api(base+'/'+id,'PUT',{...meta,models:[model],revision,baseUrl:other.baseUrl})
    assert(!updated.keyStored && !vault.has(old))
    assert.equal((await api(base)).thinking,null)
    await api(base+'/test','POST',{id,revision,model},409)
    assert.equal(other.seen.length+other.queries.length,0)
    const active=await api(base+'/'+id,'PUT',{...meta,models:[model],revision:updated.revision,baseUrl:other.baseUrl,secret:replacement})
    const next=read()
    assert.notEqual(next,old)
    assert(vault.get(next)===replacement)
    await api(base+'/test','POST',{id,revision:active.revision,model})
    assert.equal(other.seen.length,1)
    renameSync(join(bin,'pi'),join(bin,'disabled'))
    await api(base+'/test','POST',{id,revision:active.revision,model},409)
    await api(path,'POST',otherInput,409)
    assert.equal(other.seen.length,1)
    assert.deepEqual(readdirSync(join(home,'.codex')),['config.toml'])
    assert.deepEqual(readdirSync(join(home,'.claude')),['settings.json'])
    clean()
    console.log('试答拒答、原文回显、转义回显均不落库。换址解绑、旧版本拒测、换钥匙和临时移走代理逐一通过。')
  }finally{await stop();service.close();other.close()}
}
await main()
