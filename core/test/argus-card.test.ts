import { strict as assert } from 'node:assert'
import { it } from 'node:test'
import { normalizeFeishuCard } from '../../packs/feishu/connectors/feishu/card.ts'
import { formatRef,type Change } from '../domain.ts'
import { argusCardTitle,isArgusSummary,recognizeCard } from '../watch/card-input.ts'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync,rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { VirtualClock } from '../clock.ts'
import { Capabilities } from '../capabilities.ts'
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
