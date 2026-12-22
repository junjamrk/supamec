import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VirtualClock } from '../../core/clock.ts'
import { resolveAutonomy } from '../../core/policy/autonomy.ts'
import { ReadingWork } from '../../core/reading/work.ts'
import { handleInbound } from '../../core/sessions/inbound.ts'
import { Store } from '../../core/storage/store.ts'
import { workPack } from '../../packs/work/index.ts'
import { replay } from '../connect-reading/check-day.mjs'
import { demoReading } from '../connect-reading/check-wait.mjs'
import { withDemo, until } from '../session-model/demo-driver.mjs'

const cli = join(import.meta.dirname, 'G13.mjs')
const owner = 'UOWNER'
const day = '2026-12-21'
const ref = (kind, name) => 'ref:slack/TDEMO/' + kind + '/' + name
const member = ref('participant', owner)
const peer = ref('participant', 'UPEER')
const text = { type:'text', spans:[{ type:'text', text:'不要输出测试消息' }] }
const card = { type:'card', title:'卡片私密文字', body:[], fields:[], links:[] }
const image = { type:'image', ref:ref('entity','private') }
const mention = { type:'text', spans:[{ type:'mention', ref:member, label:'@owner' }] }
const quote = { type:'quote', ref:ref('message','q'), text:'引用样本' }
const file = { type:'file', ref:ref('entity','file'), name:'机密文件' }

function report(...args) {
  const path = execFileSync(process.execPath, [cli, '--sample', ...args], {encoding:'utf8'}).trim()
  const md = readFileSync(path,'utf8')
  console.log(path, '\n'+md)
  assert.match(md, /回环/)
  assert.doesNotMatch(md, /不要输出测试消息|卡片私密文字|引用样本|机密文件|TDEMO|UOWNER|UPEER|@owner|ref:|private/)
  assert.match(md, /实际降级.*无法/)
  return { path, md }
}

async function fixture(filePath) {
  const store = new Store(filePath)
  const work = new ReadingWork(store.rawDb)
  const clock = new VirtualClock(Date.parse('2026-12-20T15:59:58Z'))
  const gateInputs = []
  const sourceService = { installed:()=>[], canDeliver:()=>true, matchesDelivery:()=>true,
    route:async()=>({sendChannel:'source.fixture', grantVersion:'fixture', groupMembers:[member,peer]}) }
  try {
    store.context.packRegistry.register(workPack)
    for (const kind of ['dm','group']) {
      const stream = ref('conversation',kind)
      store.directory(stream,{ref:stream,kind,title:'私密标题',members:[member,peer]},clock.now().toISOString())
    }
    let count = 0
    async function post(blocks, extra = {}, {kind='dm', live=true, test=true, duplicate=false, rule}={}) {
      await clock.advanceBy(1000)
      const now = clock.now().getTime()
      const stream = ref('conversation',kind)
      const row = { id:ref('message', 'm'+(++count)), stream, conversationKind:kind, kind:'message.created',
        author:peer, authorKind:'human', isSelf:false, occurredAt:clock.now().toISOString(), content:{blocks}, ...extra }
      assert(store.transaction(()=>store.ingest('slack',row,stream,true,row.occurredAt,member)))
      const lane = { key:kind, scope:{owner,connector:'slack',sessionOwner:member,stream} }
      const direct = !row.isSelf && (kind==='dm' || blocks.includes(mention))
      const put = (l,v) => work.put(l,v,row.id,'',row.occurredAt,now,live,direct)
      put(lane,'v1')
      if (duplicate) {
        put(lane,'v2')
        put({key:'another',scope:{...lane.scope,owner:'another'}},'v1')
      }
      if (rule) work.exclude({scope:kind,version:'v1'},row.id,rule)
      if (test && live && !rule && !row.isSelf) await handleInbound({
        store, clock, owner, source:'slack', member, row, at:now, version:'v1', sourceService, sensitivity:'normal',
        changed(){}, verify:async()=>true, model:{model:'fixture'},
        judge:{evaluate:async()=>({models:{},ambient:{engage:true,attention:'needs',triggerEventId:row.id,replyText:'可以'}})},
        policyGate:{resolveAutonomy:(_,action,audience,caps)=>resolveAutonomy(undefined,action,audience,caps)},
        gate:{ listIntents:()=>[], executeAutoSend:async input=>{ gateInputs.push(input.untrustedInput) } },
      })
      return row.id
    }
    const close = () => post([text],{author:member,isSelf:true})
    const old = await post([card],{},{test:false})
    await post([text],{},{duplicate:true})
    await close()
    for (let i=0; i<21; i++) await post([text])
    assert.deepEqual(gateInputs, [true,...Array(20).fill(false),true])
    await close()
    await post([quote,card,card,image])
    await close()
    await post([text],{forwardedFrom:ref('message','forward')})
    await close()
    await post([text],{kind:'message.edited',target:ref('message','absent')})
    await post([text])
    await close()
    await post([text],{replyTo:ref('message','late')})
    await post([text],{id:ref('message','late'),occurredAt:'2026-12-20T14:00:00Z'},{live:false})
    await close()
    await post([text],{replyTo:old})
    await close()
    const original = await post([text])
    await post([text],{kind:'message.edited',target:original,content:{blocks:[{type:'text',spans:[{type:'text',text:'修改后的纯文字'}]}]}})
    await post([text])
    await close()
    await post([image],{},{kind:'group'})
    await post([mention,text],{},{kind:'group'})
    await post([text,file])
    await close()
    await post([image])
    await post([text],{authorKind:'bot'})
    await post([text],{},{rule:'muted'})
    await post([text],{},{rule:'echo'})
    await post([text],{},{live:false})
    await clock.advanceBy(86400000)
    await post([text],{},{test:false})
    assert.deepEqual(gateInputs.slice(22), [true,true,true,true,true,false,false,true,true])
    assert.equal(store.rawDb.prepare('SELECT count(*) n FROM outbound_intents').get().n,0)
    console.log('真实入站交给闸门', gateInputs.length, '条，命中', gateInputs.filter(Boolean).length, '条。只接收判断，无外发通道。')
    console.log('第 20 条可信，第 21 条积压。普通编辑不降级，原文缺失的编辑降级。')
    return gateInputs
  } finally { store.close() }
}

