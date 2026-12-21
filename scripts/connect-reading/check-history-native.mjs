import assert from 'node:assert/strict'
import { withDemo, until } from '../session-model/demo-driver.mjs'
import { budget, meteredDemo } from './check-limits.mjs'
import { addReader,install } from './check-wait.mjs'
import { historyRows } from './history-fixture.mjs'

for (const decision of ['openai','systemone']) {
  await withDemo([...meteredDemo,'--archive'], async ctx => {
    const { api, rows } = ctx
    const { set }=budget(ctx)
    await addReader({...ctx,provider:'https://metered.invalid/v1'}, 'fixture-a','reading', decision)
    const progress=async()=>(await api('models/reading/history')).items.find(r=>r.source==='slack').progress
    const calls=()=>rows(`SELECT seq,stage,outcome,charged,reserved,
      (SELECT count(*) FROM reading_items i WHERE i.judge_call=m.id) n
      FROM model_usage m WHERE lane='history' ORDER BY seq`)
    await set({historyTokens:26000})
    await install(ctx)
    const partial=await until(async()=>{
      const p=await progress()
      return p.judged>0 && p.waiting>0 && !calls().some(c=>c.outcome==='pending') && p
    },'a prefix of the archive',18000).catch(async e=>{console.log(await progress(),calls());throw e})
    const before=calls()
    assert(partial.judged<historyRows().length)
    assert(before[0].n>0 && before[0].n<40)
    assert(before.every(call=>call.reserved<=26000 && call.charged<=call.reserved))
    assert(before.reduce((n,call)=>n+call.charged,0)<=26000)
    console.log('PASS',decision,'first reservation',before[0].reserved,'items',before[0].n,'of 40, judged before cap',partial.judged)
    await set({historyTokens:1_000_000})
    const finished=await until(async()=>{
      const p=await progress()
      return p.complete===historyRows().length && p
    },'all archive batches',28000).catch(async e=>{console.log(await progress(),calls());throw e})
    const attempts=calls()
    assert.equal(finished.waiting,0)
    assert(attempts.every(c=>c.outcome==='ok' && c.charged<=c.reserved))
    assert(attempts.filter(c=>c.stage==='judge').every(c=>c.n>0))
    assert.equal(attempts.reduce((n,c)=>n+c.n,0),historyRows().length)
    console.log('PASS',decision,'all',finished.complete,'judged and digested; no duplicate requests or charges')
  })
}
