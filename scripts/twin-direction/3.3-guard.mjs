import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isolate } from '../connect-reading/core.mjs'
import { launcher } from './key-lab.mjs'
import { install,seed,find } from './install-lab.mjs'

async function main(){
  const core=await isolate()
  const {api,bin,home,stateDir,start,stop}=core
  const root=join(stateDir,'programs')
  const folder=join(root,'pi')
  const refresh=()=>api('runtimes/programs','POST',{})
  const paths=()=>[...readdirSync(bin),...readdirSync(home)]
  try{
    await start({profile:'full'})
    const files=paths()
    for(const data of [{id:'../pi'},{id:'x'},{id:'pi',args:['-g']},{id:'pi',url:'http://127.0.0.1'},{id:'pi',path:'dummy'},{id:'pi',shell:true}]){
      await api(install,'POST',data,400)
    }
    const request=globalThis.fetch
    try{
      globalThis.fetch=(url,init)=>request(url,{...init,headers:{...init.headers,'x-mec-untrusted':'1'}})
      await api(install,'POST',{id:'pi'},403)
    }finally{globalThis.fetch=request}
    assert(!existsSync(root))
    const outside=join(core.root,'elsewhere')
    mkdirSync(outside)
    symlinkSync(outside,root,'dir')
    await api(install,'POST',{id:'pi'},503)
    assert.deepEqual(readdirSync(outside),[])
    renameSync(root,join(stateDir,'fake'))
    await api(install,'POST',{id:'pi'},503)
    assert.deepEqual(readdirSync(root),[])
    const cache=join(stateDir,'program-cache')
    writeFileSync(join(cache,'agy-darwin-'+process.arch+'.tgz'),'bad archive')
    await api(install,'POST',{id:'antigravity'},503)
    assert.deepEqual(readdirSync(root),[])
    assert.deepEqual(paths(),files)
    console.log('不可信调用、传入路径、参数和命令、外部链接、无包、假包都拒绝。半成品不参加探测。')
    const cli=join(bin,'pi')
    launcher(bin,'pi','if [ "$1" = --version ];then echo "pi 1.0.0";else echo "provider model context";echo "local test 123";fi')
    const old=readFileSync(cli)
    assert.equal(find(await refresh()).state,'too_old')
    writeFileSync(cli,old.toString().replace('provider model context','No models available'))
    const signedOut=readFileSync(cli)
    console.log('已有但尚未登录的旧版本',find(await refresh()).state)
    assert.equal(find(await refresh()).state,'too_old')
    assert.deepEqual(readFileSync(cli),signedOut)
    writeFileSync(cli,old)
    seed(core,'pi')
    const joined=await Promise.all([api(install,'POST',{id:'pi'}),refresh()])
    const updated=find(joined[0])
    console.log('旧版本保留、产品版本可用',updated)
    assert.equal(updated.version,'1.11.0')
    assert.equal(updated.state,'signed_out')
    assert.deepEqual(readFileSync(cli),old)
    assert.deepEqual(readdirSync(root),['pi'])
    const exe=join(folder,'bin/pi')
    const original=readFileSync(exe)
    const canary=join(core.root,'executed')
    writeFileSync(exe,'#!/bin/sh\necho wrong > '+canary+'\necho 1.12.9\n')
    assert.equal(find(await refresh()).state,'too_old')
    assert(!existsSync(canary))
    await api(install,'POST',{id:'pi'},503)
    assert(!existsSync(canary))
    writeFileSync(exe,original)
    renameSync(exe,exe+'-saved')
    symlinkSync(cli,exe)
    await api(install,'POST',{id:'pi'},503)
    assert(lstatSync(exe).isSymbolicLink())
    assert.deepEqual(readFileSync(cli),old)
    assert.equal((await api('models/usage')).items.length,0)
    console.log('重试可恢复。保留旧程序，替换过的启动文件和软链接均不执行、不覆盖。')
  }finally{await stop()}
}
await main()
