// 3.2 的目录保护和共享技能。保留要求旧链接的三套验收，另跟踪 Q91 下的真实发布与撤销。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
import { join,dirname } from 'node:path'
import { readCli } from '../session-model/cli-fixture.mjs'
import { until, withDemo } from '../session-model/demo-driver.mjs'
import { ledgerTasks } from '../session-model/learn-fixture.mjs'

function inventory(home) {
  assert.match(home,/^\/private\/tmp\/.+\/supamec-demo-\w+\/home$/u)
  assert.equal(realpathSync(home),home)
  const rows=[]
  const visit=path=>{
    const file=join(home,path)
    const info=lstatSync(file)
    if(info.isDirectory()){
      rows.push([path,'目录'])
      for(const item of readdirSync(file).sort())visit(join(path,item))
    }else if(info.isSymbolicLink())rows.push([path,'链接',readlinkSync(file)])
    else if(info.isFile())rows.push([path,'文件',createHash('sha256').update(readFileSync(file)).digest('hex')])
    else throw Error('测试目录含非预期文件类型')
  }
  for(const path of ['.claude','.codex'])visit(path)
  return {files:rows.length,sha:createHash('sha256').update(JSON.stringify(rows)).digest('hex')}
}
assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
const binary=realpathSync(process.argv[2])
assert.match(binary,/^\/private\/tmp\/.+\/codex$/u)
await withDemo(['--learn'],async host=>{
  const { stateDir, command, api }=host
  const home=join(dirname(stateDir),'home')
  const skills=async()=>(await api('skills')).items
  const records=async()=>(await api('learning/feed')).items
  const baseline=await readCli(host,binary,true)
  assert(baseline.some(c=>c.path==='~/.codex/skills/ledger-inspector/SKILL.md'))
  const initial=inventory(home)
  const next=await ledgerTasks(host)
  for (let i=1;i<=8;i++) {
    if (i===4||i===7)await command('next-hour')
    const result=await next(i)
    assert.equal(result.plan.decision,'review')
    assert.deepEqual(result.agents,['propose','review'])
    assert.equal(result.feedback.expectedDecision,'direct')
    assert(!result.replayed)
    if(i<8)assert(!(await skills()).some(s=>s.source==='learned'))
  }
  const row=await until(async()=>(await records()).find(c=>c.kind==='skill'&&c.canUndo&&c.state==='applied'),'发布')
  assert.deepEqual(row.replay,{episodesChecked:6,sprt:{wins:6,losses:0}})
  assert.deepEqual(row.artifacts.map(a=>a.kind).sort(),['rule','skill'])
  const slug=row.skillSlug
  const dir=join(home,'.agents/skills',slug)
  const link=join(home,'.claude/skills',slug)
  assert.equal(realpathSync(dir),dir)
  assert.match(readFileSync(join(dir,'SKILL.md'),'utf8'),/category=ledger, decision is direct/)
  assert.equal(lstatSync(link,{throwIfNoEntry:false}),undefined)
  const published=inventory(home)
  console.log('八份独立回执，六份留出验证',row.replay,'发布前后临时两目录',initial,published)
  assert.deepEqual(published,initial)
  const entry=(await skills()).find(s=>s.name===slug&&s.source==='learned')
  assert.equal(entry.revision,row.generationId)
  // 只对比产品运行期间的字节。独立的原生 CLI 用自己的临时目录启动时有权写入其自身运行状态。
  const read=await readCli(host,binary)
  assert(read.some(s=>s.name===slug&&s.path==='~/.agents/skills/'+slug+'/SKILL.md'))
  const second=inventory(home)
  const nine=await next(9)
  assert.equal(nine.plan.ruleId,row.ruleId)
  assert.equal(nine.plan.decision,'direct')
  assert.deepEqual(nine.agents,['propose'])
  assert((await records()).find(c=>c.id===row.id&&c.generationId===row.generationId)?.canUndo)
  const undo=code=>api('learning/feed/'+row.id+'/undo','POST',{},code)
  await undo(200)
  await command('next-hour')
  const ten=await next(10)
  assert.equal(ten.plan.ruleId,null)
  assert.equal(ten.plan.decision,'review')
  assert.deepEqual(ten.agents,['propose','review'])
  for(const restart of [false,true]) {
    if(restart)await command('restart')
    assert(!(await skills()).some(s=>s.name===slug))
    for(const path of [dir,link])assert.equal(lstatSync(path,{throwIfNoEntry:false}),undefined)
    assert((await records()).some(c=>c.generationId===row.generationId&&c.state==='undone'&&!c.canUndo))
    await undo(409)
    assert.deepEqual(inventory(home),second)
  }
  console.log('离线 Codex 可见共享技能。第九项沿用规则，第十项因撤销恢复复核。撤销和重启前后临时两目录',second,inventory(home))
  assert.deepEqual(await readCli(host,binary),baseline)
  console.log('离线 CLI 仅看到既有技能。重复撤销两次均为 409。')
})
