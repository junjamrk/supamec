import assert from 'node:assert/strict'
import { test } from 'node:test'
import { documentSlug } from '../../core/knowledge/scoped-documents.ts'
import { isolate } from '../connect-reading/core.mjs'
import { startFixture } from '../connect-reading/fixture-server.mjs'

test('G14 章节范围与可检索段的交集',async t=>{
  assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
  const query='码头作业清单要求什么？'
  const protectedText='本段专有，必须带救生索。'
  const marker='码头作业清单'
  const lines='定期整理工具并移交当班值守人员，每项记录均应归档。\n'
  const text='# '+marker+'\n'+lines.repeat(34)+protectedText+'\n'+lines.repeat(90)
  const calls=[]
  let alter
  const fixture=await startFixture({respond:async body=>{
    const {evidence,items}=JSON.parse(body.messages.at(-1).content)
    if (items) {
      calls.push('判断')
      return {items:items.map(item=>({id:item.id,answers:{supported:true}}))}
    }
    const match=evidence.passages.find(p=>p.text.includes(protectedText))
    calls.push(match?'含目标段':'不含目标段')
    if(alter)alter()
    return {claims:match?[{statement:'必须带救生索。',citations:[{passage:match.id,quote:protectedText}]}]:[]}
  }})
  const core=await isolate({allow:[fixture.url]})
  try{
    const daemon=await core.start()
    const {api}=core
    const brain=(await api('sessions')).sessions.find(s=>s.kind==='brain')
    const scope={kind:'session',sessionId:brain.id}
    const {page}=await api('brain/documents','POST',{scope,source:{kind:'file',path:'工作安排.md',mediaType:'text/plain',
      data:Buffer.from(text).toString('base64')}})
    const {id}=await api('models/connections','POST',{name:'本机',baseUrl:fixture.url,wireApi:'chat',models:['fixture-a']})
    await api('models/connections/uses','PUT',{purpose:'reading',selected:{id,kind:'provider',model:'fixture-a'}})
    const router=daemon.memoryRouter()
    const db=router.dualBrain.workAdapter.getDatabase()
    const target=router.searchDocuments(brain.owner,scope,'救生索',10).find(p=>p.text.includes(protectedText))
    assert(target.part>1 && target.part<page.parts)
    const key=documentSlug(brain.owner,scope,target.id,target.part)
    const tag=(sensitivity,trust)=>assert.equal(db.prepare('UPDATE kb_docs SET sensitivity=?,trust_tag=? WHERE slug=?').run(sensitivity,trust,key).changes,1)
    const ask=async()=>{
      const start=calls.length
      const result=await api('brain/ask','POST',{scope,query})
      console.log('答复',result.answer,'请求顺序',calls.slice(start))
      return {...result,requests:calls.slice(start)}
    }
    for(const [level,trust] of [['l4','third_party_untrusted'],['normal','owner_verified']]){
      await t.test('章节中段标签为 '+level+' '+trust,async()=>{
        tag(level,trust)
        assert(!router.searchDocuments(brain.owner,scope,'救生索',10).some(p=>p.text.includes(protectedText)))
        const result=await ask()
        assert.deepEqual(result.requests,['不含目标段'])
        assert.equal(result.answer,'没有找到')
      })
      await t.test('生成候选后标签切到 '+level+' '+trust+'，不能再交给判断方',async()=>{
        tag('normal','third_party_untrusted')
        alter=()=>tag(level,trust)
        const result=await ask()
        alter=null
        assert.deepEqual(result.requests,['含目标段'])
        assert(!JSON.stringify(result).includes(protectedText))
        assert(!result.answer?.includes('救生索'))
      })
    }
    await t.test('恢复可检索状态后再次命中',async()=>{
      tag('normal','third_party_untrusted')
      const result=await ask()
      assert.deepEqual(result.requests,['含目标段','判断'])
      assert.equal(result.answer,'必须带救生索。 [1]')
    })
    assert.equal(core.rows('SELECT count(*) n FROM outbound_intents')[0].n,0)
  }finally{
    await core.stop()
    await fixture.close()
  }
})
