import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { personalInboxResponse, personalDecisionResponse } from '../api-schemas.ts'
import { Store } from '../storage/store.ts'
import { createEngine } from '../engine.ts'
import { VirtualClock } from '../clock.ts'
import { loopbackClient } from './loopback.ts'
import type { PersonalPolicy } from '../personal-agent.ts'

it('restores a real private notification and its decision over the native API with current visibility', async t => {
  const dir = mkdtempSync(join(tmpdir(),'private-watch-http-'))
  const path = join(dir,'owner.sqlite')
  t.after(() => rmSync(dir,{recursive:true,force:true}))
  const db = new Store(path)
  const owner = 'alice', project = 'fixture', entity = 'deploy', subject = 'hold-time', token = 'test-only'
  const policy: PersonalPolicy = { knowledgeEnabled:true, canRead:()=>true,
    settings:()=>({version:'1',privateEnabled:true}), readSource:async()=>null }
  try {
    db.personal.remember({ id:'agreement',owner,project,subject,revision:1,supersedes:null,validFrom:0,validTo:null,
      value:'1000',readers:[owner],status:'accepted',authority:'owner',source:{kind:'document',ref:'fixture',version:'v1',anchor:'window'} },100)
    db.personal.observe({ref:'sensor/1',owner,project,entity,observedAt:1500,recordedAt:1500,freshUntil:9000,checkedAt:null,
      closed:false,measures:{started:0,ready:true}})
    db.personal.create({id:'watch',owner,project,subject,entity,predicate:{kind:'elapsed',anchor:'started'},requires:{ready:true},goalRef:'private/ask'},1500)
    await db.personal.run(owner,1500,policy)
  } finally { db.close() }
  const fetch = await loopbackClient(t)
  let sourceVisible = true
  const engine = createEngine({ connectors:{},capabilities:[],dbPath:path,apiPort:0,clock:new VirtualClock(new Date(1500)),
    personalAccess:{owner,token,canView:()=>sourceVisible} })
  const url = await engine.start(); t.after(()=>engine.stop())
  const headers = {'X-SupaMec-Token':token}
  assert.equal((await fetch(url+'/api/notifications')).status,403)
  const response = await fetch(url+'/api/notifications',{headers}); assert.equal(response.status,200)
  const page = personalInboxResponse.parse(await response.json())
  assert.equal(page.items.length,1); assert.equal(page.items[0]!.owner,owner)
  const detail = personalDecisionResponse.parse(await (await fetch(url+'/api/decisions/'+page.items[0]!.decisionId,{headers})).json())
  assert.equal(detail.choice,'remind_owner'); assert.deepEqual(detail.knowledgeRefs,['agreement@1'])
  assert.deepEqual(detail.evidenceRefs,['private/ask','sensor/1'])
  const after = '?after='+encodeURIComponent(page.nextCursor!)
  assert.deepEqual(personalInboxResponse.parse(await (await fetch(url+'/api/notifications'+after,{headers})).json()).items,[])
  assert.equal((await fetch(url+'/api/notifications?after=made-up',{headers})).status,400)
  sourceVisible=false
  assert.equal((await fetch(url+'/api/decisions/'+detail.id,{headers})).status,404)
  assert.deepEqual(personalInboxResponse.parse(await (await fetch(url+'/api/notifications',{headers})).json()).items,[])
})
