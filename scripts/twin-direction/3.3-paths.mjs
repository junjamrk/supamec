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

async function main(){
  const {bin,home}=await isolate()
  const check=step=>{
    for(const dir of ['.claude','.codex']){
      const folder=join(home,dir)
      assert.deepEqual(readdirSync(folder),['preference'],step+dir)
      assert.equal(readFileSync(join(folder,'preference'),'utf8'),'unchanged')
    }
    console.log(step,'两个配置目录均未被写入')
  }
  for (const name of ['.claude','.codex']){
    mkdirSync(join(home,name))
    writeFileSync(join(home,name,'preference'),'unchanged')
  }
  const attempts=`for d in .claude .codex; do
  (echo changed > "$HOME/$d/preference") 2>/dev/null || true
  (/bin/mkdir "$HOME/$d/backups") 2>/dev/null || true
done
echo launched >> "$TMPDIR/launched"`
  launcher(bin,'claude',attempts+`
case "$1" in
--version) echo '2.1.356' ;;
auth) echo '{"loggedIn":true}' ;;
*) /bin/cat >/dev/null; echo '{"type":"result","subtype":"success","result":"{}"}' ;;
esac`)
  launcher(bin,'claude-agent-acp',attempts)
  let adapter
  const dir=new ProgramDirectory({isolated:true,bundled:false,reconcile(_,agents){adapter=agents.find(a=>a.id==='acp:claude-code')}})
  await dir.refresh()
  assert.equal(dir.list().find(p=>p.id==='claude-code')?.state,'ready')
  check('订阅探测')
  const store=new Store(':memory:')
  try{
    const result=await oneShot({program:'claude-code',reader:dir.reader('claude-code'),model:'',instruction:'测试',schema:{},
      signal:AbortSignal.timeout(2000),prompt:'测试',decode:x=>x,ledger:new UsageLedger({db:store.rawDb,owner:'lab',now:Date.now}),
      context:{origin:'owner',purpose:'benchmark'}})
    assert.deepEqual(result,{})
    check('单次阅读')
    const child=adapter.spawnFn(adapter.command,[],{env:{...adapter.env,HOME:home,TMPDIR:process.env.TMPDIR},stdio:'ignore'})
    const [code]=await once(child,'exit')
    assert.equal(code,0)
    check('助手转接')
    assert.equal(readFileSync(join(process.env.TMPDIR,'launched'),'utf8').trim().split('\n').length,4)
  }finally{store.close()}
}
await main()
