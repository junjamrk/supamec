import assert from 'node:assert/strict'
import { demo, owner, placed } from './fixture.mjs'
import { TaskLines } from '../../core/storage/task-lines.ts'
import { inject } from '../connect-reading/inject.mjs'
import { chatEpisodeId } from '../../core/perception/episode-ids.ts'
import { until } from '../session-model/demo-driver.mjs'

await demo(async ({work,api,db,incoming,command,history})=>{
  await incoming('群里讨论发布','group')
  await until(()=>work().length===1,'归档')
  const {event,member,stream}=db.prepare('SELECT event,member,stream FROM reading_items').get()
  const episode=chatEpisodeId(owner,{accountId:member,stream,eventId:event})
  const now=Date.now()
  db.prepare("INSERT INTO situations(situation_id,owner,title,first_seen_at,last_activity_at) VALUES('launch',?,'发布',?,?)").run(owner,now,now)
  db.prepare(`INSERT INTO situation_episodes(episode_id,owner,situation_id,source_kind,stream_id,audience_scope,start_ts,end_ts,event_refs_json,clean_digest,disentangle_mode,created_at)
    VALUES(?,?,'launch','im_subthread',?,'direct',?,?,?,'不传摘要','hard_anchor',?) ON CONFLICT(episode_id) DO UPDATE SET situation_id='launch'`)
    .run(episode,owner,stream,now,now,JSON.stringify([event]),now)
  const git=db.prepare("SELECT id,entity FROM responsibility_loops WHERE owner=? AND entity LIKE 'ref:github/%'").get(owner)
  db.prepare(`INSERT INTO artifacts_index(artifact_key,owner,situation_id,artifact_kind,title,summary,audience_scope,sensitivity,created_at,updated_at)
    VALUES(?,?,'launch','review','不传索引','暂存','repo:demo','normal',?,?)`).run(git.entity,owner,now,now)
  await placed(db)
  if(process.argv.includes('--plan')){
    const trace=[]
    const links=new TaskLines({prepare(sql){
      const stmt=db.prepare(sql)
      return {all(...args){
        trace.push(sql)
        const plan=db.prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(x=>x.detail)
        console.log(plan)
        return stmt.all(...args)
      }}
    }},owner)
    assert.deepEqual(links.frameRecords(links.frameIds(['没有线索的事件'])),[])
    const hit=trace.some(sql=>sql.includes('artifacts_index'))
    assert.equal(links.frameRecords(links.frameIds([episode])).length,1)
    assert(!hit,'未归入线索的消息不应查询外部任务索引')
    return
  }
  const thread=event.match(/(\d{10}\.\d{6})/u)[1]
  async function push(text,reason) {
    const n=work().length
    await inject(command,[{room:'group',text,thread}],2000)
    await until(()=>work().length===n+1,'归档后续')
    const last=()=>db.prepare('SELECT judged_at,wake_reason FROM reading_items ORDER BY rowid DESC LIMIT 1').get()
    console.log('群聊回线索',text,last())
    assert.equal(last().wake_reason,reason)
    if(reason==='clue')await until(()=>last().judged_at,'只唤醒一次')
    else assert.equal(last().judged_at,null)
  }
  await push('本批灰度已经开始','clue')
  const board=await api('canvas')
  await api('canvas/actions','POST',{action:'detach',card:git.id,baseVersion:board.version,requestId:crypto.randomUUID()})
  await push('今天的进度记录','briefing')
  assert.equal(history().filter(q=>q.questions).length,1)
  assert(!JSON.stringify(history()).match(/不传摘要|不传索引|今天的进度记录/u))
  console.log('只有未办的同框 PR 唤醒一次，移出后静默。')
},['--standard-briefing'])
