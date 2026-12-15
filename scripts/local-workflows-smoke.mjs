// SUPAMEC_EVAL_PYTHON=/path/to/python-with-llama-cpp node scripts/local-workflows-smoke.mjs MODEL.gguf
// Synthetic inputs only. The fresh HOME, input files, receipts and inference trace are retained under tmpdir.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { localModel } from './local-gguf.mjs'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const transfer = process.argv[3]==='--transfer'
const trial = transfer || process.argv[3]==='--trial'
if (process.argv.length !== (trial ? 4 : 3)) throw Error('Usage: node scripts/local-workflows-smoke.mjs MODEL.gguf [--trial|--transfer]')
const gguf = resolve(process.argv[2])
const root = mkdtempSync(join(tmpdir(), 'supamec-local-smoke-'))
const local = path => fileURLToPath(new URL(path, import.meta.url))
process.env.HOME = process.env.TMPDIR = root
process.chdir(root)
const { createEngine } = await import('../core/main.ts')
const { AppMarket } = await import('../core/extensions/app-market.ts')
const { VirtualClock } = await import('../core/clock.ts')
const { prepareLocalWorkflow } = await import('../packs/local-workflows/index.ts')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const {model,infer,close}=await localModel(gguf)
console.log(JSON.stringify({ root, model, node:process.version }))

// Both CI inputs contain a single operator. Only propose a replacement.
// The host derives ledger direction from the selected original rows.
// No answer-specific constraints on operator, IDs, revisions or row count.
const object = properties => ({ type:'object', properties, required:Object.keys(properties), additionalProperties:false })
const schemas = {
  'ci-repair': object({replace:{type:'string'}}),
  'commitment-audit': object({items:{type:'array',items:object({
    id:{type:'string'},revision:{type:'integer'},
  })}}),
}
const owner = 'alice'
const row = {id:'a',revision:1,from:owner,to:'bob',title:'Report',dueAt:'2026-12-17T02:00:00Z'}
const rows = [row,{...row,revision:2,dueAt:'2026-12-19T08:00:00Z'},row,{...row,id:'b',from:'bob',to:owner}]
const xray = {id:'xray',revision:3,from:'carol',to:owner,title:'Ship dashboard',dueAt:'2027-01-04T08:30:00Z'}
const echo = {id:'echo',revision:4,from:owner,to:'dev',title:'Check invoice',dueAt:'2027-01-07T03:00:00Z'}
const cases = [
  {id:'ci-repair',subject:'build',data:{
    source:'export default (a,b)=>a-b',checks:[{args:[4,2],expected:6},{args:[0,2],expected:2}]},
    expected:'export default (a,b)=>a+b'},
  {id:'commitment-audit',subject:'ledger',data:{rows},
    expected:[{...rows[1],kind:'commitment'},{...rows[3],kind:'waiting_for'}]},
  {id:'ci-repair',subject:'multiply',data:{
    source:'export default (a,b)=>a+b',checks:[{args:[4,2],expected:8},{args:[3,5],expected:15}]},
    expected:'export default (a,b)=>a*b'},
  {id:'commitment-audit',subject:'ledger-holdout',
    data:{rows:[xray,echo,{...xray,revision:1,dueAt:'2027-01-02T08:00:00Z'},echo]},
    expected:[{...echo,kind:'commitment'},{...xray,kind:'waiting_for'}]},
]

// Fit on three tasks, score on the next three, then test on matched new
// inputs. The control is a fresh installation with the same two workers.
function trialTasks() {
  const tasks=[]
  for (let i=1;i<=10;i++) {
    const a={...row,id:'report-'+i,revision:i+1}
    const b={...xray,id:'reply-'+i,revision:2*i}
    const old={...a,revision:i,dueAt:'2026-12-16T01:00:00Z'}
    const multiple=i%2===0
    const checks=[[i+1,i+2],[i+3,2]].map(([x,y])=>({args:[x,y],expected:multiple?x*y:x+y}))
    for (const task of [
      {id:'ci-repair',data:{source:'export default (x,y)=>x-y',checks},
        expected:'export default (x,y)=>x'+(multiple?'*':'+')+'y'},
      {id:'commitment-audit',data:{rows:multiple?[a,b,a,old]:[old,b,old,a]},
        expected:[{...b,kind:'waiting_for'},{...a,kind:'commitment'}]},
    ]) {
      const common={...task,subject:'sample-'+i,index:i}
      tasks.push({...common,arm:i===10?'rollback':'adaptive'})
      if (i>=7 && i<=9) tasks.push({...common,arm:'control'})
    }
  }
  return tasks
}

