// Verify each installed connector against an in-memory transport that behaves
// like its own source. Entries are returned by original time, ID, or thread.
import assert from 'node:assert/strict'
import {Socket} from 'node:net'
import {randomUUID} from 'node:crypto'
import {VirtualClock} from '../../core/clock.ts'
import {Store} from '../../core/storage/store.ts'
import {ChatWorker} from '../../core/derive/chat-worker.ts'
import {SlackUserConnector} from '../../packs/slack/connector.ts'
import {GitHubReadConnector} from '../../packs/github/connector.ts'
import {normalizeSlackMessage,normalizeSlackEvent} from '../../packs/slack/normalize.ts'
import {slackReadScopes} from '../../packs/slack/manifest.ts'
import {FeishuCliSource} from '../../packs/feishu/connectors/feishu-cli/connector.ts'
import {officeSession} from '../../packs/office-sources/session.ts'
import {TelegramUserConnector} from '../../packs/telegram/connector.ts'

assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
Socket.prototype.connect=()=>{throw new Error('No network')}
const originalTime = 1797000000000
const revisedTime = originalTime + 3_600_000
const iso=ms=>new Date(ms).toISOString()
const before=iso(originalTime-1)
const after=iso(revisedTime+1)
async function verify(source,client,stream,created,edited,set,delay=3600000,extra=[]){
  assert.equal(created.kind,'message.created')
  assert.equal(edited.kind,'message.edited')
  assert.equal(edited.target,created.id)
  assert.equal(Date.parse(edited.occurredAt)-Date.parse(created.occurredAt),delay)
  const {owner:member,grantVersion:version}=await client.me()
  const conversation=await client.conversation(stream)
  const grant={kind:conversation.kind,version}
  const scope={owner:'reader',project:'group',connector:source,sessionOwner:member,stream,aliases:[],sensitivity:'normal'}
  const store=new Store(':memory:')
  const clock=new VirtualClock(after)
  const worker=new ChatWorker(store,clock,{scopeFor:()=>scope},{[source]:client},()=>true)
  try{
    store.directory(stream,conversation,before)
    worker.registered(source,member,stream,version)
    for(const row of [created,edited])store.ingest(source,row,stream,false,after,member)
    worker.start()
    const lane=worker.lane(source,member,stream)
    const read=()=>worker.verifiedRows(lane,[created.id,edited.id],grant).then(rows=>rows.map(row=>row.id))
    assert.deepEqual(await read(),[edited.id],source+' later revision only')
    for(const flag of ['changed','missing','stale',...extra]){
      set(flag)
      assert.deepEqual(await read(),[],source+' '+flag)
      set('ready')
      assert.deepEqual(await read(),[edited.id],source+' restored')
    }
    console.log('PASS',source,'late edit rechecked, original withdrawn, changed text, missing or stale revision withheld')
  }finally{
    await worker.stop()
    store.close()
    await client.close?.()
  }
}

