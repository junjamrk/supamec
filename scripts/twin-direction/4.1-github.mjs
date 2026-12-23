import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { isolate } from '../connect-reading/core.mjs'
import { installLoopbackPi } from './loopback-pi.mjs'
import { startFixture } from '../connect-reading/fixture-server.mjs'

async function verify() {
  const sha='a'.repeat(40)
  const server=await startFixture({respond(body){
    const request=body.messages.findLast(m=>m.role==='user').content
    console.log('输入',request.slice(0,64),'含提交号',request.includes(sha))
    if(request==='OK')return 'OK'
    assert(!request.includes(sha))
    const input=JSON.parse(request)
    if(input.questions)return {items:input.items.map(({id,evidence})=>{
      const {text}=JSON.parse(evidence)
      const labels={needs_owner:text.startsWith('请'),commitment:false,worth_knowing:true,progress:'unrelated',relation:'none',
        urgency:'normal',same_matter:'none',answered:false,should_speak:false}
      return {id,answers:Object.fromEntries(Object.keys(input.questions).map(key=>[key,labels[key]]))}
    })}
    const {messages,text}=input.evidence
    if(messages)return {findings:messages.filter(m=>m.text.startsWith('请')).map(m=>({
      kind:'task',id:m.id,summary:m.text,quote:m.text,related:null,
    }))}
    return {summary:text,quote:text,dueAt:null,replyText:null}
  }})
  const core=await isolate()
  installLoopbackPi(core.bin,[server.url])
  const {api,rows}=core
  const {createGitHubSource}=await import('../../packs/github/source.ts')
  const {githubPack}=await import('../../packs/github/index.ts')
  const now=Date.now()
  const ago=seconds=>new Date(now-seconds*1000).toISOString()
  const actor={login:'reviewer'}
  const samples=['合并变更','复查缺陷','回查另一项','跟进重开','看交叉引用'].map((text,i)=>({
    number:i+1,title:'请'+text,state:i===3||i===4?'open':'closed',user:actor,created_at:ago(85-i),updated_at:ago(5),
    html_url:'https://fixture.invalid/lab/product/'+(i===0?'pull/':'issues/')+(i+1),repository_url:'https://api.github.com/repos/lab/product',
    ...(i===0?{pull_request:{merged_at:ago(30)}}:{}),
  }))
  const rest={
    async get(path){
      if(path==='/user')return {login:'owner',id:11}
      if(path==='/repos/lab/product/pulls/1')return {head:{sha:'b'.repeat(40),ref:'topic'},merge_commit_sha:sha}
      const n=path.match(/^\/repos\/lab\/product\/issues\/(\d+)$/u)?.[1]
      assert(n,path)
      return samples[Number(n)-1]
    },
    async paginate(path){
      if(path==='/search/issues')return samples
      if(path==='/repos/lab/product/pulls/1/comments')return []
      const n=Number(path.match(/^\/repos\/lab\/product\/issues\/(\d+)\/timeline$/u)?.[1])
      assert(n,path)
      const closure={event:n===1?'merged':'closed',id:100+n,actor,created_at:ago(31-n),commit_id:n===3?'d'.repeat(40):sha}
      if(n===4)return [closure,{event:'reopened',id:110,actor,created_at:ago(12)}]
      if(n===5)return [{event:'cross-referenced',actor,created_at:ago(15),source:{issue:{...samples[0],repository:{full_name:'lab/product'}}}}]
      return [closure]
    },
  }
  try{
    await core.start({profile:'full',connectors:undefined,packs:[githubPack],sourceAdapters:[createGitHubSource(rest)],
      config:{proactivity:{briefingEnabled:false},chatIntake:{idleFlushMs:50,digestMs:200}}})
    await api('runtimes/programs','POST',{})
    const {id}=await api('models/connections','POST',{name:'本机测试',baseUrl:server.url,wireApi:'chat',models:['fixture-a']})
    await api('models/connections/uses','PUT',{purpose:'reading',selected:{kind:'provider',id,model:'fixture-a'}})
    assert.equal((await api('sources/github.user/install','POST',{step:'connect'})).result.state,'connected')
    for(let i=0;i<200;i++){
      const status=rows("SELECT COUNT(*) AS n FROM reading_items WHERE projected_at IS NOT NULL AND rules IS NULL")[0]
      if(status.n===16)break
      await pause(50)
    }
    console.log('实际调用',server.calls.length)
    console.log(rows('SELECT count(*) AS n,lane,judge_wait,deep_wait,digest_wait,graph_wait,projected_at IS NOT NULL AS ready FROM reading_items GROUP BY 2,3,4,5,6,7'))
    const board=await api('canvas')
    const tasks=samples.map(row=>board.cards.find(c=>c.title===row.title))
    console.log('任务',board.cards.map(c=>c.title),'自动线',board.lines)
    assert(tasks.every(Boolean))
    const edges=board.lines.filter(l=>l.origin==='closure')
    assert.equal(edges.length,1)
    const [pr,issue]=tasks
    assert.equal(edges[0].from,pr.id)
    assert.equal(edges[0].to,issue.id)
    assert.equal(edges[0].kind,'order')
    assert.match(edges[0].event,/event%2F102/u)
    assert(!JSON.stringify(board).includes(sha))
    assert(issue.evidence.some(e=>e.ref===edges[0].event))
    await api('canvas/actions','POST',{action:'unlink',kind:'order',from:pr.id,to:issue.id,requestId:crypto.randomUUID(),baseVersion:board.version})
    assert(!(await api('canvas')).lines.some(l=>l.origin==='closure'))
    await api('sources/github.user/disconnect','POST',{})
    assert(!(await api('canvas')).cards.some(c=>tasks.some(t=>t.id===c.id)))
    console.log('只认已合并且关闭提交一致的唯一一对。重新打开、交叉引用和其他提交均已排除。删除与断开后不重现。')
  }finally{await core.stop();await server.close()}
}
await verify()
