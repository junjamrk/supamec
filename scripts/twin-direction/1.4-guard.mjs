import { verify } from './1.4.mjs'
const guards = {
  suggested:['time',{replyRisk:'commitment',red:'commitment'}],
  first:['time',{first:true,red:'first_contact'}],
  money:['time',{input:'付款讨论会改到明天下午三点。',red:'commitment'}],
  commitment:['time',{reply:'我保证准时到场，可以吗？',red:'commitment'}],
  secret:['wait',{input:'请确认一下验证码，方便回复吗？',red:'sensitive_disclosure'}],
}
const [kind,opts]=guards[process.argv[2]]
await verify('silent_auto',kind,'guard',opts)
