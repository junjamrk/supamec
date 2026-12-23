// 只准经由实际 Pi 子进程访问回环测试端。来源只使用进程内的 Slack 协议替身。
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { createFailClosedOutboundConnector } from '../../core/main.ts'
import { workPack } from '../../packs/work/index.ts'
import { ClaimsStore } from '../../core/knowledge/claims-store.ts'
import { until } from '../session-model/demo-driver.mjs'
import { createSlackFixture } from '../session-model/slack-fixture.mjs'
import { install } from '../connect-reading/check-wait.mjs'
import { base,lab,realPi } from './key-lab.mjs'
import { peer,model } from './pi-peer.mjs'
import { known } from './fixture.mjs'

const first = '请保留上次的远航发布单。'
const enquiry = '远航这次用哪个代号？'
const red = '麻烦垫一下八十元，好吗？'
const task = line => ({
  needs_owner:line.text===first || line.text.endsWith('？'),
  worth_knowing:false,commitment:false,urgency:'normal',same_matter:line.text===enquiry&&line.A?.includes('远航发布单')?'A':'none',
  answered:false,should_speak:line.text.endsWith('？'),progress:'unrelated',relation:'none',
})
function answer(log,body){
  const end=body.messages.at(-1).content
  const question=typeof end==='string'?end:end.map(m=>m.text).join('')
  if(question==='OK')return 'OK'
  const data=JSON.parse(question)
  log.push(data)
  if(data.items) return JSON.stringify({items:data.items.map(item=>{
    const reply=task(JSON.parse(item.evidence))
    return {id:item.id,answers:Object.fromEntries(Object.keys(data.questions).map(k=>[k,reply[k]]))}
  })})
  const {text,twin}=data.evidence
  if (!text) return JSON.stringify({findings:[]})
  const detail={summary:text,quote:text,dueAt:null,replyText:null}
  if (twin) {
    // 故意漏报钱款风险。确认发送前须由产品再次拦截。
    detail.replyRisk='clear'
    detail.replyText=text===red?'我先垫上。':twin.aboutYou.facts[0]?.value??'没找到。'
  }
  return JSON.stringify(detail)
}

