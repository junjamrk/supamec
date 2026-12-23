import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { base,lab,launcher,quote,realPi } from './key-lab.mjs'
import { guardCli } from './guard-cli.mjs'
import { wireLab } from './wire-lab.mjs'

export function guardedProgram(bin,path,which,port){
  const exe=realpathSync(path)
  assert(exe.startsWith('/private/tmp/'))
  guardCli(bin+'/'+which,port)
  const login=which==='codex'?'if [ "$1" = login ]; then echo "Not logged in" >&2; exit 1; fi':
    'if [ "$1" = auth ]; then echo \x27{"loggedIn":false}\x27; exit 1; fi'
  launcher(bin,which,login+'\nexec '+quote(exe)+' "$@"')
}

async function main(){
  const [wire,cli,pi,mode]=process.argv.slice(2)
  const isFallback=mode==='fallback'
  const program=wire==='anthropic'?'claude-code':'codex'
  const expected=isFallback?'pi':program
  let during=0,issue
  const service=await wireLab(wire,{onRequest(){
    try{core.clean();during++}catch(e){issue=e}
  }})
  const core=await lab([service])
  const {api,bin,start,ask,stop,clean}=core
  try{
    if(pi!=='-')realPi(bin,pi)
    if(!isFallback)guardedProgram(bin,cli,program==='codex'?'codex':'claude',service.port)
    await start()
    const row=(await api('runtimes/programs','POST',{})).programs.find(p=>p.id===program)
    console.log('已隔离订阅',program,row.state,row.version)
    assert.equal(row.state,isFallback?'not_installed':'signed_out')
    const input={name:'临时接口',wireApi:wire,baseUrl:service.baseUrl,model:service.model,secret:service.token}
    const result=await api(base+'/connect','POST',input)
    assert.equal(result.agent,expected)
    assert.equal(result.provider.agent,expected)
    assert.equal(result.provider.defaultModel,service.model)
    console.log('试答已成功',wire,expected)
    const answer=await ask('周三可以发稿吗？')
    assert.equal(answer.stoppedReason,'completed')
    assert(answer.answer==='周三可以先看排版。')
    const rows=(await api('models/usage')).items.filter(r=>r.provider===result.provider.id)
    console.log('收到答复及回执',rows.map(x=>[x.program,x.purpose,x.outcome,x.input,x.output]))
    assert(rows.every(row=>row.program===expected&&row.outcome==='ok'))
    assert.deepEqual(rows.map(row=>row.purpose).sort(),['chief','chief_mode','provider_test'])
    assert.deepEqual(service.requests.map(x=>x.label),['test','mode','chat'])
    assert.deepEqual(service.unexpected,[])
    assert(service.requests.every(x=>x.model===service.model))
    assert.equal(during,3)
    if(issue)throw issue
    clean()
  }finally{
    console.log('端点观察',service.requests.slice(0,6),'其他请求',service.unexpected.slice(0,4))
    await stop()
    service.close()
  }
}
if(import.meta.main)await main()
