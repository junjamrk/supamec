import assert from 'node:assert/strict'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isolate } from '../connect-reading/core.mjs'
import { configurePi, peer, provider, model } from './pi-peer.mjs'
import { install, seed, find } from './install-lab.mjs'

async function main(){
  const local=await peer('安装后可以回答。','1')
  const core=await isolate({allow:[local.baseUrl]})
  const {api,home,stateDir,start,stop,bin}=core
  const folder=join(stateDir,'programs','pi')
  const call=()=>api(install,'POST',{id:'pi'})
  const initialPath=process.env.PATH
  try{
    await start({profile:'full'})
    const before=find(await api('runtimes/programs'))
    assert.equal(before.state,'not_installed')
    assert.deepEqual(readdirSync(bin),['git'])
    seed(core,'pi')
    const [a,b]=await Promise.all([call(),call()])
    const main=join(folder,'bin/pi'),adapter=join(folder,'bin/pi-acp')
    for(const result of [a,b]){
      const pi=find(result)
      console.log('安装结果',pi)
      assert.equal(pi.state,'signed_out')
      assert.equal(pi.version,'1.11.0')
      // Q88/Q90：装进产品目录的程序不在 PATH 上，登录命令要能直接粘进终端，所以只有这一个字段
      // 带状态目录，而且按整条命令逐字核对。其余字段照旧不得出现状态目录。
      assert.deepEqual(pi.action,{kind:'login',command:"'"+main+"'"})
      const other=JSON.parse(JSON.stringify(result))
      for(const row of other.programs)delete row.action?.command
      assert(!JSON.stringify(other).includes(stateDir))
      assert(!pi.canRead)
    }
    assert.equal(lstatSync(folder).mode&0o777,0o700)
    for(const path of [main,adapter]){
      const stat=lstatSync(path)
      assert(stat.isFile()&&!stat.isSymbolicLink())
      assert.equal(stat.mode&0o777,0o700)
    }
    const first=lstatSync(folder)
    const text=readFileSync(main)
    await call()
    assert.equal(lstatSync(folder).ino,first.ino)
    assert.deepEqual(readFileSync(main),text)
    assert.deepEqual(readdirSync(join(stateDir,'programs')),['pi'])
    assert.deepEqual(readdirSync(bin),['git'])
    assert.equal(process.env.PATH,initialPath)
    assert.equal((await api('models/connections')).thinking,null)
    assert.equal((await api('models/usage')).items.length,0)
    assert.equal(local.seen.length,0)
    await stop()
    configurePi(join(home,'.pi/agent'),local.baseUrl,'$PI_OFFLINE')
    await start({profile:'full'})
    const ready=find(await api('runtimes/programs'))
    assert.equal(ready.state,'ready')
    assert(ready.specId)
    await api('models/connections/uses','PUT',{purpose:'thinking',selected:{kind:'program',id:'pi',model:provider+'/'+model},subscriptionAcknowledged:true})
    const answer=await api('chief/ask','POST',{requestId:crypto.randomUUID(),question:'可以说话吗？',mainConversation:true})
    console.log('产品内程序和转接重启后',ready.state,answer.stoppedReason,answer.answer)
    assert.equal(answer.answer.trim(),'安装后可以回答。')
    assert(local.seen.length>0)
    assert.deepEqual(local.seen.flatMap(b=>b.tools??[]),[])
    for(const name of ['.claude','.codex','.npm','.npmrc'])assert(!existsSync(join(home,name)),name)
    console.log('空主目录没有外部程序和 npm，重复点击只装一次，无安装脚本、全局 PATH、选用或用量变化。')
  }finally{await stop();local.close()}
}
await main()
