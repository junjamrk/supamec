import { it,type TestContext } from 'node:test'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { execFile,spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { FeishuReadConnector, type FeedClient } from '../../packs/feishu/connectors/feishu/connector.ts'
import { PositionHistory } from '../../packs/feishu/connectors/feishu/history.ts'
import { takeFeedLease } from '../../packs/feishu/connectors/feishu/lease.ts'
import { SystemClock, VirtualClock } from '../clock.ts'
import { runReadConnectorContract } from './connector-contract.ts'
import { personalFeedStatusResponse } from '../api/schemas.ts'
import { loopbackClient } from './loopback.ts'

const homeId='111111', room='222222', author='333333'
const scope={account:'fixture',region:'feishu' as const,userId:homeId,roomIds:[room] as [string]}
const start=2_000_000_000
const iso=(seconds:number)=>new Date(seconds*1000).toISOString()
const sourceRow=(pos:number,time=start+pos,chat=room)=>({
  msg_id:String(500000+pos),chat_id:chat,from_id:author,position:pos,msg_type_name:'TEXT',content:'synthetic '+pos,
  scope:'',anchor:'',create_time:time,
})
const tick=()=>new Promise<void>(r=>setImmediate(r))
async function until(test:()=>boolean) {
  for(let i=0;i<500;i++){if(test())return;await tick()}
  assert.ok(test(),'condition did not become true')
}

async function checkCoverageUI(t:TestContext,url:string,mode:string,repair:()=>Promise<void>) {
  const gallery=process.env.MEC_FEED_GALLERY
  let finishGallery:Promise<unknown>|undefined, pictures:string|undefined
  if(gallery){
    const destination=process.env.MEC_FEED_PICTURES ?? tmpdir()
    mkdirSync(destination,{recursive:true})
    pictures=mkdtempSync(join(destination,'coverage-'))
    const scenario=mode==='--feed-unverified' && process.env.MEC_FEED_TYPING==='1' ? '--feed-typing' : mode
    finishGallery=promisify(execFile)(gallery,[pictures,scenario,url],
      {env:{...process.env,MEC_FIXTURE_TOKEN:'only-test'},timeout:60_000})
    for(let i=0;i<200 && !existsSync(join(pictures,'gap-visible'));i++)
      await Promise.race([delay(100),finishGallery.then(()=>{throw Error('Gallery closed before recovery')})])
    assert.ok(existsSync(join(pictures,'gap-visible')))
  }
  await repair()
  if(pictures && finishGallery){
    writeFileSync(join(pictures,'repaired'),'')
    await finishGallery
    t.diagnostic('Pachat source coverage: '+pictures)
  }
}

it('shares the listener lease between processes and recovers it after the owner crashes',async t=>{
  const identity='fixture/'+randomUUID()
  const module=new URL('../../packs/feishu/connectors/feishu/lease.ts',import.meta.url).href
  const program="const {takeFeedLease}=await import(process.argv[1]);const held=takeFeedLease(process.argv[2]);process.on('message',()=>held());process.send('ready')"
  const isolatedTmp=mkdtempSync(join(tmpdir(),'feishu-lease-child-'))
  t.after(()=>rmSync(isolatedTmp,{recursive:true,force:true}))
  const child=spawn(process.execPath,['--input-type=module','-e',program,module,identity],{
    stdio:['ignore','ignore','pipe','ipc'],env:{...process.env,TMPDIR:isolatedTmp,TEMP:isolatedTmp,TMP:isolatedTmp}})
  t.after(()=>{if(child.exitCode===null && child.signalCode===null)child.kill()})
  const finished=once(child,'exit')
  const ready=await Promise.race([once(child,'message'),finished.then(()=>{throw Error('Lease witness exited early')})])
  assert.equal(ready[0],'ready')
  assert.throws(()=>takeFeedLease(identity))
  child.kill('SIGKILL')
  await finished
  takeFeedLease(identity)()
})

it('keeps verified neighbors and quarantines malformed and contradictory positions',async()=>{
  const first=sourceRow(1), conflict=sourceRow(2), malformed={...sourceRow(3),create_time:null}, last=sourceRow(4)
  const history=new PositionHistory({history:async(_id,q)=>q.start===undefined ? [last] :
    [last,conflict,malformed,first,{...conflict,content:'different'},last]}, {tenant:'fixture',ownerId:homeId})
  const result=await history.read(room,iso(start),iso(start+10),'current')
  assert.deepEqual(result.items.map(row=>row.occurredAt),[iso(start+1),iso(start+4)])
  assert.equal(result.gaps.length,1)
})