// Same trained installation in each arm, except the control explicitly
// forgets its lessons. Both keep the original receipts and route decisions.
function* transferTasks() {
  const operands=[['x','y'],['n','m'],['a','b'],['rate','hours'],['units','price'],['width','height']]
  for (const [i,[x,y]] of operands.entries()) {
    const index=i+1, subject='transfer-'+index
    const args=i<3?[[i+2,i+3],[4,i+5]]:[[37+i,19],[0,8],[113,27+i]]
    const a={...row,id:'report-'+index,revision:2+i}
    const b={...xray,id:'reply-'+index,revision:3+i}
    const old={...a,revision:1}
    const extra=i<3?[]:[{...echo,id:'tax-'+index,revision:12}]
    for (const arm of i<3?['fit']:i%2?['adaptive','control']:['control','adaptive']) {
      yield {id:'ci-repair',subject,arm,index,data:{source:'export default ('+x+','+y+')=>'+x+'-'+y,
        checks:args.map(args=>({args,expected:args[0]*args[1]}))},expected:'export default ('+x+','+y+')=>'+x+'*'+y}
      yield {id:'commitment-audit',subject,arm,index,data:{rows:[old,b,...extra,old,a,...extra.map(e=>({...e,revision:9}))]},
        expected:[{...b,kind:'waiting_for'},{...a,kind:'commitment'},...extra.map(e=>({...e,kind:'commitment'}))]}
    }
  }
  // A second, disjoint batch after diagnosing stale numeric revisions.
  // Change IDs, parties, revision ranges, ordering and due dates.
  for (const index of [7,8,9]) {
    const a={...echo,id:'invoice-'+index,revision:100+index}
    const b={...xray,id:'shipment-'+index,revision:15+index}
    const c={...row,id:'weekly-'+index,revision:1}
    const past={...a,revision:99,dueAt:row.dueAt}
    const prior={...b,revision:2,dueAt:echo.dueAt}
    const rows=index===7?[c,a,past,b,prior,c]:index===8?[prior,b,c,c,past,a]:[a,b,c,prior,past,prior]
    for (const arm of index%2?['control','adaptive']:['adaptive','control']) {
      yield {id:'commitment-audit',subject:'transfer-'+index,arm,index,data:{rows},
        expected:[{...a,kind:'commitment'},{...b,kind:'waiting_for'},{...c,kind:'commitment'}]}
    }
  }
}

