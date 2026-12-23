// Q87。用归档的真实边界验证代理预算。保留原生评分路径的旧检查。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { withDemo, until } from '../session-model/demo-driver.mjs'
import { budget, meteredDemo } from '../connect-reading/check-limits.mjs'
import { addReader, install } from '../connect-reading/check-wait.mjs'
import { historyRows } from '../connect-reading/history-fixture.mjs'

async function archive(decision, cap) {
  await withDemo([...meteredDemo,'--archive'], async ctx => {
    const { api, command, rows, stateDir } = ctx
    const { set } = budget(ctx)
    const total = historyRows().length
    const progress = async () => (await api('models/reading/history')).items.find(r => r.source === 'slack').progress
    const calls = () => rows(`SELECT seq,program,stage,outcome,charged,reserved,measurement,sourceKind,
      (SELECT count(*) FROM reading_items i WHERE i.judge_call=m.id) n,
      (SELECT count(*) FROM reading_items i WHERE i.digest_call=m.id) digested,
      (SELECT count(*) FROM reading_items i WHERE i.deep_call=m.id) detailed
      FROM model_usage m WHERE lane='history' ORDER BY seq`)
    const verify = async (limit, p) => {
      const records = calls()
      await command('archive-probe')
      const probe = JSON.parse(readFileSync(join(stateDir,'archive-probe.json'),'utf8'))
      assert.equal(probe.matches,1)
      assert.equal(probe.calls,records.length)
      assert.equal(records.length,rows("SELECT count(*) n FROM model_usage")[0].n)
      let spent = 0
      for(const r of records){
        assert.equal(r.sourceKind,'metered')
        assert.equal(r.program,'pi')
        assert.equal(r.measurement,'measured')
        assert.equal(r.outcome,'ok')
        assert(r.charged > 0 && r.charged <= r.reserved)
        assert(spent + r.reserved <= limit)
        spent += r.charged
        if(r.stage === 'deep') assert(r.detailed === 1 && !r.n && !r.digested)
        else {
          assert.equal(r.detailed,0)
          assert(r.stage === 'judge' ? r.n > 0 && r.n <= 40 && !r.digested :
            r.stage === 'digest' && r.digested > 0 && !r.n)
        }
      }
      assert.equal(records.reduce((n,r)=>n+r.n,0),p.judged)
      console.log({decision,cap,limit,spent,judged:p.judged,complete:p.complete,waiting:p.waiting,
        requests:probe.calls,batches:records.filter(r=>r.n).map(r=>[r.n,r.reserved,r.charged])})
      return records
    }
    await addReader({...ctx,provider:'https://metered.invalid/v1'},'fixture-a','reading',decision)
    await set({historyTokens:cap})
    await install(ctx)
    const partial = await until(async()=>{
      const p = await progress()
      const deferred = rows("SELECT count(*) n FROM reading_items WHERE lane='history' AND judge_wait='limit'")[0].n
      return p.judged > 0 && deferred > 0 && p.waiting > 0 && !calls().some(c=>c.outcome==='pending') && p
    },'归档在额度内判断一部分',18000)
    assert(partial.judged < total)
    const before = await verify(cap,partial)
    assert(before.some(r=>r.n>0 && r.n<40))
    if (cap === 13000) assert(before[0].n>0 && before[0].n<40)
    else assert.equal(before[0].n,40)
    await set({historyTokens:1_000_000})
    const finished = await until(async()=>{
      const p = await progress()
      return p.complete === total && p
    },'补额度后所有归档都完成',28000)
    assert.equal(finished.waiting,0)
    assert.equal(finished.judged,total)
    const all = await verify(1_000_000,finished)
    assert.deepEqual(all.slice(0,before.length),before)
    assert.equal(all.reduce((n,r)=>n+r.digested,0),total)
    assert.equal(all.reduce((n,r)=>n+r.detailed,0),1)
    assert.equal(rows("SELECT count(*) n FROM reading_items WHERE json_extract(judgment,'$.needs_owner') AND deep_call IS NOT NULL")[0].n,1)
  })
}

assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
for(const decision of ['openai','systemone']) {
  for(const cap of [26000,13000]) await archive(decision,cap)
}
