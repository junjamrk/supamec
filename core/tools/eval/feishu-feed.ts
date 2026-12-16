import { randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { createLark } from '@byted/lark-chat-ops'
import { approvalEngine } from '../approvals.ts'
import { readTransport } from '../../connectors/feishu/transport.ts'
import type { FeedClient } from '../../connectors/feishu/connector.ts'
import { personalFeedStatusResponse } from '../../api-schemas.ts'
import { formatRef } from '../../domain.ts'

const [account,home,python,minutes,report] = process.argv.slice(2)
const duration=Number(minutes)*60_000
if (!account || !home || !python || !report || !Number.isInteger(duration) || duration<120_000 || duration>3_600_000) {
  throw Error('Usage: node core/tools/eval/feishu-feed.ts ACCOUNT SDK_HOME SDK_PYTHON MINUTES REPORT.json (2–60 minutes)')
}
const settings={account,home,python}
const sdk=createLark(settings), reads=readTransport(settings)
const directory=mkdtempSync(join(tmpdir(),'read-only-feishu-feed-'))
const signal=new AbortController()
for(const s of ['SIGINT','SIGTERM'] as const) process.once(s,()=>signal.abort())
let engine:ReturnType<typeof approvalEngine>|undefined,db:DatabaseSync|undefined
const pause=(ms:number)=>delay(ms,undefined,{signal:signal.signal})
try {
  const actual=await reads.me()
  if (!actual.hasLogin || !actual.userId) throw Error('SDK profile unavailable')
  // Limit the exercise to one recent, small conversation. No titles, IDs or content leave this temporary workspace.
  const room=(await sdk.chats({limit:24})).find(r=>r.lastPosition>=1 && r.lastPosition<=300)
  if (!room) throw Error('No bounded evaluation conversation')
  const localSnapshot = async () => {
    const page = await reads.messages(room.chatId,{limit:500})
    if (page.length>=500 || page.some(r=>r.chat_id!==room.chatId || !r.msg_id)) throw Error('Local comparison window incomplete')
    return new Set(page.map(r=>r.msg_id))
  }
  const localBefore = await localSnapshot()
  const first=(await reads.history(room.chatId,{count:1}))[0]
  if (!first || first.chat_id!==room.chatId) throw Error('Unable to verify initial history')
  let offline=false, active:AbortController|undefined, starts=0, selectedPushes=0
  const delivery=new Map<string,number>(),latencies:number[]=[]
  const transport:FeedClient={...reads,me:async()=>{
    if (offline) return {...actual,hasLogin:false,userId:null}
    return reads.me()
  },async *listen({signal:parent}={}) {
    const local=new AbortController(),end=()=>local.abort()
    parent?.addEventListener('abort',end,{once:true})
    if(parent?.aborted)local.abort()
    starts++
    active=local
    try {
      for await(const item of reads.listen({signal:local.signal})){
        if(item.chatId===room.chatId){selectedPushes++;delivery.set(item.messageId,Date.now())}
        yield item
      }
    } finally {parent?.removeEventListener('abort',end);if(active===local)active=undefined}
  }}
  const token=randomBytes(32).toString('hex')
  engine=approvalEngine({profile:'feed-evaluation',tenant:'evaluation',owner:'current',appId:'standalone',openId:'standalone',
    stateDirectory:directory,port:0,larkx:{...settings,userId:actual.userId,region:actual.region,roomIds:[room.chatId]}},
    token,undefined,undefined,undefined,transport)
  const url=await engine.start(),started=Date.now()
  db=new DatabaseSync(join(directory,readdirSync(directory)[0]!,'approvals.sqlite'),{readOnly:true})
  const archived=(id:string)=>Boolean(db!.prepare('SELECT 1 FROM events WHERE id=?').get(
    formatRef({platform:'feishu',tenant:'evaluation',kind:'message',nativeId:id})))
  const readyBy=Date.now()+120_000
  while(Date.now()<readyBy){
    const status=personalFeedStatusResponse.parse(await (await fetch(url+'/api/account/feed',{headers:{'X-SupaMec-Token':token}})).json())
    if(status.sources.some(source=>source.ready)) break
    await pause(250)
  }
  const latest=(await reads.history(room.chatId,{count:1}))[0]
  const initialWithinHorizon=Number((first as unknown as {create_time:number}).create_time)*1000>=started-14*86_400_000
  if (!latest || (initialWithinHorizon && !archived(first.msg_id)) || !active) throw Error('Initial feed not verified')
  const exposed=await fetch(url+'/api/conversations')
  if(exposed.status!==404)throw Error('Shared archive is reachable')
  const gap=()=>Boolean(db!.prepare("SELECT 1 FROM gaps WHERE reason='Live feed interrupted' LIMIT 1").get())
  const wait=async(ms:number)=>{
    const end=Date.now()+ms
    while(Date.now()<end){
      await pause(Math.min(200,end-Date.now()))
      for(const [id,at] of delivery)if(archived(id)){latencies.push(Date.now()-at);delivery.delete(id)}
    }
  }
  await wait(10_000)
  if(!active)throw Error('Listener ended before interruption')
  const beforeInterruption=(await reads.history(room.chatId,{count:1}))[0]!
  const outageStart=new Date().toISOString()
  offline=true;active.abort()
  await wait(60_000)
  const gapObserved=gap()
  const afterInterruption=(await reads.history(room.chatId,{count:1}))[0]!
  offline=false
  const outageEnd=new Date().toISOString()
  await wait(Math.max(10_000,started+duration-Date.now()))
  if (!active || starts<2)throw Error('Feed did not reconnect')
  const last=(await reads.history(room.chatId,{count:1}))[0]!
  const expected=new Set<string>()
  for(let at=first.position+1;at<=last.position;at+=100){
    for(const msg of await reads.history(room.chatId,{start:at,count:Math.min(100,last.position-at+1)})){
      if(msg.chat_id!==room.chatId || msg.position<at || msg.position>last.position)throw Error('Invalid comparison history')
      expected.add(msg.msg_id)
    }
  }
  // Allow a final push already on the wire to commit before the comparison.
  const localAdded=[...await localSnapshot()].filter(id=>!localBefore.has(id))
  const combined=[...new Set([...localAdded,...expected])]
  const deadline=Date.now()+10_000
  while(combined.some(id=>!archived(id)) && Date.now()<deadline) await wait(200)
  const missing=[...expected].filter(id=>!archived(id)).length
  const localMissing=localAdded.filter(id=>!archived(id)).length
  const overlap=Number(db.prepare('SELECT count(*) AS n FROM gaps WHERE occurred_at<=? AND until_at>=?').get(outageEnd,outageStart)?.n)
  const data={sdk:'@byted/lark-chat-ops 0.3.0',scope:'one selected conversation',requestedMinutes:Number(minutes),
    observedSeconds:Math.floor((Date.now()-started)/1000),listenersStarted:starts,initialHistoryEligible:initialWithinHorizon,
    initialHistoryVerified:initialWithinHorizon && archived(first.msg_id),sourceInterruptionSeconds:60,
    observedInterruptionGap:gapObserved,interruptionGapCleared:!gap(),newPositionsDuringInterruption:afterInterruption.position-beforeInterruption.position,
    localNewMessageIds:localAdded.length,localMissing,unresolvedGapsOverInterruption:overlap,
    sdkNewMessages:expected.size,archiveMissing:missing,selectedLivePushes:selectedPushes,latencySamples:latencies.length,
    pushToObservedCommitP95Ms:latencies.length?latencies.sort((a,b)=>a-b)[Math.ceil(latencies.length*0.95)-1]:null,
    publicArchiveStatus:exposed.status,externalWrites:0,contentInReport:false}
  writeFileSync(report,JSON.stringify(data,null,2)+'\n',{mode:0o600})
  if(missing || localMissing || overlap || !gapObserved || gap())throw Error('Feed coverage or recovery not verified')
  console.log('Completed bounded account evaluation; see redacted report for event counts.')
} catch(error) {
  console.error('Read-only feed evaluation incomplete:',error instanceof Error && [
    'SDK profile unavailable','No bounded evaluation conversation','Unable to verify initial history','Initial feed not verified',
    'Local comparison window incomplete','Shared archive is reachable','Listener ended before interruption','Feed did not reconnect','Invalid comparison history',
    'Feed coverage or recovery not verified'].includes(error.message)?error.message:'SDK or local runtime unavailable')
  process.exitCode=1
} finally {
  db?.close()
  try{await engine?.stop()}finally{rmSync(directory,{recursive:true,force:true})}
}
