import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { isolate } from '../connect-reading/core.mjs'
import { launcher } from './key-lab.mjs'
import { ProgramDirectory } from '../../core/runtime/programs.ts'
import { oneShot } from '../../core/reading/one-shot.ts'
import { UsageLedger } from '../../core/model/usage.ts'
import { Store } from '../../core/storage/store.ts'

async function main(){
  const {bin,home}=await isolate()
  const folder=join(home,'.codex')
  mkdirSync(folder)
  const file=join(folder,'installation_id')
  const id=crypto.randomUUID()+'\n'
  writeFileSync(file,id)
  chmodSync(file,0o644)
  const check=step=>{
    assert.deepEqual(readdirSync(folder),['installation_id'])
    const unchanged=readFileSync(file,'utf8')===id
    console.log(step,'未核实版本不许改写安装标识',unchanged)
    assert(unchanged)
  }
  const attempts='(echo altered > "$HOME/.codex/installation_id") 2>/dev/null || true'
  launcher(bin,'codex',attempts+`
case "$1" in
--version) echo 'codex 0.179.0' ;;
login) exit 0 ;;
exec) /bin/cat >/dev/null; echo '{"type":"item.completed","item":{"type":"agent_message","text":"{}"}}'; echo '{"type":"turn.completed"}' ;;
*) exit 1 ;;
esac`)
  launcher(bin,'codex-acp',attempts)
  let adapter
  const dir=new ProgramDirectory({isolated:true,bundled:false,reconcile(_,agents){adapter=agents.find(a=>a.id==='acp:codex')}})
  await dir.refresh()
  assert.equal(dir.list().find(p=>p.id==='codex')?.state,'ready')
  check('探测')
  const child=adapter.spawnFn(adapter.command,[],{env:{...adapter.env,HOME:home,TMPDIR:process.env.TMPDIR},stdio:'ignore'})
  const [code]=await once(child,'exit')
  assert.equal(code,0)
  check('助手转接')
  const store=new Store(':memory:')
  try{
    const result=await oneShot({program:'codex',reader:dir.reader('codex'),model:'',instruction:'测试',schema:{},
      signal:AbortSignal.timeout(2000),prompt:'{}',decode:x=>x,ledger:new UsageLedger({db:store.rawDb,owner:'lab',now:Date.now}),
      context:{origin:'owner',purpose:'benchmark'}})
    assert.deepEqual(result,{})
    check('单次阅读')
  }finally{store.close()}
}
await main()
