import { spawn } from 'node:child_process'
import { mkdirSync,realpathSync,writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { once } from 'node:events'
import { configureKey } from '../../core/runtime/programs/key.ts'
import { programTable } from '../../core/runtime/programs/catalog.ts'
import { wireLab } from './wire-lab.mjs'
import { leakCheck } from '../connect-reading/scan.mjs'

async function main(){
  const program=realpathSync(process.argv[2])
  assert(program.startsWith('/private/tmp/'))
  const local=await wireLab('responses',{onRequest(body){const tool=body.tools?.find(t=>t.name==='message_user'); if(tool)console.log('内建消息的描述',tool.description.slice(0,285))}})
  const options=process.argv.slice(3)
  const profile='(version 1)(allow default)(deny network*)(allow network-outbound (remote tcp "localhost:'+local.port+'"))'+
    '(deny file-read* file-write* (subpath "/Users"))'+
    '(deny mach-lookup (global-name "com.apple.securityd.xpc") (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd"))'
  const sb=(options.includes('ip')?profile.replace('remote tcp','remote ip'):profile)+(options.includes('bind')?'(allow network-bind (local ip "localhost:*"))(allow network-inbound (local ip "localhost:*"))':'')
  const cwd=join(process.env.HOME,'check')
  mkdirSync(cwd)
  const reader={...programTable.find(row=>row.id==='codex').oneShot,command:program,searchPath:cwd}
  const args=[...reader.args]
  const env=configureKey(cwd,reader,{wireApi:'responses',baseUrl:local.baseUrl,secret:local.token},local.model,args)
  if(options.includes('known'))args[args.indexOf(local.model)]='gpt-5.4'
  if(options.includes('plain'))args.splice(args.indexOf('--json'),1)
  if(options.includes('config'))args.splice(args.indexOf('--ignore-user-config'),1)
  if(options.includes('trace'))env.RUST_LOG='codex_core::client=debug,codex_api=debug,codex_client=debug'
  if(options.includes('proxyoff'))env.NO_PROXY=env.no_proxy='localhost,127.0.0.1'
  if(options.includes('system'))env.PATH='/usr/bin:/bin'
  if(options.includes('net'))env.RUST_LOG='reqwest=trace,hyper_util=debug,hyper=debug,tower=debug'
  if(options.includes('loopback'))env.OPENAI_BASE_URL=local.baseUrl
  if(options.includes('runner'))args.push('-c','model_providers.supamec.supports_websockets=false')
  if(options.includes('quiet'))for(const feature of ['multi_agent','multi_agent_v2','view_image','apps','goals','tool_suggest','external_agent_memory_import'])
    args.push('-c','features.'+feature+'=false')
  if(options.includes('immediate'))args.push('-c','features.defer_async_user_messaging=false')
  if(options.includes('batch'))args.push('-c','features.command_sessions_world_state=false')
  if(options.includes('disable'))args.unshift('--disable','defer_async_user_messaging')
  if(options.includes('schema')){
    const p=join(cwd,'out.json')
    writeFileSync(p,JSON.stringify({type:'object',properties:{text:{type:'string'}},required:['text'],additionalProperties:false}))
    args.push('--output-schema',p)
  }
  for(const key of options.filter(x=>x.startsWith('without=')))for(const name of key.slice(8).split(','))args.unshift('--disable',name)
  args.push('-')
  const scan=leakCheck([local.token])
  try{
    const child=spawn('/usr/bin/sandbox-exec',['-p',sb,program,...args],{cwd,env,timeout:12000,stdio:'pipe'})
    const exit=once(child,'close')
    let stdout='',stderr=''
    child.stdout.on('data',c=>stdout+=c)
    child.stderr.on('data',c=>stderr+=c)
    child.stdin.on('error',()=>{})
    child.stdin.end('只回答 OK。')
    const status=await exit
    scan.clean(stdout)
    scan.clean(stderr)
    scan.files(cwd)
    console.log('退出',status,'建连',local.contacts(),'端点记录',local.requests,'其他',local.unexpected)
    console.log('诊断',stderr.slice(0,3200),'返回',stdout.slice(0,1200))
    assert.equal(status[0],0)
    assert.equal(local.requests.length,1)
    assert.deepEqual(local.requests.flatMap(r=>r.tools),[])
  }finally{local.close()}
}
await main()
