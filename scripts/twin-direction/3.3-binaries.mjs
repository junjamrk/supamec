import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { codexIdentity } from '../../core/runtime/programs/codex-identity.ts'
import { spawnWithProtectedSettings } from '../../core/runtime/programs/launch.ts'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { chmodSync, lstatSync, readdirSync, realpathSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isolate } from '../connect-reading/core.mjs'
import { guardCli } from './guard-cli.mjs'
import { install,seed,find } from './install-lab.mjs'

async function binary(id) {
  assert.match(realpathSync(process.env.HOME),/^\/private\/tmp\//)
  const core=await isolate()
  const {api,home,stateDir,stop}=core
  const folder=join(stateDir,'programs',id)
  const {wrapped}=guardCli(folder+'/')
  const files=[['.codex','config.toml','# 仅隔离数据\n'],['.claude','settings.json','{}\n']]
  for(const [dir,name,data] of files){
    mkdirSync(join(home,dir))
    writeFileSync(join(home,dir,name),data)
  }
  const initialized=process.argv.includes('initialized')
  const installationId=crypto.randomUUID()
  if(initialized)writeFileSync(join(home,'.codex','installation_id'),installationId+'\n')
  if(process.argv.includes('identity')){
    assert(initialized)
    chmodSync(join(home,'.codex','installation_id'),0o644)
  }
  const layout=process.argv.includes('layout')
  if(layout)for(const d of ['.tmp/.staging','skills/.system','log','sessions','tmp/arg0','plugins','tmp'])mkdirSync(join(home,'.codex',d),{recursive:true})
  const existing=readdirSync(join(home,'.codex'),{recursive:true}).sort()
  try{
    await core.start({profile:'full'})
    assert.equal(find(await api('runtimes/programs'),id).state,'not_installed')
    seed(core,id)
    const first=find(await api(install,'POST',{id}),id)
    console.log(id,first,'临时目录内容',files.map(([dir])=>readdirSync(join(home,dir))))
    const expected={codex:'0.179.0','claude-code':'2.1.356',antigravity:'1.6.2'}
    assert.equal(first.version,expected[id])
    assert.equal(first.state,id==='antigravity'?'ready':'signed_out')
    if(id!=='antigravity'){
      const acp=join(folder,'bin',id==='codex'?'codex-acp':'claude-agent-acp')
      const init={jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:1,clientCapabilities:{}}}
      const blank=process.argv.includes('blank')
      const launchHome=blank?join(core.root,'adapter'):home
      if(blank)mkdirSync(launchHome)
      const sqlite=join(core.root,'sqlite')
      if(process.argv.includes('sqlite'))mkdirSync(sqlite)
      const separate=join(core.root,'separate')
      if(process.argv.includes('separate'))mkdirSync(separate)
      const identity=id==='codex'?await codexIdentity(join(folder,'bin','codex'),acp):undefined
      if(id==='codex')assert(identity?.assistant())
      const result=spawnWithProtectedSettings(identity?.assistant)(acp,[],{env:{
        HOME:launchHome,TMPDIR:core.root,PATH:core.bin,
        ...process.argv.includes('sqlite')?{CODEX_SQLITE_HOME:sqlite}:{},
        ...process.argv.includes('separate')?{CODEX_HOME:separate}:{},
        ...id==='codex'?{CODEX_PATH:join(folder,'bin','codex')}:{CLAUDE_CODE_EXECUTABLE:join(folder,'bin','claude')},
        DISABLE_AUTOUPDATER:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',NO_BROWSER:'1',
      },timeout:5000,killSignal:'SIGKILL'})
      const frames=[]
      const closed=once(result,'close')
      let bytes=0,diagnostics=''
      result.stderr.on('data',part=>{bytes+=part.length;diagnostics+=String(part).slice(0,1600)})
      if(id==='codex'){
        const fresh=launchHome!==home||!process.argv.includes('identity')
        assert.equal(result.spawnargs.some(x=>x.includes('allow file-write-data')), !fresh)
      }
      result.stdin.write(JSON.stringify(init)+'\n')
      for await(const line of createInterface({input:result.stdout})){
        const frame=JSON.parse(line)
        frames.push(frame)
        if(frame.id===1)break
      }
      result.stdin.end()
      const [code]=await closed
      console.log('转接握手',code,frames.map(f=>[f.id,f.result?.protocolVersion]),'标准错误字节',bytes)
      if(frames[0]?.error)console.log('拒绝',frames[0].error.code,String(frames[0].error.message).slice(0,290),diagnostics.slice(0,1400))
      if(process.argv.includes('sqlite'))console.log('独立状态文件',readdirSync(sqlite))
      if(process.argv.includes('separate'))console.log('程序启动时自行创建',readdirSync(separate,{recursive:true}).slice(0,42))
      assert(frames.some(f=>f.id===1&&f.result?.protocolVersion===1),'转接程序没有接受初始化')
      if(identity){
        const bundle=join(folder,'node_modules/@agentclientprotocol/codex-acp/dist/index.js')
        const old=readFileSync(bundle)
        writeFileSync(bundle,old)
        assert.equal(identity.assistant(),false)
        assert.equal(identity.reader(),true)
        console.log('观察到转接文件重写，进程兼容例外已撤回')
      }
    }
    const ino=lstatSync(folder).ino
    await stop()
    await core.start({profile:'full'})
    assert.equal(find(await api('runtimes/programs'),id).version,first.version)
    assert.equal((await api('models/usage')).items.length,0)
    assert.equal(lstatSync(folder).ino,ino)
    assert(wrapped.length>=(id==='antigravity'?2:5),'版本与登录检查没有全部隔离')
    console.log('只读且禁网的探测进程数',wrapped.length)
    for(const [dir,name,data] of files){
      if(initialized&&dir==='.codex'){
        assert.deepEqual(readdirSync(join(home,dir),{recursive:true}).sort(),existing)
        if(!layout)assert.deepEqual(readdirSync(join(home,dir)).sort(),[name,'installation_id'])
        assert.equal(readFileSync(join(home,dir,'installation_id'),'utf8'),installationId+'\n')
      }else assert.deepEqual(readdirSync(join(home,dir)),[name])
      assert.equal(readFileSync(join(home,dir,name),'utf8'),data)
    }
    console.log(id,'未登录、未调用任何模型。重启仍可探测，两个合成目录未改。')
  }finally{
    await stop()
    assert.match(realpathSync(core.root),/^\/private\/tmp\/supamec-twin\.[^/]+\/isolation\.[^/]+\/tmp\/reading-core-/)
    rmSync(core.root,{recursive:true,force:true})
  }
}

function guarded(){
  assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
  let errors=0
  for(const id of process.argv.slice(4).length?process.argv.slice(4).filter(x=>!['blank','sqlite','separate','initialized','layout','identity'].includes(x)):['codex','claude-code','antigravity']){
    const r=spawnSync(process.execPath,[fileURLToPath(import.meta.url),...process.argv.slice(2,4),id,'inside',...process.argv.slice(4).filter(x=>['blank','sqlite','separate','initialized','layout','identity'].includes(x))],{stdio:'inherit',timeout:90000})
    if(r.status!==0){console.log(id,'退出',r.status,r.signal);errors++}
  }
  assert.equal(errors,0)
}
if(process.argv[5]==='inside')await binary(process.argv[4])
else guarded()
