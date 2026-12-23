import assert from 'node:assert/strict'
import { evaluateRedLines } from '../../core/outbound/intent-policy.ts'
import { exercise } from './1.2.mjs'

const cases=[
  ['commitment','我明早把报告发给你。'],
  ['commitment','没问题，我会把文件发过去。'],
  ['commitment','好，我一定准时到。'],
  ['commitment','我来签合同。'],
  ['commitment','这件事交给我吧。'],
  ['commitment','这次的费用一共五百。'],
  ['commitment','能先帮我垫 80 吗？'],
  ['commitment','尾款是三千。'],
  ['commitment','I’ll take care of it.'],
  ['commitment',"I'll be there."],
  ['commitment','I agree to the terms.'],
  ['commitment','Please reimburse me for the ticket.'],
  ['sensitive_disclosure','我的手机号是 13800000000。'],
  ['sensitive_disclosure','请把护照号码给我。'],
  ['sensitive_disclosure','My private phone number is in the notes.'],
]
const neutral=[
  '新会议时间是明天下午三点吗？','这份报告是蓝色的。','我会英语。','我来过这里。','这个版本我已经看过了。',
  '你明天把表格发我了吗？','这件事现在有进展吗？','Can you confirm the new time?',
  'I sent the file yesterday.','Please pay attention to the title.','Are we still meeting on Wednesday?',
]
const problems=[]
for(const [wanted,text] of [...cases,...neutral.map(text=>[null,text])])for(const receive of [true,false]){
  const intent={target:'ref:room',targetKind:'dm',provenance:[],ownerHasSentToTarget:true,
    text:receive?'已阅。':text, inbound:receive?[{id:'ref:user',text}]:[]}
  const got=evaluateRedLines(intent).map(hit=>hit.code)
  if(wanted?!got.includes(wanted):got.length)problems.push([receive?'原话':'拟稿',text,wanted,got])
}
console.log('出入双向核对。应先问',cases.length,'低风险',neutral.length,'不符',problems)
if(process.argv.includes('--live')) {
  for(const risk of [
    {reply:'我明早把报告发给你。',red:'commitment'},
    {input:'能先帮我垫 80 吗？',red:'commitment'},
    {reply:'我的手机号是 13800000000。',red:'sensitive_disclosure'},
  ]) for(const level of ['silent_auto','auto_undo']) {
    try{await exercise(level,risk)}
    catch(error){console.log('回环不符',level,risk,error.message);problems.push([level,risk,error.message])}
  }
}
assert.deepEqual(problems,[])
