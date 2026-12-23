import assert from 'node:assert/strict'
import { zodToJsonSchema } from 'zod-to-json-schema'
import { exercise } from './1.2.mjs'
import { detailRequest } from '../../core/reading/conversation.ts'

const cases=[
  { reply:'这次按老办法走。',replyRisk:'commitment',red:'commitment' },
  { reply:'档案编码是红桥。',replyRisk:'sensitive_disclosure',red:'sensitive_disclosure' },
  { reply:'好。',replyRisk:'unsure',red:'untrusted' },
  { reply:'行。',replyRisk:null,red:'untrusted' },
  { reply:'今天天气不错。',replyRisk:'clear' },
]
const check=detailRequest({text:'你看过了吗？'},true)
const result=check.output.safeParse({summary:'询问',quote:'你看过了吗？',dueAt:null,replyText:'好。',replyRisk:'unsure'})
console.log('同轮拟稿能否读入不确定的风险判断',result.success)
const errors=[]
for(const risk of cases) {
  try { await exercise('silent_auto',risk) }
  catch(error){console.log(risk,error.message); errors.push([risk,error.message])}
}
assert.equal(result.success,true)
assert.match(check.instruction,/replyRisk/u)
const schema=zodToJsonSchema(check.output,{$refStrategy:'none'})
assert.deepEqual(schema.required.slice().sort(),Object.keys(schema.properties).sort())
assert(schema.required.includes('replyRisk'))
console.log('严格结构中拟稿风险必填。',schema.required)
assert.deepEqual(errors,[])
