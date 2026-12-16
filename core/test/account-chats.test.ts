import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { AccountChats, ChatReadError } from '../adapters/account-chats.ts'
import { larkReadArgs,type ChatCommand,type ChatTransport } from '../adapters/approval-cli.ts'
import { VirtualClock } from '../clock.ts'
import { approvalEngine } from '../tools/approvals.ts'
import { loopbackClient } from './loopback.ts'

const config={profile:'fixture',tenant:'demo',owner:'owner',appId:'cli_a',openId:'ou_self',accountChats:true}
function fixture() {
  let who=config.openId
  const state={revokeDuringRead:false,wrongRoom:false,loop:false}
  const calls:ChatCommand[]=[]
  const room=(id:string,name:string)=>({chat_id:id,name,chat_mode:id==='oc_pair'?'p2p':'group',chat_status:'normal'})
  function msg(id:string,text:string,room:string,position:number) {
    return {message_id:id,chat_id:room,msg_type:'text',content:text,create_time:'2026-12-04 09:30',
      deleted:false,message_position:String(position),sender:{id:'ou_sender',name:'林青',id_type:'open_id',sender_type:'user'}}
  }
  const query:ChatTransport=async c=>{
    calls.push(c)
    if (c.kind==='status') return {appId:config.appId,identities:{user:{available:true,openId:who,grantedAt:'g1',scope:'im:chat:read'}}}
    if (state.revokeDuringRead) who='ou_other'
    if (c.kind==='rooms') return {chats:[c.page ? room('oc_pair','设计协调') : room('oc_team','项目交接群')],
      has_more:!c.page || state.loop,page_token:'page-two'}
    const ref=state.wrongRoom?'oc_unrelated':c.room
    if (c.room==='oc_pair') return {messages:[msg('om_pair','在这里确认。',ref,1)],has_more:false}
    return {messages:c.page ? [msg('om_mid','已确认。',ref,11),msg('om_early','最早的交接记录。',ref,10)] :
      [msg('om_latest','这条消息刚到。',ref,12),{...msg('om_hidden','已撤回正文',ref,11),deleted:true},
       msg('om_mid','已确认。',ref,11)],has_more:!c.page,page_token:'page-two'}
  }
  return {query,state,calls,revoke:()=>{who='ou_other'}}
}
it('uses user-only official chat reads and binds each continuation to its scope, room and operation',async()=>{
  const f=fixture(),source=new AccountChats(config,f.query)
  assert.deepEqual(larkReadArgs('fixture',{kind:'history',room:'oc_team',page:'+/='},1),
    ['--profile=fixture','im','+chat-messages-list','--chat-id','oc_team','--order','desc','--page-size','1','--page-token=+/=','--as','user','--format','json'])
  assert.throws(()=>larkReadArgs('fixture',{kind:'history',room:'--yes'}))
  const first=await source.read('owner',null,null,null)
  assert.equal(first.items[0]!.id,'oc_team')
  assert.notEqual(first.next,'page-two')
  assert.equal((await source.read('owner',null,null,null)).next,first.next)
  const more=await source.read('owner',null,first.next,first.session)
  assert.equal(more.items[0]!.id,'oc_pair')
  const mismatch=(e:unknown)=>e instanceof ChatReadError && e.status===409
  await assert.rejects(source.read('owner','oc_team',first.next,first.session),mismatch)
  const history=await source.read('owner','oc_team',null,first.session)
  assert.equal(JSON.stringify(history).includes('已撤回正文'),false)
  await assert.rejects(source.read('owner','oc_pair',history.next,first.session),mismatch)
  f.state.wrongRoom=true
  await assert.rejects(source.read('owner','oc_team',null,first.session),e=>e instanceof ChatReadError && e.status===403)
  f.state.revokeDuringRead=true
  await assert.rejects(source.read('owner',null,null,null),e=>e instanceof ChatReadError && e.status===403)
  await assert.rejects(source.read('foreign',null,null,null),e=>e instanceof ChatReadError && e.status===403)
})
it('serves account messages only to the private client and opens them in the original SupaMec shell', {timeout:120_000},async t=>{
  const fetch=await loopbackClient(t),f=fixture(),dir=mkdtempSync(join(tmpdir(),'core-account-'))
  const engine=approvalEngine({...config,stateDirectory:dir,port:0},'fixture-only',new VirtualClock(),undefined,f.query)
  t.after(async()=>{await engine.stop();rmSync(dir,{recursive:true,force:true})})
  const url=await engine.start(),headers={'X-SupaMec-Token':'fixture-only'}
  assert.equal((await fetch(url+'/api/account/chats')).status,403)
  assert.equal((await fetch(url+'/api/account/chats',{method:'POST',headers})).status,405)
  const page=z.object({session:z.string()}).parse(await (await fetch(url+'/api/account/chats',{headers})).json())
  const history=url+'/api/account/chats/oc_team/messages?session='+page.session
  assert.equal((await fetch(history,{headers})).status,200)
  assert.equal((await fetch(url+'/api/conversations')).status,403)
  assert.deepEqual(await (await fetch(url+'/api/conversations',{headers})).json(),{items:[]})
  const gallery=process.env.SUPAMEC_ACCOUNT_GALLERY
  if (gallery) {
    const root=process.env.SUPAMEC_ACCOUNT_PICTURES ?? tmpdir()
    mkdirSync(root,{recursive:true})
    const shots=mkdtempSync(join(root,'account-history-'))
    const child=spawn(gallery,[shots,'--account-chats',url],{env:{...process.env,SUPAMEC_FIXTURE_TOKEN:'fixture-only'},stdio:['ignore','pipe','pipe']})
    let stderr=''
    child.stderr.on('data',chunk=>{stderr+=chunk})
    const exit=new Promise<void>((resolve,reject)=>{
      child.once('error',reject)
      child.once('close',code=>code===0?resolve():reject(Error('Gallery '+code+' '+stderr)))
    })
    t.after(()=>{if (child.exitCode===null && !child.killed) child.kill()})
    for (let n=0;n<400 && !existsSync(join(shots,'before-revoke'));n++) {
      await Promise.race([delay(100),exit.then(()=>{throw Error('Gallery ended before revocation')})])
    }
    assert.ok(existsSync(join(shots,'before-revoke')))
    f.revoke()
    writeFileSync(join(shots,'revoked'),'')
    await exit
    t.diagnostic('SupaMec account chat captures: '+shots)
  }
  f.revoke()
  assert.equal((await fetch(history,{headers})).status,403)
  assert.ok(f.calls.every(c=>['status','rooms','history'].includes(c.kind)))
})
