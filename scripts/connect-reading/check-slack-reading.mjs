// Exercise the real Slack reader over a bounded, in-process history transport.
// The dedicated reading optimization must never affect the sending path.
import assert from 'node:assert/strict'
import { Socket } from 'node:net'
import { SlackUserConnector } from '../../packs/slack/connector.ts'
import { slackReadScopes } from '../../packs/slack/manifest.ts'
import { normalizeSlackMessage, slackRef } from '../../packs/slack/normalize.ts'
import { confirmReading } from '../../core/reading/artifacts.ts'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
Socket.prototype.connect = () => { throw new Error('No network') }
const ctx = { teamId: 'TROOM', selfId: 'UOWNER' }
const owner = slackRef(ctx, 'participant', ctx.selfId)
const room = 'CREADING'
const messages = n => Array.from({length:n}, (_,i)=>({
  ts:'1797000000.'+String(i+1).padStart(6,'0'), user:'UPEER', text:'Record '+(i+1), type:'message', channel:room,
}))
const create = (message,channel=room) => normalizeSlackMessage(message,channel,ctx)[0]
const rowsOf = items => items.map(m=>create(m))
const ids = rows => rows.map(r=>r.id).sort()
const sorted = actual => [...actual].sort()
function rig(items, {cap=100, serve, retained=true, finish=()=>true}={}) {
  const requests=[]
  let historyCalls=0, identities=0
  const info={id:room, is_member:retained, name:'Review', is_channel:true}
  const source = new SlackUserConnector({
    owner:'fixture', writeEnabled:false, now:()=>1798000000000, current:()=>true,
    config:{excludeConversations:[]},
    installation:{teamId:ctx.teamId, userId:ctx.selfId, userToken:'',scopes:[...slackReadScopes]},
    api:{
      async call(method,args) {
        requests.push({method,args})
        if (method==='auth.test') return {ok:true,team_id:ctx.teamId,user_id:finish(++identities)?ctx.selfId:'UDIFFERENT',
          response_metadata:{scopes:[...slackReadScopes]}}
        if (method==='conversations.info') return {ok:true, channel:info}
        if (method==='conversations.history' || method==='conversations.replies') {
          const rows = items.filter(m=>Number(m.ts)>=Number(args.oldest) && Number(m.ts)<=Number(args.latest)).toReversed()
          const start = Number(args.cursor??0)
          const page = rows.slice(start,start+Math.min(cap,args.limit))
          const next = start+page.length
          const result = {ok:true, messages:page, has_more:next<rows.length,
            response_metadata:{next_cursor:next<rows.length?String(next):''}}
          historyCalls++
          return serve?.(result,args,historyCalls) ?? result
        }
        throw new Error('Unexpected transport method')
      },
    },
  })
  const calls=()=>requests.filter(r=>r.method==='conversations.history'||r.method==='conversations.replies')
  const read = (rows,recheck=async()=>{}, sessionOwner=owner) =>
    confirmReading({client:source,scope:{stream:rows[0].stream,sessionOwner}},rows,recheck)
  return {source, read, calls, requests, info}
}
{
  const items=messages(121)
  const rows=rowsOf(items)
  const r=rig(items)
  const accepted=await r.read(rows)
  assert.deepEqual(sorted(accepted),ids(rows))
  const calls=r.calls()
  assert(calls.every(({args})=>args.channel===room && args.inclusive && args.oldest>=items[0].ts && args.latest<=items.at(-1).ts))
  console.log('Dense',JSON.stringify({items:items.length,calls:calls.length}))
  assert(calls.length<=10)
}
async function checkSparseHistory(){
  const items=messages(91)
  const filtered=items.filter((_,i)=>i%3!==1)
  const rows=rowsOf(filtered)
  const r=rig(items,{cap:7})
  let rechecks=0
  assert.deepEqual(sorted(await r.read(rows,async()=>{rechecks++})),ids(rows))
  console.log('Sparse',JSON.stringify({items:rows.length,calls:r.calls().length,rechecks}))
  assert(r.calls().length<rows.length)
  assert(rechecks>=r.calls().length-1)
}
await checkSparseHistory()
{
  const items=messages(14)
  const rows=rowsOf(items)
  const changed=structuredClone(items)
  Object.assign(changed[1],{text:'Replacement'})
  Object.assign(changed[2],{user:'UOTHER'})
  Object.assign(changed[3],{team_id:'TOTHER'})
  Object.assign(changed[4],{edited:{ts:'1797000200.000001'}})
  Object.assign(changed[5],{channel:'COTHER'})
  Object.assign(changed[6],{thread_ts:items[0].ts})
  Object.assign(changed[7],{subtype:'tombstone'})
  changed.splice(8,1)
  const accepted=await rig(changed).read(rows)
  assert.deepEqual(sorted(accepted),ids([rows[0],...rows.slice(9)]))
  const notMember=rig(items,{retained:false})
  assert.equal((await notMember.read(rows)).size,0)
  assert.equal(notMember.calls().length,0)
  const wrong=rig(items)
  assert.equal((await wrong.read(rows,async()=>{},slackRef(ctx,'participant','UOTHER'))).size,0)
  assert.equal(wrong.calls().length,0)
  const swapped=rig(items,{finish:n=>n===1})
  assert.equal((await swapped.read(rows)).size,0)
  const noAccess=rig(items,{serve:()=>({ok:false,error:'not_allowed'})})
  assert.equal((await noAccess.read(rows)).size,0)
  assert.equal(noAccess.calls().length,1)
  const mixed=rows.slice()
  mixed[2]=create({...items[2],channel:'COTHER'},'COTHER')
  assert(!(await rig(items).read(mixed)).has(mixed[2].id))
  console.log('PASS edited, replaced, withdrawn, omitted, foreign room, account, membership, thread and owner checks')
}
{
  const items=messages(8)
  const rows=rowsOf(items)
  const r=rig(items,{serve:result=>({...result,messages:[...result.messages,{...items[2],text:'Changed'}]})})
  assert(!(await r.read(rows)).has(rows[2].id))
  const original=rig(items)
  assert.deepEqual(sorted(await original.source.confirmMessages(owner,rows)),ids(rows))
  assert.equal(original.calls().length,rows.length)
  assert(original.calls().every(({args})=>args.oldest===args.latest && args.limit===1))
  const thread=messages(2)
  thread[1].thread_ts=thread[0].ts
  const t=rig(thread)
  assert.deepEqual(sorted(await t.read(rowsOf(thread))),ids(rowsOf(thread)))
  assert(t.calls().some(({method,args})=>method==='conversations.replies'&&args.ts===thread[0].ts))
  console.log('PASS ambiguous duplicate refused, exact confirmation path retained, reply checked under its root')
}
{
  const items=messages(25)
  const rows=rowsOf(items)
  const revoked=rig(items,{cap:4})
  const error=new Error('changed grant')
  await assert.rejects(revoked.read(rows,async()=>{throw error}),e=>e===error)
  assert.equal(revoked.calls().length,1)
  const lost=rig(items,{cap:4,serve:(page,_args,n)=>n<2?page:{ok:false,error:'not_allowed'}})
  assert.equal((await lost.read(rows)).size,0)
  assert.equal(lost.calls().length,2)
  const limited=rig(items,{cap:1,serve:(_page,_args,n)=>{
    if(n>items.length+1) throw new Error('Exceeded hard stop')
    return {ok:true,messages:[],has_more:true,response_metadata:{next_cursor:'stuck'}}
  }})
  assert.equal((await limited.read(rows)).size,0)
  assert(limited.calls().length<=2)
  console.log('PASS recheck stopped the next page, later denial and stuck cursors never grant the batch')
}
{
  const items=messages(1800)
  const sparse=rowsOf([items[0],items[600],items[1200],items.at(-1)])
  const cursor=rig(items,{cap:15})
  const valid=await cursor.read(sparse)
  console.log('Distant targets',JSON.stringify({targets:sparse.length,calls:cursor.calls().length,found:valid.size}))
  assert.deepEqual(sorted(valid),ids(sparse))
  assert(cursor.calls().length<=2*sparse.length)
  const byTime=rig(items,{cap:15,serve:page=>({...page,response_metadata:{}})})
  assert.deepEqual(sorted(await byTime.read(sparse)),ids(sparse))
  assert(byTime.calls().length<=sparse.length)
  console.log('PASS non-adjacent targets with cursors and timestamp continuation')
}
{
  const items=messages(10)
  const rows=rowsOf(items)
  const repeated=rig(items,{cap:4,serve:(page,_args,n)=>n===2
    ? {...page,messages:[{...items[6],text:'Superseded'},...page.messages]} : page})
  assert(!(await repeated.read(rows)).has(rows[6].id))
  const removed=rig(items,{cap:4})
  const gone=await removed.read(rows,async()=>{removed.info.is_member=false})
  assert.equal(gone.size,0)
  assert.equal(removed.calls().length,1)
  console.log('PASS cross-page duplicate and membership change')
}
