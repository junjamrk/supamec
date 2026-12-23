import assert from 'node:assert/strict'
import { chatTriageModel } from '../session-model/chat-fixture.mjs'
import { embeddedDecision,conversationRequest } from '../../core/reading/conversation.ts'
import { rubricVersion } from '../../core/reading/rubric.ts'

const line={id:'msg',author:'peer',at:Date.now(),text:'请帮我确认发布说明里的链接能否打开。',mentions:['owner'],own:false}
const request=conversationRequest({sessionOwner:'owner'},'group',[{line,responsible:['owner'],candidates:['核对发布清单版本号']}])
assert(Object.hasOwn(request.questions,'progress'))
const labels=await embeddedDecision(chatTriageModel(rubricVersion),request,{source:'slack',session:'group',lane:'live',sensitivity:'L2'})
console.log('已录制的另一条请求',labels)
assert.equal(labels.msg.needs_owner.value,true)
assert.equal(labels.msg.progress.choice,'unrelated')
assert.equal(labels.msg.same_matter.choice,'none')
