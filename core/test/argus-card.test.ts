import { strict as assert } from 'node:assert'
import { it } from 'node:test'
import { normalizeFeishuCard } from '../connectors/feishu/card.ts'
import { formatRef,type Change } from '../domain.ts'
import { argusCardTitle,isArgusSummary,recognizeCard } from '../watch/card-input.ts'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync,rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { VirtualClock } from '../clock.ts'
import { Capabilities } from '../capabilities.ts'
import { CodebaseMR } from '../adapters/codebase-mr.ts'
import { Store } from '../storage/store.ts'
import { ReplayConnector } from '../connectors/replay.ts'
import { dir as replayFixture } from './fixture.ts'
import { CardSource,type CardWatchBinding } from '../watch/card-source.ts'

const origin='https://code.example.test',repository='demo/work'
const target=origin+'/'+repository+'/merge_requests/17'
const ref=(kind:'participant'|'conversation'|'message',nativeId:string)=>formatRef({platform:'feishu',tenant:'work',kind,nativeId})
const binding:CardWatchBinding={template:'argus.autofix-mr-card',origin,connector:'larkx',sessionOwner:ref('participant','11'),
  author:ref('participant','33'),stream:ref('conversation','22'),project:'project',subject:'mr-review-age',capability:'codebase-mr',
  nativeIdPrefix:repository+'!',platform:'bytedance',tenant:'codebase',category:'mr',entityType:'codebase.merge_request',
  projectField:'project',closedField:'reviewClosed',measures:{start:'createdAt',pending:'myReview'},
  requires:{pending:true},predicate:{kind:'elapsed',anchor:'start'}}
function envelope(urls:string[],title=argusCardTitle) {
  const header={title:{content:title}}
  const button=(url:string)=>({tag:'button',property:{actionType:'link',text:{content:'查看'},actions:[{type:'open_url',action:{url}}]}})
  const body={elements:[{tag:'action',property:{actions:[...urls.map(button),
    {tag:'button',property:{actionType:'callback',actions:[{type:'open_url',action:{url:target+'9'}}]}}]}}]}
  return {type:'card',actionUrl:target+'0',jsonCard:JSON.stringify({header,body})}
}
function message(urls:string[],title=argusCardTitle):Change {
  const card=normalizeFeishuCard({content_data:JSON.stringify(envelope(urls,title))},{platform:'feishu',tenant:'work'})
  return {kind:'message.created',id:ref('message','44'),author:binding.author,stream:binding.stream,
    authorKind:'bot',isSelf:false,occurredAt:'2031-03-01T00:00:00.000Z',content:{blocks:[card]}}
}
it('recognizes the pinned Argus template and one repository MR through the SDK visual envelope',()=>{
  const card=message([target,target,'https://risk.example.test/ticket/17'])
  assert.equal(recognizeCard(card,binding),'17')
  const block=card.content!.blocks[0]!
  assert.ok(block.type==='card');assert.equal(block.links.length,2)
  assert.deepEqual(normalizeFeishuCard({content_data:{metadata:envelope([target]),actionUrl:target}},
    {platform:'feishu',tenant:'work'}).links,[])
  for(const raw of [target+'/diff',target+'?next=7',target+'#commit',target.replace('/17','/017'),target.replace('/17','/0'),
    target.replace('/17','/9007199254740992'),target.replace('/17','/%31%37'),target.replace('/demo/','/old/../demo/'),
    target.replace('demo/work','org/other'),target.replace('/17','/18')]){
    assert.equal(recognizeCard(message([target,raw]),binding),null,raw)
  }
  for(const wrong of [message([target],'同事转发的合并请求'),message([target.replace('code.','fake.')]),
    {...card,authorKind:'human' as const},{...card,isSelf:true},{...card,author:ref('participant','99')},
    {...card,stream:ref('conversation','23')},{...card,kind:'message.edited' as const}])assert.equal(recognizeCard(wrong,binding),null)
})

it('treats only the bound server title without content as a search hint',()=>{
  const card=message([])
  assert.equal(isArgusSummary(card,binding),true)
  assert.equal(recognizeCard(card,binding),null)
  for(const invalid of [message([target+'?other=1']), message([target]), message([],'转发：'+argusCardTitle),
    {...card,author:ref('participant','99')},{...card,stream:ref('conversation','23')},
    {...card,authorKind:'human' as const},{...card,isSelf:true}])assert.equal(isArgusSummary(invalid,binding),false)
})

it('keeps committed search hints across an overlapping scan, a failed read and a restart',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'argus-hints-')),path=join(dir,'state.sqlite')
  const clock=new VirtualClock('2031-03-01T00:00:00Z')
  let searches=0,fail=false
  let duringSearch:(()=>void)|undefined
  const adapter=new CodebaseMR({owner:'local',userId:'11',tenantId:'0',repositories:[{project:'project',path:repository,id:'100'}]},clock,async cmd=>{
    if(cmd.kind==='identity')return {User:{Id:'11',TenantId:'0',Status:'active',Type:'personal'}}
    if(cmd.kind!=='search')throw Error('Unexpected operation')
    searches++
    const signal=duringSearch;duringSearch=undefined;signal?.()
    if(fail)throw Error('Unavailable')
    return {merge_requests:[],next_page_token:null}
  })
  const discovery={platform:binding.platform,tenant:binding.tenant,nativeIdPrefix:binding.nativeIdPrefix,query:'review',
    project:binding.project,subject:binding.subject,capability:binding.capability,entityType:binding.entityType,
    measures:binding.measures,requires:binding.requires,predicate:binding.predicate,closedField:binding.closedField,projectField:binding.projectField}
  function open(){
    const store=new Store(path),caps=new Capabilities([],clock,store,()=>{},[adapter])
    const cards=new CardSource([binding],'local',{larkx:new ReplayConnector(replayFixture,clock)},caps,store,clock,[discovery])
    return {store,cards,jobs:cards.scheduleDiscovery(600_000,()=>{})}
  }
  let host=open()
  t.after(async()=>{await host.jobs.stop();host.store.close();rmSync(dir,{recursive:true,force:true})})
  const request=(id:string)=>host.cards.ingest('larkx',binding.sessionOwner,{...message([]),id:ref('message',id)},clock.now().getTime())
  function pending(){
    const db=new DatabaseSync(path,{readOnly:true})
    try{return db.prepare('SELECT count(*) AS n FROM private_discovery_hints').get()?.n}finally{db.close()}
  }
  await host.jobs.refresh()
  assert.throws(()=>host.store.transaction(()=>{request('50');throw Error('Rollback')}))
  await clock.advanceBy(250);assert.equal(searches,1);assert.equal(pending(),0)
  host.store.transaction(()=>request('51'))
  duringSearch=()=>host.store.transaction(()=>request('52'))
  await clock.advanceBy(250);assert.equal(searches,2);assert.equal(pending(),1)
  await clock.advanceBy(29_999);assert.equal(searches,2)
  await clock.advanceBy(1);assert.equal(searches,3);assert.equal(pending(),0)
  fail=true
  host.store.transaction(()=>request('53'))
  await clock.advanceBy(30_000);assert.equal(searches,4);assert.equal(pending(),1)
  await host.jobs.stop();host.store.close()
  fail=false;host=open();await host.jobs.refresh()
  assert.equal(searches,5);assert.equal(pending(),0)
})
