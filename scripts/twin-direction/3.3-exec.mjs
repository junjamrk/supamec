import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readFileSync,realpathSync,readdirSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { wireLab } from './wire-lab.mjs'
import { isolate } from '../connect-reading/core.mjs'
import { guardCli } from './guard-cli.mjs'
import { codexIdentity } from '../../core/runtime/programs/codex-identity.ts'
import { codexSubscription,programLaunch } from '../../core/runtime/programs/launch.ts'
import { configureKey } from '../../core/runtime/programs/key.ts'
import { programTable } from '../../core/runtime/programs/catalog.ts'
import { leakCheck } from '../connect-reading/scan.mjs'

// 回环参数由本次命令显式传入。专查只读目录下非交互入口是否也写安装标识。
async function main(){
  const service=await wireLab('responses')
  const core=await isolate()
  const program=realpathSync(process.argv[2])
  const {wrapped}=guardCli(program,service.port)
  const reader=programTable.find(p=>p.id==='codex').oneShot
  const cwd=core.workspace,dir=join(core.home,'.codex')
  mkdirSync(dir)
  const state=join(core.root,'state-db')
  mkdirSync(state)
  writeFileSync(join(dir,'config.toml'),'# 仅为测试\n')
  const args=[...reader.args]
  const env=configureKey(cwd,{...reader,searchPath:core.bin},{baseUrl:service.baseUrl,wireApi:'responses',secret:service.token},service.model,args)
  env.HOME=core.home
  const identity=await codexIdentity(program)
  assert(identity?.reader())
  const existing=process.argv.includes('initialized')
  const id=crypto.randomUUID()+'\n'
  const path=join(dir,'installation_id')
  if(existing){
    writeFileSync(path,id)
    chmodSync(path,0o644)
  }
  const subscription=codexSubscription(core.home,state,identity.reader)
  assert.equal(subscription.reuse,existing)
  Object.assign(env,subscription.env)
  args.push('-')
  const launch=programLaunch(program,args,core.home,subscription.reuse)
  try{
    const child=spawn(launch.command,launch.args,{cwd,env,timeout:14000,killSignal:'SIGKILL'})
    const closed=once(child,'close')
    let output='',problem=''
    child.stdout.on('data',p=>{output+=p})
    child.stderr.on('data',p=>{problem+=p})
    child.stdin.on('error',()=>{})
    child.stdin.end('只回答 OK。')
    const [code]=await closed
    const scan=leakCheck([service.token])
    scan.clean(output+problem)
    console.log(code,wrapped.length,service.requests.length,problem.slice(-600),output.slice(-400))
    if(!existing)assert.deepEqual(readdirSync(dir),['config.toml'])
    else {
      assert.deepEqual(readdirSync(dir).sort(),['config.toml','installation_id'])
      assert.equal(readFileSync(path,'utf8'),id)
      console.log('原生程序在有效标识上完成实际回环请求，标识和目录未改')
    }
    assert.equal(readFileSync(join(dir,'config.toml'),'utf8'),'# 仅为测试\n')
    assert.equal(code,0)
    assert.equal(service.requests.length,1)
    assert.equal(wrapped.length,1)
  }finally{service.close()}
}
await main()
