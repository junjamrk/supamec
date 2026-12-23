import assert from 'node:assert/strict'
import { piResult } from '../../core/reading/pi-result.ts'

function decode(events) {
  const decoder=piResult()
  for(const event of events)decoder.accept(event)
  return decoder.result()
}
function events(message) {
  return [
    {type:'agent_start'}, {type:'turn_start'}, {type:'message_end',message},
    {type:'turn_end',message,toolResults:[]}, {type:'agent_end',messages:[message],willRetry:false},
    {type:'agent_settled'}
  ]
}
const message={role:'assistant',content:[{type:'thinking',thinking:'隐藏'},{type:'text',text:'好'},{type:'text',text:'的'}],stopReason:'stop'}
const complete=events(message)
assert.deepEqual(decode(complete),{text:'好的',usage:{kind:'unreported'}})
assert.deepEqual(decode(events({...message,usage:{input:8,output:9,cacheRead:5,cacheWrite:1}})).usage,
  {kind:'measured',input:14,output:9,cached:5,cacheReported:true})
const tool={...message,content:[{type:'toolCall',name:'bash'}],stopReason:'toolUse'}
const negatives=[
  ['工具夹在正文',complete.with(2,{type:'message_end',message:tool})],
  ['结束帧变为工具',complete.with(4,{type:'agent_end',messages:[tool],willRetry:false})],
  ['夹杂更新工具',complete.toSpliced(2,0,{type:'message_update',assistantMessageEvent:{type:'toolcall_delta'}})],
  ['输出不一致',complete.with(3,{...complete[3],message:{...message,content:[{type:'text',text:'变了'}]}})],
  ['缺少结束',complete.slice(0,4)],['缺少消息',complete.toSpliced(2,1)],['出现工具',events(tool)],
  ['开始多轮',complete.toSpliced(2,0,{type:'turn_start'})],
  ['工具结果',complete.with(3,{...complete[3],toolResults:[{}]})],
  ['重试中',complete.with(4,{...complete[4],willRetry:true})],
  ['超过上限',events({...message,stopReason:'length'})],['多余终止',complete.concat({type:'agent_settled'})],
  ['工具帧',complete.toSpliced(2,0,{type:'tool_execution_start'})],['重复回答',complete.concat(complete)]
]
for(const [name,frames] of negatives){
  assert.throws(()=>decode(frames),name)
  console.log('拒收',name)
}
