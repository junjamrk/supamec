import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { until } from '../session-model/demo-driver.mjs'
import { startAt } from '../connect-reading/traffic.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { ClaimsStore } from '../../core/knowledge/claims-store.ts'
import { chatEpisodeId } from '../../core/perception/episode-ids.ts'
import { demo, owner, placed } from './fixture.mjs'

await demo(async ({api, path, db, stateDir, history, incoming, configure, command, work, receipts})=>{
  const race=process.argv[2]
  await incoming('请核对东风的设计')
  await until(()=>work()[0]?.deep_at,'未办私聊')
  await incoming('群内同步','group')
  await until(()=>work().length===2,'群线程起点')
  const seen=db.prepare("SELECT r.event,r.stream,r.member,e.data->>'author' AS sender FROM reading_items r JOIN events e ON e.id=r.event ORDER BY r.received").all()
  const now=Date.now()
  db.prepare("INSERT INTO situations(situation_id,owner,title,first_seen_at,last_activity_at) VALUES('box',?,'东风',?,?)").run(owner,now,now)
  for (const {event,stream,member} of seen) {
    const id=chatEpisodeId(owner,{accountId:member,stream,eventId:event})
    db.prepare("INSERT INTO situation_episodes(episode_id,owner,situation_id,source_kind,stream_id,audience_scope,start_ts,end_ts,event_refs_json,clean_digest,disentangle_mode,created_at) VALUES(?,?,'box','im_subthread',?,'direct',?,?,?,'禁止复制','hard_anchor',?) ON CONFLICT(episode_id) DO UPDATE SET situation_id='box'")
      .run(id,owner,stream,now,now,JSON.stringify([event]),now)
  }
  const git=db.prepare("SELECT id,entity,json_extract(data,'$.conclusion') AS title FROM responsibility_loops WHERE owner=? AND entity LIKE 'ref:github/%'").get(owner)
  db.prepare("INSERT INTO artifacts_index(artifact_key,owner,situation_id,artifact_kind,title,summary,audience_scope,sensitivity,created_at,updated_at) VALUES(?,?,'box','review','禁止复制索引','禁止复制摘要','repo:demo','normal',?,?)")
    .run(git.entity,owner,now,now)
  await placed(db)
  const thread=seen[1].event.match(/(\d{10}\.\d{6})/u)[1]
  const fact='负责设计'+randomUUID().slice(0,7)
  const claims=new ClaimsStore(db,()=>startAt)
  const save=(value,extra={})=>claims.reconcileClaim({owner,brain:'work',subjectId:seen[1].sender,predicate:'invariant',
    qualifier:'当前分工',value,trustTag:'owner_verified',sensitivity:'normal',sourceRef:'owner:local',effect:'changes',...extra})
  save(fact)
  save('禁止复制同名',{subjectId:seen[1].sender+'2'})
  save('禁止复制私密',{brain:'private',sensitivity:'l4',qualifier:'家庭'})
  const text='东风的设计有进展'
  configure({holdJudge:!!race})
  const n=history().length
  await inject(command,[{room:'group',text,thread}],2000)
  const first=await until(()=>history().slice(n).find(t=>t.questions)?.items[0],'第一轮判断')
  const line=JSON.parse(first.evidence)
  console.log('唤醒交给程序的材料',line)
  assert.equal(line.text,text)
  assert.doesNotMatch(first.evidence,/禁止复制/u)
  assert.match(JSON.stringify(line.person??{}),new RegExp(fact))
  assert(line.cards.some(c=>c.title==='请核对东风的设计'))
  assert(line.cards.some(c=>c.title===git.title))
  assert(!first.evidence.includes(git.entity))
  if(race){
    if(race==='--mute')await api(await path(),'PATCH',{muted:true})
    else if(race==='--detach'){
      const state=await api('canvas')
      await api('canvas/actions','POST',{baseVersion:state.version,requestId:randomUUID(),card:git.id,action:'detach'})
    }else if(race==='--change')save('现在负责验收')
    else assert.fail('未知复验路径')
    writeFileSync(join(stateDir,'release'),'1')
    await until(()=>work().at(-1)?.judge_wait==='permission','旧判断失效')
    assert.equal(work().at(-1).judged_at,null)
    console.log('在途变动',race,'旧判断未入账')
  }else await until(()=>work().at(-1)?.judged_at,'完成一次判断')
  assert.equal(history().slice(n).length,1)
  assert.deepEqual(await receipts(),[])
  console.log('实际程序只被唤醒一次，无草稿，无发送。')
},['--standard-briefing'])
