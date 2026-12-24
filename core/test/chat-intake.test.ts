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
import { VirtualClock } from '../clock.ts'
import { formatRef } from '../domain.ts'
import { HttpModel,ModelFailure,ModelPolicyViolationError,RecordedModel,modelRecordKey,recordingModel } from '../model/structured.ts'
import type { ModelRequest } from '../ports.ts'
import { accepted,directed,type ChatLine,type ChatScope,type ChatVerdict } from '../derive/chat-intake.ts'
import { personalLedgerResponse,messageContextResponse } from '../api/schemas.ts'
import type { FeedClient } from '../../packs/feishu/connectors/feishu/connector.ts'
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
  for(const sensitivity of ['l4','unknown'] as const) {
    await assert.rejects(third.generate({...req,sensitivity}),
      error=>error instanceof ModelPolicyViolationError && error.kind==='route' && error.sensitivity===sensitivity)
  }
  const noToken=new HttpModel({...modelConfig,tokenEnv:'FIXTURE_EMPTY'},async()=>assert.fail('no transport'),undefined,()=> '')
  await assert.rejects(noToken.generate(req),error=>error instanceof ModelFailure && error.kind==='route' && !(error instanceof ModelPolicyViolationError))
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
    assert.equal(accepted(scope,'a','model','group',[l,ack],[],[],[
      verdict(l,'request','核对周报'),
      {...verdict(ack,'resolution',text,l.id),quote:'不存在的引文'},
    ]).length,1)
  }
  // Paraphrased summary is accepted when quote is grounded verbatim; hallucinated quote is rejected.
  assert.equal(accepted(scope,'a','model','group',[l],[],[],[verdict(l,'request','整理并核对本周周报')]).length,1)
  assert.equal(accepted(scope,'a','model','group',[l],[],[],[{...verdict(l,'request','核对周报'),quote:'不存在的引文'}]).length,0)
  const wrong={...l,id:msg('15'),replyTo:l.id,text:'已核对周报'}
  assert.equal(accepted(scope,'a','model','group',[l,wrong],[],[],[verdict(l,'request','核对周报'),verdict(wrong,'resolution','已核对周报',l.id)]).length,1)
})