async function smoke({id,subject,data,expected,index=0,arm='smoke'}) {
  const stateDir = join(root,transfer ? id+'-'+arm+(index>3?'-'+index:'') :
    trial ? id+(arm==='control'?'-control':'-adaptive') : subject)
  if (transfer && index>3) cpSync(join(root,id+'-fit'),stateDir,{recursive:true,errorOnExist:true,force:false})
  mkdirSync(stateDir,{recursive:true})
  const clock = new VirtualClock('2026-12-01T00:00:00Z')
  await clock.advanceBy(index*7_200_000+(transfer && index>3?180*86_400_000:0))
  const market = new AppMarket({owner,stateDir,bundled:local('../apps/catalog')})
  const app = () => market.list().find(a => a.id === id)
  const {digest} = app()
  const turns = []
  const errors = []
  const engine = createEngine({
    dbPath:join(stateDir,'store.sqlite'),clock,apiPort:0,connectors:{},packs:[],capabilities:[],
    appMarket:market,localWorkflow:prepareLocalWorkflow,
    personalAccess:{owner,token:randomUUID(),canView:()=>false},
    runtime:{agentsDir:join(stateDir,'agents'),watchAgentSpecs:false},
    personalWorker:{owner,onError:err=>errors.push(String(err)),proactivity:{routineIntervalMs:0},
      policy:{knowledgeEnabled:false,settings:()=>({version:'v1',privateEnabled:false}),canRead:()=>false,readSource:async()=>null},
      chief:{model:{model,async turn(req) {
        assert.equal(req.tools.length,0)
        const messages = [{role:'system',content:req.instructions},...req.messages]
        const request = {schema:schemas[id],messages,limit:256}
        const reply=await infer(request)
        appendFileSync(join(root,'turns.jsonl'),JSON.stringify({id,subject,arm,model,request,reply})+'\n')
        turns.push(reply)
        return {model,text:reply.text,toolCalls:[],latencyMs:reply.latencyMs,
          usage:{inputTokens:reply.usage.prompt_tokens,outputTokens:reply.usage.completion_tokens,
            cachedInputTokens:0,totalTokens:reply.usage.total_tokens}}
      }}}},
  })
  try {
    await engine.start()
    if (!app().installed) await market.apply(id,'install',digest)
    if (transfer && arm==='control') {
      for (const item of market.activity(id).items) if (item.progress.lesson) {
        await market.review(id,{operation:'forget',digest,eventId:item.id})
      }
    }
    const previous=market.activity(id).learning.selected
    if (arm==='rollback' && previous) await market.review(id,{operation:'rollback',digest,reason:'trial reset'})
    const {localInputDir:dir,journalPath} = app()
    const category = 'routine'
    const raw = JSON.stringify({subject,category,data})
    const path = join(dir,subject+'.json')
    writeFileSync(path,raw,{flag:'wx'})
    const revision = hash(raw)
    const signal = {subject,revision,observedAt:clock.now().toISOString(),fields:{category},title:subject}
    appendFileSync(journalPath,(JSON.stringify(signal)+'\n').repeat(2))
    await clock.advanceBy(10_000)
    const deadline = Date.now()+145_000
    while (Date.now()<deadline) {
      const items = market.activity(id).items.filter(it => it.signal.revision===revision)
      const item = items[0]
      if (!item || ['pending','running'].includes(item.status)) { await sleep(50); continue }
      const {status,progress} = item
      const {feedback,results} = progress
      const evidence = {id,subject,digest,revision,item,turns,errors,unchanged:readFileSync(path,'utf8')===raw}
      writeFileSync(join(stateDir,trial?subject+'.json':'evidence.json'),JSON.stringify(evidence,null,2)+'\n')
      assert.equal(items.length,1)
      assert.ok(evidence.unchanged)
      assert.deepEqual(errors,[])
      const route=progress.plan?.decision
      if (arm!=='adaptive'||index<=6) assert.equal(route,'review',JSON.stringify(progress))
      const workers=route==='direct'?['propose']:['propose','review']
      assert.equal(turns.length,workers.length,JSON.stringify(progress))
      assert.deepEqual(Object.keys(results),workers)
      assert.notEqual(results.propose.runId,results.review?.runId)
      for (const [i,worker] of workers.entries()) {
        assert.equal(results[worker].body.trim(),turns[i].text.trim())
      }
      if (status==='verified') {
        const body = readFileSync(join(dir,feedback.reference),'utf8')
        assert.equal(feedback.passed,true)
        assert.equal(hash(body),feedback.version)
        assert.deepEqual(typeof expected==='string'?body:JSON.parse(body),expected)
      } else {
        assert.equal(readdirSync(dir).filter(name=>name.startsWith(subject+'.')&&name.includes('.verified.')).length,0)
      }
      if (transfer && arm==='control') assert.equal(progress.recall,undefined)
      return {id,subject,arm,index,revision,route,previous,status,eventId:item.id,feedback,turns,
        recall:progress.recall,replayed:progress.replayed}
    }
    throw Error('Timed out waiting for receipt: '+errors.join(', '))
  } finally { await engine.stop() }
}

const results = []
try {
  for (const task of transfer?transferTasks():trial?trialTasks():cases) {
    const result = await smoke(task).catch(err=>({id:task.id,subject:task.subject,arm:task.arm,status:'error',error:String(err.stack)}))
    results.push(result)
    console.log(JSON.stringify(result))
    writeFileSync(join(root,'summary.json'),JSON.stringify({model,results},null,2)+'\n')
  }
  if (results.some(item=>item.status!=='verified' && !(transfer && item.status==='rejected'))) process.exitCode=1
  else if (transfer) for (const r of results.filter(r=>r.arm==='adaptive')) {
    const control=results.find(c=>c.arm==='control' && c.id===r.id && c.index===r.index)
    assert.deepEqual([control.eventId,control.revision,control.route],[r.eventId,r.revision,r.route])
  }
} finally {
  await close()
}
