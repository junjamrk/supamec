import assert from 'node:assert/strict'
import { it } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { formatRef, type Change, type Ref } from '../domain.ts'
import { Store } from '../storage/store.ts'
import { migrate } from '../storage/migrate.ts'
import { personalMigrations } from '../personal/agent.ts'
import { VirtualClock } from '../clock.ts'
import { ReplayConnector } from '../connectors/replay.ts'
import { SourceRunner } from '../connectors/source-runner.ts'
import { at, dir, stream } from './fixture.ts'

const rf=(kind:'message'|'participant'|'conversation',nativeId:string)=>formatRef({platform:'feishu',tenant:'test',kind,nativeId})
const room=rf('conversation','room'),alias=rf('conversation','alias'),other=rf('conversation','other')
const sender=rf('participant','a'),grant={connector:'in',sessionOwner:sender}, time='2030-11-01T00:00:00.000Z'
const msg=(id:string,stream:Ref=alias):Change=>({id:rf('message',id),kind:'message.created',stream,isSelf:false,
  author:sender,authorKind:'human',occurredAt:time,content:{blocks:[{type:'text',spans:[{type:'text',text:id}]}]},raw:{secret:'transport-only'}})

it('centres ties by ID, drops inaccessible neighbours and quotes, and returns only the matching connector gaps', () => {
  const db=new Store(':memory:')
  try {
    db.directory(alias,{ref:room,kind:'group',title:'Room'},time)
    db.directory(other,{ref:other,kind:'dm',title:'Other'},time)
    const add=(c:Change,owner=sender)=>db.transaction(()=>db.ingest('in',c,c.stream===other?other:room,false,time,owner))
    const anchor=msg('m50')
    anchor.content!.blocks.push({type:'quote',ref:rf('message','hidden'),text:'private quoted content'})
    for (const key of ['m00','m49','m60']) add(msg(key))
    for (const key of ['m51','m90']) add(msg(key,room))
    add(anchor)
    add(msg('m48'),rf('participant','other-owner'))
    add(msg('m47',other))
    const allowed=(e:Change)=>e.id!==rf('message','m49')
    const checkpoint=db.accountCheckpoint('in',sender)
    db.gap(checkpoint,room,{from:time,to:time,reason:'private diagnostic'},time)
    db.gap('different',room,{from:time,to:time,reason:'another source'},time)
    const w=db.archive.window(room,anchor.id,grant,allowed,1)!
    assert.deepEqual(w.items.map(x=>x.id),['m00','m50','m51'].map(s=>rf('message',s)))
    assert.equal(w.before,null); assert.equal(w.after,rf('message','m51'))
    assert.deepEqual(w.gaps,[{from:time,to:time}])
    assert.doesNotMatch(JSON.stringify(w),/private quoted content|transport-only|diagnostic|other-owner|another source/)
    assert.deepEqual(db.archive.window(room,anchor.id,grant,allowed,0)?.items.map(x=>x.id),[anchor.id])
    assert.equal(db.archive.window(room,anchor.id,grant,allowed,0)?.after,rf('message','m51'))
    assert.deepEqual(db.archive.window(room,rf('message','m48'),{connector:'in',sessionOwner:rf('participant','other-owner')},allowed,1)?.gaps,[])
    assert.equal(db.archive.window(other,anchor.id,grant,allowed,3),null)
    assert.equal(db.archive.window(room,anchor.id,{...grant,connector:'different'},allowed,3),null)
    add({...msg('withdraw'),kind:'message.recalled',target:anchor.id})
    assert.equal(db.archive.window(room,anchor.id,grant,allowed,3),null)
    assert.ok(!db.messages(room,50).items.some(m=>m.id===anchor.id))
    assert.ok(!db.archive.window(room,rf('message','m51'),grant,allowed,25)?.items.some(m=>m.id===anchor.id))
  } finally { db.close() }
})

