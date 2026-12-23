import assert from 'node:assert/strict'
import { piResult } from '../../core/reading/pi-result.ts'
import extension from '../../core/runtime/programs/pi-usage.mjs'

function exercise(){
  const base={type:'supamec_usage',counts:{prompt_tokens:2}}
  const session=piResult()
  session.accept({type:'turn_start'})
  assert.throws(()=>session.accept(base))
  assert.throws(()=>piResult(true).accept(base))
  const invalid=[
    {...base,session:'额外字段'},
    {...base,counts:{extra:1}},
    ...[NaN,null,Infinity,-1,1.8,Number.MAX_SAFE_INTEGER+1,'凭据'].map(value=>({...base,counts:{completion_tokens:value}})),
  ]
  for(const event of invalid){
    const decoder=piResult(true)
    decoder.accept({type:'turn_start'})
    assert.throws(()=>decoder.accept(event))
  }
  const reader=piResult(true)
  const message={role:'assistant',content:[{type:'text',text:'正常答案'}],stopReason:'stop'}
  reader.accept({type:'turn_start'})
  reader.accept(base)
  reader.accept({type:'supamec_usage',counts:{prompt_tokens:3,completion_tokens:4}})
  reader.accept({type:'message_end',message})
  assert.throws(()=>reader.accept(base))
  reader.accept({type:'turn_end',message,toolResults:[]})
  reader.accept({type:'agent_end',messages:[message],willRetry:false})
  assert.throws(()=>reader.accept(base))
  assert.deepEqual(reader.result().wire,{prompt_tokens:3,completion_tokens:4})
  const cmd=[]
  extension({on(type){cmd.push(type)}})
  assert.deepEqual(cmd,['provider_stream_event'])
  console.log('拒绝订阅伪回执、时序错误、任意字段和非法计数。重复数只取最新快照，扩展只订阅流事件。')
}
exercise()
