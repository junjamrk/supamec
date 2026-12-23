import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runHostTests } from '../../core/harness/coding-evidence.ts'
import { outcomeEvidenceSchema } from '../../core/evidence/outcome.ts'

assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
const examples=[
  {id:'tree_release',name:'order',code:0,body:`const order = [{at:2,id:'B'}, {at:1,id:'A'}, {at:2,id:'C'}]
const actual = order.sort((a,b)=>a.at-b.at).map(row=>row.id).join('')
check(actual, 'ABC')`},
  {id:'tree_canvas',name:'zoom',code:1,body:`const pointer = 64, factor = 2, offset = 16
const actual = pointer / factor - offset
check(actual, (pointer - offset) / factor)`}
]
const results=[]
for (const {id,name,code,body} of examples) {
  const dir=mkdtempSync(join(tmpdir(),'check-example-'))
  execFileSync('git',['init','--quiet','--initial-branch=codex/example'],{cwd:dir})
  mkdirSync(join(dir,'test'))
  const script='test/'+name+'.test.mjs'
  writeFileSync(join(dir,script),`import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
function check(actual,expected) {
  writeFileSync('observed.json',JSON.stringify({actual,expected}))
  assert.equal(actual,expected)
}
`+body)
  const result=await runHostTests(dir,{command:'node',args:['--test',script]})
  const observed=JSON.parse(readFileSync(join(dir,'observed.json'),'utf8'))
  console.log('真实宿主重跑临时夹具',id,result,observed)
  assert.equal(observed.actual===observed.expected,code===0)
  assert.equal(result.exitCode,code)
  const subject='harness:run_'+id+'/lead_'+id
  const evidence=outcomeEvidenceSchema.parse({
    kind:'test_run',subject,observedAt:Date.now(),source:'test:'+result.command,
    command:result.command,exitCode:result.exitCode,rerunByHost:true
  })
  results.push(evidence)
}
if (process.argv[2]) writeFileSync(process.argv[2],JSON.stringify(results,null,2)+'\n',{flag:'wx'})
