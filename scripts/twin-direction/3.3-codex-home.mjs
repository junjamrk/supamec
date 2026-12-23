import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { isolate } from '../connect-reading/core.mjs'
import { launcher } from './key-lab.mjs'
import { ProgramDirectory } from '../../core/runtime/programs.ts'
import { oneShot } from '../../core/reading/one-shot.ts'
import { UsageLedger } from '../../core/model/usage.ts'
import { Store } from '../../core/storage/store.ts'

// Q88：订阅复用程序自己的登录目录。Q91 只要求不改配置，安装标识由程序自己维护。
async function main(){
  const {bin,home}=await isolate()
  const folder=join(home,'.codex')
  mkdirSync(folder)
  const login='{"tokens":{"access_token":"lab"}}\n'
  const config='# 仅为测试\n'
  writeFileSync(join(folder,'auth.json'),login)
  writeFileSync(join(folder,'config.toml'),config)
  const seen=join(process.env.TMPDIR,'home.txt')
  const check=step=>{
    assert.equal(readFileSync(join(folder,'auth.json'),'utf8'),login,step)
    assert.equal(readFileSync(join(folder,'config.toml'),'utf8'),config,step)
    const where=readFileSync(seen,'utf8').trim().split('\n')
    assert(where.every(line=>line===folder),step+' 没有用本人的登录目录：'+where.join('、'))
    console.log(step,'复用本人的登录目录，配置与凭据未被产品改写')
  }
  // 程序自己在启动时重建安装标识。拒绝这次写入会连带拒绝刷新后的登录。
  const records=`printf '%s\\n' "\${CODEX_HOME:-$HOME/.codex}" >> ${JSON.stringify(seen)}
(echo "$$" > "\${CODEX_HOME:-$HOME/.codex}/installation_id") 2>/dev/null || true`
  launcher(bin,'codex',records+`
case "$1" in
--version) echo 'codex 0.180.0' ;;
login) exit 0 ;;
exec) /bin/cat >/dev/null; echo '{"type":"item.completed","item":{"type":"agent_message","text":"{}"}}'; echo '{"type":"turn.completed"}' ;;
*) exit 1 ;;
esac`)
  launcher(bin,'codex-acp',records)
  let adapter
  const dir=new ProgramDirectory({isolated:true,bundled:false,reconcile(_,agents){adapter=agents.find(a=>a.id==='acp:codex')}})
  await dir.refresh()
  assert.equal(dir.list().find(p=>p.id==='codex')?.state,'ready')
  check('探测')
  assert.deepEqual(readdirSync(folder).sort(),['auth.json','config.toml'],'版本与登录检查仍然只读')
  const child=adapter.spawnFn(adapter.command,[],{env:{...adapter.env,HOME:home,TMPDIR:process.env.TMPDIR},stdio:'ignore'})
  const [code]=await once(child,'exit')
  assert.equal(code,0)
  // macOS 拒绝嵌套沙盒，Codex 自己的沙盒才是助手的工具边界。
  assert.notEqual(child.spawnfile,'/usr/bin/sandbox-exec','Codex 助手不应再被外层沙盒包住')
  check('助手转接')
  const store=new Store(':memory:')
  try{
    const result=await oneShot({program:'codex',reader:dir.reader('codex'),model:'',instruction:'测试',schema:{},
      signal:AbortSignal.timeout(2000),prompt:'{}',decode:x=>x,ledger:new UsageLedger({db:store.rawDb,owner:'lab',now:Date.now}),
      context:{origin:'owner',purpose:'benchmark'}})
    assert.deepEqual(result,{})
    check('单次阅读')
  }finally{store.close()}
  assert.deepEqual(readdirSync(folder).sort(),['auth.json','config.toml','installation_id'])
  console.log('程序自己写回了安装标识，没有退回空目录')
}
await main()
