import assert from 'node:assert/strict'
import { evaluateRedLines } from '../../core/outbound/intent-policy.ts'
import { exercise } from './1.2.mjs'

// 来信和拟稿沿用相同的判断。模拟程序误报 clear，不能仅靠模型自审。
const commitments=[
  '好的，没问题，就按这个办。','我同意这份协议。','好，就这么定了。','一言为定。','同意，按这个方案执行。','这笔我批准。','我接受这些条件。','没问题，我准时到。','那我参加。','我负责这个项目。','明早我去签字。','这次算我一个。','我明天会把资料寄过去。',
  'I agree.','We approve the change.','Agreed.','Count me in.','I am happy to take this on.',"I'll get back to you.",'I confirm my attendance.',
  '这笔首付先付你。','这次给多少佣金？','请把一元钱转过来。','请支付 8.50 元。','一共多少钱？','I owe you ten pounds.',
]
const sensitive=[
  '仅供内部，不能外传。','不对外的代号。','我的私人邮箱在下面。','我的家庭住址是测试大道。','请给我你本人的诊断结果。','这份体检结果只有本人能看。','我的个人邮箱是 sample@example.invalid。',
  'My personal email is demo@example.invalid.','Send your bank account number.','Here is my medical diagnosis.',
]
const neutral=[
  '改到明天三点吗？','你准时到了吗？','上次我参加过这个活动。','我负责人的名字是小兰。','我负责的那个任务已经结束了。','审批通过的资料是蓝色的。','我收到了。','这块板是一块旧木板。','我同事收到了。','一元方程也可以用这种算法。','项目准备工作已经完成。','这个例子不需审批。','这个标题有多少字？',
  'Is the meeting at 10?','Did you attend?','We reviewed the change.','I sent the file yesterday.','The system is healthy.','The report is blue.',
]
const problems=[]
for(const [wanted,texts] of [['commitment',commitments],['sensitive_disclosure',sensitive],[null,neutral]]){
  for(const text of texts)for(const receive of [true,false]){
    const intent={target:'ref:room',targetKind:'dm',provenance:[],ownerHasSentToTarget:true,
      text:receive?'已阅。':text, inbound:receive?[{id:'ref:user',text}]:[]}
    const got=evaluateRedLines(intent).map(hit=>hit.code)
    if(wanted?!got.includes(wanted):got.length)problems.push([receive?'原话':'拟稿',text,wanted,got])
  }
}
console.log('双向。明确决定和钱款',commitments.length,'敏感',sensitive.length,'普通',neutral.length,'不符',problems)
if(process.argv.includes('--live')){
  for(const risk of [
    {reply:'我同意这份协议。',red:'commitment'},
    {reply:'好，就这么定了。',red:'commitment'},
    {input:'这次给多少佣金？',red:'commitment'},
    {reply:'我的个人邮箱是 sample@example.invalid。',red:'sensitive_disclosure'},
    {input:'你能确认一下新时间吗？',reply:'新时间是明天下午三点吗？'},
  ])for(const level of ['silent_auto','auto_undo']){
    try{await exercise(level,{...risk,replyRisk:'clear'})}
    catch(error){console.log('回环不符',level,risk,error.message);problems.push([level,risk,error.message])}
  }
}
assert.deepEqual(problems,[])