async function check() {
  const root = mkdtempSync(join(tmpdir(),'g13-'))
  const state = join(root,'只读')
  mkdirSync(state)
  const file = join(state, 'super-agent.sqlite')
  const hash = () => createHash('sha256').update(readFileSync(file)).digest('hex')
  try {
    const source = join(root,'super-agent.sqlite')
    const baseline = await fixture(source)
    console.log('报告前夹具目录',readdirSync(root))
    copyFileSync(source,file)
    assert.deepEqual(readdirSync(state),['super-agent.sqlite'])
    const original = hash()
    const base = ['--state',state,'--zone','Asia/Shanghai','--day',day]
    const args = [...base, '--owner', owner]
    const {path,md} = report(...args)
    assert.match(md, new RegExp('有资格 '+baseline.length+' 条，触发 '+baseline.filter(Boolean).length+' 条，比例 29.03%'))
    for (const [label, count] of Object.entries({引用:1,卡片:3,图片:2,编辑:1,积压:1,缺上级:1,转发:1,文件:1})) {
      assert(md.includes('| '+label+' | '+count+' |'),label)
    }
    assert.equal(report(...args).path,path)
    assert.match(report('--state',state,'--zone','UTC','--day','2026-12-01','--owner',owner).md,/有资格 0 条，触发 0 条，比例 无样本/)
    const multi = spawnSync(process.execPath,[cli,'--sample',...base],{encoding:'utf8'})
    assert.notEqual(multi.status,0)
    assert.match(multi.stderr,/--owner/)
    assert.equal(hash(),original)
    assert.deepEqual(readdirSync(state).filter(f=>!f.endsWith('-wal')&&!f.endsWith('-shm')),['super-agent.sqlite'])
    console.log('通过。原库摘要不变、可重复、无正文和账号、跨日、空分母、多本人隔离、重复授权及同条多因。')
  } finally { rmSync(root,{recursive:true,force:true}) }
}

async function workday(ctx) {
  await replay(ctx)
  const [ledger] = ctx.rows('SELECT day FROM model_usage WHERE origin=? LIMIT 1','reading')
  const [input] = ctx.rows("SELECT count(*) n, sum(direct) direct FROM reading_items WHERE lane='live' AND rules IS NULL")
  console.log('G2 回环日入站',input)
  assert.equal(input.n,102)
  assert(input.direct>0)
  const {md} = report('--state',ctx.stateDir,'--day',ledger.day)
  assert(md.includes('有资格 '+input.direct+' 条，触发 1 条，比例 50.00%'))
  assert(md.includes('| 积压 | 1 |'))
  assert.equal(ctx.rows('SELECT count(*) n FROM outbound_intents')[0].n,0)
  console.log('通过。G2 的回环工作日、真实四级阅读本地回执、外发 0。')
}

async function cards({api,command,rows,stateDir}) {
  await api('sources/slack.user/install','POST',{})
  const judged = () => rows(`SELECT e.recorded_at AS instant, w.lane, w.direct, w.rules,
    (SELECT group_concat(b.value->>'type') FROM json_each(e.data,'$.content.blocks') b) AS types
    FROM perception_judgments j JOIN events e ON e.id=j.event_id LEFT JOIN reading_items w ON w.event=e.id
    WHERE json_valid(j.scope) AND j.scope->>0='session' ORDER BY e.rowid`)
  await until(()=>judged().length===1,'第一条私聊')
  await command('share')
  await until(()=>judged().length===2,'卡片')
  await command('media')
  await until(()=>judged().length===3,'附件')
  console.log('卡片判断、阅读回执和消息类型', judged())
  const {md} = report('--state',stateDir,'--day',judged()[0].instant.slice(0,10),'--zone','UTC')
  assert(md.includes('有资格 3 条，触发 2 条，比例 66.67%'))
  assert(md.includes('| 卡片 | 2 |'))
  assert(md.includes('| 图片 | 1 |'))
  assert(md.includes('| 文件 | 1 |'))
  await command('receipts')
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir,'receipts.json'),'utf8')),[])
  console.log('通过。私聊中的附件完整计入，转发卡片和紧接的图片、文件只计两次，外发 0。')
}

if (process.argv.includes('--cards')) await withDemo(['--verify-sources','--cards'],cards)
else if (process.argv.includes('--baseline')) {
  const root = execFileSync('bash',[join(import.meta.dirname,'G2-baseline.sh')],{encoding:'utf8'}).trim()
  const baseline = await import(join(root,'scripts/session-model/demo-driver.mjs'))
  console.log('运行 G2 冻结工作树',root)
  await baseline.withDemo(demoReading,workday)
} else if (process.argv.includes('--workday')) await withDemo(demoReading,workday)
else await check()
