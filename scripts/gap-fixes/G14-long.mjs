import assert from 'node:assert/strict'
import { startFixture } from '../connect-reading/fixture-server.mjs'
import { isolate } from '../connect-reading/core.mjs'

async function main() {
  assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
  const query='北岬和南湾的补给清单有何不同？'
  const files=[
    ['a.md','北岬','箱内应配一套救生索。'],
    ['b.md','南湾','箱内应备两只救生圈。'],
  ]
  const statement='北岬配救生索，南湾配救生圈。'
  const filler='例行记录由当班人员整理，所有材料依次归入对应箱柜。\n'
  const shown=[]
  const fixture=await startFixture({respond:async body=>{
    const request=JSON.parse(body.messages.at(-1).content)
    if(request.items) {
      assert.deepEqual(JSON.parse(request.items[0].evidence).quotes,files.map(f=>f[2]))
      return {items:[{id:request.items[0].id,answers:{supported:true}}]}
    }
    const parts=request.evidence.passages
    shown.push(...parts)
    const citations=files.map(([,,quote])=>({passage:parts.find(p=>p.text.includes(quote))?.id,quote}))
    return {claims:citations.every(c=>c.passage)?[{statement,citations}]:[]}
  }})
  const core=await isolate({allow:[fixture.url]})
  try {
    const daemon=await core.start()
    const {api}=core
    const brain=(await api('sessions')).sessions.find(s=>s.kind==='brain')
    const scope={kind:'session',sessionId:brain.id}
    for (const [path,name,quote] of files) {
      const content='# 工作附录\n'+filler.repeat(380)+'## '+name+'补给清单\n'+filler.repeat(32)+quote+'\n'+filler.repeat(385)
      const {page}=await api('brain/documents','POST',{scope,source:{kind:'file',path,mediaType:'text/plain',
        data:Buffer.from(content).toString('base64')}})
      console.log(path,'共',page.parts,'段')
      assert(page.parts>25)
    }
    const plain=daemon.memoryRouter().searchDocuments(brain.owner,scope,query,10)
    assert(!plain.some(p=>files.some(f=>p.text.includes(f[2]))))
    const {id}=await api('models/connections','POST',{name:'回环',baseUrl:fixture.url,wireApi:'chat',models:['fixture-a']})
    await api('models/connections/uses','PUT',{purpose:'reading',selected:{id,kind:'provider',model:'fixture-a'}})
    const response=await api('brain/ask','POST',{scope,query})
    const included=files.map(f=>shown.some(p=>p.text.includes(f[2])))
    console.log('全文命中',plain.map(p=>[p.path,p.part]),'实际使用段数',shown.length,'两份清单正文命中',included,'答复',response.answer)
    assert(shown.length<=10)
    assert.deepEqual(included,[true,true])
    assert.equal(response.answer,statement+' [1][2]')
    for (const [i,[path,,quote]] of files.entries()) {
      const ref=response.citations[i]
      assert.equal(ref.path,path)
      assert.equal(ref.text,quote)
      const {id,part,revision}=ref
      const {excerpt}=await api('brain/excerpt','POST',{scope,id,part,revision})
      assert(excerpt.text.includes(quote))
      console.log(path,'原文第',part,'段第',ref.startLine,'行',quote)
    }
    assert.equal(fixture.calls.length,2)
    assert.equal(core.rows('SELECT count(*) n FROM outbound_intents')[0].n,0)
  } finally {
    await core.stop()
    await fixture.close()
  }
}
await main()
