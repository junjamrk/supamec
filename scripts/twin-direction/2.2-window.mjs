import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { until, withDemo } from '../session-model/demo-driver.mjs'
import { addReader, demoReading, install } from '../connect-reading/check-wait.mjs'
import { day, signature, moved } from '../connect-reading/traffic.mjs'
import { inject } from '../connect-reading/inject.mjs'

await withDemo([...demoReading,'--hold-reading=deep'],async ctx=>{
  const {api,rows,command}=ctx
  await install(ctx)
  const stream='ref:slack/TDEMO/conversation/CLAUNCH'
  await api('ambient/policies','PATCH',{stream,groupPolicy:'every_message'})
  await addReader(ctx)
  const traffic=day.flatMap(batch=>batch.rows).filter(row=>/午休|coffee/u.test(row.text))
  const size=121
  const burst=Array.from({length:size},(_,i)=>i===3?{room:'group',text:signature}:traffic[i%traffic.length])
  const stats=()=>rows("SELECT count(*) n,count(judged_at) judged,count(digest_at) digested,count(distinct next_digest) periods,count(distinct judge_call) calls,count(distinct digest_call) summaries,min(next_digest) cutoff,max(received) last FROM reading_items WHERE stream=?",stream)[0]
  const pending=()=>rows("SELECT count(*) n FROM model_usage WHERE stage='deep' AND outcome='pending'")[0].n
  await inject(command,burst,100)
  await until(()=>stats().n===size&&stats().judged>=40&&pending()===1,'第一批精读挂起',15000)
  const first=stats()
  console.log('首批已判，其余在等待',first)
  assert(first.judged<size && first.last<=first.cutoff)
  await pause(1900)
  if(process.argv.includes('--next'))await inject(command,[{room:'group',text:moved}],3000)
  await command('release-reading')
  const next=Number(process.argv.includes('--next'))
  await until(()=>stats().digested===size+next,'所有窗口完成',20000)
  const done=stats()
  console.log('跨过首个截止点再释放精读',done)
  console.log(rows('SELECT min(received) arrived,max(received) last,min(judged_at) judged,max(judged_at) end,next_digest,count(*) n FROM reading_items GROUP BY next_digest'))
  assert.equal(done.judged,size+next)
  assert.equal(done.calls,Math.ceil((size+next)/40))
  assert.equal(done.periods,1+next)
  assert.equal(done.summaries,1+next)
  const periods=rows('SELECT next_digest,count(*) n,min(received) first,max(received) last FROM reading_items GROUP BY next_digest ORDER BY next_digest')
  assert.equal(periods[0].n,size)
  assert.equal(periods[0].next_digest,first.cutoff)
  assert(periods[0].last<=first.cutoff)
  if(next){
    assert.equal(periods[1].n,1)
    assert(periods[1].first>first.cutoff)
  }
  assert.equal(rows("SELECT count(*) n FROM model_usage WHERE stage='digest'")[0].n,1+next)
  assert.equal(rows('SELECT count(*) n FROM outbound_intents')[0].n,0)
  assert.equal(rows('SELECT count(*) n FROM personal_outbound_intents')[0].n,0)
  await command('restart')
  await pause(500)
  assert.deepEqual(stats(),done)
  console.log('同一窗口一次，跨截止点的新消息另算。重启没有重读。')
})
