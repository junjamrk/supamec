import assert from 'node:assert/strict'
import { it } from 'node:test'
import { mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync,readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {createServer} from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { HistoryMessage,MessageEvent } from '@byted/lark-chat-ops'
import { createPersonalHost } from '../tools/approvals.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef } from '../domain.ts'
import { HttpModel,ModelFailure,RecordedModel,modelRecordKey,recordingModel } from '../model/structured.ts'
import type { ModelRequest } from '../ports.ts'
import { accepted,directed,type ChatLine,type ChatScope,type ChatVerdict } from '../derive/chat-intake.ts'
import { personalLedgerResponse,messageContextResponse } from '../api-schemas.ts'
import type { FeedClient } from '../connectors/feishu/connector.ts'
import { loopbackClient } from './loopback.ts'

const owner='alice',tenant='demo',me='100000',peer='200000',room='300000',group='400000'
const part=(id:string)=>formatRef({platform:'feishu',tenant,kind:'participant',nativeId:id})
const msg=(id:string)=>formatRef({platform:'feishu',tenant,kind:'message',nativeId:id})
const stream=(id:string)=>formatRef({platform:'feishu',tenant,kind:'conversation',nativeId:id})
const scope:ChatScope={connector:'larkx',owner,project:'发布 A',stream:stream(group),sessionOwner:part(me),aliases:['周明'],sensitivity:'unknown'}
const modelConfig={endpoint:'http://127.0.0.1:8787/v1/chat/completions',model:'synthetic-structured',firstParty:true}
const start=Date.parse('2031-03-10T01:00:00Z')
function verdict(l:ChatLine,kind:ChatVerdict['kind'],summary:string,refersTo:string|null=null):ChatVerdict {
  return {kind,anchor:l.id,refersTo,summary,quote:l.text,counterparty:part(peer),dueAt:null}
}
it('separates a model recording by purpose, schema, sensitivity and prompt and repairs HTTP JSON once',async()=>{
  const req:ModelRequest<{yes:boolean}>={purpose:'classify',sensitivity:'unknown',promptVersion:'1',instructions:'Classify',context:'sample',schemaName:'flag',output:z.object({yes:z.boolean()}).strict()}
  const recorded=new RecordedModel('r',new Map([[modelRecordKey('r',req),{yes:true}]]))
  assert.deepEqual(await recorded.generate(req),{yes:true})
  for(const changed of [{...req,promptVersion:'2'},{...req,purpose:'chief' as const},{...req,sensitivity:'l4' as const},{...req,output:z.object({yes:z.string()})}])
    await assert.rejects(recorded.generate(changed as typeof req),{kind:'missing_record'})
  let calls=0;const sleeps:number[]=[]
  const approved=new HttpModel(modelConfig,async(_url,init)=>{
    calls++;const body=JSON.parse(String(init?.body));assert.equal(body.response_format.json_schema.schema.properties.yes.type,'boolean')
    if(calls<3)return new Response(null,{status:503})
    return Response.json({choices:[{message:{content:calls===3?'{}':'{"yes":true}'}}]})
  },async ms=>{sleeps.push(ms)})
  assert.deepEqual(await approved.generate(req),{yes:true});assert.deepEqual(sleeps,[2000,8000]);assert.equal(calls,4)
  calls=0
  const third=new HttpModel({...modelConfig,firstParty:false},async()=>{calls++;return new Response(null,{status:400})})
  for(const sensitivity of ['l4','unknown'] as const)await assert.rejects(third.generate({...req,sensitivity}),{kind:'route'})
  assert.equal(calls,0)
  const invalid=new HttpModel(modelConfig,async()=>{calls++;return Response.json({choices:[{message:{content:'private invalid sample'}}]})})
  await assert.rejects(invalid.generate(req),e=>e instanceof ModelFailure && e.kind==='invalid_output' && !e.message.includes('private invalid sample'))
  assert.equal(calls,2)
  const refusing=new HttpModel(modelConfig,async()=>{calls++;return Response.json({choices:[{message:{content:'{"yes":true}',refusal:'Declined'}}]})})
  await assert.rejects(refusing.generate(req),{kind:'refused'})
  assert.equal(calls,3)
  const dir=mkdtempSync(join(tmpdir(),'model-cassette-'))
  try {
    const recording=recordingModel(approved,dir)
    assert.deepEqual(await recording.generate(req),{yes:true})
    const n=calls
    assert.deepEqual(await new RecordedModel(approved.model,dir).generate(req),{yes:true})
    assert.deepEqual(await recording.generate(req),{yes:true});assert.equal(calls,n)
    assert.deepEqual(JSON.parse(readFileSync(join(dir,readdirSync(dir)[0]!),'utf8')),{yes:true})
  }finally{rmSync(dir,{recursive:true,force:true})}
})
it('exercises an approved local chat-completions endpoint through a real HTTP request and suppresses redirects',async t=>{
  const client=await loopbackClient(t),seen:string[]=[]
  const server=createServer(async(req,res)=>{
    let text=''
    for await(const data of req)text+=data.toString()
    seen.push(req.url!)
    if(req.url==='/redirect'){res.writeHead(307,{location:'/other'});res.end();return}
    const body=JSON.parse(text)
    assert.equal(body.model,modelConfig.model)
    assert.equal(body.response_format.json_schema.name,'answer')
    res.writeHead(200,{'content-type':'application/json'})
    res.end(JSON.stringify({choices:[{message:{content:'{"accepted":true}'}}]}))
  })
  await new Promise<void>((resolve,reject)=>server.once('listening',resolve).once('error',reject).listen(0,'127.0.0.1'))
  t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())))
  const address=server.address();assert.ok(address && typeof address!=='string')
  const endpoint='http://127.0.0.1:'+address.port
  const req={purpose:'classify' as const,promptVersion:'1',sensitivity:'unknown' as const,instructions:'Return an object',context:'synthetic greeting',schemaName:'answer',output:z.object({accepted:z.boolean()}).strict()}
  const accepted=await new HttpModel({...modelConfig,endpoint:endpoint+'/chat/completions'},client).generate(req)
  assert.deepEqual(accepted,{accepted:true})
  await assert.rejects(new HttpModel({...modelConfig,endpoint:endpoint+'/redirect'},client).generate(req),{kind:'transport'})
  assert.deepEqual(seen,['/chat/completions','/redirect'])
})
it('validates scoped human anchors, excludes redirected group replies and resolves only the responsible actor',()=>{
  const l:ChatLine={id:msg('11'),author:part(peer),own:false,at:new Date(start).toISOString(),text:'请帮我核对周报',mentions:[part(me)]}
  const self:ChatLine={...l,id:msg('12'),own:true,author:part(me),text:'已核对周报',mentions:[],replyTo:l.id}
  const no={...l,id:msg('13'),text:'周报请小王处理',replyTo:self.id,mentions:[part('888')]}
  assert.equal(directed(no,scope,'group',new Map([[self.id,self]])),false)
  const scoped=accepted(scope,'a','model','group',[l,self],[no],[],[
    verdict(l,'request','核对周报'),verdict(self,'resolution','已核对周报',l.id),verdict(no,'request','小王处理')])
  assert.deepEqual(scoped.map(s=>s.kind),['request','resolution'])
  assert.equal(scoped[0]?.item,scoped[1]?.item)
  for(const text of ['收到','我明天给你周报','还没有处理']) {
    const ack={...self,text}
    assert.equal(accepted(scope,'a','model','group',[l,ack],[],[],[verdict(l,'request','核对周报'),verdict(ack,'resolution',text,l.id)]).length,1)
  }
  // Paraphrased summary is accepted when quote is grounded verbatim; hallucinated quote is rejected.
  assert.equal(accepted(scope,'a','model','group',[l],[],[],[verdict(l,'request','整理并核对本周周报')]).length,1)
  assert.equal(accepted(scope,'a','model','group',[l],[],[],[{...verdict(l,'request','核对周报'),quote:'不存在的引文'}]).length,0)
  const wrong={...l,id:msg('15'),replyTo:l.id,text:'已核对周报'}
  assert.equal(accepted(scope,'a','model','group',[l,wrong],[],[],[verdict(l,'request','核对周报'),verdict(wrong,'resolution','已核对周报',l.id)]).length,1)
})
it('classifies a cardless request from the signed-in chat, keeps a promise open and verifies the completion in SupaMec',async t=>{
  const request=await loopbackClient(t),base=mkdtempSync(join(tmpdir(),'owner-chat-')),clock=new VirtualClock(start)
  const config={owner,tenant,profile:'fixture',appId:'app',openId:'ou_owner',stateDirectory:base,port:0,
    larkx:{account:'fixture',region:'feishu',userId:me,roomIds:[room,group],home:'/unused',python:'/unused'},
    chatIntake:{model:modelConfig,rooms:[{roomId:room,project:'发布 A'},{roomId:group,project:'发布 A'}]}}
  type Msg=HistoryMessage & {create_time:number,parent_id?:string,sender_name:string}
  const make=(id:string,pos:number,author:string,text:string,chat=room,parent?:string):Msg=>({
    msg_id:id,chat_id:chat,from_id:author,position:pos,msg_type_name:'TEXT',content:text,scope:'',anchor:'',
    create_time:Math.floor(clock.now().getTime()/1000),sender_name:author===peer?'小林':'本人',...(parent && {parent_id:parent})})
  const root=make('300001',1,peer,'请帮我核对周报'),noise=make('400001',1,peer,'请其他人更新资料',group)
  const rows:Msg[]=[root,noise]
  let allowed=true,post:((event:MessageEvent)=>void)|undefined
  const sdk:FeedClient={
    me:async()=>({account:'fixture',region:'feishu',hasLogin:true,userId:me}),
    chats:async()=>[room,group].map(id=>({chatId:id,name:id===room?'小林':'工作群',type:id===room?1:2,lastPosition:rows.filter(r=>r.chat_id===id).length})),
    history:async(chat,{start:first,count=1}={})=>{
      if(chat===room && !allowed)throw Error('private')
      const local=rows.filter(r=>r.chat_id===chat)
      return first===undefined?local.slice(-count):local.filter(r=>r.position>=first && r.position<first+count)
    },messages:async()=>[],
    async *listen({signal}={}) {
      while(!signal?.aborted){
        const e=await new Promise<MessageEvent|null>(resolve=>{
          const stop=()=>{post=undefined;resolve(null)}
          signal?.addEventListener('abort',stop,{once:true})
          post=e=>{signal?.removeEventListener('abort',stop);post=undefined;resolve(e)}
        })
        if(!e)return
        yield e
      }
    },
  }
  const modelInputs:string[]=[],token='chat-intake-fixture'
  let recallDuringModel=false
  const model=new HttpModel(modelConfig,async(_,init)=>{
    const body=JSON.parse(String(init?.body)),ctx=JSON.parse(body.messages[1].content) as {new:ChatLine[],context:ChatLine[],open:{id:string}[]}
    modelInputs.push(body.messages[1].content)
    assert.ok(ctx.new.length<=40 && ctx.context.length<=10)
    const items=ctx.new.flatMap(l=>{
      if(l.text==='请帮我核对周报')return [verdict(l,'request','核对周报')]
      if(l.text==='我明天给你周报')return [verdict(l,'commitment','明天给你周报',ctx.open[0]?.id)]
      if(l.text==='周报已经核对完了')return [verdict(l,'resolution','已经核对完了',ctx.open[0]?.id)]
      if(l.text==='请再帮我看附件'){
        if(recallDuringModel)rows.find(m=>m.msg_id==='300004')!.msg_type_name='RECALL'
        return [verdict(l,'request','看附件')]
      }
      return []
    })
    return Response.json({choices:[{message:{content:JSON.stringify({items})},finish_reason:'stop'}]})
  })
  const open=(enable=true)=>createPersonalHost({...config,chatIntake:enable?config.chatIntake:undefined},{token,clock,feedClient:sdk,lease:()=>()=>{},classifier:model})
  // The account already has an independently populated v19 archive when classification is first enabled.
  let host=open(false),url=await host.start()
  t.after(async()=>{await host.stop();rmSync(base,{force:true,recursive:true})})
  const get=(path:string)=>request(url+path,{headers:{'X-SupaMec-Token':token}})
  const ledger=async()=>personalLedgerResponse.parse(await(await get('/api/ledger')).json())
  async function settled(){for(let i=0;i<300;i++){
    await new Promise<void>(r=>setImmediate(r));await clock.advanceBy(0)
    if(post && (await(await get('/api/account/feed')).json()).sources[0]?.ready)return
  }assert.fail('Feed did not settle')}
  async function emit(row:Msg){rows.push(row);assert.ok(post);post({messageId:row.msg_id,chatId:row.chat_id,senderId:row.from_id,
    direction:row.from_id===me?'out':'in',text:row.content,type:'TEXT',position:row.position});await settled()}
  const gallery=process.env.SUPAMEC_CHAT_INTAKE_GALLERY,pics=process.env.SUPAMEC_CHAT_INTAKE_PICTURES
  async function native(mode:string){if(gallery && pics){mkdirSync(pics,{recursive:true});await promisify(execFile)(gallery,[pics,mode,url],{
    env:{...process.env,SUPAMEC_FIXTURE_TOKEN:token},timeout:60_000})}}
  await settled()
  await host.stop()
  const upgrade=new DatabaseSync(join(base,readdirSync(base)[0]!,'approvals.sqlite'))
  try{upgrade.exec("BEGIN; DROP TABLE chat_work; DROP TABLE chat_scans; DROP TABLE chat_signals; DELETE FROM schema_migrations WHERE id='020-chat-intake'; COMMIT")}finally{upgrade.close()}
  host=open();url=await host.start();await settled();await clock.advanceBy(119_999)
  assert.equal((await ledger()).pending_me.length,0);assert.equal(modelInputs.length,0)
  await host.stop();host=open();url=await host.start();await settled();await clock.advanceBy(1)
  const item=(await ledger()).pending_me[0]!
  assert.equal(item?.conclusion,'核对周报');assert.equal(item.category,'request');assert.equal(modelInputs.length,1)
  assert.equal(modelInputs.some(s=>s.includes(noise.content)),false)
  const path='/api/obligations/'+item.id,original=path+'/message?event='+encodeURIComponent(msg(root.msg_id))
  assert.equal((await request(url+original)).status,404)
  assert.equal((await get(path+'/message?event='+encodeURIComponent(msg(noise.msg_id)))).status,404)
  const source=messageContextResponse.parse(await(await get(original)).json());assert.deepEqual(source.items.map(i=>i.text),[root.content])
  await native('--chat-request')
  await emit(make('300002',2,me,'我明天给你周报',room,root.msg_id));await clock.advanceBy(120_000)
  const promise=(await ledger()).pending_me[0]!
  assert.equal(promise.id,item.id);assert.equal(promise.history.length,2);assert.ok(promise.dueAt);assert.equal(promise.deadlineBasis,'next_day_end')
  const maturity=new Date(promise.dueAt);assert.equal(maturity.getHours(),18)
  await native('--chat-promise')
  await emit(make('300003',3,me,'周报已经核对完了',room,root.msg_id));await clock.advanceBy(120_000)
  const resolved=(await ledger()).done_today[0]!
  assert.equal(resolved.id,item.id);assert.equal(resolved.history.length,3);assert.equal((await ledger()).pending_me.length,0)
  await native('--chat-done')
  await host.stop();host=open();url=await host.start();await settled()
  assert.equal((await ledger()).done_today.length,1);assert.equal(modelInputs.length,3)
  allowed=false;assert.equal((await get(original)).status,404);assert.equal((await ledger()).done_today.length,0)
  allowed=true;rows.find(r=>r.msg_id==='300003')!.msg_type_name='RECALL'
  assert.equal((await ledger()).pending_me[0]?.id,item.id)
  const proof=path+'/message?event='+encodeURIComponent(msg('300003'));assert.equal((await get(proof)).status,404)
  recallDuringModel=true;await emit(make('300004',4,peer,'请再帮我看附件'));await clock.advanceBy(120_000)
  assert.deepEqual((await ledger()).pending_me.map(i=>i.id),[item.id])
  const db=new DatabaseSync(join(base,readdirSync(base)[0]!,'approvals.sqlite'),{readOnly:true})
  try{assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chat_signals').get()!.n,3)}finally{db.close()}
  const callsBeforeBulk=modelInputs.length
  for(let index=0;index<41;index++)await emit(make(String(310000+index),5+index,peer,'批量测试 '+index))
  await clock.advanceBy(120_000)
  const chunks=modelInputs.slice(callsBeforeBulk).map(raw=>(JSON.parse(raw).new as ChatLine[]).filter(l=>l.text.startsWith('批量测试 ')).length).filter(Boolean)
  assert.deepEqual(chunks,[40,1])
  if(pics)writeFileSync(join(pics,'intake.json'),JSON.stringify({itemId:item.id,modelCalls:callsBeforeBulk,batchSizes:chunks,quietMs:120000,
    pending:item.conclusion,promiseDue:promise.dueAt,history:resolved.history,afterRestart:1,afterRevocation:0,
    afterCompletionRecall:'pending_me',crossRoomSource:404,revokedSource:404,privateWrites:0},null,2))
})