it('discards a backfill that changes account, then restores each account’s signed-in history and checkpoint', async () => {
  const clock=new VirtualClock(at(0)), db=new Store(':memory:')
  const a=rf('participant','account-a'), b=rf('participant','account-b'), chat=stream('alpha')
  let active=a, rotate=true
  class Rotating extends ReplayConnector {
    override async me() { return {owner:active,grantVersion:'v1'} }
    override async streams() { return {items:[chat],gaps:[]} }
    override async conversation(ref:Ref) { return {ref,kind:'group' as const,title:active===a?'A room':'B room'} }
    override async backfill() {
      await Promise.resolve()
      if (rotate) { active=b; rotate=false }
      const id=active===a?'only-a':'only-b'
      return {items:[{...msg(id,chat),cursor:id,occurredAt:at(0)}],gaps:[]}
    }
  }
  const connector=new Rotating(dir,clock), runner=new SourceRunner('rotating',connector,clock,db,()=>{})
  const read=(key:string,owner:Ref)=>db.archive.window(chat,rf('message',key),{connector:'rotating',sessionOwner:owner},()=>true,4)
  try {
    await runner.start()
    assert.match(runner.status().error ?? '',/session changed/i)
    assert.equal(db.archive.event(rf('message','only-b')),null)
    await runner.refresh()
    assert.equal(runner.status().link,'online')
    assert.equal(read('only-b',b)?.title,'B room')
    assert.equal(read('only-b',a),null)
    const ckB=db.accountCheckpoint('rotating',b)
    assert.equal(db.checkpoint(ckB,chat)?.cursor,'only-b')
    active=a
    await runner.refresh()
    const ckA=db.accountCheckpoint('rotating',a)
    assert.notEqual(ckA,ckB)
    assert.equal(db.checkpoint(ckA,chat)?.cursor,'only-a')
    assert.equal(db.checkpoint(ckB,chat)?.cursor,'only-b')
    assert.equal(read('only-a',a)?.title,'A room')
    assert.deepEqual(read('only-a',a)?.items.map(m=>m.id),[rf('message','only-a')])
    assert.equal(read('only-a',b),null)
    assert.equal(read('only-b',b)?.title,'B room')
  } finally { await runner.stop(); db.close() }
})

it('renders the same shared message on the correct side for each account that received it', () => {
  const db=new Store(':memory:'), recipient=rf('participant','reader')
  try {
    db.directory(alias,{ref:room,kind:'group',title:'Shared'},time)
    for (const id of ['first','second']) {
      const row=msg(id)
      db.transaction(()=>db.ingest('in',{...row,isSelf:true},room,false,time,sender))
      db.transaction(()=>db.ingest('in',{...row,isSelf:false},room,false,time,recipient))
    }
    const mine=db.archive.window(room,rf('message','first'),grant,m=>m.isSelf,2)
    const theirs=db.archive.window(room,rf('message','first'),{...grant,sessionOwner:recipient},m=>!m.isSelf,2)
    assert.deepEqual(mine?.items.map(m=>m.own),[true,true])
    assert.deepEqual(theirs?.items.map(m=>m.own),[false,false])
    assert.equal(db.archive.window(room,rf('message','first'),{...grant,sessionOwner:recipient},m=>m.isSelf,2),null)
  } finally { db.close() }
})

it('migrates old Feishu recalls and certifies legacy messages only after matching signed-in redelivery', t => {
  const dir=mkdtempSync(join(tmpdir(),'anchor-upgrade-')), path=join(dir,'core.sqlite')
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const previous=new DatabaseSync(path)
  try {
    migrate(previous,personalMigrations)
    const add=previous.prepare('INSERT INTO events VALUES(?,?,?,?,?,?,?)')
    for (const row of [msg('old'),msg('survives'),{...msg('old#recalled'),kind:'message.recalled'}]) {
      add.run(row.id,alias,row.kind,JSON.stringify(row),'archive',time,time)
    }
  } finally { previous.close() }
  const db=new Store(path)
  try {
    db.directory(alias,{ref:room,title:'Room',kind:'group'},time)
    const get=(key:string)=>db.archive.window(room,rf('message',key),grant,()=>true,5)
    assert.equal(get('old'),null); assert.equal(get('survives'),null)
    const full=msg('survives')
    db.transaction(()=>db.ingest('in',{...full,author:rf('participant','wrong')},room,false,time,sender))
    assert.equal(get('survives'),null)
    db.transaction(()=>db.ingest('in',{...full,stream:room,cursor:'new',raw:{new:true}},room,false,time,sender))
    assert.deepEqual(get('survives')?.items.map(m=>m.id),[full.id])
    db.transaction(()=>db.ingest('in',msg('old'),room,false,time,sender))
    assert.equal(get('old'),null)
  } finally { db.close() }
})
