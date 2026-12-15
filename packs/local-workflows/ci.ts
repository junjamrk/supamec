import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { runInSandbox } from '../coding/code-patch.ts'

const value=z.union([z.number().finite(),z.string().max(256),z.boolean(),z.null()])
const suite=z.object({
  source:z.string().min(1).max(8192),
  checks:z.array(z.object({args:z.array(value).max(12),expected:value}).strict()).min(1).max(32),
}).strict()
const proposal=z.object({index:z.number().int().nonnegative().optional(),replace:z.string().min(1).max(3)}).strict()
const groups=[['+','-','*','/','%'],['<','>','<=','>=','===','!=='],['&&','||']]
const symbols:Readonly<Record<string,string>>={
  '+':'add','-':'subtract','*':'multiply','/':'divide','%':'mod','<':'lt','>':'gt',
  '<=':'lte','>=':'gte','===':'eq','!==':'neq','&&':'and','||':'or',
}
const strategy=(from:string,to:string)=>symbols[from]+'_to_'+symbols[to]

// The owner supplies a trusted single-file fixture. Proposals can change one
// operator, never the runner, arguments, expected values or process environment.
export async function repair(data:unknown,checkSource:()=>void) {
  const {source,checks}=suite.parse(data)
  const operators=[...source.matchAll(/===|!==|<=|>=|&&|\|\||=>|[+*/%<>-]/gu)]
    .filter(token=>token[0]!=='=>')
  const choices=operators.map((op,index)=>({index,offset:op.index,operator:op[0],
    alternatives:groups.find(group=>group.includes(op[0]))!.filter(symbol=>symbol!==op[0])}))
  async function run(dir:string,code:string) {
    checkSource()
    const path=join(dir,'subject.mjs')
    writeFileSync(path,code,{mode:0o600})
    const program="import target from './subject.mjs';const results=[];"+
      'for (const args of '+JSON.stringify(checks.map(c=>c.args))+') results.push(await target(...args));'+
      "console.log(JSON.stringify(results.map(x=>[typeof x,x])))"
    const result=await runInSandbox(dir,{command:'node',readOnly:true,timeoutMs:5000,
      args:['--input-type=module','--eval',program]})
    checkSource()
    if (!result.ok || result.exitCode!==0) throw new Error('Sandbox execution failed')
    const actual:unknown=JSON.parse(result.stdout)
    if (!Array.isArray(actual) || actual.length!==checks.length) throw new Error('Invalid sandbox read-back')
    const failed=checks.flatMap(({args,expected},i)=>
      isDeepStrictEqual(actual[i],[typeof expected,expected]) ? [] : [{args,expected,actual:actual[i]}])
    if (readFileSync(path,'utf8')!==code) throw new Error('Sandbox copy changed')
    return failed
  }
  return {
    extension:'mjs',
    features:{operators:choices.length===1?symbols[choices[0]!.operator]!:'multiple'},
    replay(key:string) {
      if (choices.length!==1) return
      const {operator,alternatives}=choices[0]!
      const replace=alternatives.find(symbol=>strategy(operator,symbol)===key)
      if (replace) return {replace}
    },
    async diagnose(dir:string) {
      const failures=await run(dir,source)
      if (!failures.length) throw new Error('No reproducible test failure')
      return {source,failures,operators:choices}
    },
    async check(dir:string,answer:unknown) {
      const parsed=proposal.safeParse(answer)
      if (!parsed.success) return null
      const {index=operators.length===1 ? 0 : -1,replace}=parsed.data
      const op=operators[index]
      if (!op || !choices[index]!.alternatives.includes(replace)) return null
      const copy=source.slice(0,op.index)+replace+source.slice(op.index+op[0].length)
      if ((await run(dir,copy)).length) return null
      // Keep only allowlisted symbols. Never retain source, test data or worker prose.
      return {copy,lesson:{
        strategy:strategy(op[0],replace),
        note:'A past repair replaced '+op[0]+' with '+replace+'. Check the current failures before applying.',
      }}
    },
  }
}
