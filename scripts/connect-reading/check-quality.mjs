import assert from 'node:assert/strict'
import { isolate } from './core.mjs'
import { startFixture } from './fixture-server.mjs'
import { calibration, toItem } from './corpus.mjs'
import { conversationDecision, readJudgment } from '../../core/reading/rubric.ts'
import { addReader } from './check-wait.mjs'

async function checkQuality() {
  assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
  const incumbent=await startFixture()
  const challenger=await startFixture({accuracy:0.995})
  const low=await startFixture({accuracy:0.95})
  const core=await isolate({allow:[incumbent.url,challenger.url,low.url]})
  let daemon
  const api=core.api
  const report=()=>api('models/reading/quality')
  const ownerStatus=async()=> (await report()).promotions.find(row=>row.kind==='needs_owner')
  const feed=async()=> (await api('learning/feed?limit=200')).items.filter(row=>row.title.startsWith('reading/needs_owner/'))
  const verdicts=async()=> (await feed()).map(row=>row.title.split('/').at(-1))
  const question=conversationDecision(calibration.slice(0,2).map(toItem))
  const ctx={source:'messages',session:'paired',sensitivity:'normal'}
  async function probe(){
    const request={use:'shadow',offset:0}
    for(let i=0;i<16;i++){
      const result=await api('models/reading/measure','POST',request)
      assert(!result.unavailable)
      assert.equal(result.completed, (i+1)*25)
      request.run=result.run
      request.offset=result.completed
      if(i===0){
        await api('models/reading/measure','POST',{...request,offset:0},409)
        const calls=challenger.calls.length+low.calls.length
        await core.stop()
        daemon=await core.start()
        assert.equal(challenger.calls.length+low.calls.length,calls)
      }
      if(i===15)return result.scores.filter(s=>s.kind==='needs_owner')
    }
  }
  async function replay(round){
    for(let i=0;i<calibration.length;i+=40){
      const items=calibration.slice(i,i+40).map(({id,evidence})=>({id:round+'-'+id,evidence}))
      const result=await daemon.readingModels().decide(conversationDecision(items),{...ctx,compare:true})
      assert.equal(result.status,'answered', result.reason)
      for(const item of items)readJudgment(result.answers[item.id])
    }
    const view=await ownerStatus()
    console.log('paired',round,view.status,JSON.stringify(view.scores.map(s=>({language:s.language,TP:s.truePositives,FP:s.falsePositives,missed:s.falseNegatives,recall:s.recall,precision:s.precision}))))
    return view
  }
  const usage=()=>core.rows("SELECT origin,role,provider FROM model_usage WHERE stage='judge' ORDER BY seq DESC")
  async function actualReader(expectation){
    const before=usage().length
    const result=await daemon.readingModels().decide(question,{...ctx,compare:false})
    assert.equal(result.status,'answered')
    const calls=usage().slice(0,usage().length-before)
    assert(calls.some(c=>c.provider===expectation.id && c.role==='active'))
    return result
  }
  try{
    daemon=await core.start()
    const primary=await addReader({api,provider:incumbent.url},'fixture-a')
    const shadow=await addReader({api,provider:challenger.url},'fixture-b','shadow')
    const scores=await probe()
    assert(scores.every(s=>s.pass && s.positives===100 && s.negatives===100))
    assert.equal((await ownerStatus()).status,'shadow')
    assert.equal((await report()).pairs,0)
    assert.equal(usage().filter(row=>row.origin==='owner').length,16)
    assert.equal((await actualReader(primary)).judge,daemon.readingModels().describe().judge)
    console.log('PASS complete bilingual benchmark alone could not promote. Resumed after restart, stale progress rejected.')
    const up=await replay('near-perfect')
    assert.equal(up.status,'promoted')
    assert(up.scores.every(s=>s.truePositives===199 && s.positives===200 && s.falsePositives===1))
    assert.equal((await report()).pairs,800)
    assert((await verdicts()).includes('promoted'))
    const events=await verdicts()
    assert(events.includes('measured') && events.includes('shadow'))
    await core.stop()
    daemon=await core.start()
    assert.equal((await ownerStatus()).status,'promoted')
    const actual=await actualReader(shadow)
    const pos=calibration.filter(row=>row.expected.needs_owner).slice(-2)
    const test=await daemon.readingModels().decide(conversationDecision(pos.map(toItem)),{...ctx,compare:false})
    assert(pos.every(row=>readJudgment(test.answers[row.id]).needs_owner===false),'actual routing must use the promoted answer')
    assert.equal((await report()).pairs,800)
    console.log('PASS after restart the promoted judge actually controls this question, including its known errors')
    challenger.setAccuracy(0.97)
    const down=await replay('drift')
    assert.equal(down.status,'withdrawn')
    assert(down.scores.every(s=>s.truePositives===194 && s.falsePositives===6))
    assert((await verdicts()).includes('withdrawn'))
    await actualReader(primary)
    const fallback=await daemon.readingModels().decide(conversationDecision(pos.map(toItem)),{...ctx,compare:false})
    assert(pos.every(row=>readJudgment(fallback.answers[row.id]).needs_owner))
    console.log('PASS 97% withdrew automatically and restored the strongest configured reader')
    const next=await addReader({api,provider:low.url},'fixture-b','shadow')
    const below=await probe()
    assert(below.every(s=>s.recall===.95 && !s.pass))
    const rejected=await replay('weak')
    assert.equal(rejected.status,'held')
    assert(rejected.scores.every(s=>s.recall===.95))
    await actualReader(primary)
    const activity=await verdicts()
    assert(activity.includes('below') && activity.includes('held'))
    assert.equal((await report()).pairs,800)
    const sample=core.rows('SELECT * FROM reading_pairs LIMIT 1')[0]
    assert(!JSON.stringify(sample).includes(calibration[0].evidence))
    assert(!JSON.stringify(await feed()).includes(calibration[0].evidence))
    console.log('PASS 95% not promoted. Independent pairs after provider replacement. Owner feed',activity.join(', '))
    const all=(await api('models/usage')).totals.calls
    assert.equal(all,incumbent.calls.length+challenger.calls.length+low.calls.length)
    console.log('PASS',all,'physical requests in the persisted ledger, with measurements billed to the owner')
  } finally {
    await core.stop()
    await Promise.all([incumbent,challenger,low].map(server=>server.close()))
  }
}

if (import.meta.main) await checkQuality()
