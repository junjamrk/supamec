import assert from 'node:assert/strict'
import { it } from 'node:test'
import { larkReadArgs, type ChatTransport } from '../adapters/approval-cli.ts'
import { compareHistorySamples } from '../connectors/feishu-cli/correspondence.ts'
import { inspectAliasCandidate } from '../tools/eval/feishu-alias.ts'
import type { FeedClient } from '../connectors/feishu/connector.ts'

const sec=1_800_000_000, room='222', oid='oc_sample'
function local(id:number,pos:number,content='同一条正文') {
  return {msg_id:String(id),chat_id:room,from_id:'333',scope:'',anchor:'',msg_type_name:'TEXT',create_time:sec,position:pos,content}
}
function official(id:string,text='同一条正文') {
  return {message_id:id,chat_id:oid,msg_type:'text',create_time:String(sec*1000+975),body:{content:JSON.stringify({text})},deleted:false,updated:false}
}
function display(id:string,pos:number) { return {message_id:id,message_position:String(pos),chat_id:oid,deleted:false} }

it('counts one exact cross-source witness at source precision without returning a native or official identity',()=>{
  const data=compareHistorySamples([local(10,1)],[official('om_one')],[display('om_one',1)])
  assert.equal(data.sameSecondAndText,1)
  assert.equal(data.agreeingPosition,1)
  assert.ok(Object.values(data).every(n=>typeof n==='number'))
  assert.equal(compareHistorySamples([local(10,1)],[official('om_one')],[display('om_one',2)]).opposingPosition,1)
  assert.equal(compareHistorySamples([local(10,1)],[{...official('om_one'),create_time:'2026-11-01 11:20'}],[]).sameSecondAndText,0)
  assert.equal(compareHistorySamples([local(10,1)],[{...official('om_one'),create_time:String((sec+1)*1000)}],[]).sameSecondAndText,0)
})

it('excludes same-second collisions, contradictory identities, recalled or revised messages',()=>{
  const a=local(10,1), b=official('om_one')
  assert.equal(compareHistorySamples([a,local(11,2)],[b],[]).ambiguousGroups,1)
  assert.equal(compareHistorySamples([a,{...a,position:2}],[b],[]).nativeConflictingRows,2)
  assert.equal(compareHistorySamples([a,local(11,1,'不同')],[b],[]).sameSecondAndText,0)
  assert.equal(compareHistorySamples([a,a,local(12,3)],[b],[]).sameSecondAndText,0)
  assert.equal(compareHistorySamples([a],[b],[display('om_one',1),display('om_one',2)]).sameSecondAndText,0)
  assert.equal(compareHistorySamples([a],[b,b],[]).officialConflictingRows,2)
  for (const row of [{...b,deleted:true},{...b,updated:true},{...b,msg_type:'post'}]) {
    assert.equal(compareHistorySamples([a],[row],[]).sameSecondAndText,0)
  }
  assert.equal(compareHistorySamples([a],[b],[{...display('om_one',1),deleted:true}]).sameSecondAndText,0)
  assert.equal(compareHistorySamples([{...a,is_edited:1}],[b],[]).sameSecondAndText,0)
})

function fixture() {
  const state={duplicate:false,duplicateNative:false,driftAt:0,mixedRoom:false,readCount:0,identityReads:0}
  const sdk:Pick<FeedClient,'me'|'chats'|'history'>={
    me:async()=>({account:'sample',region:'feishu',hasLogin:true,userId:'111'}),
    chats:async()=>[room,...(state.duplicateNative?['555']:[])].map(chatId=>({chatId,name:'同名',type:2,lastPosition:1})),
    history:async()=>{state.readCount++;return [local(10,1)]},
  }
  const page={chat_id:oid,name:'同名',chat_mode:'group'}
  const cli:ChatTransport=async cmd=>{
    if (cmd.kind==='status') return {appId:'app',identities:{user:{available:true,openId:'ou_a',scope:'read',
      grantedAt:++state.identityReads===state.driftAt?'second':'first'}}}
    if (cmd.kind==='rooms') return {has_more:true,chats:state.duplicate ? [page,{...page,chat_id:'oc_two'}] : [page]}
    state.readCount++
    return {has_more:true,messages:[display('om_one',1)]}
  }
  const raw=async()=>{state.readCount++;return {has_more:false,items:[{...official('om_one'),chat_id:state.mixedRoom?'oc_foreign':oid}]}}
  return {state,sdk,cli,raw}
}

it('skips both histories when directory titles collide and distinguishes a partial sample from a permanent mapping',async()=>{
  const f=fixture()
  f.state.duplicate=true
  const skipped=await inspectAliasCandidate(f.sdk,f.cli,f.raw)
  assert.equal(skipped.comparedRoomPairs,0)
  assert.equal(f.state.readCount,0)
  f.state.duplicate=false;f.state.duplicateNative=true
  assert.equal((await inspectAliasCandidate(f.sdk,f.cli,f.raw)).comparedRoomPairs,0)
  assert.equal(f.state.readCount,0)
  f.state.duplicateNative=false
  const report=await inspectAliasCandidate(f.sdk,f.cli,f.raw)
  assert.equal(report.sample?.agreeingPosition,1)
  assert.equal(report.partialOfficial,true)
  assert.equal(report.persistedAliases,0)
  assert.equal(report.externalWrites,0)
})

it('rejects a grant change and a response with a row from another room',async()=>{
  const f=fixture()
  for (const changedAt of [2,3]) {
    f.state.identityReads=0;f.state.readCount=0;f.state.driftAt=changedAt
    await assert.rejects(inspectAliasCandidate(f.sdk,f.cli,f.raw),/grant changed/)
    assert.equal(f.state.readCount>0,changedAt===3)
  }
  f.state.driftAt=0;f.state.mixedRoom=true
  await assert.rejects(inspectAliasCandidate(f.sdk,f.cli,f.raw),/range/)
})

it('requests a fixed current-user history GET with a validated room and a bounded page',()=>{
  const args=larkReadArgs('sample',{kind:'serverHistory',room:oid,page:'next'},19)
  assert.deepEqual(args.slice(0,6),['--profile=sample','api','GET','/open-apis/im/v1/messages','--as','user'])
  assert.deepEqual(JSON.parse(args[7]!),{container_id_type:'chat',container_id:oid,sort_type:'ByCreateTimeDesc',page_size:19,page_token:'next'})
  assert.throws(()=>larkReadArgs('sample',{kind:'serverHistory',room:'111'}))
  assert.throws(()=>larkReadArgs('sample',{kind:'serverHistory',room:oid},51))
})
