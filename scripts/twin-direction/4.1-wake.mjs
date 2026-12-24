import { demo, owner, placed } from './fixture.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { chatEpisodeId } from '../../core/perception/episode-ids.ts'
import { until } from '../session-model/demo-driver.mjs'
import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'

await demo(async ({api,db,incoming,work,history,command,path})=>{
  await incoming('请检查东风项目')
  await until(()=>work()[0]?.deep_at,'仍未完成的私聊请求')
  await incoming('群内同步','group')
  await until(()=>work().length===2,'群内线索')
  const now=Date.now()
  db.prepare("INSERT INTO situations(situation_id,owner,title,first_seen_at,last_activity_at) VALUES('same',?,'东风',?,?)").run(owner,now,now)
  for (const {event,member,stream} of db.prepare('SELECT event,member,stream FROM reading_items').all()) {
    const id=chatEpisodeId(owner,{accountId:member,stream,eventId:event})
    db.prepare(`INSERT INTO situation_episodes(episode_id,owner,situation_id,source_kind,stream_id,audience_scope,start_ts,end_ts,event_refs_json,clean_digest,disentangle_mode,created_at)
      VALUES(?,?,'same','im_subthread',?,'direct',?,?,?,'待核实文字','hard_anchor',?) ON CONFLICT(episode_id) DO UPDATE SET situation_id='same'`)
      .run(id,owner,stream,now,now,JSON.stringify([event]),now)
  }
  await placed(db)
  const thread=work()[1].event.match(/(\d{10}\.\d{6})/u)[1]
  const push=async(text,reason)=>{
    const n=work().length
    await inject(command,[{room:'group',text,thread}],2000)
    await until(()=>work().length===n+1,'群内后续线程')
    await pause(460)
    const status=db.prepare('SELECT wake_reason,judged_at FROM reading_items ORDER BY rowid DESC LIMIT 1').get()
    console.log(text,status)
    assert.equal(status.wake_reason,reason)
    assert.equal(!!status.judged_at,reason==='clue')
  }
  await push('东风的设计有进展','clue')
  const board=await api('canvas')
  const id=board.cards.find(c=>c.title==='请检查东风项目').id
  await api('canvas/actions','POST',{action:'detach',card:id,baseVersion:board.version,requestId:crypto.randomUUID()})
  await push('暂不汇报','briefing')
  assert.doesNotMatch(JSON.stringify(history()),/待核实文字|暂不汇报/u)
},['--standard-briefing'])