async function slack(inThread,preview=false){
  let flag='ready'
  const channel='CREVIEW'
  const ctx={teamId:'TREAD',selfId:'UOWNER'}
  const original={type:'message',channel,user:'UPEER',ts:'1797000000.000003',text:'Original',
    ...(inThread?{thread_ts:'1796900000.000001'}:{})}
  const prior=preview==='after-edit'?{...original,edited:{ts:'1797000200.000001'}}:original
  const media=preview==='file'?{files:[{id:'FDOC',name:'schedule.pdf'}]}
    :{attachments:[{title:'Follow up',text:'Confirm the updated date'}]}
  const update=preview?{...prior,...media,...(preview==='together' && {edited:{ts:'1797003600.000003'}})}
    :{...original,text:'Now changed',edited:{ts:'1797003600.000003'}}
  const [created]=normalizeSlackMessage(original,channel,ctx)
  const [edited]=normalizeSlackEvent({subtype:'message_changed',channel,message:update,
    previous_message:prior,event_ts:'1797003600.000003'},ctx)
  let bad=false
  const client=new SlackUserConnector({
    installation:{userId:ctx.selfId,teamId:ctx.teamId,userToken:'',scopes:[...slackReadScopes]},
    owner:'reader',writeEnabled:false,config:{excludeConversations:[]},now:()=>revisedTime+1,current:()=>true,
    api:{async call(name,args){
      if(name==='auth.test')return {ok:true,user_id:ctx.selfId,team_id:ctx.teamId,response_metadata:{scopes:[...slackReadScopes]}}
      if(name==='conversations.info')return {ok:true,channel:{id:channel,is_member:true,name:'Review'}}
      if(name==='conversations.history'||name==='conversations.replies'){
        if(name!==(inThread?'conversations.replies':'conversations.history') || args.channel!==channel ||
          args.oldest!==original.ts || args.latest!==original.ts || inThread&&args.ts!==original.thread_ts)bad=true
        const msg=flag==='changed'?{...update,text:'Later'}:flag==='stale'?{...update,edited:{ts:'1797003600.000004'}}
          :flag==='no-edit'&&(!preview||preview==='together')?{...update,edited:undefined}
          :flag==='no-edit'?{...update,edited:{ts:'1797000000.000001'}}
          :flag==='other-user'?{...update,user:'UOTHER'}:flag==='no-media'?prior
          :flag==='earlier'?{...update,edited:{ts:'1797000050.000005'}}
          :flag==='bad-stamp'?{...update,edited:{ts:'invalid'}}
          :flag==='changed-preview'?{...update,attachments:[{title:'Different title'}]}:update
        return {ok:true,messages:flag==='missing'||bad?[]:[msg]}
      }
      throw new Error('Wrong Slack method')
    }},
  })
  await verify('slack',client,created.stream,created,edited,s=>{flag=s},3600000,
    ['other-user','earlier','bad-stamp','no-edit',...(preview?['no-media','changed-preview']:[])])
  assert(!bad)
  console.log('PASS exact Slack target',preview||'text',inThread?'in its original thread':'in its original room')
}
async function telegram(){
  let flag='ready'
  const peer='2002'
  const msg={id:10,date:originalTime/1000,editDate:revisedTime/1000,peer,sender:peer,out:false,text:'Current',entities:[]}
  const current=()=>flag==='missing'?[]:[flag==='changed'?{...msg,text:'Changed'}:flag==='stale'?{...msg,editDate:msg.editDate-15}:msg]
  const client=new TelegramUserConnector({
    owner:'reader',now:()=>revisedTime+1,isCurrent:()=>true,
    installation:{userId:'1001',label:'Owner',apiId:12,session:randomUUID()},
    config:{excludePeers:[],includeBroadcastChannels:false},
    api:{async close(){},async me(){return {id:'1001'}},async dialogs(){return [{id:peer,kind:'user',title:'Peer'}]},
      async history(id,options){
        assert.equal(id,peer)
        return current().filter(m=>!options.offsetDate||m.date<options.offsetDate)
      },
      async messages(id,ids){return current().filter(m=>id===peer&&ids.includes(m.id))},
    },
  })
  const [stream]=(await client.streams()).items
  const [created,edited]=(await client.backfill(stream,before,after)).items
  await verify('telegram',client,stream,created,edited,s=>{flag=s})
}
async function feishu(){
  let flag='ready'
  const chat='oc_room_alpha'
  const config={tenant:'tenant-cn',profile:'default',appId:'cli_a1b2c3d4',openId:'ou_owner_01'}
  const record={chat_id:chat,message_id:'om_revised',msg_type:'text',updated:true,
    create_time:String(originalTime),update_time:String(revisedTime),
    sender:{id:'ou_other_02',sender_type:'user'},body:{content:JSON.stringify({text:'Current'})}}
  const reader=new FeishuCliSource(config,{
    async status(){return {appId:config.appId,openId:config.openId,grantedAt:before,available:true}},
    async listChats(){return {items:[{chatId:chat,kind:'group',title:'Review'}]}},
    async exactHistory(id,from,to){
      assert.equal(id,chat)
      if(flag==='missing'||from>originalTime||to<originalTime)return {items:[]}
      return {items:[flag==='changed'?{...record,body:{content:JSON.stringify({text:'Changed'})}}
        :flag==='stale'?{...record,update_time:String(revisedTime-1)}:record]}
    },
  })
  const client=officeSession({reader,active:()=>true})
  const [stream]=(await client.streams()).items
  const [created,edited]=(await client.backfill(stream,before,after)).items
  await verify('feishu-cli',client,stream,created,edited,s=>{flag=s})
}
async function github(delay) {
  let flag='first'
  const issue={number:3,title:'Schedule',updated_at:after,created_at:iso(originalTime-5000),
    state:'open',user:{login:'peer'},repository_url:'https://api.github.com/repos/lab/issues',
    html_url:'https://fixture.invalid/lab/issues/3'}
  const client=new GitHubReadConnector({clock:new VirtualClock(after),rest:{
    async get(path){
      if(path==='/user')return {id:1,login:'owner'}
      assert.equal(path,'/repos/lab/issues/issues/3')
      return issue
    },
    async paginate(path){
      if(path==='/search/issues')return [issue]
      assert.equal(path,'/repos/lab/issues/issues/3/timeline')
      const at=flag==='first'?originalTime:originalTime+delay+(flag==='stale'?1000:0)
      return flag==='missing'?[]:[{event:'commented',id:7,actor:{login:'peer'},
        created_at:iso(originalTime),updated_at:iso(at),body:flag==='first'?'Before':flag==='changed'?'Other':'After'}]
    },
  }})
  const [stream]=(await client.streams()).items
  const first=(await client.backfill(stream,before,after)).items
  assert.equal(first.length,1)
  flag='ready'
  const revised=(await client.backfill(stream,iso(originalTime+1),after)).items
  assert.equal(revised.length,1,'GitHub edit after '+delay+' ms')
  await verify('github-read',client,stream,first[0],revised[0],s=>{flag=s},delay)
  console.log('PASS GitHub comment edit at',delay,'ms')
}

