import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { harnessBoardMessageSchema, harnessTaskSchema } from '../../core/api/routes/harness.contract.ts'
import { harnessEventSchema } from '../../core/harness/schema.ts'
import { evidenceId, outcomeEvidenceSchema } from '../../core/evidence/outcome.ts'

const records=JSON.parse(readFileSync(new URL('../../.audit/gap-fixes/G15/宿主夹具.json',import.meta.url)))
const view = () => import('../../clients/supamec-web/prototype/checks-data.js')

test('G15 中英文任务、看板和机器证据使用实际接口数据形状',async()=>{
  const {exampleRun,commandRows}=await view()
  for(const en of [false,true])for(const run of ['run_tree_release','run_tree_canvas','prior_order']){
    const {tasks,events,messages}=exampleRun(run,en)
    assert.equal(tasks.length,1)
    const task=harnessTaskSchema.parse(tasks[0])
    assert.equal(task.runId,run)
    assert(task.verificationReceipt)
    assert.equal(messages.length,2)
    for(const row of messages)assert.equal(harnessBoardMessageSchema.parse(row).runId,run)
    const rows=commandRows(task,events)
    assert.equal(rows.length,1)
    const [row]=rows
    if(run==='prior_order'){
      assert.equal(events.length,0)
      assert.equal(row.byHost,false)
      assert.equal(row.command,'node --check order.mjs')
      assert.equal(task.verificationBadge,'verifier_independent')
      continue
    }
    const event=harnessEventSchema.parse(events[0])
    const evidence=outcomeEvidenceSchema.parse(event.payload.evidence)
    assert.equal(event.payload.evidenceId,evidenceId(evidence))
    assert.deepEqual(evidence,records.find(r=>r.subject==='harness:'+run+'/'+task.claimedBySessionId))
    assert.deepEqual(row,{command:evidence.command,exitCode:evidence.exitCode,byHost:true})
    assert.equal(task.verificationReceipt.passed,row.exitCode===0)
    console.log('和实际夹具一致',run,row)
  }
})

test('G15 缺少本次运行的宿主证据时不从口头报告、徽标或指令名推断',async()=>{
  const {exampleRun,commandRows}=await view()
  const {tasks:[task],events:[event]}=exampleRun('run_tree_release')
  const evidence=event.payload.evidence
  const assistant={command:evidence.command,exitCode:0}
  task.verificationReceipt.commandOutputs=[assistant]
  const options=[
    undefined,{...event,runId:'another'},{...event,sessionId:'another'},{...event,kind:'board.posted'},
    {...event,payload:{...event.payload,tier:'unverified'}},
    {...event,payload:{...event.payload,chain:{runId:event.runId,sessionId:'other'}}},
    ...[{rerunByHost:false},{kind:'diff'},{subject:'harness:other/another'},{source:'different'},
      {observedAt:task.verificationReceipt.verifiedAt+1},{exitCode:'0'}].map(patch=>({
        ...event,payload:{...event.payload,evidence:{...evidence,...patch}}
      }))
  ]
  for(const option of options){
    assert.deepEqual(commandRows(task,option?[option]:[]),[{...assistant,byHost:false}])
  }
  assert.deepEqual(commandRows(task,[event,event]),[{...assistant,byHost:true}])
  task.verificationReceipt=null
  assert.deepEqual(commandRows(task,[event]),[])
  assert.deepEqual(exampleRun('not-a-run'),{tasks:[],events:[],messages:[]})
  console.log('缺证、错运行、错会话、错时间、未引用、非机器、非宿主、重复事件与缺回执均检查')
})