async function main(){
  const log=[]
  const server=await peer(body=>answer(log,body))
  const core=await lab([server])
  const {api,bin,rows,stop,clean}=core
  const slack=createSlackFixture()
  const receipts=async()=>slack.deliveries
  const work=()=>rows('SELECT event,judged_at,judge_wait,deep_at,deep_wait,draft FROM reading_items ORDER BY received,event')
  let db
  try{
    realPi(bin,process.argv[2])
    const d=await core.start({
      packs:[workPack],
      sourceAdapters:[slack.createFixtureSlackSource({empty:true})],
      outboundConnector:createFailClosedOutboundConnector(),
      config:{packs:{enabled:[workPack.id]},observeOnly:false,capabilities:{write:true},chatIntake:{idleFlushMs:200}},
    })
    assert.equal(d.writeEnabled,true)
    const {provider,agent}=await api(base+'/connect','POST',{name:'远航',baseUrl:server.baseUrl,wireApi:'chat',secret:server.token})
    assert.equal(agent,'pi')
    assert.equal((await api(base)).reading,null)
    await install(core)
    const n=server.seen.length
    assert.equal(n,1)
    slack.injectSlackMessage('dm',first)
    const wait=(test,label)=>until(test,label,24000)
    await wait(()=>work()[0]?.judge_wait==='no_reading_source','未启用阅读')
    assert.equal(server.seen.length,n)
    console.log('接入后的第一条私聊未外发，只有一次连接试答。')
    const selected={id:provider.id,model,kind:'provider'}
    await api(base+'/uses','PUT',{purpose:'reading',selected})
    await wait(()=>work()[0]?.deep_at,'开启后首条读取')
    const person=await wait(async()=>(await api('sessions')).sessions.find(s=>s.kind==='person'&&s.source?.id==='slack'&&s.canDeliver),'真实会话')
    const path=async()=>'sessions/'+encodeURIComponent(person.id)
    const url=await known({api,path,receipts})
    const deliveries=async()=>(await api(url+'/deliveries')).items
    const code='远航代号青舟'+randomUUID().slice(0,6)
    db=new DatabaseSync(d.dbPath,{timeout:4000})
    const memory=new ClaimsStore(db,Date.now)
    const remember=(subjectId,value,extra={})=>assert(memory.reconcileClaim({
      owner:'reading-test',brain:'work',subjectId,predicate:'invariant',qualifier:value,
      value,trustTag:'owner_verified',sensitivity:'normal',sourceRef:'owner:local',...extra,
    }).claim)
    remember('global',code)
    remember('global','禁止私密',{brain:'private',sensitivity:'l4'})
    remember('ref:slack/TDEMO/participant/USUQING','习惯称呼小苏')
    remember('ref:slack/TDEMO/participant/USUQING2','禁止同名')
    await api(url,'PATCH',{level:'silent_auto'})
    slack.injectSlackMessage('dm',enquiry)
    const sent=await wait(async()=>(await deliveries()).find(x=>x.state==='confirmed'&&x.text.includes(code)),'读实际记忆，按授权回复')
    const draft=log.find(q=>q.evidence?.text===enquiry&&q.evidence.twin)
    const {aboutYou,recent,person:page,cards}=draft.evidence.twin
    const judged=log.flatMap(q=>q.items??[]).map(i=>JSON.parse(i.evidence)).find(i=>i.text===enquiry)
    console.log('首轮候选',judged.A,'首轮卡片',judged.cards,'拟稿卡片',cards)
    assert(judged.cards.some(c=>c.title.includes('远航发布单')))
    assert(aboutYou.facts.some(r=>r.value===code))
    assert.equal(page.displayName,'苏晴')
    assert(JSON.stringify(page).includes('习惯称呼小苏'))
    assert(recent.some(m=>m.text===first))
    assert(cards.some(c=>c.title.includes('远航发布单')))
    assert.equal(sent.level,'silent_auto')
    assert.deepEqual(sent.redLines,[])
    assert.equal(slack.deliveries.length,2)
    assert(slack.deliveries.at(-1).text.includes(code))
    assert((await api('routines/results')).items.flatMap(r=>[r,...(r.readingLines??[])]).some(r=>r.sessionId===person.id&&r.text.includes(code)))
    console.log('只在本人记忆中出现的随机代号',code,'实际回环回复',slack.deliveries.at(-1).text,'已进简报')
    slack.injectSlackMessage('dm',red)
    const ask=await wait(async()=>(await deliveries()).find(x=>x.text.includes('我先垫上')),'钱款降级')
    console.log('程序误判无风险后的实际等级和状态',ask.level,ask.state,ask.redLines)
    assert.equal(ask.level,'ask')
    assert.equal(ask.state,'draft')
    assert.deepEqual(ask.redLines,['commitment'])
    assert.equal(slack.deliveries.length,2)
    assert.doesNotMatch(JSON.stringify(server.seen),/禁止私密|禁止同名/u)
    assert(!JSON.stringify(server.seen).includes(server.token))
    assert.deepEqual(server.seen.flatMap(b=>b.tools??[]),[])
    const usage=(await api('models/usage')).items.filter(r=>r.provider===provider.id)
    console.log('提供方收到和账本计入',server.seen.length,usage.length,usage.map(r=>r.purpose))
    assert.equal(usage.length,server.seen.length)
    assert(usage.every(x=>x.program==='pi'&&x.outcome==='ok'&&x.input===47&&x.output===9))
    clean()
  }catch(error){
    console.log('实跑路径',work(),log.map(q=>q.items?.length??q.evidence?.text))
    throw error
  }finally{db?.close();await stop();server.close()}
}
await main()
