import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createImIngress, createImIngressPack, imIngressPack } from '../../packs/im-ingress/index.ts'
import { VirtualClock } from '../clock.ts'
import { SourceRunner } from '../connectors/source-runner.ts'
import { changeSchema, parseRef, plainText, type Ref } from '../domain.ts'
import { Store } from '../storage/store.ts'

const time = 1_800_000_000
const instant = (delta: number) => new Date((time+delta)*1000).toISOString()
const text = 'private text'
const dingtalk = {
  robotCode:'A', chatbotCorpId:'T', senderCorpId:'T', senderId:'U', conversationId:'C',
  conversationType:'2', msgtype:'text', msgId:'msg+/a=', createAt:time*1000, text:{content:text},
}
const wechat = {
  message_id:'9007199254740993', from_user_id:'U', to_user_id:'A', message_type:1, message_state:2,
  create_time_ms:time*1000, item_list:[{type:1,text_item:{text}}], context_token:'not-for-archive',
}

function fixture(t: TestContext, platform: Parameters<typeof createImIngress>[0]='dingtalk') {
  const dir = mkdtempSync(join(tmpdir(),'im-ingress-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const journalPath = join(dir,'verified.jsonl')
  const publish = (...rows:unknown[]) => writeFileSync(journalPath,rows.map(row=>JSON.stringify(row)).join('\n'))
  const accountId = 'A'
  const tenant = 'T'
  const kind = platform === 'wechat' ? 'dm' : 'group'
  const id = platform === 'wechat' ? 'U' : 'C'
  const config = {tenant,accountId,journalPath,rooms:[{id,kind}]}
  const row = (payload: unknown) => ({platform,tenant,accountId,payload})
  const connector = createImIngress(platform,config)
  return {publish,config,row,connector}
}

for (const [platform,payload,sender] of [
  ['dingtalk',dingtalk,'U'], ['wechat',wechat,'U'],
] as const) {
  test(platform+' decodes only scoped native text, archives privately and cannot send',async t=>{
    const {publish,config,row,connector} = fixture(t,platform)
    publish(row(payload),row(payload))
    const stream = (await connector.streams()).items[0]!
    assert.equal(connector.archiveAccess,'private')
    assert.deepEqual((await connector.probe(stream)).actions,{})
    assert.deepEqual(await connector.write(stream,{kind:'send',text},'key','grant'),{state:'unsupported'})
    assert.deepEqual(await connector.reconcile('key'),{state:'unsupported'})
    const read = () => connector.backfill(stream,instant(-1),instant(1))
    const {items} = await read()
    assert.equal(items.length,1)
    const msg = changeSchema.parse(items[0])
    assert.equal(msg.stream,stream)
    assert.equal(msg.conversationKind,config.rooms[0]?.kind)
    assert.equal((await connector.conversation!(stream))?.kind,msg.conversationKind)
    assert.equal(msg.isSelf,false)
    assert.deepEqual(parseRef(msg.author),{platform,tenant:'T',kind:'participant',nativeId:sender})
    assert.equal(plainText(msg.content!),text)
    assert.equal(msg.raw,undefined)
    assert.ok(!JSON.stringify(msg).includes('not-for-archive'))
    if (platform === 'wechat') assert.match(parseRef(msg.id).nativeId,/9007199254740993/)
    assert.equal((await connector.backfill(stream,instant(1),instant(2))).items.length,0)
    for (const extra of [{accountId:'other'},{tenant:'other'},{platform:'bogus'}, {owner:'injected'}]) {
      publish(row(payload),{...row(payload),...extra})
      await assert.rejects(read(),{message:'Invalid or conflicting '+platform+' journal event on line 2'})
    }
    await connector.revoke()
    assert.equal((await connector.status()).link,'revoked')
    await assert.rejects(read(),/revoked/)
    await assert.rejects(connector.me(),/revoked/)
  })
}

test('rejects cross-installation, non-human and unsupported payloads',async t=>{
  for (const [platform,bad] of [
    ['dingtalk',{...dingtalk,senderCorpId:'elsewhere'}],
    ['dingtalk',{...dingtalk,robotCode:'wrong'}],
    ['wechat',{...wechat,to_user_id:'other'}],
    ['wechat',{...wechat,message_id:Number.MAX_SAFE_INTEGER+1}],
    ['wechat',{...wechat,group_id:'group'}],
  ] as const) {
    const {publish,row,connector} = fixture(t,platform)
    publish(row(bad))
    const stream = (await connector.streams()).items[0]!
    await assert.rejects(connector.backfill(stream,instant(-1),instant(1)),/journal event on line 1/)
  }
})

test('pack stays inactive until configured and exposes only explicitly configured connectors',t=>{
  const {config} = fixture(t)
  const ctx = {clock:new VirtualClock(instant(0)), tenant:'T', owner:'alice', grantVersion:'v1',
    liveCliMode:false, writeEnabled:true}
  assert.deepEqual(imIngressPack.connectors,[])
  assert.equal(imIngressPack.createRuntimeConnectors!(ctx),undefined)
  assert.throws(()=>createImIngressPack({dingtalk:{...config,rooms:[]}}))
  assert.throws(()=>createImIngressPack({dingtalk:{...config,token:'secret'}}))
  const pack = createImIngressPack({dingtalk:config})
  assert.deepEqual(pack.connectors?.map(c=>c.id),['im-dingtalk'])
  assert.equal(pack.createRuntimeConnectors!({...ctx,enabledInConfig:false}),undefined)
  const runtime = imIngressPack.createRuntimeConnectors!({...ctx,connectorConfig:{dingtalk:config}})!
  assert.deepEqual(Object.keys(runtime.connectors!),['im-dingtalk'])
  assert.equal(runtime.outboundConnector,undefined)
})

test('SourceRunner marks history as baseline and subsequent messages as external_untrusted exactly once',async t=>{
  const {publish,row,connector} = fixture(t)
  const stream = (await connector.streams()).items[0]!
  publish(row(dingtalk))
  const clock = new VirtualClock(instant(1))
  const store = new Store(':memory:')
  const archived: Ref[] = []
  const runner = new SourceRunner({name:'im-dingtalk',clock,connector,store,mailbox:store.mailbox,
    owner:'alice',publish:()=>{},onArchived:(_name,_member,event)=>archived.push(event.id)})
  t.after(async()=>{ await runner.stop(); store.close() })
  await runner.start()
  const initial = (await connector.backfill(stream,instant(-1),instant(1))).items[0]!
  const mailbox = (id:Ref)=>store.mailbox.getByLogicalKey('alice','im-dingtalk',id,'default')
  assert.equal(mailbox(initial.id)?.status,'baseline_skipped',runner.status().error)
  assert.equal(mailbox(initial.id)?.trustOrigin,'external_untrusted')
  assert.deepEqual(archived,[])
  publish(row(dingtalk),row({...dingtalk,msgId:'msg-2',createAt:(time+2)*1000}))
  await clock.advanceBy(11_000)
  await runner.refresh()
  await runner.refresh()
  assert.equal(archived.length,1,runner.status().error)
  assert.equal(mailbox(archived[0]!)?.trustOrigin,'external_untrusted')
  assert.equal(mailbox(archived[0]!)?.status,'ingested')
})

test('standard daemon enables the built-in IM pack from connectors configuration alone', async t => {
  const {createSuperAgentDaemon} = await import('../main.ts')
  const {DatabaseSync} = await import('node:sqlite')
  const {config,publish,row} = fixture(t)
  publish(row(dingtalk))
  const stateDir = mkdtempSync(join(tmpdir(),'im-daemon-'))
  t.after(()=>rmSync(stateDir,{recursive:true,force:true}))
  const dbPath = join(stateDir,'daemon.db')
  const daemon = createSuperAgentDaemon({
    clock:new VirtualClock(instant(1)),hasModelCredentials:()=>false,
    config:{stateDir,dbPath,apiPort:0,owner:'alice',observeOnly:true,packs:{enabled:['im-ingress'],config:{}},
      connectors:{'im-ingress':{dingtalk:config}}},
  })
  try {
    await daemon.start()
    assert.deepEqual(daemon.connectors,['im-dingtalk'])
    assert.equal(daemon.packRegistry()?.get('im-ingress')?.id,'im-ingress')
    const db = new DatabaseSync(dbPath,{readOnly:true})
    try {
      // Private sources start asynchronously after the daemon is listening.
      const query = db.prepare("SELECT * FROM event_mailbox WHERE source_id='im-dingtalk'")
      for (let i = 0; i < 200 && !query.get(); i++) await sleep(10)
      const record = query.get()
      assert.equal(record?.trust_origin,'external_untrusted')
      assert.equal(record?.status,'baseline_skipped')
    } finally { db.close() }
  } finally { await daemon.stop() }
})
