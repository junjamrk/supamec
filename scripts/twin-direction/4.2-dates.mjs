import assert from 'node:assert/strict'
import { until } from '../session-model/demo-driver.mjs'
import { calendar } from './4.1-calendar.mjs'
import { demo } from './fixture.mjs'

async function schedule() {
  const {board,put,store,records}=calendar()
  try{
    const ids=Array.from({length:5},(_,i)=>put(i,i*120,i*120+40))
    async function link(a,b,kind='order') {
      const state=await board()
      return board({action:'link',kind,from:ids[a],to:ids[b],baseVersion:state.version,requestId:crypto.randomUUID()})
    }
    await link(0,1)
    await link(1,2)
    await link(0,3,'wait')
    const first=await board()
    const by=(state,i)=>state.cards.find(c=>c.id===ids[i])
    assert.equal(by(first,1).readiness,'ready')
    assert.equal(by(first,3).readiness,'waiting')
    assert(first.cards.every(c=>!c.scheduleChanges?.length))
    put(0,55,95)
    const moved=await board()
    console.log('改期后',moved.cards.map(c=>[c.title,c.scheduleChanges,c.readiness]))
    for(const i of [1,2]){
      assert.deepEqual(by(moved,i).scheduleChanges,[{from:ids[0],previous:by(first,0).scheduledAt,current:by(moved,0).scheduledAt}])
      assert.equal(by(moved,i).readiness,'ready')
      assert.equal(by(moved,i).scheduledAt,by(first,i).scheduledAt)
    }
    for(const i of [0,3,4])assert.deepEqual(by(moved,i).scheduleChanges,[])
    put(0,0,40)
    assert((await board()).cards.every(c=>c.scheduleChanges.length===0))
    records.delete('ref:work/team/entity/0')
    const blocked=await board()
    assert.equal(by(blocked,3).readiness,'waiting')
    assert.equal(by(blocked,3).unverifiedWait,true)
    assert.deepEqual(by(blocked,3).waitingFor,[])
    assert(!JSON.stringify(blocked).includes(ids[0]))
    console.log('会议改期仅标记后续两项。恢复原期清除。前件失权不会误放行或披露。')
  }finally{store.close()}
}

async function chat(){
  await demo(async({api,work,configure,incoming,command})=>{
    const board=()=>api('canvas')
    const send=async(text,labels)=>{
      const n=work().length
      configure({labels})
      await incoming(text,'dm',n%2?2000:6*3600000)
      await until(()=>work()[n]?.resolved_at||work()[n]?.deep_at,'读取日程')
    }
    await send('请记下明天中午的东海讨论会。',{needs_owner:true})
    await send('东海讨论会后，请整理参会名单。',{needs_owner:true,relation:'after_A',same_matter:'A'})
    const start=await board()
    const source=start.cards.find(c=>c.title.includes('东海讨论会。'))
    const id=start.cards.find(c=>c.title.includes('整理参会名单')).id
    const read=async()=>(await board()).cards.find(c=>c.id===id)
    assert.equal((await read()).readiness,'ready')
    assert.deepEqual((await read()).scheduleChanges,[])
    await send('东海讨论会改到明天下午四点半。',{progress:'rescheduled',same_matter:'B'})
    const moved=(await board()).cards.find(c=>c.id===source.id)
    console.log('聊天改期',source.dueAt,moved.dueAt,(await read()).scheduleChanges)
    assert.notEqual(moved.dueAt,source.dueAt)
    await command('restart')
    assert.deepEqual((await read()).scheduleChanges,[{from:source.id,previous:source.dueAt,current:moved.dueAt}])
    assert.equal((await read()).readiness,'ready')
    await api('obligations/'+source.id+'/actions','POST',{action:'undo_progress',event:moved.progress.event,requestId:crypto.randomUUID(),baseVersion:moved.actionVersion})
    assert.deepEqual((await read()).scheduleChanges,[])
    console.log('原始会期和改期时间均可核对，重启仍提醒，撤回后解除。')
  },['--standard-briefing'])
}
if(process.argv.includes('--chat'))await chat()
else await schedule()
