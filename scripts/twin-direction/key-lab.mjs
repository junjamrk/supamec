import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isolate } from '../connect-reading/core.mjs'
import { leakCheck } from '../connect-reading/scan.mjs'

export const base='models/connections'
export const tempSecret=()=>randomBytes(32).toString('hex')
export const quote=arg=>"'"+arg.replaceAll("'","'\\''")+"'"
export function launcher(bin,id,body){
  writeFileSync(join(bin,id),'#!/bin/sh\nset -eu\n'+body+'\n',{flag:'wx',mode:0o700})
}
export function realPi(bin,path){
  const cli=realpathSync(path)
  assert(cli.startsWith('/private/tmp/'))
  launcher(bin,'pi','exec '+quote(process.execPath)+' '+quote(cli)+' "$@"')
}
export async function lab(peers,extra=[]){
  // Core 的网络只能到自己的端口。连接目录和推理由子代理发起。
  const core=await isolate()
  const {root,home,api,stateDir}=core
  const temporaryKeychain={password:tempSecret(),path:join(root,'ephemeral.keychain')}
  const scan=leakCheck(peers.map(p=>p.token).concat(extra,temporaryKeychain.password))
  const sentinels=['.codex','.claude'].map(dir=>{
    mkdirSync(join(home,dir),{mode:0o700})
    const path=join(home,dir,dir==='.codex'?'config.toml':'settings.json')
    const initial=Buffer.from(dir==='.codex'?'# 合成配置\n':'{"fixture":"本轮隔离"}\n')
    writeFileSync(path,initial,{flag:'wx'})
    return {path,initial}
  })
  const start=(options={})=>core.start({profile:'full',temporaryKeychain,...options})
  const clean=()=>{
    assert.deepEqual(readdirSync(join(home,'.claude')),['settings.json'])
    assert.deepEqual(readdirSync(join(home,'.codex')),['config.toml'])
    for(const {path,initial} of sentinels)assert.deepEqual(readFileSync(path),initial)
    scan.ps()
    const n=scan.files(root)
    console.log('临时钥匙串和目录内的文件无明文，进程参数无密钥，两个哨兵逐字节一致。文件数',n)
  }
  const ask=question=>api('chief/ask','POST',{requestId:crypto.randomUUID(),question,mainConversation:true})
  return {...core,start,clean,ask,temporaryKeychain,scan,config:()=>JSON.parse(readFileSync(join(stateDir,'providers.json')))}
}