async function runRevisionCases(){
  let errors=0
  for(const run of [()=>slack(false),()=>slack(true),telegram,feishu,
    ()=>slack(false,'preview'),()=>slack(true,'after-edit'),()=>slack(false,'together'),()=>slack(true,'file'),()=>github(1),()=>github(1000),()=>github(1001)]){
    try{await run()}catch(error){console.error(error);errors++}
  }
  assert.equal(errors,0)
}
await runRevisionCases()


// Only the original and its exact current version together prove a revision
// for sources that return both in a creation-indexed page.
async function checkCreationInterval(){
  const {confirmReading}=await import('../../core/reading/artifacts.ts')
  const stream='ref:fixture/team/conversation/group'
  const owner='ref:fixture/team/participant/self'
  const row={id:'ref:fixture/team/message/key',stream,author:'ref:fixture/team/participant/person',kind:'message.created',
    occurredAt:iso(originalTime),authorKind:'human',isSelf:false,content:{blocks:[{type:'text',spans:[{type:'text',text:'New'}]}]}}
  const edit={...row,id:row.id+'2',kind:'message.edited',occurredAt:iso(revisedTime),rev:'2',target:row.id}
  let response
  let count=0
  const lane={scope:{stream,sessionOwner:owner},client:{
    readingEdits:{kind:'creation-time'},
    async backfill(id,from,to,cursor){
      assert.equal(id,stream)
      assert(Date.parse(from)<=originalTime && Date.parse(to)>=originalTime)
      assert(Date.parse(to)-Date.parse(from)<=2)
      count++
      return cursor?response:{items:[row],next:'next',gaps:[]}
    },
  }}
  const query=(check=async()=>{},original=row)=>confirmReading(lane,[edit],check,()=>original)
  response={items:[edit],gaps:[]}
  const denied=new Error('Permission removed')
  await assert.rejects(query(async()=>{throw denied}),err=>err===denied)
  assert.equal(count,1)
  assert((await query()).has(edit.id))
  assert.equal((await query(undefined,null)).size,0)
  for(const invalid of [{items:[edit,edit]},{items:[row,edit]},{items:[edit],next:'next'},
    {items:[edit],gaps:[{reason:'missing'}]},{items:[edit,{...edit,kind:'message.recalled'}]},
    {items:[{...edit,author:owner}]},{items:[{...edit,thread:row.id}]},{items:[{...edit,rev:'3'}]}]){
    response={gaps:[],...invalid}
    assert.equal((await query()).size,0)
  }
  console.log('PASS exact creation interval, missing receipt, interrupted page, gaps, duplicates, revocation and forged revisions')
}
await checkCreationInterval()
