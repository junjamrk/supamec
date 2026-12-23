import assert from 'node:assert/strict'
import { Store } from '../../core/storage/store.ts'
import { PersonalLedger } from '../../core/personal/ledger.ts'
import { taskCanvas } from '../../core/perception/clues/task-canvas.ts'

export function calendar() {
  const owner='test',project='日程',capability='review',store=new Store(':memory:')
  const now=new Date('2030-01-02T00:00:00Z')
  const records=new Map()
  const caps={
    enabled:key=>key===capability,title:()=>({zh:'日程',en:'Calendar'}),legacyConclusionEn:value=>value,
    confirmEvidence:async(_,subject,proof,verify)=>{
      const item=records.get(subject.entityKey)
      return !!item && verify(item)
    },
    responsibility:(_,entry)=>entry.fact,
  }
  const ledger=new PersonalLedger(store,caps)
  function put(code,start,end,extra=[],phase='pending_me') {
    const entityKey='ref:work/team/entity/'+code
    const at=now.toISOString()
    const fields=[{key:'start',kind:'instant',value:now.getTime()+start*60000},{key:'end',kind:'instant',value:now.getTime()+end*60000},...extra]
    const proof={grant:'owner-access',contract:'calendar/v1',fields}
    const scope={owner,project}
    const revision=(records.get(entityKey)?.fact.revision??0)+1
    const fact={phase,category:'request',revision,policy:capability,conclusion:'会议 '+code}
    const evidence=store.recordPrivateRead(scope,{status:'ok',entityKey,entityType:'calendar.event',observedAt:at,
      source:{capability,command:'get',args:[]},freshness:{maxAgeSec:60,swrSec:30,sieSec:0},fields:{}},at,proof)
    store.responsibilities.record(scope,evidence,proof,fact,store.responsibilities.ticket(scope,capability,entityKey))
    records.set(entityKey,{...evidence,fact})
    return store.responsibilities.candidates(owner,'').find(row=>row.entity===entityKey).id
  }
  const board=action=>taskCanvas(store,ledger,owner,now,action)
  return {board,put,store,records,ledger,owner,now}
}

async function verify(){
  const {board,put,store,records}=calendar()
  try{
    const ids=Array.from({length:10},(_,i)=>put(i,i*60,(i+1)*60))
    const first=await board()
    console.log('同项目十项，时间首尾相接',first.cards.length,first.lines)
    assert.equal(first.cards.length,10)
    assert.equal(first.frames.length,0)
    assert.equal(first.lines.length,0)
    put(9,10,20)
    put(8,5,25,[{key:'start',kind:'instant',value:5}])
    put(7,30,5)
    const overlap=await board()
    console.log('短会完全落在长会内',overlap.lines,overlap.needsOwner)
    assert.equal(overlap.lines.length,1)
    const edge=overlap.lines[0]
    assert.equal(edge.kind,'conflict')
    assert.equal(edge.origin,'overlap')
    assert.deepEqual(overlap.needsOwner,[ids[0],ids[9]].sort())
    const last=overlap.cards.find(c=>c.id===ids[9])
    assert.equal(last.scheduledAt,'2030-01-02T00:10:00.000Z')
    const edit={action:'unlink',kind:'conflict',from:ids[9],to:ids[0],requestId:crypto.randomUUID(),baseVersion:overlap.version}
    assert.equal((await board(edit)).lines.length,0)
    put(9,6,61)
    const again=await board()
    assert.equal(again.lines.length,1)
    assert.deepEqual(again.needsOwner,[ids[1],ids[9]].sort())
    records.delete('ref:work/team/entity/1')
    assert.equal((await board()).lines.length,0)
    console.log('起点重复、反向时段、同项目、相邻时段均不算冲突。删线后改期不复现，失去权限后不可见。')
  }finally{store.close()}
}
if(import.meta.main)await verify()
