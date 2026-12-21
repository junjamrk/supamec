import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { withDemo, until } from '../session-model/demo-driver.mjs'
import { addReader, demoReading, install } from './check-wait.mjs'
import { inject } from './inject.mjs'
import { day, direct, signature, moved } from './traffic.mjs'

export const meteredDemo = [...demoReading,'--fresh','--metered']
export const path = 'models/reading/limits'
export function budget(ctx){
  const { api,rows }=ctx
  const get=()=>api(path)
  const set=async data=>api(path,'PATCH',data)
  const view=async()=> {
    const out=await get()
    return out.current.find(row=>row.pool===out.pool && row.lane==='live')
  }
  const waiting=(stage,reason='limit')=>rows('SELECT event FROM reading_items WHERE '+stage+'_wait=?',reason).length
  const usage=()=>rows("SELECT id,stage,charged,reserved,sourceKind,outcome FROM model_usage WHERE origin='reading'")
  const counts=()=>rows('SELECT COUNT(*) n,COUNT(judged_at) judged,COUNT(digest_at) digest,COUNT(deep_at) deep FROM reading_items')[0]
  return {get,set,view,waiting,usage,counts}
}

export async function connect(ctx) {
  await install(ctx)
  await addReader({...ctx,provider:'https://metered.invalid/v1'})
  await addReader(ctx,'fixture-b','thinking')
}

export async function ask(api){
  const reply=await api('chief/ask','POST',{question:'Reply 1462',requestId:randomUUID(),mainConversation:true})
  assert(reply.answer.includes('Fixture reply 1462'),reply.answer.slice(0,100))
}

export async function warm(ctx) {
  const { command }=ctx
  const {counts,view}=budget(ctx)
  const traffic=day.flatMap(wave=>wave.rows).filter(row=>row.text.includes('coffee')||row.text.includes('午休'))
  for(let i=0;i<8;i++){
    // Hold one room at a fixed cadence so this isolates the budget multiplier.
    if(i===1){
      const session=ctx.rows('SELECT session FROM reading_items LIMIT 1')[0].session
      const depth=await ctx.api('models/reading/depth','PATCH',{session,level:'deep'})
      assert.equal(depth.intervalMs,1500)
    }
    const before=counts().n
    const batch=traffic.slice(i*12,i*12+12)
    await inject(command,batch)
    await until(()=>counts().digest===before+batch.length,'warm window',12000)
  }
  const {used}=await view()
  assert(used>10000)
  return used
}

if(import.meta.main)await withDemo(meteredDemo,async ctx=>{
  const { api,command,rows }=ctx
  const {get,set,view,waiting,usage,counts}=budget(ctx)
  const initial=await get()
  assert.equal(initial.settings.dailyTokens,500000)
  assert.equal(initial.settings.reservePercent,25)
  assert.equal(initial.settings.historyTokens,100000)
  assert.equal(initial.settings.subscriptionPercent,10)
  assert.equal(initial.settings.subscriptionHistoryPercent,2)
  assert.equal(initial.pool,null)
  await api(path,'PATCH',{dailyTokens:-1},400)
  await api(path,'PATCH',{subscriptionPercent:80,subscriptionHistoryPercent:30},400)
  await connect(ctx)
  assert.equal((await view()).sourceKind,'metered')
  const warmed=await warm(ctx)
  assert.equal(usage().reduce((t,r)=>t+r.charged,0),warmed)
  assert(usage().every(r=>r.sourceKind==='metered' && r.outcome==='ok' && r.reserved>=r.charged))
  const mode=async expected=>{
    const current=await view()
    assert.equal(current.mode,expected,JSON.stringify(current))
    console.log('PASS',current.mode,'spent',current.used,'ceiling',current.ceiling,'reserved',current.reserved)
  }
  const next=async ratio=>{
    const {used}=await view()
    return set({dailyTokens:Math.floor(used/ratio)})
  }
  await mode('full')
  await next(0.5)
  await mode('no_deep')
  const cut=counts().n
  await inject(command,[{room:'dm',text:direct}])
  await until(()=>waiting('deep')===1 && counts().judged===cut+1,'deep wait')
  assert.equal(counts().deep,0)
  assert((await api('ledger')).pending_me.some(item=>item.systemOfRecord==='chat' && item.conclusion.includes('链接')))
  assert(!rows('SELECT 1 FROM reading_items WHERE draft IS NOT NULL').length)
  await until(()=>counts().digest===cut+1,'still digesting',8000)
  const interval=()=>rows('SELECT next_digest-judged_at n FROM reading_items ORDER BY rowid DESC LIMIT 1')[0].n
  const normal=interval()
  await next(.64)
  await mode('slow')
  await inject(command,[{room:'group',text:moved}])
  await until(()=>counts().judged===cut+2,'slow window')
  assert.equal(interval(),4*normal)
  await until(()=>counts().digest===cut+2 || waiting('digest')>0,'slow digest',11000)
  if(waiting('digest'))console.log('Slow digest not started',JSON.stringify(await view()), JSON.stringify((await get()).waiting),usage().at(-2))
  assert.equal(counts().digest,cut+2)
  console.log('PASS time between digests',normal,'→',interval(),'ms')
  await next(.75)
  await mode('judge')
  await inject(command,[{room:'group',text:signature}])
  await until(()=>counts().judged===cut+3 && waiting('deep')===2,'judge reserve')
  await until(()=>waiting('digest')===1,'digest wait')
  assert((await api('ledger')).pending_me.some(item=>item.systemOfRecord==='chat' && item.conclusion.includes('签字')))
  await next(1)
  await mode('rules')
  const limit=(await view()).ceiling
  const charged=usage().length
  await inject(command,[{room:'dm',text:direct}])
  await until(()=>waiting('judge')===1,'only rules')
  assert.equal(usage().length,charged)
  await ask(api)
  assert(rows("SELECT id FROM model_usage WHERE origin='owner' AND outcome='ok'").length)
  assert.equal(usage().length,charged)
  console.log('PASS new work pending, no overspend or missing task, chief answered through separate real routing')
  await command('restart')
  await mode('rules')
  assert.equal((await view()).ceiling,limit)
  const paused=await set({paused:true,dailyTokens:500000})
  await api(path,'PATCH',{revision:paused.revision-1,paused:false},409)
  await mode('paused')
  await inject(command,[{room:'group',text:moved}])
  await until(()=>waiting('judge','paused')>=1,'paused')
  await ask(api)
  assert.equal(usage().length,charged)
  await set({paused:false})
  await until(()=>counts().judged===cut+5 && counts().digest===cut+5 && counts().deep===3,'recovered',20000)
  await mode('full')
  assert(!(await get()).waiting.length)
  assert.equal(usage().filter(r=>r.stage==='judge').length,13)
  assert.equal(usage().filter(r=>r.stage==='deep').length,3)
  assert.equal(rows('SELECT DISTINCT judge_call FROM reading_items').length,13)
  const modes=(await get()).changes.filter(c=>c.pool==='metered'&&c.lane==='live').map(c=>c.mode).reverse()
  assert.deepEqual(modes,['no_deep','slow','judge','rules','paused','full'])
  console.log('PASS durable transition receipts',modes.join(' → '),'and one completed judgment per event after resuming')
  const before=usage().length
  await command('restart')
  await pause(800)
  assert.equal(usage().length,before)
  console.log('PASS all pending work resumed, no duplicates across restart. Totals',JSON.stringify(counts()))
})
