import assert from 'node:assert/strict'
import { addReader } from '../connect-reading/check-wait.mjs'
import { calibrate } from '../connect-reading/mixed-fixture.mjs'
import { isolate } from '../connect-reading/core.mjs'
import { startFixture } from '../connect-reading/fixture-server.mjs'
import { conversationRequest } from '../../core/reading/conversation.ts'

async function run(){
  const calls=[]
  function respond(role){
    return body=>{
      const prompt=JSON.parse(body.messages.at(-1).content)
      if(!prompt.items[0].evidence.includes('配对核对专用'))return
      assert.equal(prompt.items[0].id,'0')
      const keys=Object.keys(prompt.questions)
      calls.push({role,keys})
      const answers={needs_owner:role==='secondary',worth_knowing:false,commitment:false,urgency:'normal',
        same_matter:role==='primary'?'A':'B',answered:true,should_speak:false,progress:'done',relation:'after_A'}
      return {items:prompt.items.map(({id})=>({id,answers:Object.fromEntries(keys.map(k=>[k,answers[k]]))}))}
    }
  }
  const main=await startFixture({respond:respond('primary')})
  const shadow=await startFixture({accuracy:0.995,respond:respond('secondary')})
  const core=await isolate({allow:[main.url,shadow.url]})
  try{
    const daemon=await core.start()
    const {api}=core
    await addReader({api,provider:main.url},'fixture-a')
    await addReader({api,provider:shadow.url},'fixture-b','shadow')
    const test={use:'shadow',offset:0}
    for(let i=0;i<16;i++){
      const result=await api('models/reading/measure','POST',test)
      assert.equal(result.completed,(i+1)*25)
      test.run=result.run
      test.offset=result.completed
    }
    const reader=daemon.readingModels()
    await calibrate(reader)
    const status=await api('models/reading/quality')
    assert.equal(status.pairs,800)
    const active=status.promotions.filter(r=>r.status==='promoted').map(r=>r.kind)
    console.log('通过原测量及对照后启用',active)
    assert(active.includes('needs_owner'))
    const errors=[]
    for(const [i,compare] of [false,true].entries()){
      const request=conversationRequest({sessionOwner:'me'},'dm',[{
        line:{id:'update-'+i,text:'Sent it.',at:'2026-12-23T02:03:00Z',author:'partner',own:false,mentions:[]},
        candidates:['寄出新版清单','寄出旧版清单'],responsible:['speaker','speaker'],person:{displayName:'苏晴',facts:[{key:'分工',value:'配对核对专用'}]},
      }])
      calls.length=0
      const result=await reader.decide(request,{compare,sensitivity:'normal',source:'chat',session:'paired'})
      const fields=result.answers?.['update-'+i]
      console.log(compare?'含对照':'只分题',JSON.stringify(calls),fields)
      try{
        assert.equal(result.status,'answered')
        assert.equal(calls.length,2)
        const [a,b]=calls
        assert.equal(a.role,'primary')
        assert.equal(b.role,'secondary')
        assert(b.keys.includes('needs_owner'))
        for (const key of ['progress','relation']){
          assert(a.keys.includes(key))
          assert(!b.keys.includes(key))
        }
        assert(a.keys.includes('same_matter'))
        assert.equal(fields.needs_owner.value,true)
        assert.equal(fields.same_matter.choice,'A')
        assert.equal(fields.progress.choice,'done')
        assert.equal(fields.relation.choice,'after_A')
        assert(result.adoption.kinds.includes('needs_owner'))
        assert(!result.adoption.kinds.includes('same_matter'))
        if(compare){
          const row=core.rows('SELECT language,expected,observed FROM reading_pairs ORDER BY seq DESC LIMIT 1')[0]
          console.log('英文原句，中文姓名和候选卡片，评分语言',row.language)
          assert.equal(row.language,'en')
          for(const result of [row.expected,row.observed])assert.deepEqual(Object.keys(JSON.parse(result)).sort(),
            ['answered','commitment','needs_owner','same_matter','should_speak','urgency','worth_knowing'])
        }
      }catch(e){errors.push(e)}
    }
    const plain=conversationRequest({sessionOwner:'me'},'dm',[{
      line:{id:'source-language',text:'Sent it.',at:'2026-12-23T02:03:00Z',author:'partner',own:false,mentions:[]},
      person:{displayName:'配对核对专用',facts:[]},
    }])
    const sample=await reader.decide(plain,{compare:true,sensitivity:'normal',source:'chat',session:'paired'})
    assert.equal(sample.status,'answered')
    const language=core.rows('SELECT language FROM reading_pairs ORDER BY seq DESC LIMIT 1')[0].language
    console.log('独立对照，只有中文姓名和英文原句。评分语言',language)
    assert.equal(language,'en')
    if(errors.length)throw new AggregateError(errors)
    console.log('新增问题和所指的对象由同一个程序回答。原分题、配对和启用记录仍有效。')
  }finally{await core.stop();await main.close();await shadow.close()}
}
await run()
