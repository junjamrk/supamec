import assert from 'node:assert/strict'
import { until } from '../session-model/demo-driver.mjs'
import { demo, known, decide } from './fixture.mjs'

export async function exercise(level,{input='发布说明是蓝色的吗？',reply='是蓝色的。',red,first=false,replyRisk}={}) {
  await demo(async ctx=>{
    const {api,configure,incoming,work,deliveries,history,receipts,path,rows}=ctx
    await incoming('苏晴在这里')
    await until(()=>work()[0]?.deep_at,'首次来信')
    const url = first ? await path() : await known(ctx)
    await api(url,'PATCH',{level})
    configure({reply,replyRisk})
    const previous = work()[0].event
    await incoming(input,'dm',6*3600000)
    const event = await until(()=>work().find(i=>i.event!==previous && i.event.includes('DSUQING') && i.deep_at &&
      rows("SELECT 1 FROM events WHERE id=? AND data->>'isSelf'=0",i.event).length)?.event,'真实阅读完成')
    const prepared = async ()=>(await deliveries()).find(d=>d.messageId===event)
    const before = Number(!first)
    if(level==='observe') {
      const room = await until(async()=> (await api(url)).session.attention==='needs' && (await api(url)).session,'只看需要你')
      assert(!await prepared())
      assert(!history().some(request=>request.evidence?.text===input && request.instructions.includes('propose')))
      assert.equal((await receipts()).length,before)
      console.log('只看',room.attention,'没有起草或发出')
      return
    }
    const d = await until(async()=>{ const r=await prepared();return r && r.state!=='submitted' && r },'出站记录')
    console.log('会话',level,'实际',d.level,d.state,d.redLines,'问句',input,'答句',reply)
    assert.equal(d.level,red?'ask':level)
    if(red) {
      if(red!=='untrusted') assert(d.redLines.includes(red))
      assert.equal(d.state,'draft')
      assert.equal((await receipts()).length,before)
      return
    }
    assert.deepEqual(d.redLines,[])
    if(level==='silent_auto'){
      await until(async()=> (await prepared())?.state==='confirmed','静默回执')
      const sent = await receipts()
      assert.equal(sent.length,before+1)
      assert(sent.at(-1).text.includes(reply))
      const brief = (await api('routines/results')).items.flatMap(i=>[i,...(i.readingLines??[])])
      assert(brief.some(row=>row.sessionId===decodeURIComponent(url.split('/')[1]) && row.text.includes(reply)),'静默发送写进简报')
      console.log('静默回执和简报',sent.at(-1).text)
    } else {
      assert.equal(d.state,'draft')
      assert.equal((await receipts()).length,before)
      assert.equal(!!d.undo,level==='auto_undo')
      if(level==='ask'){
        assert.equal((await decide(ctx,d,'approve')).state,'confirmed')
        assert.equal((await receipts()).length,before+1)
      }
    }
  })
}
if(import.meta.main){
  const errors=[]
  for(const level of ['observe','draft','ask','auto_undo','silent_auto']){
    try { await exercise(level) } catch(e){ console.log(level,e.message); errors.push(e) }
  }
  if(errors.length) throw new AggregateError(errors)
}
