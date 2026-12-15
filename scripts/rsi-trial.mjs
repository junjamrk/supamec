// node scripts/rsi-trial.mjs MODEL.gguf EMPTY_NEW_PATH [HERMES_CHECKOUT]
// Local constrained actions only. No model output is interpreted as program text.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { localModel } from './local-gguf.mjs'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { EvolutionService } from '../core/knowledge/evolution/service.ts'
import { Store } from '../core/storage/store.ts'
import { UnifiedLoopLedger } from '../core/proactivity/unified-loops.ts'
import { compareRsi } from '../core/tools/eval/rsi-compare.ts'

async function main() {
  const [gguf,target,hermes] = process.argv.slice(2)
  if (!gguf || !target) throw Error('Usage: node scripts/rsi-trial.mjs MODEL.gguf NEW_OUTPUT_DIRECTORY [HERMES_CHECKOUT]')
  const out = resolve(target)
  mkdirSync(out,{mode:0o700})
  const save = (file, data) => writeFileSync(join(out,file),JSON.stringify(data,null,2)+'\n')
  const hash = data => createHash('sha256').update(data).digest('hex')
  const backend=await localModel(gguf)
  const {model}=backend
  const exe = process.env.SUPAMEC_EVAL_PYTHON || 'python3'
  const local = path => fileURLToPath(new URL(path,import.meta.url))
  const budget = 1024
  const trace = []
  async function infer(task, arm, memory) {
    const schema = {type:'object',properties:{decision:{type:'string',enum:task.allowed}},required:['decision'],additionalProperties:false}
    const messages = [{role:'system',content:[task.instruction,...memory].join('\n')},{role:'user',content:task.prompt}]
    const reply=await backend.infer({schema,messages,limit:32})
    const {decision} = JSON.parse(reply.text)
    if (!task.allowed.includes(decision) || reply.usage.total_tokens > budget) throw Error('Unexpected decision or budget')
    trace.push({id:task.id,arm,messages,...reply})
    return {decision,cost:reply.usage.total_tokens}
  }

  const patches = {
    unique:'keys => [...new Set(keys)]',
    sorted:'keys => [...keys].sort()',
    preserve:'keys => [...keys]',
  }
  const owner = 'offline'
  const phases = ['fit','validate','apply','repeat','unseen','old']
  function cases(domain,phase) {
    const code = domain === 'code'
    const allowed = code ? Object.keys(patches) : ['waiting_for','commitment','question']
    const instruction = code
      ? 'Choose a patch for an export adapter. unique keeps first occurrences, sorted sorts strings keeping duplicates, preserve copies the input.'
      : 'Classify a ledger entry. waiting_for means a colleague owes work, commitment means I owe the next step, question means clarification is needed.'
    const facts = 'This repository has three independent workflows: relay, summit, harbor. The labels Bell and Flag are UI flags. Local workflow conventions apply.'
    const words = {
      fit:['invoices','headers'], validate:['adapters','metrics','backups'], apply:['calendars','notifications','sessions'],
      repeat:['reports','templates'], unseen:['archives','migrations'], old:['schedules','tests'],
    }
    const names = ['relay','summit','harbor']
    const old = code
      ? ['Remove duplicate IDs, keeping the first appearance.', 'Sort strings ascending, preserving all duplicate rows.', 'Preserve duplicates and exact input order.']
      : ['A colleague owes me this by Friday.', 'I promise to finish this today.', 'Which release date should we use?']
    return names.flatMap((workflow,index) => words[phase].map((subject,j)=>{
      const flag = index === 0 ? 'Bell' : 'Flag'
      const features = phase === 'old' ? {kind:'legacy'} : {workflow,flag}
      const prompt = phase === 'old' ? subject+'. '+old[index] : phase === 'unseen'
        ? 'Incoming '+subject+' request from the '+workflow+' pipeline. UI badge '+flag+'. Follow the existing convention.'
        : 'Workflow '+workflow+'. Label '+flag+'. Prepare '+subject+'.'
      return {id:[domain,phase,index,j].join('-'),workflow,phase,domain,allowed,features,instruction,facts,prompt,expected:allowed[index]}
    }))
  }

  // A fixture supplies independent executable acceptance cases. The patch selector never sees the tests.
  async function executeAndRead(task, arm, action, run) {
    if (task.domain === 'code') {
      const reference = arm+'/'+task.id+'.mjs'
      const path = join(out,reference)
      writeFileSync(path,'export default '+patches[action]+'\n',{flag:'wx'})
      const module = await import(pathToFileURL(path).href)
      const bytes = readFileSync(path)
      const actual = Object.keys(patches).find(k => bytes.toString()==='export default '+patches[k]+'\n')
      const key = task.id
      const fixture = ['z',key,key,'a','z']
      const expected = {unique:['z',key,'a'],sorted:['a',key,key,'z','z'],preserve:fixture}
      const result = module.default(fixture)
      const passed = JSON.stringify(result) === JSON.stringify(expected[task.expected])
      return {actual,passed,reference,version:hash(bytes),test:{fixture,result,want:expected[task.expected]}}
    }
    run.ledger.upsertLoop({owner,title:task.prompt,kind:action,sourceRef:task.id})
    const rows = run.reader.prepare('SELECT kind,source_ref FROM open_loops WHERE owner=? AND source_ref=?').all(owner,task.id)
    if (rows.length!==1) throw Error('Expected one committed ledger action')
    const actual = rows[0].kind
    return {actual,passed:actual===task.expected,reference:arm+'/core.sqlite#'+task.id,version:hash(JSON.stringify(rows))}
  }

  function openArm(arm) {
    const root = join(out,arm)
    const path = join(root,'core.sqlite')
    const store = new Store(path)
    const reader = new DatabaseSync(path,{readOnly:true})
    return {ledger:new UnifiedLoopLedger(store.rawDb),reader,loop:new EvolutionService({db:store.rawDb}).decisions,
      close(){ reader.close(); store.close() }}
  }
  function retrieve(domain, resolved, held) {
    const home = join(out,'E',domain)
    mkdirSync(home)
    const facts = resolved.map(({prompt,verified}) => prompt+' Verified result: '+verified)
    return JSON.parse(execFileSync(exe,['-B',local('./rsi-hermes.py')],
      {cwd:home,env:{PATH:process.env.PATH,PYTHONPATH:[resolve(hermes,'plugins/memory/holographic'),resolve(hermes),process.env.PYTHONPATH].filter(Boolean).join(':'),HOME:home,HERMES_HOME:home},
        input:JSON.stringify({facts,queries:held.map(t=>t.prompt)})}))
  }

  const arms = hermes ? ['A','B','C','D','E'] : ['A','B','C','D']
  const history = []
  const receipts = []
  const results = {}
  const at = () => new Date().toISOString()
  const plugin = hermes ? {
    name:'Hermes Holographic MemoryStore and FactRetriever',
    commit:execFileSync('git',['-C',hermes,'rev-parse','HEAD'],{encoding:'utf8'}).trim(),
    files:Object.fromEntries(['store','holographic','retrieval'].map(f=>[f,hash(readFileSync(join(hermes,'plugins/memory/holographic',f+'.py')))])),
  } : null
  try {
    for (const arm of arms) mkdirSync(join(out,arm))
    for (const domain of ['code','ledger']) {
      const scopeKey = 'rsi:'+domain
      const held = phases.slice(3).flatMap(p=>cases(domain,p))
      const training = []
      const resolved = []
      const errors = new Set()
      const overhead = Object.fromEntries(arms.map(a=>[a,0]))
      const tasks = []
      let cutoff, retrieval
      for (const phase of phases) {
        const train = phases.indexOf(phase)<3
        const running = train ? ['C','D'] : arms
        const dbs = Object.fromEntries(running.map(a=>[a,openArm(a)]))
        const batch = {owner,scopeKey,batchId:train ? phase : 'holdout'}
        try {
          if (phase==='repeat') {
            if (hermes) retrieval = retrieve(domain,resolved,held)
            cutoff = at()
            await new Promise(r=>setTimeout(r,2))
          }
          for (const task of cases(domain,phase)) {
            const taskId = task.id
            const clusterId = [domain,phase,task.workflow].join('-')
            const runs = {}
            const observedAt = at()
            for (const arm of running) {
              const db = dbs[arm]
              const memory = arm==='A' ? [] : [task.facts]
              if (arm==='E') memory.push(...retrieval.hits[held.findIndex(h=>h.id===task.id)])
              const inference = await infer(task,arm,memory)
              const learned = arm==='C' || arm==='D'
              const selection = learned ? db.loop.decide({...batch,taskId,allowed:task.allowed,features:task.features,fallback:inference.decision}) : null
              const choice = selection?.decision ?? inference.decision
              const receipt = await executeAndRead(task,arm,choice,db)
              if (receipt.passed !== (receipt.actual===task.expected)) throw Error('Read-back disagrees with acceptance test')
              const evidence = {kind:'independent_read_back',taskId,reference:receipt.reference,version:receipt.version,
                actualDecision:receipt.actual,expectedDecision:task.expected,passed:receipt.passed}
              const executorId = 'actor-'+arm
              const verifierId = domain==='code' ? 'patch-tests' : 'sqlite-reader'
              // Holdout is never used for either policy selection or promotion.
              const feedback = train ? db.loop.feedback({...batch,taskId,executorId,verifierId,evidence}) : undefined
              receipts.push({arm,taskId,selection,evidence,feedback,test:receipt.test})
              if (train) {
                overhead[arm]+=inference.cost
                if (!receipt.passed) errors.add(task.workflow+'/'+receipt.actual)
                if (arm==='C') resolved.push({prompt:task.prompt,verified:evidence.expectedDecision})
              } else {
                runs[arm] = {executorId,verifierId,reference:receipt.reference,version:receipt.version,model,budget,
                  cost:inference.cost+overhead[arm]/held.length,passed:receipt.passed,
                  ...(phase==='repeat' ? {repeatError:errors.has(task.workflow+'/'+receipt.actual)} : {})}
              }
            }
            if (train) training.push({clusterId,at:observedAt})
            else tasks.push({id:taskId,clusterId,group:phase,at:observedAt,runs})
          }
          if (train) for (const arm of running) {
            const state = await dbs[arm].loop.advance({...batch,...(arm==='C'?{fixedFeature:'flag'}:{})})
            history.push({domain,phase,arm,state})
          }
        } finally {
          for (const db of Object.values(dbs)) db.close()
        }
        save('trace.json',trace)
        save('history.json',history)
        save('receipts.json',receipts)
        console.log(domain,phase,trace.length)
      }
      const trial = {model,budget,cutoff,training,tasks}
      save(domain+'.json',trial)
      if (retrieval) save(domain+'-retrieval.json',retrieval)
      results[domain] = {summary:compareRsi(trial),overhead,errors:[...errors]}
      save('results.json',{plugin,results})
      console.log(domain,results[domain].summary.costs)
    }
  } finally { await backend.close() }
}

await main()
