// Q87。额外检查聊天代理如何处理旧评分来源。旧原生判断检查独立保留。
import assert from 'node:assert/strict'
import { isolate } from '../connect-reading/core.mjs'
import { startFixture } from '../connect-reading/fixture-server.mjs'
import { examples, toItem } from '../connect-reading/corpus.mjs'
import { conversationDecision, readJudgment } from '../../core/reading/rubric.ts'
import { installLoopbackPi } from './loopback-pi.mjs'

async function main(){
  assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
  const peer = await startFixture()
  const invalid = await startFixture({respond:()=>({items:[]})})
  const allowed = [peer.url,invalid.url]
  const core = await isolate({allow:allowed})
  try {
    installLoopbackPi(core.bin,allowed)
    const daemon = await core.start()
    const model = 'fixture-a'
    const port = daemon.readingModels()
    const api = 'models/connections'
    const ctx = {sensitivity:'unknown',source:'local-source',session:'代理问答'}
    const sample = ['zh','en'].flatMap(lang=>examples.filter(r=>r.language===lang).slice(0,10))
    assert.equal(sample.length,20)
    const request = conversationDecision(sample.map(toItem))
    const connect = async(name,decision,baseUrl=peer.url)=>{
      const {id} = await core.api(api,'POST',{name,baseUrl,wireApi:'chat',models:[model],decision})
      const selected = {id,kind:'provider',model}
      await core.api(api+'/uses','PUT',{purpose:'reading',selected})
    }
    const count = ()=>core.rows('SELECT count(*) n FROM model_usage')[0].n
    const attempts = ()=>peer.calls.length + invalid.calls.length
    const blocked = async(reason,context=ctx,input=request)=>{
      const before = count()
      assert.equal(attempts(),before)
      const denied = await port.decide(input,context)
      assert.equal(denied.status,'unavailable')
      assert.equal(denied.reason,reason)
      assert(!('answers' in denied))
      assert.equal(count(),before)
      assert.equal(attempts(),before)
    }
    await blocked('no_reading_source')
    for(const decision of ['openai','systemone',undefined]){
      await connect(decision??'chat',decision)
      await blocked('deadline',{...ctx,signal:AbortSignal.abort()})
      await blocked('permission',{...ctx,stillAllowed:()=>false})
      await blocked('unsupported',ctx,{...request,questions:{urgency:{type:'score',criteria:['a','b']}}})
      const before = count()
      const answer = await port.decide(request,ctx)
      assert.equal(answer.status,'answered')
      assert.equal(answer.usage.id,answer.call)
      assert.equal(answer.usage.program,'pi')
      assert.equal(answer.usage.measurement,'measured')
      assert.equal(answer.usage.stage,'judge')
      assert.equal(answer.usage.session,ctx.session)
      assert.equal(count(),before+1)
      assert.equal(attempts(),before+1)
      assert.equal(peer.calls.at(-1).path,'/v1/chat/completions')
      assert.equal(peer.calls.at(-1).items,20)
      for(const row of sample){
        const actual = answer.answers[row.id]
        assert.deepEqual(readJudgment(actual),row.expected)
        assert.equal(actual.needs_owner.probabilityTrue,null)
      }
      console.log(decision??'chat','中英文各十例，逐题相等，只有一次代理调用。未冒充原生概率。')
    }
    await connect('无效','openai',invalid.url)
    const reply = await port.decide(request,ctx)
    assert.equal(reply.status,'unavailable')
    assert.equal(reply.reason,'invalid_response')
    assert(!('answers' in reply))
    assert.equal(invalid.calls.length,1)
    assert.equal(count(),4)
    assert.equal(core.rows('SELECT outcome FROM model_usage WHERE id=?',reply.call)[0].outcome,'invalid')
    await core.api(api+'/uses','PUT',{purpose:'reading',selected:null})
    await blocked('no_reading_source')
    console.log('授权失效、要求原生评分、超时和未选择的调用均为零。空结果拒绝一次。')
  }finally{await core.stop(); await Promise.all([peer.close(),invalid.close()])}
}
await main()
